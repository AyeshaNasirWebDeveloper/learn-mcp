// The one place this Worker talks to Neon Postgres (the business database).
//
// Step 06: every connection goes through Cloudflare Hyperdrive with the `pg`
// driver, as the connector role stockroom_app (no BYPASSRLS). Row-level
// security on every company table (migration 0006) only shows rows whose
// org_id equals the transaction's `app.tenant_id` setting.
//
// - forTenant() is THE way to touch business data: it opens one transaction,
//   sets the company with set_config('app.tenant_id', $1, true) (true = this
//   transaction only), runs the caller's queries and commits (or rolls back).
//   The company always comes from the verified token (identity.orgId).
// - Every transaction has a short statement_timeout.
// - toSafeError() turns any database failure into a fixed message. The SQL
//   text, the connection string and the stack never reach the model or logs;
//   only the Postgres error code (for example 25006 or 57014) is kept.
//
// There is no string-built SQL with user input anywhere: every query is
// text plus $1, $2 parameters.
import { Client, types, type QueryResultRow } from "pg";

/** One fixed SQL statement with its parameters ($1, $2, ...). */
export type ReadQuery = { text: string; params: unknown[] };

/** Runs one parameterized statement inside the current transaction. */
export type Query = (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/** The database as seen by ONE company (the verified caller's). */
export type TenantDb = {
  /** Runs fixed queries in one READ ONLY transaction; returns each one's rows. */
  read(queries: ReadQuery[]): Promise<Record<string, unknown>[][]>;
  /** Runs `fn` in one READ WRITE transaction; commits if it returns, rolls back if it throws. */
  write<T>(fn: (query: Query) => Promise<T>): Promise<T>;
};

export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 30_000;

// DATE values come back as the plain 'YYYY-MM-DD' text Postgres sends, not as
// a JavaScript Date (which would shift with the time zone). Everything else
// keeps pg's defaults (numeric and bigint arrive as strings).
const DATE_OID = 1082;
const pgTypes = {
  getTypeParser: ((oid: number, format?: "text" | "binary") =>
    oid === DATE_OID ? (value: string) => value : types.getTypeParser(oid, format)) as typeof types.getTypeParser,
};

type TxOptions = {
  /** The company for row-level security; null only for owner/admin tooling (no tenant). */
  orgId: string | null;
  readOnly: boolean;
  timeoutMs?: number;
};

/**
 * Opens a connection, runs `fn` in ONE transaction and always closes the
 * connection. With orgId set, the company is fixed for the whole transaction.
 */
export async function withTransaction<T>(
  connectionString: string,
  { orgId, readOnly, timeoutMs = 5000 }: TxOptions,
  fn: (query: Query) => Promise<T>,
): Promise<T> {
  // SET cannot take a $1 parameter, so the number is put into the SQL text.
  // That is only safe because it is checked to be a plain integer in range first.
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
  }
  const client = new Client({ connectionString, types: pgTypes });
  await client.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      if (orgId !== null) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      }
      const query: Query = async (text, params = []) =>
        (await client.query<QueryResultRow>(text, params)).rows as Record<string, unknown>[];
      const result = await fn(query);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/** Runs fixed queries in one READ ONLY transaction and returns each one's rows. */
export function runReadOnly(
  connectionString: string,
  orgId: string | null,
  queries: ReadQuery[],
  timeoutMs = 5000,
): Promise<Record<string, unknown>[][]> {
  return withTransaction(connectionString, { orgId, readOnly: true, timeoutMs }, async (query) => {
    const results: Record<string, unknown>[][] = [];
    for (const q of queries) results.push(await query(q.text, q.params));
    return results;
  });
}

/**
 * forTenant: the database for ONE company. Every transaction it opens sets
 * app.tenant_id to `orgId` (from the verified token) before any query runs.
 */
export function forTenant(connectionString: string, orgId: string): TenantDb {
  if (!orgId) throw new Error("forTenant needs the verified company id");
  return {
    read: (queries) => runReadOnly(connectionString, orgId, queries),
    write: (fn) => withTransaction(connectionString, { orgId, readOnly: false }, fn),
  };
}

/** A database failure that is safe to show: a fixed message plus the Postgres code. */
export class SafeDbError extends Error {
  readonly code: string | undefined;

  constructor(code: string | undefined) {
    super(SafeDbError.messageFor(code));
    this.name = "SafeDbError";
    this.code = code;
  }

  private static messageFor(code: string | undefined): string {
    if (code === "57014") return "The database query took too long and was stopped.";
    if (code === "25006") return "The database refused a write inside a read-only transaction.";
    return "The database returned an error.";
  }
}

/** Keeps only the Postgres error code; drops the message, SQL text and stack. */
export function toSafeError(error: unknown): SafeDbError {
  if (error instanceof SafeDbError) return error;
  const raw = (error as { code?: unknown } | null)?.code;
  const code = typeof raw === "string" && /^[0-9A-Z]{5}$/.test(raw) ? raw : undefined;
  return new SafeDbError(code);
}

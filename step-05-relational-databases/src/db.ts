// The one place this Worker talks to Neon Postgres (the business database).
//
// - getSql() opens nothing: the Neon serverless driver sends each query (or
//   one transaction) as a single HTTPS request, which suits a Worker that must
//   not keep connections or state between requests.
// - runReadOnly() is what every read tool uses. It wraps the queries in ONE
//   READ ONLY transaction with a short statement_timeout, so even a mistake in
//   our own fixed SQL can neither change data nor run for long.
// - toSafeError() turns any database failure into a fixed message. The SQL
//   text, the connection string and the stack never reach the model or logs;
//   only the Postgres error code (for example 25006 or 57014) is kept.
//
// There is no sql.unsafe() anywhere: every query is text plus $1, $2 parameters.
import { NeonDbError, neon, type NeonQueryFunction } from "@neondatabase/serverless";

/** The binding this module needs. DATABASE_URL is a secret (see env.d.ts). */
export type DbEnv = { DATABASE_URL: string };

/** One fixed SQL statement with its parameters ($1, $2, ...). */
export type ReadQuery = { text: string; params: unknown[] };

export function getSql(env: DbEnv): NeonQueryFunction<false, false> {
  return neon(env.DATABASE_URL);
}

export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 30_000;

/**
 * Runs the queries in one READ ONLY, REPEATABLE READ transaction (all of them
 * see the same snapshot) with `SET LOCAL statement_timeout`, and returns each
 * query's rows in order.
 */
export async function runReadOnly(
  env: DbEnv,
  queries: ReadQuery[],
  timeoutMs = 5000,
): Promise<Record<string, unknown>[][]> {
  // SET cannot take a $1 parameter, so the number is put into the SQL text.
  // That is only safe because it is checked to be a plain integer in range first.
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
  }
  const sql = getSql(env);
  const results = await sql.transaction(
    [
      sql.query(`SET LOCAL statement_timeout = ${timeoutMs}`),
      ...queries.map((query) => sql.query(query.text, query.params)),
    ],
    { readOnly: true, isolationLevel: "RepeatableRead" },
  );
  // Drop the SET result; keep one rows array per caller query.
  return results.slice(1) as Record<string, unknown>[][];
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
  const code =
    error instanceof NeonDbError && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
      ? error.code
      : undefined;
  return new SafeDbError(code);
}

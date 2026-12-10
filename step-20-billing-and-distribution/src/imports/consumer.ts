// Step 12: the queue consumers. index.ts's queue() handler calls these.
//
//   learn-mcp-step-20-order-imports      -> handleImportBatch
//   learn-mcp-step-20-order-imports-dlq  -> handleDeadLetterBatch
//
// For every message of the main queue:
//   1. Read the body; a message that is not one we built is acknowledged
//      (dropped) with an error log, because retrying it can never help.
//   2. Re-check AUTHORITY NOW: the envelope's user must still be a member of
//      the envelope's company with the admin role (resolveTenant reads D1 on
//      every call). The role captured when the import started is never
//      trusted: the person may have been removed or demoted since.
//   3. Route to the company's own database (shared pool or dedicated) with the
//      step 7 tenant router, in ONE transaction with app.tenant_id set, and
//      process the rows idempotently (store.ts processBatch).
//   4. If authority is gone, the rows are recorded as REFUSED and the import is
//      stopped; nothing is written to orders.
//   5. A TRANSIENT failure (database unreachable, connection dropped,
//      serialization failure, timeout) RETRIES the message with a growing delay;
//      after max_retries Cloudflare moves it to the dead-letter queue. A
//      PERMANENT failure (a bug, a missing database) is not retried: its rows are
//      recorded as failed so the import still finishes.
//
// The dead-letter consumer records every not-yet-recorded row of the message
// as FAILED with a clear reason, so an import never stays "processing" forever.
// It writes no orders, so it needs no user authority; it runs as the server's
// own service identity for that company's bookkeeping, and logs say so.
//
// Dependencies are passed in, so the tests run these handlers with fakes.
import type { TenantDb } from "../db";
import type { TenantContext, TenantEnvelope, Tier } from "../tenant";
import { readImportMessage, type ImportMessage } from "./messages";
import { PLAN_CANCELLED_REASON } from "../billing/plans";
import { processBatch, type BatchMode, type BatchOutcome } from "./store";

/** Which database a company uses (from the D1 `tenant` table). */
export type CompanyRoute = { orgId: string; tier: Tier; databaseBinding: string | null };

export type ConsumerDeps = {
  /** The user's CURRENT membership and role in the company (null = not a member). Throws if D1 is down. */
  authorize(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** Step 20: true when the plan was cancelled after this work was queued. The real deps always set it. */
  planCancelled?(envelope: TenantEnvelope): Promise<boolean>;
  /** The company's database route, for bookkeeping writes that need no user authority. */
  companyRoute(orgId: string): Promise<CompanyRoute>;
  /** The tenant router: one company's database, app.tenant_id set in every transaction. */
  dbFor(route: CompanyRoute): TenantDb;
  /** Today's date (YYYY-MM-DD, UTC); injected so tests are stable. */
  today(): string;
  /**
   * "off" in production. For the live tests only (one temporary deploy each):
   * "transient-db" fails EVERY delivery (-> retries -> dead-letter queue);
   * "transient-db-first" fails only the FIRST delivery of batches after the
   * first one (-> batch 0 imports at once, the rest succeed on retry 30 s later).
   */
  faultInjection: string;
};

/** Who may import orders: company admins (re-checked for every message). */
export const IMPORT_ROLE = "admin" as const;

export const NOT_A_MEMBER_REASON =
  "Stopped: the person who started this import is no longer a member of this company, so this row was not imported.";
export const NOT_AN_ADMIN_REASON =
  "Stopped: the person who started this import is no longer an admin of this company, so this row was not imported.";
export const DEAD_LETTER_REASON =
  "Not imported: this row's batch failed 4 times because the database was unavailable. Import this row again.";
export const PERMANENT_ERROR_REASON =
  "Not imported: the server hit an unexpected error with this row's batch. Import this row again; if it keeps failing, contact support.";

/** A simulated database outage (IMPORT_FAULT_INJECTION = "transient-db" only). */
export class SimulatedTransientError extends Error {
  constructor() {
    super("simulated transient database error (IMPORT_FAULT_INJECTION)");
    this.name = "SimulatedTransientError";
  }
}

// Postgres error classes worth retrying: connection exceptions (08), lack of
// resources (53), admin/crash shutdown (57P01-57P03), serialization failure and
// deadlock (40001, 40P01), statement timeout (57014).
const TRANSIENT_CODES = /^(08...|53...|57P0[1-3]|40001|40P01|57014)$/;

/**
 * True when trying the same message again later may succeed. An error with a
 * Postgres code is transient only for the classes above (a constraint or
 * syntax error will fail the same way every time). An error with NO code is a
 * network or platform failure (socket closed, D1 or Hyperdrive unavailable),
 * which is transient, unless it is one of our own known-permanent errors.
 */
export function isTransient(error: unknown): boolean {
  if (error instanceof SimulatedTransientError) return true;
  if (error instanceof Error && error.name === "TenantRoutingError") return false;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return TRANSIENT_CODES.test(code);
  return true;
}

/** 30 s, 60 s, 120 s, then 300 s at most (attempts starts at 1). */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(300, 30 * 2 ** Math.max(0, attempts - 1));
}

// Log fields: request id, import id and batch number only. No company id, user
// id or row data ever reaches the logs.
function logFields(m: ImportMessage, attempts: number) {
  return { requestId: m.envelope.requestId, importId: m.importId, batch: m.batch, rows: m.rows.length, attempts };
}

async function run(deps: ConsumerDeps, route: CompanyRoute, m: ImportMessage, mode: BatchMode): Promise<BatchOutcome> {
  return deps
    .dbFor(route)
    .write((query) => processBatch(query, { orgId: m.envelope.orgId, userId: m.envelope.userId, importId: m.importId, rows: m.rows }, mode));
}

function reportOutcome(where: string, m: ImportMessage, attempts: number, outcome: BatchOutcome): void {
  if (outcome.kind === "done") {
    console.log(`${where}: batch processed`, { ...logFields(m, attempts), recorded: outcome.recorded, inserted: outcome.inserted, status: outcome.status });
  } else {
    // The envelope named an import that is not this company's, or not this
    // user's. Never retried: it can only be a forged or corrupted message.
    console.error(`${where}: message refused (${outcome.kind})`, logFields(m, attempts));
  }
}

/** One message of the main queue. Always ends in exactly one ack() or retry(). */
export async function handleImportMessage(message: Message<unknown>, deps: ConsumerDeps): Promise<void> {
  const m = readImportMessage(message.body);
  if (!m) {
    console.error("order import: malformed message dropped", { id: message.id, attempts: message.attempts });
    message.ack();
    return;
  }
  try {
    if (deps.faultInjection === "transient-db") throw new SimulatedTransientError();
    if (deps.faultInjection === "transient-db-first" && message.attempts === 1 && m.batch > 0) throw new SimulatedTransientError();
    const ctx = await deps.authorize(m.envelope);
    let outcome: BatchOutcome;
    const cancelled = (await deps.planCancelled?.(m.envelope)) === true;
    if (ctx !== null && ctx.role === IMPORT_ROLE && !cancelled) {
      outcome = await run(deps, { orgId: ctx.orgId, tier: ctx.tier, databaseBinding: ctx.databaseBinding }, m, { kind: "import", today: deps.today() });
    } else {
      const reason = ctx === null ? NOT_A_MEMBER_REASON : ctx.role !== IMPORT_ROLE ? NOT_AN_ADMIN_REASON : PLAN_CANCELLED_REASON;
      console.warn("order import: authority or plan gone, rows refused (service identity records it)", logFields(m, message.attempts));
      outcome = await run(deps, await deps.companyRoute(m.envelope.orgId), m, { kind: "refuse", reason });
    }
    reportOutcome("order import", m, message.attempts, outcome);
    message.ack();
  } catch (error) {
    const errorName = error instanceof Error ? error.name : typeof error;
    if (isTransient(error)) {
      const delaySeconds = retryDelaySeconds(message.attempts);
      console.warn("order import: transient failure, will retry", { ...logFields(m, message.attempts), errorName, delaySeconds });
      message.retry({ delaySeconds });
      return;
    }
    // Permanent: retrying cannot help. Record the rows as failed so the import
    // still reaches a final status; if even that fails, retry (and the
    // dead-letter queue takes over after max_retries).
    console.error("order import: permanent failure", { ...logFields(m, message.attempts), errorName });
    try {
      const outcome = await run(deps, await deps.companyRoute(m.envelope.orgId), m, { kind: "fail", reason: PERMANENT_ERROR_REASON });
      reportOutcome("order import (failed rows recorded)", m, message.attempts, outcome);
      message.ack();
    } catch {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** One message of the dead-letter queue. */
export async function handleDeadLetterMessage(message: Message<unknown>, deps: ConsumerDeps): Promise<void> {
  const m = readImportMessage(message.body);
  if (!m) {
    console.error("order import DLQ: malformed message dropped", { id: message.id, attempts: message.attempts });
    message.ack();
    return;
  }
  try {
    console.warn("order import DLQ: recording rows as failed (service identity)", logFields(m, message.attempts));
    const outcome = await run(deps, await deps.companyRoute(m.envelope.orgId), m, { kind: "fail", reason: DEAD_LETTER_REASON });
    reportOutcome("order import DLQ", m, message.attempts, outcome);
    message.ack();
  } catch (error) {
    // The DLQ consumer has no dead-letter queue of its own: after its
    // max_retries the message is gone, so this log line is the last record.
    console.error("order import DLQ: could not record failed rows, will retry", {
      ...logFields(m, message.attempts),
      errorName: error instanceof Error ? error.name : typeof error,
    });
    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

// Messages of one batch are handled ONE AT A TIME: batches of the same import
// lock the same import row, and one connection at a time keeps Neon's load
// predictable. Each message is acked or retried on its own, so one bad message
// never makes Cloudflare redeliver the good ones.
export async function handleImportBatch(batch: MessageBatch<unknown>, deps: ConsumerDeps): Promise<void> {
  for (const message of batch.messages) await handleImportMessage(message, deps);
}

export async function handleDeadLetterBatch(batch: MessageBatch<unknown>, deps: ConsumerDeps): Promise<void> {
  for (const message of batch.messages) await handleDeadLetterMessage(message, deps);
}

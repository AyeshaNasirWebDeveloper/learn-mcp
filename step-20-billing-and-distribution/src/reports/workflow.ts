// Step 13: the year-end sales report as a Cloudflare Workflow.
// Step 14: the same Workflow is the engine behind the generate_sales_report
// MCP TASK (src/reports/tasks.ts): one task id = one instance id. It now reads
// a PERIOD of whole months, and a period longer than 12 months first waits for
// the requester's confirmation (the task's input_required status):
//   ask-range-confirmation           count the orders, status -> awaiting_confirmation
//   wait-for-range-confirmation-R    step.waitForEvent, in rounds of 5 minutes
//   check-requester-R                after a round with no answer: is the
//                                    requester still a member? (D1, fresh)
//   apply-range-confirmation         the answer: responder must BE the requester
//                                    and still a member; confirm -> running,
//                                    decline -> cancelled
// Cancellation (tasks/cancel, cancel_sales_report) marks the row cancelled and
// terminates the instance; every write below is guarded by status, and the
// page loop stops as soon as the row is no longer running, so a cancelled
// report is never processed further even if the instance kept running.
//
// A Workflow is a job written as NAMED steps. The engine saves each finished
// step's result; if the Worker crashes, is redeployed or a step fails, the
// instance resumes and finished steps are NOT run again (their saved result is
// returned instead). So:
//   - all state lives in step results (the `partials` array below is rebuilt
//     from saved page results on every replay, never kept in memory);
//   - step names are fixed or derived from the loop counter (deterministic);
//   - every step that writes is idempotent (guarded UPDATEs in store.ts), so a
//     retry after a write that already committed changes nothing.
//
// The stages (step names as they appear in the dashboard and in tests):
//   init-report              re-check the requester, upsert the report row
//   read-orders-page-1..N    one page of the year's orders each, reduced to a partial
//   compute-summaries        merge the partials: by month, product and customer
//   save-report              write the summaries to the reports row
//   mark-awaiting-approval   status -> awaiting_approval
//   wait-for-manager-approval  step.waitForEvent (no CPU while it waits; 24 h timeout)
//   revalidate-authority     FRESH read of D1: approver still admin of THIS
//                            company, requester still a member
//   publish-report           re-checks once more right before the write, then
//                            publishes (WHERE status = 'awaiting_approval')
//   mark-refused / mark-expired / mark-failed   the other endings
//
// The params carry only ids (the tenant envelope, the report id, the year).
// Who may do what is always decided here, from D1, at the moment it matters.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { TenantDb } from "../db";
import { resolveTenant, type TenantContext, type TenantEnvelope, type Tier } from "../tenant";
import { PLAN_CANCELLED_REASON } from "../billing/plans";
import { planCancelledSinceQueued } from "../billing/runtime-check";
import { dbForCompany } from "../tenant-router";
import { MAX_PAGES, START_CURSOR, summarize, type Cursor, type PagePartial } from "./aggregate";
import {
  APPROVAL_EVENT_TYPE,
  APPROVAL_TIMEOUT,
  ApprovalPayloadSchema,
  CONFIRM_ABOVE_MONTHS,
  CONFIRMATION_EVENT_TYPE,
  CONFIRMATION_ROUND,
  CONFIRMATION_ROUNDS,
  ConfirmationPayloadSchema,
  SalesReportParamsSchema,
  monthsBetween,
  runIdFor,
  yearOfPeriod,
  type ApprovalPayload,
  type ConfirmationPayload,
} from "./schemas";
import {
  countOrders,
  currentStatus,
  markAwaitingConfirmation,
  markCancelled,
  resumeAfterConfirmation,
  initReport,
  markAwaitingApproval,
  markExpired,
  markFailed,
  markRefused,
  publishReport,
  readOrdersPage,
  saveSummaries,
  type ReportStatus,
  type RunRef,
} from "./store";

// ---------- what the Workflow needs from the outside (fakes in tests) ----------

export type CompanyRoute = { orgId: string; tier: Tier; databaseBinding: string | null };

export type ReportDeps = {
  /** The user's CURRENT membership and role in the company (null = not a member). Reads D1 every call. */
  authorize(envelope: TenantEnvelope): Promise<TenantContext | null>;
  /** Step 20: true when the plan was cancelled after this report was queued. The real deps always set it. */
  planCancelled?(envelope: TenantEnvelope): Promise<boolean>;
  /** Which database the company uses (D1 `tenant` table). */
  companyRoute(orgId: string): Promise<CompanyRoute>;
  /** The tenant router: one company's database, app.tenant_id set in every transaction. */
  dbFor(route: CompanyRoute): TenantDb;
};

/** The part of WorkflowStep this runner uses, so tests can drive it with a fake. */
export type ReportStep = {
  do<T>(name: string, config: WorkflowStepConfig, fn: () => Promise<T>): Promise<T>;
  waitForEvent<T>(name: string, options: { type: string; timeout: string }): Promise<{ payload: T }>;
};

// ---------- retry policy ----------

// Database steps: Neon or Hyperdrive can be briefly unreachable, so retry with
// a growing delay (10 s, 20 s, 40 s, 80 s, 160 s). Each attempt has its own
// timeout. An authorization failure is thrown as NonRetryableError instead,
// because waiting cannot fix it.
export const DB_STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};
// Pure computation: a retry only helps if the isolate itself died.
export const COMPUTE_STEP: WorkflowStepConfig = { retries: { limit: 2, delay: "5 seconds", backoff: "constant" }, timeout: "1 minute" };

// ---------- fixed reasons (shown to users; never contain data) ----------

export const REQUESTER_REMOVED_REASON =
  "Refused: the person who started this report is no longer a member of this company, so it was not published.";
export const APPROVER_NOT_MEMBER_REASON =
  "Refused: the person who approved this report is not a member of this company, so it was not published.";
export const APPROVER_NOT_ADMIN_REASON =
  "Refused: the person who approved this report is no longer an admin of this company, so it was not published. An admin can start a new report.";
export const BAD_APPROVAL_REASON = "Refused: the approval event was not valid, so the report was not published.";
export const EXPIRED_REASON = `Expired: no admin approved this report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report to try again.`;
export const FAILED_REASON = "Failed: the report could not be built because a step kept failing. Start a new report; if it fails again, contact support.";
export const TOO_MANY_PAGES_REASON = "Failed: this period has more orders than one report can read.";
// Step 14: the endings of the range confirmation.
export const CONFIRMATION_DECLINED_REASON =
  "Cancelled: the person who started this report declined to build a report for more than 12 months. Nothing was built.";
export const REQUESTER_REMOVED_WHILE_WAITING_REASON =
  "Cancelled: the person who started this report is no longer a member of this company, so it did not continue after waiting for their confirmation.";
export const NOT_REQUESTER_REASON =
  "Cancelled: the confirmation did not come from the person who started this report while they are a member of this company, so it did not continue.";
export const BAD_CONFIRMATION_REASON = "Cancelled: the confirmation answer was not valid, so the report did not continue.";
export const NO_ANSWER_REASON =
  "Cancelled: the range was not confirmed within 2 hours, so the report was not built. Start it again to retry.";
const MISMATCH_MESSAGE = "The report run does not match its report record.";

export type ReportOutput = { run_id: string; status: ReportStatus; reason?: string; orders?: number };

/** The approver must be an admin of the SAME company, and the requester still a member. Pure. */
export function decideAuthority(
  approver: TenantContext | null,
  requester: TenantContext | null,
): { ok: true } | { ok: false; reason: string } {
  if (approver === null) return { ok: false, reason: APPROVER_NOT_MEMBER_REASON };
  if (approver.role !== "admin") return { ok: false, reason: APPROVER_NOT_ADMIN_REASON };
  if (requester === null) return { ok: false, reason: REQUESTER_REMOVED_REASON };
  return { ok: true };
}

/**
 * Step 14: is this answer allowed to resume the report? Pure. The responder
 * must be the requester (same company: the envelope's), and the FRESH D1 read
 * of that person must show they are still a member.
 */
export function decideConfirmation(
  answer: ConfirmationPayload | null,
  requesterId: string,
  responder: TenantContext | null,
): { ok: true } | { ok: false; reason: string } {
  if (answer === null) return { ok: false, reason: BAD_CONFIRMATION_REASON };
  if (answer.responderId !== requesterId) return { ok: false, reason: NOT_REQUESTER_REASON };
  if (responder === null) return { ok: false, reason: REQUESTER_REMOVED_WHILE_WAITING_REASON };
  if (answer.decision !== "confirm") return { ok: false, reason: CONFIRMATION_DECLINED_REASON };
  return { ok: true };
}

/**
 * The whole job. `rawParams` is untrusted until parsed; `instanceId` comes from
 * the engine and must match the report row the tool created.
 */
export async function runSalesReport(rawParams: unknown, instanceId: string, step: ReportStep, deps: ReportDeps): Promise<ReportOutput> {
  const parsed = SalesReportParamsSchema.safeParse(rawParams);
  if (!parsed.success || runIdFor(parsed.data.reportId) !== instanceId) {
    // Nothing can be written: without valid ids we do not know whose report it is.
    throw new NonRetryableError("The report run was started with invalid parameters.");
  }
  const { envelope, reportId, period, preconfirmed } = parsed.data;
  const year = yearOfPeriod(period);
  const needsConfirmation = !preconfirmed && monthsBetween(period.start, period.end) > CONFIRM_ABOVE_MONTHS;
  const run: RunRef = { orgId: envelope.orgId, instanceId };
  const done = (status: ReportStatus, reason?: string, orders?: number): ReportOutput => ({ run_id: instanceId, status, reason, orders });

  // The company's database. The route is read again inside every step (cheap,
  // and a step must not depend on a connection made outside it).
  const withDb = async <T>(fn: (db: TenantDb) => Promise<T>): Promise<T> => fn(deps.dbFor(await deps.companyRoute(envelope.orgId)));

  /**
   * Step 14: waits for the range confirmation. Returns null when the requester
   * confirmed (the report is running again), otherwise the job's ending.
   * Every round without an answer re-reads D1: a requester removed while the
   * task waits is cancelled within one round, never resumed later.
   */
  const waitForConfirmation = async (): Promise<ReportOutput | null> => {
    for (let round = 1; round <= CONFIRMATION_ROUNDS; round++) {
      let event: { payload: unknown };
      try {
        event = await step.waitForEvent<ConfirmationPayload>(`wait-for-range-confirmation-${round}`, {
          type: CONFIRMATION_EVENT_TYPE,
          timeout: CONFIRMATION_ROUND,
        });
      } catch {
        // No answer in this round (the only error waitForEvent throws here).
        const check = await step.do(`check-requester-${round}`, DB_STEP, async () => {
          const requester = await deps.authorize(envelope);
          return withDb((db) =>
            db.write(async (q) => {
              const current = await currentStatus(q, run);
              // Cancelled by tasks/cancel meanwhile: nothing more to do.
              if (current !== "awaiting_confirmation") return { status: current, reason: undefined };
              const reason = requester === null ? REQUESTER_REMOVED_WHILE_WAITING_REASON : round === CONFIRMATION_ROUNDS ? NO_ANSWER_REASON : null;
              if (reason === null) return { status: current, reason: undefined };
              return { status: await markCancelled(q, run, reason, null), reason };
            }),
          );
        });
        if (check.status !== "awaiting_confirmation") return done(check.status ?? "cancelled", check.reason);
        continue;
      }
      // The answer. tasks/update already checked the caller; the Workflow
      // checks again here, from D1, at the moment it acts on it.
      const parsedAnswer = ConfirmationPayloadSchema.safeParse(event.payload);
      const applied = await step.do("apply-range-confirmation", DB_STEP, async () => {
        const answer = parsedAnswer.success ? parsedAnswer.data : null;
        const responder = answer
          ? await deps.authorize({ orgId: envelope.orgId, userId: answer.responderId, requestId: answer.requestId })
          : null;
        const verdict = decideConfirmation(answer, envelope.userId, responder);
        return withDb((db) =>
          db.write(async (q) =>
            verdict.ok
              ? { status: await resumeAfterConfirmation(q, run), reason: undefined }
              : { status: await markCancelled(q, run, verdict.reason, answer?.decision === "decline" && answer.responderId === envelope.userId ? envelope.userId : null), reason: verdict.reason },
          ),
        );
      });
      return applied.status === "running" ? null : done(applied.status ?? "cancelled", applied.reason);
    }
    return done("cancelled", NO_ANSWER_REASON);
  };

  try {
    // 1. The requester must still be a member when the job really starts.
    const init = await step.do("init-report", DB_STEP, async () => {
      const requester = await deps.authorize(envelope);
      const cancelled = (await deps.planCancelled?.(envelope)) === true;
      return withDb(async (db) => {
        const outcome = await db.write((q) => initReport(q, { ...run, reportId, requestedBy: envelope.userId, year, period }));
        if (outcome.kind === "mismatch") {
          // The params name a row that is not theirs (or another company's).
          throw new NonRetryableError(MISMATCH_MESSAGE);
        }
        if (requester === null && outcome.status === "running") {
          return { status: (await db.write((q) => markRefused(q, run, REQUESTER_REMOVED_REASON))) ?? "refused" };
        }
        if (cancelled && outcome.status === "running") {
          return { status: (await db.write((q) => markRefused(q, run, PLAN_CANCELLED_REASON))) ?? "refused" };
        }
        return { status: outcome.status };
      });
    });
    // A replay of a run that already ended (or one refused just now) stops here.
    if (init.status !== "running" && init.status !== "awaiting_approval" && init.status !== "awaiting_confirmation") return done(init.status);
    let status: ReportStatus = init.status;

    // Step 14: a period longer than 12 months waits for the requester's answer
    // (the MCP task shows input_required with a confirmation form meanwhile).
    if (status === "running" && needsConfirmation) {
      const asked = await step.do("ask-range-confirmation", DB_STEP, () =>
        withDb((db) =>
          db.write(async (q) => {
            const orders = await countOrders(q, envelope.orgId, period);
            return { status: await markAwaitingConfirmation(q, run, orders) };
          }),
        ),
      );
      status = asked.status ?? "cancelled";
    }
    if (status === "awaiting_confirmation") {
      const answered = await waitForConfirmation();
      if (answered !== null) return answered;
      status = "running";
    } else if (status !== "running" && status !== "awaiting_approval") {
      return done(status);
    }

    if (status === "running") {
      // 2. Read the year in pages. `partials` is rebuilt from saved step
      //    results on every replay; nothing else is kept between steps.
      const partials: PagePartial[] = [];
      let cursor: Cursor | null = START_CURSOR;
      let ordersBefore = 0;
      for (let page = 1; cursor !== null; page++) {
        if (page > MAX_PAGES) throw new NonRetryableError(TOO_MANY_PAGES_REASON);
        const from: Cursor = cursor;
        const before = ordersBefore;
        const result = await step.do(`read-orders-page-${page}`, DB_STEP, () =>
          withDb((db) => db.write((q) => readOrdersPage(q, { ...run, period, cursor: from, page, ordersBefore: before }))),
        );
        // Cancelled (or otherwise moved on) while reading: stop, write nothing.
        if (result.status !== "running") return done(result.status ?? "cancelled");
        partials.push(result.partial);
        ordersBefore += result.orders;
        cursor = result.next;
      }

      // 3. Merge the pages into the summaries (deterministic).
      const summary = await step.do("compute-summaries", COMPUTE_STEP, async () => summarize(partials, period));

      // 4. Save them, then 5. mark the report as waiting for a manager.
      await step.do("save-report", DB_STEP, () => withDb((db) => db.write((q) => saveSummaries(q, run, summary))));
      const waiting = await step.do("mark-awaiting-approval", DB_STEP, () =>
        withDb((db) => db.write((q) => markAwaitingApproval(q, run))),
      );
      if (waiting !== "awaiting_approval") return done(waiting ?? "failed", undefined, summary.totals.orders);
    }

    // 6. Wait for approve_report. The instance sleeps (no CPU, does not count
    //    toward concurrency) until the event arrives or the timeout passes.
    let event: { payload: unknown };
    try {
      event = await step.waitForEvent<ApprovalPayload>("wait-for-manager-approval", { type: APPROVAL_EVENT_TYPE, timeout: APPROVAL_TIMEOUT });
    } catch {
      // The only error waitForEvent throws here is its timeout.
      const status = await step.do("mark-expired", DB_STEP, () => withDb((db) => db.write((q) => markExpired(q, run, EXPIRED_REASON))));
      return done(status ?? "expired", EXPIRED_REASON);
    }
    const approval = ApprovalPayloadSchema.safeParse(event.payload);
    if (!approval.success) {
      const status = await step.do("mark-refused", DB_STEP, () => withDb((db) => db.write((q) => markRefused(q, run, BAD_APPROVAL_REASON))));
      return done(status ?? "refused", BAD_APPROVAL_REASON);
    }
    const { approverId, requestId, approvedAt } = approval.data;
    const approverEnvelope: TenantEnvelope = { orgId: envelope.orgId, userId: approverId, requestId };

    // 7. Authority at run time: a FRESH read of D1, never the role the tool saw.
    //    This step reads only D1 (the member table), never the report data.
    const decision = await step.do("revalidate-authority", DB_STEP, async () =>
      decideAuthority(await deps.authorize(approverEnvelope), await deps.authorize(envelope)),
    );
    if (!decision.ok) {
      const status = await step.do("mark-refused", DB_STEP, () =>
        withDb((db) => db.write((q) => markRefused(q, run, decision.reason, approverId))),
      );
      return done(status ?? "refused", decision.reason);
    }

    // 8. Publish. Checked ONCE MORE inside this step, right before the write,
    //    so a demotion between step 7 and now (or during a retry of this step)
    //    still stops it. The UPDATE only moves an awaiting report, so a
    //    repeated publish step changes nothing.
    const published = await step.do("publish-report", DB_STEP, async () => {
      const authority = decideAuthority(await deps.authorize(approverEnvelope), await deps.authorize(envelope));
      // Step 20: the plan is re-checked here too, right before the write.
      const verdict =
        authority.ok && (await deps.planCancelled?.(envelope)) === true ? ({ ok: false, reason: PLAN_CANCELLED_REASON } as const) : authority;
      return withDb((db) =>
        db.write(async (q) =>
          verdict.ok
            ? { status: await publishReport(q, run, approverId, approvedAt), reason: undefined }
            : { status: await markRefused(q, run, verdict.reason, approverId), reason: verdict.reason },
        ),
      );
    });
    return done(published.status ?? "failed", published.reason);
  } catch (error) {
    // A step ran out of retries (or was non-retryable): record a final status
    // so the report never stays "running" forever, then let the instance fail.
    // A run whose params do not match its row must not touch that row at all.
    if (error instanceof Error && error.message === MISMATCH_MESSAGE) throw error;
    const reason = error instanceof Error && error.message === TOO_MANY_PAGES_REASON ? TOO_MANY_PAGES_REASON : FAILED_REASON;
    await step.do("mark-failed", DB_STEP, () => withDb((db) => db.write((q) => markFailed(q, run, reason)))).catch(() => {
      console.error("sales report: could not record the failure", { requestId: envelope.requestId, run: instanceId });
    });
    console.error("sales report failed", {
      requestId: envelope.requestId,
      run: instanceId,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    throw error;
  }
}

// ---------- the real dependencies ----------

export function reportDeps(env: Env): ReportDeps {
  return {
    authorize: (envelope) => resolveTenant(env.AUTH_DB, envelope, envelope.requestId),
    planCancelled: planCancelledSinceQueued,
    companyRoute: async (orgId) => {
      const row = await env.AUTH_DB.prepare(`SELECT "tier" AS tier, "db_binding" AS db_binding FROM "tenant" WHERE "org_id" = ? LIMIT 1`)
        .bind(orgId)
        .first<{ tier: string | null; db_binding: string | null }>();
      const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
      return { orgId, tier, databaseBinding: tier === "dedicated" ? (row?.db_binding ?? null) : null };
    },
    dbFor: (route) => dbForCompany(route),
  };
}

/** Adapts the engine's WorkflowStep to the small interface the runner uses. */
function adaptStep(step: WorkflowStep): ReportStep {
  return {
    // The engine requires step results to be serializable (Rpc.Serializable);
    // every result here is plain JSON (store.ts and aggregate.ts), which the
    // generic ReportStep cannot express, hence the cast.
    do: <T>(name: string, config: WorkflowStepConfig, fn: () => Promise<T>) =>
      step.do(name, config, fn as () => Promise<never>) as Promise<T>,
    waitForEvent: <T>(name: string, options: { type: string; timeout: string }) =>
      step.waitForEvent(name, { type: options.type, timeout: options.timeout as `${number} hours` }) as unknown as Promise<{ payload: T }>,
  };
}

/** The class bound as SALES_REPORT_WORKFLOW in wrangler.jsonc (exported from index.ts). */
export class SalesReportWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep): Promise<ReportOutput> {
    return runSalesReport(event.payload, event.instanceId, adaptStep(step), reportDeps(this.env));
  }
}

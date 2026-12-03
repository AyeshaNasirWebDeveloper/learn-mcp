// Step 11: UserState, ONE Durable Object per signed-in user in ONE company.
//
// Where state may live in this server (book lesson 17.4):
//   - The Worker and createMcpHandler keep NOTHING between requests. Any copy
//     of the Worker, anywhere, may answer the next call.
//   - Neon holds business records (orders). KV holds data that may be a
//     minute stale (the settings cache).
//   - A Durable Object holds small state that must be EXACT across calls: this
//     user's draft order and this user's count of write calls in the last minute.
//
// Naming: the object is reached ONLY through userStateFor(ctx)
// (user-state-client.ts), which names it org:<orgId>:user:<userId> with the
// step 7 tenantObjectName helper, from the VERIFIED token and membership.
// No tool argument ever chooses the name, so one user can never reach another
// user's object, and the same user in two companies has two objects.
//
// Why the counts are exact (strong consistency): every request for one name
// reaches the same single object, and the object runs one piece of JavaScript
// at a time. Each method below reads and writes storage with the SYNCHRONOUS
// key-value API (ctx.storage.kv) and has no `await` in it, so no other call can
// run between its read and its write. Two parallel calls therefore can never
// both see "19 calls so far" and both pass.
//
// The object is not an MCP session (the old McpAgent pattern made one object
// per MCP session). It is application state behind the user's identity: the
// MCP handler stays stateless, and any request from this user, on any
// connection, from Claude or ChatGPT, reaches the same draft.
import { DurableObject } from "cloudflare:workers";
import { newOrderId } from "./order-id";

// ---------- limits ----------
// The numbers live in a plain module (no Workers imports) so schemas and
// Node-run tests can use them too.
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, MAX_LINE_QUANTITY, SUBMIT_LOCK_MS, WRITE_LIMIT, WRITE_WINDOW_MS } from "./user-state-limits";
export { DRAFT_TTL_MS, MAX_DRAFT_LINES, MAX_LINE_QUANTITY, SUBMIT_LOCK_MS, WRITE_LIMIT, WRITE_WINDOW_MS };

// ---------- stored shapes ----------

export type DraftLine = { product_id: number; product_name: string; quantity: number };

/** A submit that was started: the order id is reserved so a retry can never create a second order. */
export type PendingSubmit = {
  order_id: string;
  order_date: string;
  /** Set while a submit_draft call is running; null once that call ended without finishing. */
  token: string | null;
  locked_until: number;
};

export type Draft = {
  customer: { customer_id: number; name: string } | null;
  order_date: string | null;
  lines: DraftLine[];
  created_at: number;
  updated_at: number;
  pending: PendingSubmit | null;
};

export type WriteLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retry_after_seconds: number; retry_at: number };

export type DraftChange = {
  customer?: { customer_id: number; name: string };
  order_date?: string;
  lines?: DraftLine[];
};

export type AddResult =
  | { ok: true; draft: Draft }
  | { ok: false; reason: "submitting" | "unfinished_submit" | "too_many_lines" | "quantity_too_large" };

export type ClaimResult =
  | { ok: true; token: string; order_id: string; order_date: string; resumed: boolean; draft: Draft }
  | { ok: false; reason: "empty" | "no_customer" | "submitting" };

const DRAFT = "draft";
const WRITES = "writes";

export class UserState extends DurableObject<Env> {
  // ---------- rate limit ----------

  /**
   * Counts ONE write-tool call, or refuses it. Sliding window: the timestamps
   * of the calls in the last 60 seconds are kept (never more than 20), so the
   * limit is exact at every moment, not per calendar minute.
   * A refused call is not counted.
   */
  hitWriteLimit(): WriteLimitResult {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      // The oldest call in the window leaves it first; then one call is allowed again.
      const retry_at = recent[0]! + WRITE_WINDOW_MS;
      this.ctx.storage.kv.put(WRITES, recent);
      return { allowed: false, retry_after_seconds: Math.max(1, Math.ceil((retry_at - now) / 1000)), retry_at };
    }
    recent.push(now);
    this.ctx.storage.kv.put(WRITES, recent);
    this.scheduleCleanup();
    return { allowed: true, remaining: WRITE_LIMIT - recent.length };
  }

  // ---------- draft order ----------

  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  /**
   * Adds lines (quantities of a product already in the draft are added up),
   * and/or sets the customer and order date. The caller (the tool) has already
   * checked that the customer and products exist in the user's company.
   */
  addToDraft(change: DraftChange): AddResult {
    const now = Date.now();
    const draft = this.getDraft() ?? emptyDraft(now);
    if (draft.pending?.token && draft.pending.locked_until > now) return { ok: false, reason: "submitting" };
    // A submit started earlier and its outcome is unknown (the order may be
    // saved). Changing the draft now could make a retry save a different order
    // under the reserved id, so finishing or clearing comes first.
    if (draft.pending) return { ok: false, reason: "unfinished_submit" };

    const lines = draft.lines.map((line) => ({ ...line }));
    for (const add of change.lines ?? []) {
      const existing = lines.find((line) => line.product_id === add.product_id);
      if (existing) {
        existing.quantity += add.quantity;
        existing.product_name = add.product_name;
        if (existing.quantity > MAX_LINE_QUANTITY) return { ok: false, reason: "quantity_too_large" };
      } else {
        if (add.quantity > MAX_LINE_QUANTITY) return { ok: false, reason: "quantity_too_large" };
        lines.push({ ...add });
      }
    }
    if (lines.length > MAX_DRAFT_LINES) return { ok: false, reason: "too_many_lines" };

    const next: Draft = {
      ...draft,
      customer: change.customer ?? draft.customer,
      order_date: change.order_date ?? draft.order_date,
      lines,
      updated_at: now,
    };
    this.ctx.storage.kv.put(DRAFT, next);
    this.scheduleCleanup();
    return { ok: true, draft: next };
  }

  /** Deletes the draft. Refused only while a submit_draft call is running. */
  clearDraft(): { ok: true; cleared: boolean } | { ok: false; reason: "submitting" } {
    const draft = this.getDraft();
    if (draft?.pending?.token && draft.pending.locked_until > Date.now()) return { ok: false, reason: "submitting" };
    const cleared = this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
    return { ok: true, cleared };
  }

  /**
   * Step 1 of submit_draft. Locks the draft for this one call and reserves the
   * order id. A second submit_draft running at the same time is refused, so two
   * parallel calls can never create two orders. If an earlier submit ended
   * without finishing, its reserved order id is reused ("resumed").
   */
  claimSubmit(): ClaimResult {
    const now = Date.now();
    const draft = this.getDraft();
    if (!draft || draft.lines.length === 0) return { ok: false, reason: "empty" };
    if (!draft.customer) return { ok: false, reason: "no_customer" };
    if (draft.pending?.token && draft.pending.locked_until > now) return { ok: false, reason: "submitting" };

    const resumed = draft.pending !== null;
    const order_date = draft.pending?.order_date ?? draft.order_date ?? new Date(now).toISOString().slice(0, 10);
    const order_id = draft.pending?.order_id ?? newOrderId(order_date);
    const token = crypto.randomUUID();
    const next: Draft = { ...draft, pending: { order_id, order_date, token, locked_until: now + SUBMIT_LOCK_MS } };
    this.ctx.storage.kv.put(DRAFT, next);
    return { ok: true, token, order_id, order_date, resumed, draft: next };
  }

  /** Step 2 (success): the order is saved in Neon, so the draft is deleted. */
  finishSubmit(token: string): boolean {
    const draft = this.getDraft();
    if (draft?.pending?.token !== token) return false;
    this.ctx.storage.kv.delete(DRAFT);
    this.scheduleCleanup();
    return true;
  }

  /**
   * Step 2 (failure). `nothingSaved` is true only when the transaction surely
   * rolled back (a validation problem found before COMMIT): then the reserved
   * id is dropped and the draft can be edited again. For any other error the
   * order might have been committed, so the id stays reserved and the next
   * submit_draft finishes it without creating a second order.
   */
  abandonSubmit(token: string, nothingSaved: boolean): void {
    const draft = this.getDraft();
    if (draft?.pending?.token !== token) return;
    const pending = nothingSaved ? null : { ...draft.pending, token: null, locked_until: 0 };
    this.ctx.storage.kv.put(DRAFT, { ...draft, pending });
  }

  // ---------- clean-up ----------

  /**
   * Runs when the alarm fires. Deletes a draft that has not been touched for
   * 24 hours and the expired write timestamps. When nothing is left, the
   * object's storage is empty, and an object with no requests and no alarm is
   * simply unloaded from memory by Cloudflare: it costs nothing while idle.
   */
  override alarm(): void {
    const now = Date.now();
    const draft = this.getDraft();
    // A draft whose submit_draft call is running right now (live lock) is NOT
    // deleted, even if it is past 24 hours: deleting it would pull the draft
    // out from under a call that is about to save its order. scheduleCleanup()
    // below re-arms the alarm for just after the lock ends.
    const submitRunning = draft?.pending?.token != null && draft.pending.locked_until > now;
    if (draft && !submitRunning && now - draft.updated_at >= DRAFT_TTL_MS) {
      this.ctx.storage.kv.delete(DRAFT);
    }
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length === 0) this.ctx.storage.kv.delete(WRITES);
    else this.ctx.storage.kv.put(WRITES, recent);

    // Something is still alive: wake up again when it can next expire. If the
    // draft was touched after the alarm was set, it is simply kept and the
    // alarm moves to 24 h after that change.
    this.scheduleCleanup();
  }

  /**
   * One object has ONE alarm. It is set to the earliest moment something can
   * expire: the draft (24 h after its last change) or the newest write
   * timestamp (60 s after it). setAlarm is not awaited on purpose: the method
   * stays synchronous (no other call can run in between), and the object's
   * output gate holds the reply until the alarm is safely stored.
   */
  private scheduleCleanup(): void {
    const draft = this.getDraft();
    const writes = this.ctx.storage.kv.get<number[]>(WRITES) ?? [];
    // The draft is due 24 h after its last change, but never before a running
    // submit's lock ends (alarm() would keep the draft until then anyway).
    const draftDue = draft ? Math.max(draft.updated_at + DRAFT_TTL_MS, draft.pending?.token ? draft.pending.locked_until : 0) : Infinity;
    const due = Math.min(
      draftDue,
      writes.length > 0 ? writes[writes.length - 1]! + WRITE_WINDOW_MS : Infinity,
    );
    if (due === Infinity) void this.ctx.storage.deleteAlarm();
    else void this.ctx.storage.setAlarm(due);
  }
}

function emptyDraft(now: number): Draft {
  return { customer: null, order_date: null, lines: [], created_at: now, updated_at: now, pending: null };
}

// Step 11: the UserState Durable Object itself, in the real Workers runtime
// (Miniflare runs the real class from src/user-state.ts with SQLite storage).
//
// What these tests prove:
// - naming: the object name comes from company AND user, so the same user id
//   in two companies gets two different objects that never share state;
// - strong consistency: many SIMULTANEOUS calls to one object never lose an
//   update and never let more than 20 writes through in a minute;
// - the draft rules (merge, limits, one submit at a time, reserved order id);
// - the alarm deletes a draft untouched for 24 hours and leaves storage empty.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { DRAFT_TTL_MS, MAX_DRAFT_LINES, WRITE_LIMIT, WRITE_WINDOW_MS, type Draft, type UserState } from "../../src/user-state";
import { userStateFor } from "../../src/user-state-client";

// Each test uses its own fresh company/user ids, so objects never carry over.
let n = 0;
function scope(user?: string): { orgId: string; userId: string } {
  n += 1;
  return { orgId: `org${n}${crypto.randomUUID().slice(0, 8)}`, userId: user ?? `user${n}${crypto.randomUUID().slice(0, 8)}` };
}

const line = (product_id: number, quantity = 1) => ({ product_id, product_name: `Product ${product_id}`, quantity });
const customer = { customer_id: 7, name: "Karachi Mart" };

describe("naming: one object per company AND user", () => {
  it("the same user id in two companies gets two different objects", () => {
    const userId = "sameUser01";
    const a = env.USER_STATE.idFromName(tenantObjectName({ orgId: "companyA", userId }));
    const b = env.USER_STATE.idFromName(tenantObjectName({ orgId: "companyB", userId }));
    expect(a.equals(b)).toBe(false);
    expect(tenantObjectName({ orgId: "companyA", userId })).toBe("org:companyA:user:sameUser01");
  });

  it("userStateFor reaches exactly the object named org:<orgId>:user:<userId>", () => {
    const s = scope();
    const expected = env.USER_STATE.idFromName(`org:${s.orgId}:user:${s.userId}`);
    expect(userStateFor(s).id.equals(expected)).toBe(true);
  });

  it("a draft in company A is invisible to the same user in company B (and back)", async () => {
    const userId = `shared${crypto.randomUUID().slice(0, 8)}`;
    const inA = userStateFor({ orgId: `A${crypto.randomUUID().slice(0, 8)}`, userId });
    const inB = userStateFor({ orgId: `B${crypto.randomUUID().slice(0, 8)}`, userId });
    expect((await inA.addToDraft({ customer, lines: [line(1, 5)] })).ok).toBe(true);
    expect(await inB.getDraft()).toBeNull();
    expect((await inB.addToDraft({ lines: [line(2, 1)] })).ok).toBe(true);
    const a = (await inA.getDraft())!;
    expect(a.lines.map((l) => l.product_id)).toEqual([1]);
    expect(a.customer).toEqual(customer);
  });

  it("an id that could shift the name (contains ':') is refused", () => {
    expect(() => userStateFor({ orgId: "a:user:b", userId: "c" })).toThrow();
    expect(() => userStateFor({ orgId: "a", userId: "" })).toThrow();
  });
});

describe("rate limit: exactly 20 writes per minute, even with simultaneous calls", () => {
  it(`30 simultaneous calls: exactly ${WRITE_LIMIT} allowed, 10 refused, no count lost`, async () => {
    const stub = userStateFor(scope());
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.hitWriteLimit()));
    const allowed = results.filter((r) => r.allowed);
    const refused = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(10);
    // Every allowed call saw a different count: none read a stale value.
    const remaining = allowed.map((r) => (r.allowed ? r.remaining : -1)).sort((x, y) => x - y);
    expect(remaining).toEqual(Array.from({ length: WRITE_LIMIT }, (_, i) => i));
    for (const r of refused) {
      if (r.allowed) continue;
      expect(r.retry_after_seconds).toBeGreaterThanOrEqual(1);
      expect(r.retry_after_seconds).toBeLessThanOrEqual(60);
    }
  });

  it("a refused call is not counted, and the window slides: old calls free up room", async () => {
    const stub = userStateFor(scope());
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.hitWriteLimit()).allowed).toBe(true);
    expect((await stub.hitWriteLimit()).allowed).toBe(false);
    expect((await stub.hitWriteLimit()).allowed).toBe(false);
    // Move 5 of the 20 calls to just over a minute ago.
    await runInDurableObject(stub, (_instance: UserState, state) => {
      const writes = state.storage.kv.get<number[]>("writes")!;
      expect(writes).toHaveLength(WRITE_LIMIT); // the two refused calls were not stored
      const old = Date.now() - WRITE_WINDOW_MS - 1000;
      state.storage.kv.put("writes", writes.map((t, i) => (i < 5 ? old : t)));
    });
    const after = await Promise.all(Array.from({ length: 7 }, () => stub.hitWriteLimit()));
    expect(after.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("two users never share a counter", async () => {
    const a = userStateFor(scope());
    const b = userStateFor(scope());
    for (let i = 0; i < WRITE_LIMIT; i++) await a.hitWriteLimit();
    expect((await a.hitWriteLimit()).allowed).toBe(false);
    expect((await b.hitWriteLimit()).allowed).toBe(true);
  });
});

describe("draft order", () => {
  it("adds up quantities of the same product and keeps the customer and date", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, order_date: "2026-12-03", lines: [line(1, 2)] });
    const result = await stub.addToDraft({ lines: [line(1, 3), line(2, 1)] });
    expect(result.ok).toBe(true);
    const draft = (await stub.getDraft())!;
    expect(draft.lines).toEqual([line(1, 5), line(2, 1)]);
    expect(draft.customer).toEqual(customer);
    expect(draft.order_date).toBe("2026-12-03");
  });

  it(`20 simultaneous adds of different products: all ${MAX_DRAFT_LINES} lines are kept (no lost update)`, async () => {
    const stub = userStateFor(scope());
    const results = await Promise.all(Array.from({ length: MAX_DRAFT_LINES }, (_, i) => stub.addToDraft({ lines: [line(i + 1, 1)] })));
    expect(results.every((r) => r.ok)).toBe(true);
    const ids = (await stub.getDraft())!.lines.map((l) => l.product_id).sort((x, y) => x - y);
    expect(ids).toEqual(Array.from({ length: MAX_DRAFT_LINES }, (_, i) => i + 1));
  });

  it("50 simultaneous adds of 1 unit of the same product give exactly 50", async () => {
    const stub = userStateFor(scope());
    await Promise.all(Array.from({ length: 50 }, () => stub.addToDraft({ lines: [line(9, 1)] })));
    expect((await stub.getDraft())!.lines).toEqual([line(9, 50)]);
  });

  it("refuses a 21st product and a line over 10,000 units, leaving the draft unchanged", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ lines: Array.from({ length: MAX_DRAFT_LINES }, (_, i) => line(i + 1, 1)) });
    expect(await stub.addToDraft({ lines: [line(99, 1)] })).toEqual({ ok: false, reason: "too_many_lines" });
    expect(await stub.addToDraft({ lines: [line(1, 10_000)] })).toEqual({ ok: false, reason: "quantity_too_large" });
    expect((await stub.getDraft())!.lines).toHaveLength(MAX_DRAFT_LINES);
    expect((await stub.getDraft())!.lines[0]!.quantity).toBe(1);
  });

  it("submit needs products and a customer", async () => {
    const stub = userStateFor(scope());
    expect(await stub.claimSubmit()).toEqual({ ok: false, reason: "empty" });
    await stub.addToDraft({ lines: [line(1)] });
    expect(await stub.claimSubmit()).toEqual({ ok: false, reason: "no_customer" });
  });

  it("two simultaneous claims: exactly one may submit", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const claims = await Promise.all([stub.claimSubmit(), stub.claimSubmit(), stub.claimSubmit()]);
    expect(claims.filter((c) => c.ok)).toHaveLength(1);
    expect(claims.filter((c) => !c.ok && c.reason === "submitting")).toHaveLength(2);
  });

  it("while a submit runs, the draft cannot be changed or cleared", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    expect((await stub.claimSubmit()).ok).toBe(true);
    expect(await stub.addToDraft({ lines: [line(2)] })).toEqual({ ok: false, reason: "submitting" });
    expect(await stub.clearDraft()).toEqual({ ok: false, reason: "submitting" });
  });

  it("finish with the right token deletes the draft; a wrong token changes nothing", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const claim = await stub.claimSubmit();
    if (!claim.ok) throw new Error("claim failed");
    expect(await stub.finishSubmit("not-the-token")).toBe(false);
    expect(await stub.getDraft()).not.toBeNull();
    expect(await stub.finishSubmit(claim.token)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("an unfinished submit keeps its order id: the retry reuses it, and edits wait", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const first = await stub.claimSubmit();
    if (!first.ok) throw new Error("claim failed");
    expect(first.resumed).toBe(false);
    await stub.abandonSubmit(first.token, false); // outcome unknown
    expect(await stub.addToDraft({ lines: [line(2)] })).toEqual({ ok: false, reason: "unfinished_submit" });
    const retry = await stub.claimSubmit();
    if (!retry.ok) throw new Error("retry claim failed");
    expect(retry.resumed).toBe(true);
    expect(retry.order_id).toBe(first.order_id);
    expect(retry.order_date).toBe(first.order_date);
  });

  it("a submit that surely saved nothing frees the draft for edits and a NEW order id", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const first = await stub.claimSubmit();
    if (!first.ok) throw new Error("claim failed");
    await stub.abandonSubmit(first.token, true);
    expect((await stub.addToDraft({ lines: [line(2)] })).ok).toBe(true);
    const again = await stub.claimSubmit();
    if (!again.ok) throw new Error("claim failed");
    expect(again.resumed).toBe(false);
    expect(again.order_id).not.toBe(first.order_id);
  });
});

describe("alarm: drafts untouched for 24 hours are deleted", () => {
  it("adding to a draft sets an alarm no later than 24 hours after the change", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const { alarm, updated } = await runInDurableObject(stub, async (_i: UserState, state) => ({
      alarm: await state.storage.getAlarm(),
      updated: state.storage.kv.get<Draft>("draft")!.updated_at,
    }));
    expect(alarm).toBe(updated + DRAFT_TTL_MS);
  });

  it("the alarm deletes a draft last changed 25 hours ago, and the storage ends empty", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    await stub.addToDraft({ customer, lines: [line(1)] });
    await runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      const longAgo = Date.now() - DRAFT_TTL_MS - 60 * 60 * 1000;
      state.storage.kv.put("draft", { ...draft, updated_at: longAgo, created_at: longAgo });
      state.storage.kv.put("writes", [Date.now() - 2 * WRITE_WINDOW_MS]);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    const left = await runInDurableObject(stub, async (_i: UserState, state) => ({
      keys: [...state.storage.kv.list()].map(([key]) => key),
      alarm: await state.storage.getAlarm(),
    }));
    expect(left).toEqual({ keys: [], alarm: null });
  });

  it("the alarm keeps a draft that was changed recently and waits for it again", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).not.toBeNull();
    const alarm = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("only write timestamps: the alarm comes 60 s after the newest one and then clears them", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    const { alarm, newest } = await runInDurableObject(stub, async (_i: UserState, state) => ({
      alarm: await state.storage.getAlarm(),
      newest: state.storage.kv.get<number[]>("writes")!.at(-1)!,
    }));
    expect(alarm).toBe(newest + WRITE_WINDOW_MS);
    await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.put("writes", [Date.now() - 2 * WRITE_WINDOW_MS]));
    await runDurableObjectAlarm(stub);
    const keys = await runInDurableObject(stub, (_i: UserState, state) => [...state.storage.kv.list()].length);
    expect(keys).toBe(0);
  });
});

describe("alarm: more cases", () => {
  const getAlarm = (stub: DurableObjectStub<UserState>) => runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
  // Moves the draft's "last changed" time into the past (a controlled clock).
  const ageDraft = (stub: DurableObjectStub<UserState>, ms: number) =>
    runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updated_at: draft.updated_at - ms, created_at: draft.created_at - ms });
    });

  it("updating a draft moves its expiry to 24 h after the update", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    await ageDraft(stub, 10 * 60 * 60 * 1000); // last changed 10 h ago
    await stub.addToDraft({ lines: [line(2)] });
    const updated = (await stub.getDraft())!.updated_at;
    expect(Date.now() - updated).toBeLessThan(5_000);
    expect(await getAlarm(stub)).toBe(updated + DRAFT_TTL_MS);
  });

  it("an alarm firing while the draft is only 23 h old keeps it and re-arms for its real expiry", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    await ageDraft(stub, 23 * 60 * 60 * 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const draft = await stub.getDraft();
    expect(draft).not.toBeNull();
    expect(await getAlarm(stub)).toBe(draft!.updated_at + DRAFT_TTL_MS);
  });

  it("clearing the draft cancels the alarm (nothing left to expire)", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    expect(await getAlarm(stub)).not.toBeNull();
    await stub.clearDraft();
    expect(await getAlarm(stub)).toBeNull();
  });

  it("clearing the draft keeps the rate-limit history", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    await stub.addToDraft({ customer, lines: [line(1)] });
    await stub.clearDraft();
    const writes = await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.get<number[]>("writes"));
    expect(writes).toHaveLength(1);
  });

  it("an expired draft is deleted, but recent rate-limit history is kept", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    await stub.addToDraft({ customer, lines: [line(1)] });
    await ageDraft(stub, DRAFT_TTL_MS + 1000);
    await runDurableObjectAlarm(stub);
    expect(await stub.getDraft()).toBeNull();
    const writes = await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.get<number[]>("writes"));
    expect(writes).toHaveLength(1);
  });

  it("after a successful submit the alarm is gone, and a new draft is not touched by an alarm run", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const claim = await stub.claimSubmit();
    if (!claim.ok) throw new Error("claim failed");
    await stub.finishSubmit(claim.token);
    expect(await getAlarm(stub)).toBeNull();
    await stub.addToDraft({ customer, lines: [line(5)] });
    await runDurableObjectAlarm(stub);
    expect((await stub.getDraft())!.lines).toEqual([line(5)]);
  });

  it("one user's alarm never touches another user's draft", async () => {
    const a = userStateFor(scope());
    const b = userStateFor(scope());
    await a.addToDraft({ customer, lines: [line(1)] });
    await b.addToDraft({ customer, lines: [line(2)] });
    await ageDraft(a, DRAFT_TTL_MS + 1000);
    await runDurableObjectAlarm(a);
    expect(await a.getDraft()).toBeNull();
    expect((await b.getDraft())!.lines).toEqual([line(2)]);
  });

  it("an object with no draft and no writes has no alarm", async () => {
    const stub = userStateFor(scope());
    expect(await stub.getDraft()).toBeNull();
    expect(await getAlarm(stub)).toBeNull();
  });
});

describe("restart: state lives in storage, not in memory", () => {
  it("draft, write count and alarm survive the object being evicted from memory", async () => {
    const stub = userStateFor(scope());
    for (let i = 0; i < 3; i++) await stub.hitWriteLimit();
    await stub.addToDraft({ customer, lines: [line(4, 2)] });
    const alarmBefore = await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
    await evictDurableObject(stub);
    expect((await stub.getDraft())!.lines).toEqual([line(4, 2)]);
    const after = await runInDurableObject(stub, async (_i: UserState, state) => ({
      writes: state.storage.kv.get<number[]>("writes")!.length,
      alarm: await state.storage.getAlarm(),
    }));
    expect(after).toEqual({ writes: 3, alarm: alarmBefore });
    // The counter continues from 3; it did not restart at 0.
    const r = await stub.hitWriteLimit();
    expect(r.allowed && r.remaining).toBe(WRITE_LIMIT - 4);
  });
});

describe("rate limit window edges (controlled timestamps)", () => {
  it("a call 59 s old still counts; one exactly 60 s old no longer does", async () => {
    const stub = userStateFor(scope());
    await runInDurableObject(stub, (_i: UserState, state) => {
      const now = Date.now();
      state.storage.kv.put("writes", [now - WRITE_WINDOW_MS, ...Array.from({ length: WRITE_LIMIT - 1 }, () => now - 59_000)]);
    });
    expect((await stub.hitWriteLimit()).allowed).toBe(true); // the 60 s old call has left the window
    const refused = await stub.hitWriteLimit(); // 19 at 59 s + 1 now = 20
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retry_after_seconds).toBeLessThanOrEqual(2);
  });

  it("three simultaneous bursts of 15: never more than 20 allowed inside one window", async () => {
    const stub = userStateFor(scope());
    let allowed = 0;
    for (let round = 0; round < 3; round++) {
      const results = await Promise.all(Array.from({ length: 15 }, () => stub.hitWriteLimit()));
      allowed += results.filter((r) => r.allowed).length;
    }
    expect(allowed).toBe(WRITE_LIMIT);
  });
});

describe("alarm and submit lock: review cases", () => {
  const getAlarm = (stub: DurableObjectStub<UserState>) => runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm());
  const readWrites = (stub: DurableObjectStub<UserState>) => runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.get<number[]>("writes"));

  it("a draft AND recent write timestamps: the alarm is the earlier one (60 s after the newest write)", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    await stub.hitWriteLimit();
    const { alarm, newest } = await runInDurableObject(stub, async (_i: UserState, state) => ({
      alarm: await state.storage.getAlarm(),
      newest: state.storage.kv.get<number[]>("writes")!.at(-1)!,
    }));
    expect(alarm).toBe(newest + WRITE_WINDOW_MS);
  });

  it("clearing the draft while recent writes exist keeps an alarm for those writes; running it later ends with no alarm", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    await stub.addToDraft({ customer, lines: [line(1)] });
    await stub.clearDraft();
    const { alarm, newest } = await runInDurableObject(stub, async (_i: UserState, state) => ({
      alarm: await state.storage.getAlarm(),
      newest: state.storage.kv.get<number[]>("writes")!.at(-1)!,
    }));
    expect(alarm).toBe(newest + WRITE_WINDOW_MS);
    await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.put("writes", [Date.now() - 2 * WRITE_WINDOW_MS]));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await readWrites(stub)).toBeUndefined();
    expect(await getAlarm(stub)).toBeNull();
  });

  it("an alarm that fires while write timestamps are still recent (and no draft) keeps them and re-arms", async () => {
    const stub = userStateFor(scope());
    await stub.hitWriteLimit();
    const stamp = Date.now() - 10_000;
    await runInDurableObject(stub, (_i: UserState, state) => state.storage.kv.put("writes", [stamp]));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await readWrites(stub)).toEqual([stamp]);
    expect(await getAlarm(stub)).toBe(stamp + WRITE_WINDOW_MS);
  });

  it("an expired submit lock (the call died) lets the next submit resume the SAME reserved order id; edits stay refused", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const first = await stub.claimSubmit();
    if (!first.ok) throw new Error("claim failed");
    // While the lock is live another claim is refused.
    expect(await stub.claimSubmit()).toEqual({ ok: false, reason: "submitting" });
    // The lock runs out without finishSubmit or abandonSubmit (as after a crash).
    await runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, pending: { ...draft.pending!, locked_until: Date.now() - 1 } });
    });
    expect(await stub.addToDraft({ lines: [line(2)] })).toEqual({ ok: false, reason: "unfinished_submit" });
    const retry = await stub.claimSubmit();
    if (!retry.ok) throw new Error("retry claim failed");
    expect(retry.resumed).toBe(true);
    expect(retry.order_id).toBe(first.order_id);
    // The old token can no longer finish or abandon anything.
    expect(await stub.finishSubmit(first.token)).toBe(false);
    expect((await stub.getDraft())!.pending!.token).toBe(retry.token);
  });
});

describe("24-hour expiry during a running submit (regression)", () => {
  it("the alarm does NOT delete a draft past 24 h while its submit lock is live; it re-arms for the lock end, then deletes", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const claim = await stub.claimSubmit();
    if (!claim.ok) throw new Error("claim failed");
    // The draft turns 24 h old while the submit is still running.
    await runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updated_at: Date.now() - DRAFT_TTL_MS - 1000 });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const kept = await stub.getDraft();
    expect(kept).not.toBeNull();
    expect(kept!.pending!.order_id).toBe(claim.order_id);
    const lockEnd = kept!.pending!.locked_until;
    expect(await runInDurableObject(stub, (_i: UserState, state) => state.storage.getAlarm())).toBe(lockEnd);
    // The running submit can still finish normally.
    expect(await stub.finishSubmit(claim.token)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("once the lock has ended (the call died), the next alarm deletes the old draft", async () => {
    const stub = userStateFor(scope());
    await stub.addToDraft({ customer, lines: [line(1)] });
    const claim = await stub.claimSubmit();
    if (!claim.ok) throw new Error("claim failed");
    await runInDurableObject(stub, (_i: UserState, state) => {
      const draft = state.storage.kv.get<Draft>("draft")!;
      state.storage.kv.put("draft", { ...draft, updated_at: Date.now() - DRAFT_TTL_MS - 1000, pending: { ...draft.pending!, locked_until: Date.now() - 1 } });
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.getDraft()).toBeNull();
  });
});

describe("clear_draft racing submit (simultaneous)", () => {
  it("clearDraft and claimSubmit at the same moment: either the clear wins (nothing to submit) or the claim wins (clear refused)", async () => {
    for (let i = 0; i < 10; i++) {
      const stub = userStateFor(scope());
      await stub.addToDraft({ customer, lines: [line(1)] });
      const [clear, claim] = await Promise.all([stub.clearDraft(), stub.claimSubmit()]);
      if (clear.ok) {
        // Cleared first: the claim saw no draft.
        expect(claim).toEqual({ ok: false, reason: "empty" });
        expect(await stub.getDraft()).toBeNull();
      } else {
        // Claimed first: the clear was refused and the draft is locked for the submit.
        expect(clear.reason).toBe("submitting");
        expect(claim.ok).toBe(true);
        expect((await stub.getDraft())!.pending).not.toBeNull();
      }
    }
  });
});

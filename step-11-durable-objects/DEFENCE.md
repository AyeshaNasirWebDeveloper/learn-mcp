# Step 11 defence practice: Durable Objects (not a script)

Step 11 is not a milestone step, so no defence video is required. Use this to practise for the Step 15 and later defences. Talk from your own understanding and say "I don't know" where you do not.

Video link: **placeholder, not required for this step. Add one here only if you record a practice video.**

## Five-minute walkthrough plan

| Time | Part | What to show |
| --- | --- | --- |
| 0:00 to 1:00 | It works | Claude, Step 11 connector: add two products to a draft in separate messages, view it, submit it, show the order and the empty draft. |
| 1:00 to 2:30 | One tool end to end | `submit_draft`: `src/draft-tools.ts` (claim, save, clear) -> `claimSubmit` in `src/user-state.ts` (lock and reserved id) -> `saveOrder` in `src/order-tools.ts` (the same code as `create_order`) -> Neon with forced RLS. |
| 2:30 to 3:45 | One isolation decision | Pick one below and say which test proves it. |
| 3:45 to 4:30 | Exact limit | `hitWriteLimit` has no `await`; show the 25-simultaneous-calls test and the mutation that broke it. |
| 4:30 to 5:00 | One change you made | Must be true (see below). |

## Code map

- Object: `src/user-state.ts` (draft, write timestamps, alarm), limits in `src/user-state-limits.ts`.
- Reaching it: `src/user-state-client.ts` (`userStateFor`, `checkWriteLimit`).
- Tools: `src/draft-tools.ts`, `src/draft-schemas.ts`; shared order logic `saveOrder` in `src/order-tools.ts`.
- Config: `durable_objects` and `migrations` in `wrangler.jsonc`; class exported from `src/index.ts`.
- Proof: `tests/durable-objects/user-state.test.ts`, `draft-tools.test.ts`, `draft-db.integration.test.ts` (57 Workers-runtime tests in the first two, 3 real-Neon tests in the third).

## Questions to practise (answer in your own words)

1. **Why a Durable Object and not KV or Neon?** Exact per-user state across calls. KV can be stale and has no atomic increment. Neon is for business records and would add load and locking for short-lived data.
2. **How is the per-user name derived?** `tenantObjectName` from the verified `orgId` and `userId`, in one function; nothing that reaches an object takes a name.
3. **How does cross-tenant isolation work?** The company is in the name, so the same user id in two companies is two objects; a tool argument naming a user or company is refused; Neon rows are protected by forced RLS.
4. **How does the draft persist?** In the object's storage, tied to the user, not to an MCP session or chat.
5. **How does the limit stay exact under concurrency?** One object runs one call at a time and `hitWriteLimit` reads and writes without an `await`.
6. **How does the alarm expire drafts?** Moved to 24 hours after each change; it deletes only a really-expired draft and re-arms otherwise.
7. **What if the order is saved but the reply is lost?** The order id was reserved first; the retry finds that order and clears the draft instead of creating another.
8. **Why does `/mcp` stay stateless?** Any Worker copy can answer; state lives behind the user's identity, not in a session.
9. **A limitation you know about?** Drafts live in Cloudflare, not in a dedicated company's own database.
10. **A bug found late?** The first `alarm()` could delete a draft that was 24 hours old while a submit held its lock. It is fixed so the alarm keeps the draft until the lock ends; two regression tests cover it, and the first fails against the old code. The fix is deployed in Worker version `89b82b97-2016-49ca-b282-402ecbb3e6a0`; the live-client tests ran on the earlier version `2c8f5b7a` and were not repeated, so only the automated tests cover the fix.
11. **What if `clear_draft` and `submit_draft` race?** `clear_draft` is refused while the 60-second lock is live, and the reserved order id is a primary key, so a racing pair never makes a second order. Tested with simultaneous calls. Limitation: if a submit crashes and its lock expires, a clear (or the 24-hour alarm) can remove a draft whose order was already saved, and re-entering the items would then create a new order.

## Isolation decisions you can choose from

1. Company and user in the object name, from the verified token only (test: same user id, two companies).
2. Refusing tenant-looking tool arguments before any handler runs (test: `user_id`, `org_id`, `tenant` rejected with -32602).
3. Forced RLS under the saved order (test: `draft-db.integration.test.ts`).

## "One change you made": it must be yours

Do not claim a change you did not make. Things you can truthfully discuss if you did them:
- You created the Neon branch and entered secrets yourself, so they never entered chat.
- You chose to move Step 11 to a second Cloudflare account when the Hyperdrive limit blocked the enterprise config, instead of deleting an earlier step's resources.
- You ran the rate-limit prompts in both clients; the server log did not match the chats' own counts, and that is recorded as unexplained rather than explained away.

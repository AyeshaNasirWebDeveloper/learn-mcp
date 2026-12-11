// A removed or demoted user loses access on the next call (SECURITY.md, risk R15).
// Membership and role are read from D1 on every request, never from the token. These
// tests change D1 in the middle of a session and check the next call. Local test harness
// only: no staging or production data is touched.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessTokenFor, signUp } from "../../test/oauth";
import { rawRpc, readJsonRpc } from "../../test/helpers";

const LIST = { name: "list_products", arguments: {} };
const MANAGER_ONLY = { name: "update_inventory_playbook", arguments: { low_stock_percent: 100 } };

async function call(token: string, tool: { name: string; arguments: Record<string, unknown> }) {
  const response = await rawRpc("tools/call", tool, tool.name, token);
  return { status: response.status, body: response.status === 200 ? await readJsonRpc(response) : null };
}

describe("membership is checked on every request (R15)", () => {
  it("a Manager who is demoted to Staff loses Manager-only tools on the next call", async () => {
    const user = await signUp("Demoted Manager");
    const token = await accessTokenFor(user);

    // Before the demotion the role check passes. (The test database is not reachable from
    // this harness, so the call may fail later for that reason; it must not fail as Forbidden.)
    const before = await call(token, MANAGER_ONLY);
    expect(before.status).toBe(200);
    expect(JSON.stringify(before.body)).not.toContain("Forbidden (403)");

    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ?`).bind("member", user.userId).run();

    const after = await call(token, MANAGER_ONLY);
    expect(after.status).toBe(200);
    expect(after.body?.result?.isError).toBe(true);
    expect(JSON.stringify(after.body)).toContain("Forbidden (403)");
  });

  it("a user removed from the company is refused on the next call, even with a valid token", async () => {
    const user = await signUp("Removed User");
    const token = await accessTokenFor(user);

    const before = await call(token, LIST);
    expect(before.status).toBe(200);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(user.userId).run();

    const after = await call(token, LIST);
    expect(after.status).toBe(403);
  });
});

// Tenant and user isolation, proven through real MCP requests with real tokens.
//
// Setup (once for this file):
//   Ayesha  : signs up -> her own company "A", role admin
//   Bilal   : signs up -> his own company "B", role admin (another tenant)
//   Chanda  : signs up, is then ADDED to company A as a member, and connects
//             choosing company A (same tenant as Ayesha, different user)
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createNoteOutputSchema, listCompanyMembersOutputSchema, listNotesOutputSchema } from "../src/schemas";
import { clearNotes, rawRpc, readJsonRpc, type JsonRpcResponse, type ToolResult } from "./helpers";
import { BASE, accessTokenFor, decodeJwt, send, signUp, type TestUser } from "./oauth";

type Person = { user: TestUser; token: string; orgId: string };
let ayesha: Person;
let bilal: Person;
let chanda: Person;

async function connect(user: TestUser): Promise<Person> {
  const token = await accessTokenFor(user);
  return { user, token, orgId: String(decodeJwt(token).payload.org_id) };
}

async function call(person: Person, method: string, params: Record<string, unknown>, name?: string): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, name, person.token);
  expect(response.status).toBe(200);
  return readJsonRpc(response);
}

async function tool(person: Person, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const response = await call(person, "tools/call", { name, arguments: args }, name);
  if (!response.result) throw new Error(JSON.stringify(response.error));
  return response.result;
}

const text = (result: ToolResult) => result.content?.[0]?.text ?? "";

beforeAll(async () => {
  ayesha = await connect(await signUp("Ayesha"));
  bilal = await connect(await signUp("Bilal"));

  // Chanda joins Ayesha's company as a member (what an accepted invitation does),
  // then picks that company as her active one before connecting.
  const chandaUser = await signUp("Chanda");
  await env.AUTH_DB.prepare(
    `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
  )
    .bind(crypto.randomUUID(), ayesha.orgId, chandaUser.userId, new Date().toISOString())
    .run();
  const setActive = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: chandaUser.cookie },
    body: JSON.stringify({ organizationId: ayesha.orgId }),
  });
  expect(setActive.status).toBe(200);
  chanda = await connect(chandaUser);
});

beforeEach(clearNotes);

async function ayeshaNote(): Promise<string> {
  const result = await tool(ayesha, "create_note", {
    account: "Karachi Foods",
    title: "Private pricing call",
    body: "Ayesha's confidential note",
    kind: "call",
  });
  return createNoteOutputSchema.parse(result.structuredContent).note.id;
}

describe("setup sanity", () => {
  it("puts Ayesha and Bilal in different companies and Chanda in Ayesha's", () => {
    expect(ayesha.orgId).not.toBe(bilal.orgId);
    expect(chanda.orgId).toBe(ayesha.orgId);
    expect(chanda.user.userId).not.toBe(ayesha.user.userId);
  });

  it("stores notes under org:<orgId>:user:<userId>:note:", async () => {
    await ayeshaNote();
    const { keys } = await env.NOTES.list({ prefix: `org:${ayesha.orgId}:user:${ayesha.user.userId}:note:` });
    expect(keys).toHaveLength(1);
  });
});

for (const [label, other] of [
  ["a user in ANOTHER company", () => bilal],
  ["another user in the SAME company", () => chanda],
] as const) {
  describe(`${label} cannot reach Ayesha's note`, () => {
    it("list_notes shows nothing of hers", async () => {
      await ayeshaNote();
      const result = await tool(other(), "list_notes", {});
      expect(listNotesOutputSchema.parse(result.structuredContent).notes).toEqual([]);
    });

    it("get_note by her exact id says not found and leaks nothing", async () => {
      const id = await ayeshaNote();
      const result = await tool(other(), "get_note", { id });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("No note with id");
      expect(JSON.stringify(result)).not.toContain("confidential");
    });

    it("delete_note by her exact id changes nothing", async () => {
      const id = await ayeshaNote();
      const result = await tool(other(), "delete_note", { id });
      expect(result.isError).toBe(true);
      const mine = await tool(ayesha, "get_note", { id });
      expect(mine.isError).toBeFalsy();
    });

    it("the note://<id> resource is not found and resources/list is empty", async () => {
      const id = await ayeshaNote();
      const read = await call(other(), "resources/read", { uri: `note://${id}` }, `note://${id}`);
      expect(read.error).toBeDefined();
      expect(JSON.stringify(read)).not.toContain("confidential");
      const list = await call(other(), "resources/list", {});
      expect((list.result as unknown as { resources: unknown[] }).resources).toEqual([]);
    });

    it("extra arguments naming her company or user id are ignored", async () => {
      await ayeshaNote();
      const result = await tool(other(), "list_notes", {
        orgId: ayesha.orgId,
        userId: ayesha.user.userId,
        org_id: ayesha.orgId,
      });
      const notes = result.isError ? [] : listNotesOutputSchema.parse(result.structuredContent).notes;
      expect(notes).toEqual([]);
    });
  });
}

describe("roles", () => {
  it("an admin sees exactly the members of her own company", async () => {
    const result = await tool(ayesha, "list_company_members", {});
    expect(result.isError).toBeFalsy();
    const { members } = listCompanyMembersOutputSchema.parse(result.structuredContent);
    expect(members.map((member) => [member.userId, member.role]).sort()).toEqual(
      [
        [ayesha.user.userId, "admin"],
        [chanda.user.userId, "member"],
      ].sort(),
    );
    expect(members.some((member) => member.userId === bilal.user.userId)).toBe(false);
  });

  it("a member gets a 403-style error from the admin-only tool", async () => {
    const result = await tool(chanda, "list_company_members", {});
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Forbidden (403)");
    expect(result.structuredContent).toBeUndefined();
  });

  it("a demotion takes effect on the next call, with the same token", async () => {
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`)
      .bind(bilal.orgId, bilal.user.userId)
      .run();
    try {
      const result = await tool(bilal, "list_company_members", {});
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Forbidden (403)");
    } finally {
      await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'admin' WHERE "organizationId" = ? AND "userId" = ?`)
        .bind(bilal.orgId, bilal.user.userId)
        .run();
    }
  });

  it("a removed member is refused with 403 on the next call, even with a valid token", async () => {
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`)
      .bind(chanda.orgId, chanda.user.userId)
      .run();
    const response = await rawRpc("tools/call", { name: "list_notes", arguments: {} }, "list_notes", chanda.token);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});

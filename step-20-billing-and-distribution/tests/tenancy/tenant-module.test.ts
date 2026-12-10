// Unit tests for the tenant module (src/tenant.ts) and the tenant router
// (src/tenant-router.ts), in the Workers runtime with the simulated D1.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  findTenantArgument,
  findTenantArgumentInRpc,
  readTenantEnvelope,
  resolveTenant,
  tenantEnvelope,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";
import { canRoute, connectionStringFor, TenantRoutingError } from "../../src/tenant-router";

const ctxA: TenantContext = { orgId: "orgA", userId: "userA", role: "admin", tier: "shared", databaseBinding: null, requestId: "req-1" };
const ctxB: TenantContext = { ...ctxA, orgId: "orgB", userId: "userB" };

async function makeCompany(orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`)
    .bind(orgId, `Company ${orgId}`, `slug-${orgId}-${crypto.randomUUID()}`, new Date().toISOString())
    .run();
}
async function makeUser(userId: string): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(userId, userId, `${userId}-${crypto.randomUUID()}@example.test`, new Date().toISOString(), new Date().toISOString())
    .run();
}
async function addMember(orgId: string, userId: string, role: string): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

describe("tenantKey", () => {
  it("prefixes every key with the context's company", () => {
    expect(tenantKey(ctxA, "settings")).toBe("org:orgA:settings");
    expect(tenantKey(ctxA, "user", "userA", "draft")).toBe("org:orgA:user:userA:draft");
  });
  it("two companies never get the same key for the same parts", () => {
    expect(tenantKey(ctxA, "settings")).not.toBe(tenantKey(ctxB, "settings"));
  });
  it("refuses a part that could fake another company's prefix", () => {
    expect(() => tenantKey(ctxA, "x:org:orgB")).toThrow();
    expect(() => tenantKey(ctxA, "")).toThrow();
    expect(() => tenantKey(ctxA)).toThrow();
    expect(() => tenantKey({ orgId: "a:b" }, "settings")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names per-user and company-wide objects from the context", () => {
    expect(tenantObjectName(ctxA)).toBe("org:orgA:user:userA");
    expect(tenantObjectName(ctxA, "company")).toBe("org:orgA");
    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));
  });
  it("refuses ids that could shift the prefix", () => {
    expect(() => tenantObjectName({ orgId: "orgA", userId: "x:user:y" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  // Step 20 adds queuedAt, so a later plan cancellation can stop queued work.
  it("carries exactly the company, user, request and when it was queued", () => {
    const envelope = tenantEnvelope(ctxA);
    expect(envelope).toEqual({ orgId: "orgA", userId: "userA", requestId: "req-1", queuedAt: expect.any(Number) });
    expect(readTenantEnvelope(envelope)).toEqual(envelope);
  });
  it("rejects envelopes with missing, extra or unsafe fields", () => {
    expect(readTenantEnvelope({ orgId: "orgA", userId: "userA" })).toBeNull();
    expect(readTenantEnvelope({ orgId: "orgA", userId: "userA", requestId: "r", role: "admin" })).toBeNull();
    expect(readTenantEnvelope({ orgId: "org:A", userId: "userA", requestId: "r" })).toBeNull();
  });
});

describe("no company or user id in tool input", () => {
  it("finds tenant-id keys in any spelling, also nested", () => {
    for (const key of ["org_id", "orgId", "organizationId", "company_id", "tenantId", "user_id", "userId", "USER-ID"]) {
      expect(findTenantArgument({ question: "x", [key]: "other" })).toBe(key);
    }
    expect(findTenantArgument({ items: [{ product_id: 1, org_id: "b" }] })).toBe("org_id");
  });
  it("lets normal arguments through", () => {
    expect(findTenantArgument({ question: "top_products", customer_id: 7, items: [{ product_id: 1, quantity: 2 }], email: "a@b.c" })).toBeNull();
  });
  it("checks tools/call and prompts/get, single and batched", () => {
    expect(findTenantArgumentInRpc({ method: "tools/call", params: { name: "t", arguments: { orgId: "x" } } })).toBe("orgId");
    expect(findTenantArgumentInRpc([{ method: "tools/list" }, { method: "prompts/get", params: { arguments: { user_id: "u" } } }])).toBe("user_id");
    expect(findTenantArgumentInRpc({ method: "tools/list", params: {} })).toBeNull();
  });
});

describe("resolveTenant (membership, role and tier from D1, once per request)", () => {
  it("resolves a member of a shared-tier company", async () => {
    await makeCompany("t-shared");
    await makeUser("u-shared");
    await addMember("t-shared", "u-shared", "member");
    const ctx = await resolveTenant(env.AUTH_DB, { orgId: "t-shared", userId: "u-shared" }, "r1");
    expect(ctx).toMatchObject({ orgId: "t-shared", userId: "u-shared", role: "member", tier: "shared", databaseBinding: null, requestId: "r1" });
  });

  it("resolves the dedicated tier and its binding from the tenant table", async () => {
    await makeCompany("t-ded");
    await makeUser("u-ded");
    await addMember("t-ded", "u-ded", "admin");
    await env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES (?, 'dedicated', 'HYPERDRIVE_ENTERPRISE')`).bind("t-ded").run();
    const ctx = await resolveTenant(env.AUTH_DB, { orgId: "t-ded", userId: "u-ded" });
    expect(ctx).toMatchObject({ role: "admin", tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
  });

  it("returns null for a user who is not a member of that company (no switching by claim)", async () => {
    await makeCompany("t-other");
    expect(await resolveTenant(env.AUTH_DB, { orgId: "t-other", userId: "u-shared" })).toBeNull();
  });

  it("sees a demotion and a removal immediately", async () => {
    await makeCompany("t-life");
    await makeUser("u-life");
    await addMember("t-life", "u-life", "admin");
    expect((await resolveTenant(env.AUTH_DB, { orgId: "t-life", userId: "u-life" }))?.role).toBe("admin");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = 't-life'`).run();
    expect((await resolveTenant(env.AUTH_DB, { orgId: "t-life", userId: "u-life" }))?.role).toBe("member");
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "organizationId" = 't-life'`).run();
    expect(await resolveTenant(env.AUTH_DB, { orgId: "t-life", userId: "u-life" })).toBeNull();
  });

  it("refuses unsafe ids before querying", async () => {
    expect(await resolveTenant(env.AUTH_DB, { orgId: "a' OR 1=1 --", userId: "u-shared" })).toBeNull();
  });

  it("the tenant table refuses a dedicated row without a Hyperdrive binding", async () => {
    await makeCompany("t-bad");
    await expect(
      env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES ('t-bad', 'dedicated', NULL)`).run(),
    ).rejects.toThrow();
    await expect(
      env.AUTH_DB.prepare(`INSERT INTO "tenant" ("org_id", "tier", "db_binding") VALUES ('t-bad', 'shared', 'HYPERDRIVE_ENTERPRISE')`).run(),
    ).rejects.toThrow();
  });
});

describe("tenant router", () => {
  it("sends the shared tier to HYPERDRIVE and the dedicated tier to its own database", () => {
    const shared = connectionStringFor({ tier: "shared", databaseBinding: null });
    const dedicated = connectionStringFor({ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" });
    expect(shared).toBe(env.HYPERDRIVE.connectionString);
    expect(dedicated).toBe(env.HYPERDRIVE_ENTERPRISE.connectionString);
    expect(dedicated).not.toBe(shared);
  });

  it("fails closed for an unknown or missing binding: never falls back to the shared database", () => {
    expect(() => connectionStringFor({ tier: "dedicated", databaseBinding: "HYPERDRIVE_SOMEONE_ELSE" })).toThrow(TenantRoutingError);
    expect(() => connectionStringFor({ tier: "dedicated", databaseBinding: null })).toThrow(TenantRoutingError);
    expect(() => connectionStringFor({ tier: "dedicated", databaseBinding: "HYPERDRIVE" })).toThrow(TenantRoutingError);
    expect(canRoute({ tier: "dedicated", databaseBinding: "AUTH_DB" })).toBe(false);
    expect(canRoute({ tier: "shared", databaseBinding: null })).toBe(true);
  });
});

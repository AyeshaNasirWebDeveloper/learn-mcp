// The tenant module: ONE tenant context per request, and the tenant-scoped
// helpers every tool must use. Stockroom Inventory has one isolation model:
// shared business tables with forced row-level security in Neon (migration
// 0002). The enterprise (dedicated database) tier is NOT an extra in this
// capstone, so there is no tier and no tenant router.
//
// Where each part of the context comes from:
//   orgId     the `org_id` claim of the VERIFIED access token (identity.ts).
//             The user picks the company when they connect; no tool can change it.
//   userId    the token's `sub` claim.
//   role      read from the Better Auth `member` table on EVERY request, never
//             from the token, so a removed member or a demoted manager loses
//             access on their very next call.
//   requestId a fresh random id, carried into logs.
//
// Role names: Better Auth stores "admin" and "member". This product shows them
// as Manager (admin) and Staff (member). The code keeps the stored names.

import type { Role } from "./roles";
export type { Role } from "./roles";

/** Everything a handler may know about the caller. Built once per request. */
export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly requestId: string;
};

// Ids are used inside key prefixes (org:<orgId>:...), so they must never
// contain ":" or anything else that could shift a prefix.
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export { roleLabel } from "./roles";

/**
 * Better Auth stores roles as a comma-separated list ("admin,member").
 * "owner" (Better Auth's default creator role) is treated as a manager too.
 */
export function parseRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

type MembershipRow = { role: string };

/**
 * Looks up the caller's CURRENT membership and role in ONE query. Returns null
 * when the user is not (or no longer) a member of the company, which the
 * caller must treat as "refuse the request".
 */
export async function resolveTenant(
  db: D1Database,
  verified: { orgId: string; userId: string },
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const { orgId, userId } = verified;
  if (!SAFE_ID.test(orgId) || !SAFE_ID.test(userId)) return null;
  const row = await db
    .prepare(`SELECT "role" AS role FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1`)
    .bind(orgId, userId)
    .first<MembershipRow>();
  if (row === null) return null;
  return Object.freeze({ orgId, userId, role: parseRole(row.role), requestId });
}

// ---------- tenant-scoped names ----------

// One part of a key: letters, digits and a few separators, never ":".
const KEY_PART = /^[A-Za-z0-9_.-]{1,128}$/;

/** A cache key or log field owned by the caller's company: "org:<orgId>:<parts>". */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!SAFE_ID.test(ctx.orgId)) throw new Error("tenantKey: the context has no valid company");
  if (parts.length === 0) throw new Error("tenantKey: give at least one key part");
  for (const part of parts) {
    if (!KEY_PART.test(part)) throw new Error("tenantKey: a key part may only use letters, digits, '.', '_' and '-'");
  }
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

// ---------- no company or user id in tool input ----------

// Argument names that would let the model (or text it read) choose a company
// or a person by id. Compared after lower-casing and removing "_", "-" and spaces.
const TENANT_ARGUMENT_NAMES = new Set([
  "org", "orgid", "organization", "organizationid", "company", "companyid",
  "tenant", "tenantid", "user", "userid", "memberid", "accountid", "role",
]);

const normalise = (key: string): string => key.toLowerCase().replace(/[_\-\s]/g, "");

/**
 * Looks through tool or prompt arguments (nested objects and arrays included)
 * for a key that names a company, a user or a role. Returns the first such key,
 * or null. identity.ts refuses the call before any handler runs. A role is
 * included: a staff member must never be able to ask for manager rights.
 */
export function findTenantArgument(value: unknown, depth = 0): string | null {
  if (depth > 8 || value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTenantArgument(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, inner] of Object.entries(value)) {
    if (TENANT_ARGUMENT_NAMES.has(normalise(key))) return key;
    const found = findTenantArgument(inner, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Finds a company/user/role key in a JSON-RPC body (one message or a batch): tools/call and prompts/get. */
export function findTenantArgumentInRpc(body: unknown): string | null {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const { method, params } = message as { method?: unknown; params?: { arguments?: unknown } };
    if ((method === "tools/call" || method === "prompts/get") && params && typeof params === "object") {
      const found = findTenantArgument(params.arguments);
      if (found) return found;
    }
  }
  return null;
}

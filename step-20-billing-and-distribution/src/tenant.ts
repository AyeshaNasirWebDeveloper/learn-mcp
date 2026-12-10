// The tenant module: ONE tenant context per request, and the tenant-scoped
// helpers every later step must use.
//
// Where each part of the context comes from (book lessons 18.10 and 18.14):
//   orgId     the `org_id` claim of the VERIFIED access token (identity.ts).
//             The user picks the company when they connect; a token speaks for
//             that one company for its whole life. No tool can change it.
//   userId    the token's `sub` claim.
//   role      read from the Better Auth `member` table on EVERY request, never
//             from the token, so a removed member or a demoted admin loses
//             access on their very next call.
//   tier      read from the `tenant` table (D1 migration 0002) in the SAME query:
//             "shared" (pool: shared tables + row-level security) or
//             "dedicated" (silo: the company's own Neon database). Tools never
//             see or branch on it; only the tenant router does (tenant-router.ts).
//   requestId a fresh random id, carried into logs and later into the tenant
//             envelope of queue messages, Workflow runs, tasks and events.
import { z } from "zod";

export type Role = "admin" | "member";
export type Tier = "shared" | "dedicated";

/** Everything a handler may know about the caller. Built once per request. */
export type TenantContext = {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly tier: Tier;
  /** Router-only: the Hyperdrive binding of a dedicated company's database (null for shared). */
  readonly databaseBinding: string | null;
  readonly requestId: string;
};

// Ids are used inside key prefixes (org:<orgId>:user:<userId>:...), so they
// must never contain ":" or anything else that could shift a prefix.
// Better Auth ids are random letters and digits; anything else is refused.
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Better Auth stores roles as a comma-separated list ("admin,member").
 * "owner" (Better Auth's default creator role) is treated as admin too.
 */
export function parseRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

type MembershipRow = { role: string; tier: string | null; db_binding: string | null };

/**
 * Looks up the caller's CURRENT membership, role and isolation tier in ONE
 * query. Returns null when the user is not (or no longer) a member of the
 * company, which the caller must treat as "refuse the request".
 * A company with no `tenant` row is on the shared tier (the default plan).
 */
export async function resolveTenant(
  db: D1Database,
  verified: { orgId: string; userId: string },
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const { orgId, userId } = verified;
  if (!SAFE_ID.test(orgId) || !SAFE_ID.test(userId)) return null;
  const row = await db
    .prepare(
      `SELECT m."role" AS role, t."tier" AS tier, t."db_binding" AS db_binding
         FROM "member" m
         LEFT JOIN "tenant" t ON t."org_id" = m."organizationId"
        WHERE m."organizationId" = ? AND m."userId" = ?
        LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<MembershipRow>();
  if (row === null) return null;
  const tier: Tier = row.tier === "dedicated" ? "dedicated" : "shared";
  return Object.freeze({
    orgId,
    userId,
    role: parseRole(row.role),
    tier,
    databaseBinding: tier === "dedicated" ? row.db_binding : null,
    requestId,
  });
}

// ---------- tenant-scoped names ----------

// One part of a key: letters, digits and a few separators, never ":" (that is
// the key's own separator, so a part could otherwise pretend to be a prefix).
const KEY_PART = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * A KV key (or cache key, or log field) owned by the caller's company:
 * tenantKey(ctx, "settings") === "org:<orgId>:settings".
 * The company always comes from the context, never from an argument, so two
 * companies can never produce the same key.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (!SAFE_ID.test(ctx.orgId)) throw new Error("tenantKey: the context has no valid company");
  if (parts.length === 0) throw new Error("tenantKey: give at least one key part");
  for (const part of parts) {
    if (!KEY_PART.test(part)) throw new Error("tenantKey: a key part may only use letters, digits, '.', '_' and '-'");
  }
  return `org:${ctx.orgId}:${parts.join(":")}`;
}

/**
 * A Durable Object name (step 11 on). Per-user state is named
 * org:<orgId>:user:<userId>; company-wide state (scope "company") is org:<orgId>.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  if (!SAFE_ID.test(ctx.orgId) || !SAFE_ID.test(ctx.userId)) {
    throw new Error("tenantObjectName: the context has no valid company and user");
  }
  return scope === "company" ? `org:${ctx.orgId}` : `org:${ctx.orgId}:user:${ctx.userId}`;
}

// ---------- the tenant envelope (steps 12 to 15) ----------

/**
 * Carried by every queue message, Workflow run, task and event. The handler
 * that receives it must re-check the user's membership and role (resolveTenant)
 * before touching data, because the person may have been removed since.
 */
export const TenantEnvelopeSchema = z.strictObject({
  orgId: z.string().regex(SAFE_ID),
  userId: z.string().regex(SAFE_ID),
  requestId: z.string().min(1).max(64),
  /** Step 20: when the work was queued (Unix seconds), so a later plan cancellation can stop it. */
  queuedAt: z.number().int().positive().optional(),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

/** The envelope for work started by this request. */
export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId, queuedAt: Math.floor(Date.now() / 1000) };
}

/** Parses an envelope that came back from a queue/Workflow; null if it is not one we built. */
export function readTenantEnvelope(value: unknown): TenantEnvelope | null {
  const parsed = TenantEnvelopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// ---------- no company or user id in tool input ----------

// Argument names that would let the model (or text it read) choose a company
// or a person by id. Compared after lower-casing and removing "_" and "-".
const TENANT_ARGUMENT_NAMES = new Set([
  "org", "orgid", "organization", "organizationid", "company", "companyid",
  "tenant", "tenantid", "user", "userid", "memberid", "accountid",
]);

const normalise = (key: string): string => key.toLowerCase().replace(/[_\-\s]/g, "");

/**
 * Looks through tool or prompt arguments (nested objects and arrays included)
 * for a key that names a company or user id. Returns the first such key, or
 * null. Used by identity.ts to refuse the call before any handler runs.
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

/**
 * Finds a company/user id in a JSON-RPC request body (one message or a batch):
 * tools/call and prompts/get arguments. Returns the offending key or null.
 */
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

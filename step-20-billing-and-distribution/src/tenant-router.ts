// The tenant router: the ONE place that turns a tenant context into a
// database connection (book lesson 19.7).
//
//   shared tier     -> env.HYPERDRIVE: the shared Neon database (neondb on the
//                      step-07 branch). Many companies, one set of tables, kept
//                      apart by forced row-level security.
//   dedicated tier  -> the company's own Hyperdrive binding (for example
//                      HYPERDRIVE_ENTERPRISE -> database stockroom_enterprise).
//                      Its own database, with the SAME migrations, so the same
//                      SQL and the same row-level security still apply inside it.
//
// Both go through forTenant(), so app.tenant_id is set in every transaction on
// either tier. Tools receive only the TenantDb this returns: no tool knows, or
// can choose, which database it uses.
//
// Fail closed: a dedicated company whose binding is not on the allowlist below,
// or not bound in wrangler.jsonc, gets an error. It is NEVER sent to the shared
// database instead, because that would quietly mix a silo company's data into
// the pool.
import { env } from "cloudflare:workers";
import { forTenant, withTransaction, type TenantDb } from "./db";
import { SAFE_ID, type TenantContext } from "./tenant";

/**
 * Hyperdrive bindings that may hold a dedicated tenant database. The `tenant`
 * table stores the binding NAME; only names listed here are ever looked up, so
 * a bad row cannot point a company at an arbitrary binding.
 */
const DEDICATED_BINDINGS = ["HYPERDRIVE_ENTERPRISE"] as const;
type DedicatedBinding = (typeof DEDICATED_BINDINGS)[number];

export class TenantRoutingError extends Error {
  constructor() {
    super("This company's database is not configured on this server.");
    this.name = "TenantRoutingError";
  }
}

function isDedicatedBinding(name: string | null): name is DedicatedBinding {
  return name !== null && (DEDICATED_BINDINGS as readonly string[]).includes(name);
}

/** The Hyperdrive connection string for this company's database. Throws TenantRoutingError. */
export function connectionStringFor(ctx: Pick<TenantContext, "tier" | "databaseBinding">): string {
  if (ctx.tier === "shared") return env.HYPERDRIVE.connectionString;
  if (!isDedicatedBinding(ctx.databaseBinding)) throw new TenantRoutingError();
  const binding: Hyperdrive | undefined = env[ctx.databaseBinding];
  if (!binding) throw new TenantRoutingError();
  return binding.connectionString;
}

/** True when the router can serve this company (checked before any tool runs). */
export function canRoute(ctx: Pick<TenantContext, "tier" | "databaseBinding">): boolean {
  try {
    connectionStringFor(ctx);
    return true;
  } catch {
    return false;
  }
}

/** The database for ONE company, on its own tier. This is what index.ts gives createServer. */
export function dbForTenant(ctx: TenantContext): TenantDb {
  return forTenant(connectionStringFor(ctx), ctx.orgId);
}

/**
 * Step 12: the database for ONE company when no user request is behind the
 * call (the queue consumers). Same router, same fail-closed rules; the route
 * comes from the D1 `tenant` table, never from a message.
 */
export function dbForCompany(route: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">): TenantDb {
  return forTenant(connectionStringFor(route), route.orgId);
}

// ---------- Step 20: billing ----------
//
// Billing rows live in the SHARED database for every company (migration 0016),
// so the webhook has one place to look. These are the only two ways billing
// code reaches Neon.

/**
 * The billing database for ONE company: the shared database, with app.tenant_id
 * set to this company in every transaction, so forced row-level security
 * applies to every billing read and write.
 */
export function billingDbFor(orgId: string): TenantDb {
  if (!SAFE_ID.test(orgId)) throw new Error("billingDbFor: not a valid company id");
  return forTenant(env.HYPERDRIVE.connectionString, orgId);
}

/**
 * The narrow webhook lookup. A Stripe webhook has no signed-in user, so no
 * tenant can be set before the company is known. This runs ONE fixed
 * SECURITY DEFINER function that maps one Checkout session or subscription id
 * to one company id, and returns nothing else. Read only, no tenant, short
 * timeout. The caller must then use billingDbFor(orgId) for any change.
 */
export async function companyForBillingRecord(kind: "session" | "subscription", id: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_]{1,255}$/.test(id)) return null;
  const fn = kind === "session" ? "public.billing_company_for_session" : "public.billing_company_for_subscription";
  const rows = await withTransaction(env.HYPERDRIVE.connectionString, { orgId: null, readOnly: true, timeoutMs: 3000 }, (query) =>
    query(`SELECT ${fn}($1) AS org_id`, [id]),
  );
  const orgId = rows[0]?.org_id;
  return typeof orgId === "string" && SAFE_ID.test(orgId) ? orgId : null;
}

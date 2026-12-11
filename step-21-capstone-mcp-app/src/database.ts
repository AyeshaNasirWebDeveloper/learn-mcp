// The one place this Worker reaches Neon: the tenant's database handle.
//
// Stockroom Inventory has ONE isolation model (shared tables with forced
// row-level security), so there is no tier and no router. Every tool gets the
// database through dbForTenant(ctx), which opens each transaction for ctx.orgId
// (db.ts sets app.tenant_id), so the company always comes from the verified
// token and never from tool input.
//
// The connection string is Hyperdrive's per-Worker string. The Worker holds no
// connection string of its own.
import { env } from "cloudflare:workers";
import { forTenant, type TenantDb } from "./db";
import type { TenantContext } from "./tenant";

export function dbForTenant(ctx: TenantContext): TenantDb {
  return forTenant(env.HYPERDRIVE.connectionString, ctx.orgId);
}

// Step 12: the real dependencies of the queue consumers, kept out of index.ts
// (the Worker's main module should export only handlers and the Durable
// Object class).
import { dbForCompany } from "../tenant-router";
import type { CompanyRoute, ConsumerDeps } from "./consumer";
import { resolveTenant, type Tier } from "../tenant";
import { planCancelledSinceQueued } from "../billing/runtime-check";

// Step 12: the queue names, exactly as in wrangler.jsonc. A batch from any other
// queue is never processed (a later step's copy must rename both).
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-20-order-imports-dlq";

/** The real dependencies of the queue consumers: D1 for authority and routing, the tenant router for Neon. */
export function consumerDeps(env: Env): ConsumerDeps {
  return {
    // A fresh request id per check is not needed: the envelope's own id is
    // kept so logs tie every batch back to the tool call that queued it.
    authorize: (envelope) => resolveTenant(env.AUTH_DB, envelope, envelope.requestId),
    planCancelled: planCancelledSinceQueued,
    companyRoute: async (orgId): Promise<CompanyRoute> => {
      const row = await env.AUTH_DB.prepare(`SELECT "tier" AS tier, "db_binding" AS db_binding FROM "tenant" WHERE "org_id" = ? LIMIT 1`)
        .bind(orgId)
        .first<{ tier: string | null; db_binding: string | null }>();
      const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
      return { orgId, tier, databaseBinding: tier === "dedicated" ? (row?.db_binding ?? null) : null };
    },
    dbFor: (route) => dbForCompany(route),
    today: () => new Date().toISOString().slice(0, 10),
    faultInjection: env.IMPORT_FAULT_INJECTION,
  };
}

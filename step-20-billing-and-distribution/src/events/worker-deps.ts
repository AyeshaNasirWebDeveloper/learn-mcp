// Step 16: the real dependencies of the events queue consumers, kept out of
// index.ts (the Worker's main module exports only handlers and classes).
import { dbForCompany } from "../tenant-router";
import type { CompanyRoute } from "../imports/consumer";
import type { TenantDb } from "../db";
import { resolveTenant, type Tier } from "../tenant";
import { deliverWebhook } from "./subscriptions";
import type { EventConsumerDeps } from "./consumer";

// Step 16: the queue names, exactly as in wrangler.jsonc. A batch from any
// other queue is never processed (a later step's copy must rename both).
export const EVENTS_QUEUE = "learn-mcp-step-20-events";
export const EVENTS_DLQ = "learn-mcp-step-20-events-dlq";

/** The real dependencies of the events consumers: D1 for authority and routing, the tenant router for Neon. */
export function eventConsumerDeps(env: Env): EventConsumerDeps {
  return {
    // Re-check the user's CURRENT membership and role on every delivery.
    authorize: (envelope) => resolveTenant(env.AUTH_DB, envelope, envelope.requestId),
    companyRoute: async (orgId): Promise<CompanyRoute> => {
      const row = await env.AUTH_DB.prepare(`SELECT "tier" AS tier, "db_binding" AS db_binding FROM "tenant" WHERE "org_id" = ? LIMIT 1`)
        .bind(orgId)
        .first<{ tier: string | null; db_binding: string | null }>();
      const tier: Tier = row?.tier === "dedicated" ? "dedicated" : "shared";
      return { orgId, tier, databaseBinding: tier === "dedicated" ? (row?.db_binding ?? null) : null };
    },
    dbFor: (route): TenantDb => dbForCompany(route),
    deliver: (subscription, occurrence) => deliverWebhook(subscription, occurrence),
  };
}

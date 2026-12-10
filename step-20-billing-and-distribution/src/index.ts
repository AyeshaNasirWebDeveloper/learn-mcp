// Step 16: the Step 14 server plus the MCP Events extension. Events are
// written to a Neon outbox in the same transaction as the order, then sent
// through the events queue to webhook subscribers (src/events/).
//
// Step 13: the Step 12 server plus a Cloudflare Workflow. SalesReportWorkflow
// (src/reports/workflow.ts) is a class in THIS Worker, bound as
// SALES_REPORT_WORKFLOW; the start_sales_report, get_report_status and
// approve_report tools (src/reports/tools.ts) start, check and approve its runs.
//
// Step 12: the Step 11 server plus Cloudflare Queues. The bulk_import_orders
// tool is the producer; the queue() handler at the bottom is the consumer of
// the order-imports queue and of its dead-letter queue (src/imports/).
//
// Step 11: the Step 10 server plus one UserState Durable Object per user
// (draft order and per-user write rate limit). The /mcp handler itself stays
// stateless; see user-state.ts for where state is allowed to live.
//
// Step 07: the Step 06 sales server made multi-tenant. One tenant context per
// request (tenant.ts), a tenant router for shared and dedicated databases
// (tenant-router.ts), and company tools (settings, members, my companies).
//
// Request routing (see the fetch handler at the bottom):
//   /mcp                       the MCP server, ONLY with a verified access token
//   /stripe/webhook            Step 20: Stripe events, ONLY with a valid Stripe signature
//   /api/auth/*                Better Auth (sign-in, OAuth authorize/token/register, JWKS)
//   /.well-known/*             discovery metadata that MCP clients read after a 401
//   /sign-in, /consent, /choose-company   the small pages of the sign-in flow
//
// Two lifetimes matter here (same rule as Step 01):
// - `handler` is created ONCE, when the Worker starts. It holds no data.
// - `createServer` runs on EVERY request and builds a fresh McpServer for
//   exactly one verified caller (`identity`). Every tool is registered with
//   that identity, so none of them can act for anyone else.
//
// Tools: list_company_members (admin only, from D1) and three read-only sales
// tools on Neon Postgres (sales-tools.ts): describe_schema,
// answer_business_question and compare_designs. Every Neon call runs in a
// READ ONLY transaction with a statement timeout (db.ts runReadOnly).
// The Step 02-04 KV notes tools, note resources and summarize prompt were
// removed at the start of Step 05.
// Must be first: makes the bundle initialise zod before the MCP SDK uses it (see zod-init.ts).
import "./zod-init";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, CHOOSE_COMPANY_PAGE, CONSENT_PAGE, SIGN_IN_PAGE, getAuth } from "./auth";
import { protectMcp } from "./identity";
import { chooseCompanyPage, consentPage, pageAsset, signInPage } from "./pages";
import { createServer } from "./server";
import { dbForTenant } from "./tenant-router";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE, consumerDeps } from "./imports/worker-deps";
import { handleDeadLetterBatch, handleImportBatch } from "./imports/consumer";
import { EVENTS_DLQ, EVENTS_QUEUE, eventConsumerDeps } from "./events/worker-deps";
import { handleEventBatch, handleEventDeadLetterBatch } from "./events/consumer";
import { billingReturnPage, stripeWebhook } from "./billing/webhook-route";

// Step 11: the Durable Object class must be exported from the Worker's main
// module, so Cloudflare can create its objects (binding USER_STATE).
export { UserState } from "./user-state";
// Step 13: the Workflow class must also be exported from the main module.
export { SalesReportWorkflow } from "./reports/workflow";
// Step 20: the per-company usage meter (binding USAGE_METER).
export { UsageMeter } from "./billing/usage-meter";


// Created once at module level. Serves POST /mcp (the default route).
// Step 07: each request's server gets the tenant router (tenant-router.ts):
// the shared Hyperdrive config for shared-tier companies, the company's own
// Hyperdrive config for a dedicated one, with app.tenant_id set in every
// transaction either way. The company comes from the verified token.
const handler = createMcpHandler((ctx) => createServer(ctx, dbForTenant));

// /mcp: verify the token first; only then does the MCP handler (and so
// createServer) run, with the verified identity in authInfo.
const protectedMcp = protectMcp((request, authInfo) => handler.fetch(request, { authInfo }));

const STRIPE_WEBHOOK_PATH = "/stripe/webhook";

const DISCOVERY_AUTH_SERVER = new Set([
  "/.well-known/oauth-authorization-server",
  `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`,
]);
const DISCOVERY_OPENID = new Set([
  "/.well-known/openid-configuration",
  `/.well-known/openid-configuration${AUTH_BASE_PATH}`,
  `${AUTH_BASE_PATH}/.well-known/openid-configuration`,
]);
const DISCOVERY_PROTECTED_RESOURCE = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // A CORS preflight carries no token by design; it only gets CORS headers.
      if (request.method === "OPTIONS") return handler.fetch(request);
      return protectedMcp(request);
    }

    // Step 20: Stripe's webhook. No user token: the Stripe signature over the
    // raw body is the only thing that lets an event in.
    if (pathname === STRIPE_WEBHOOK_PATH) return stripeWebhook(request);

    // The static pages never need Better Auth, so they are served BEFORE
    // getAuth(). getAuth() builds Better Auth once per isolate and starts its
    // async setup; Workers do not let a later request wait on a promise that an
    // earlier, already-finished request created. If a plain page request
    // created the instance and returned before that setup settled, every later
    // auth request on the isolate failed with "This promise was created by a
    // request that has since ended" (found in local testing: /sign-in first,
    // then discovery -> 500). Now the request that creates the instance is
    // always one that also awaits it.
    if (request.method === "GET") {
      if (pathname === SIGN_IN_PAGE) return signInPage();
      if (pathname === CONSENT_PAGE) return consentPage();
      if (pathname === CHOOSE_COMPANY_PAGE) return chooseCompanyPage();
      // Step 20: Stripe's return pages (static; they change nothing).
      if (pathname === "/billing/done") return billingReturnPage(true);
      if (pathname === "/billing/cancelled") return billingReturnPage(false);
      const asset = pageAsset(pathname);
      if (asset) return asset;
    }

    const isAuthRoute =
      DISCOVERY_AUTH_SERVER.has(pathname) ||
      DISCOVERY_OPENID.has(pathname) ||
      DISCOVERY_PROTECTED_RESOURCE.has(pathname) ||
      pathname === AUTH_BASE_PATH ||
      pathname.startsWith(`${AUTH_BASE_PATH}/`);
    if (!isAuthRoute) return new Response("Not Found", { status: 404 });

    const auth = getAuth();
    // Discovery documents. Better Auth serves the authorization-server ones
    // only through these helpers, because its routes live under /api/auth.
    if (DISCOVERY_AUTH_SERVER.has(pathname)) return oauthProviderAuthServerMetadata(auth)(request);
    if (DISCOVERY_OPENID.has(pathname)) return oauthProviderOpenIdConfigMetadata(auth)(request);
    // RFC 9728 protected-resource metadata, served by the mcp() plugin, and
    // everything under /api/auth.
    return auth.handler(request);
  },

  // Step 12: the consumer of BOTH queues. Each message is acked or retried on
  // its own inside the handlers, so this function never throws for one bad
  // message (a throw here would make Cloudflare retry the whole batch).
  async queue(batch, env) {
    // Step 20: local `wrangler dev` queues carry "-local" in their names (wrangler.jsonc).
    const queue = batch.queue.replace("-local-", "-");
    if (queue === ORDER_IMPORTS_QUEUE) return handleImportBatch(batch, consumerDeps(env));
    if (queue === ORDER_IMPORTS_DLQ) return handleDeadLetterBatch(batch, consumerDeps(env));
    // Step 16: publish outbox events to the company's webhook subscribers.
    if (queue === EVENTS_QUEUE) return handleEventBatch(batch, eventConsumerDeps(env));
    if (queue === EVENTS_DLQ) return handleEventDeadLetterBatch(batch, eventConsumerDeps(env));
    console.error("queue batch from an unknown queue ignored", { queue: batch.queue, messages: batch.messages.length });
    batch.ackAll();
  },
} satisfies ExportedHandler<Env>;

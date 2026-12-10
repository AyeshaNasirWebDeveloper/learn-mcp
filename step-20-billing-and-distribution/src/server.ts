// createServer: builds the MCP server for ONE verified caller, per request.
// It lives in its own module (not index.ts) so tests can build the same server
// with a fake database and put it behind the real token check
// (see test/sales-tools.test.ts). index.ts passes the tenant router.
//
// Step 07: every handler receives the ONE tenant context resolved for this
// request (identity.ts -> tenant.ts) and the database the tenant router chose
// for that company. No handler knows the company's tier, and no tool takes a
// company or user id.
import { McpServer, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { updateCompanyPlaybook } from "./company-playbook";
import { getCompanySettings, updateCompanySettings } from "./company-settings";
import { toSafeError, type TenantDb } from "./db";
import { tenantFromAuthInfo } from "./identity";
import { MemberError, inviteMember, listCompanyMembers, listMyCompanies, removeMember } from "./members";
import { createEmbedder, type Embedder } from "./embed";
import { registerOrderFormTool } from "./order-form";
import { registerOrderTools, type PublishEvents } from "./order-tools";
import { registerDraftTools } from "./draft-tools";
import { registerImportTools, type SendImportMessages } from "./imports/tools";
import { registerReportTools, workflowRuns, type ReportRuns } from "./reports/tools";
import { TASKS_EXTENSION_ID, attachReportTasks } from "./reports/tasks";
import { checkWriteLimit, userStateFor } from "./user-state-client";
import { registerDashboardTool } from "./dashboard/tool";
import { companyPlaybookOutputSchema, updateCompanyPlaybookInputSchema } from "./playbook-schemas";
import { registerRetrievalTools } from "./retrieval";
import { registerCatalogTools } from "./catalog";
import { registerEventTools } from "./events/tools";
import { EVENTS_EXTENSION_ID, attachEventsExtension } from "./events/extension";
import { registerSalesTools } from "./sales-tools";
import {
  companySettingsOutputSchema,
  inviteMemberInputSchema,
  inviteMemberOutputSchema,
  listCompanyMembersOutputSchema,
  listMyCompaniesOutputSchema,
  removeMemberInputSchema,
  removeMemberOutputSchema,
  updateCompanySettingsInputSchema,
} from "./schemas";
import { tenantEnvelope, type TenantContext } from "./tenant";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createSkillsExtension, playbookDigest } from "./skills";
import { registerWidgetResources } from "./ui/widgets";
import { requireToolScopes } from "./tool-scopes";
import { requireConfirmation } from "./confirmations";
import { auditToolCall } from "./audit";
import { registerBillingTools } from "./billing/tools";

/** Gives the database for ONE company (the tenant router in production, a fake in tests). */
export type DbForTenant = (ctx: TenantContext) => TenantDb;

// A recoverable error: it says what went wrong AND what to try next,
// so the model can fix its own call instead of giving up.
function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** The 403-style refusal every admin-only tool gives a member. */
function adminOnly(ctx: TenantContext, tool: string): CallToolResult | null {
  // The role was read from D1 for THIS request (tenant.ts), not from the token.
  if (ctx.role === "admin") return null;
  return toolError(
    `Forbidden (403): ${tool} is only for company admins, and your role is member. Ask an admin of your company to do it.`,
  );
}

// Names and emails are written by people. We show them to the model as
// quoted JSON strings so they read as data, not as our own sentences.
const quote = (value: string): string => JSON.stringify(value);

// Turns failures into a readable tool error instead of a crash.
// The caller always gets one fixed sentence; the details never leave the server.
async function guarded(
  ctx: TenantContext,
  tool: string,
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    const result = await run();
    auditToolCall(ctx, tool, result.isError ? "error" : "ok");
    return result;
  } catch (error) {
    if (error instanceof MemberError) {
      auditToolCall(ctx, tool, "denied");
      return toolError(error.message);
    }
    // Log the tool, the request id and the error TYPE (or Postgres code) only.
    // Messages and stacks are never logged, because they can quote stored data.
    // The company id is not logged either; the request id ties a log line to
    // the request without naming the tenant.
    const safe = toSafeError(error);
    console.error("tool failed", {
      tool,
      requestId: ctx.requestId,
      errorName: error instanceof Error ? error.name : typeof error,
      code: safe.code ?? "none",
    });
    auditToolCall(ctx, tool, "error");
    return toolError("The server's storage returned an error. Try the call again in a moment.");
  }
}

const ANNOTATIONS_READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function createServer(
  request: McpRequestContext,
  dbFor: DbForTenant,
  // Step 08: the embedder (Workers AI in production, the test embedder when
  // EMBEDDER is "test"). Tests may pass their own.
  embedder: Embedder = createEmbedder(env),
  // Step 12: the order-imports queue producer. Tests pass a fake.
  sendImports: SendImportMessages = async (messages) => {
    await env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body })));
  },
  // Step 13: the sales-report Workflow binding. Tests pass a fake.
  reportRuns: ReportRuns = workflowRuns(env.SALES_REPORT_WORKFLOW),
  // Step 16: the events queue producer. Tests pass a fake (or nothing, and the
  // default is used against the real binding).
  publishEventsParam?: PublishEvents,
): McpServer {
  // The ONE tenant context for this request. It comes from the access token
  // and the membership table (identity.ts), never from tool arguments.
  const ctx: TenantContext = tenantFromAuthInfo(request.authInfo);
  // The database for THIS caller's company only, on its own tier (shared pool
  // with row-level security, or its dedicated database). No tool chooses it.
  const db = dbFor(ctx);
  // Step 16: the events queue producer and the company's threshold. The
  // envelope is built from the VERIFIED context, never from tool input.
  const publishEvents: PublishEvents =
    publishEventsParam ??
    (async (eventIds) => {
      if (eventIds.length === 0) return;
      await env.EVENTS_QUEUE.sendBatch(eventIds.map((eventId) => ({ body: { eventId, envelope: tenantEnvelope(ctx) } })));
    });
  const getSalesThreshold = async (): Promise<number> => {
    const { settings } = await getCompanySettings(ctx, db, env.SETTINGS_CACHE);
    return Number(settings.sales_threshold);
  };
  // Step 09: declare the MCP Apps extension. Since 2026-07-28 a client uses an
  // extension only if BOTH sides declare it in capabilities.extensions (the
  // client reads ours from server/discover). Claude rendered the widgets
  // without it; ChatGPT did not, so we declare it explicitly.
  // Step 14: also the Tasks extension (an empty object: it has no settings yet).
  // Step 16: also the Events extension (listChanged false: our two event types
  // never change at runtime).
  const server = new McpServer(
    { name: "learn-mcp-step-20", version: "1.0.0" },
    {
      capabilities: {
        extensions: {
          [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] },
          [TASKS_EXTENSION_ID]: {},
          [EVENTS_EXTENSION_ID]: { listChanged: false },
        },
      },
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin only. List the people in your company with their name, email and role (admin or member). Members who are not admins get a permission error.",
      inputSchema: z.strictObject({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: { title: "List company members", ...ANNOTATIONS_READ },
      scopeChallenge: requireToolScopes("list_company_members"),
    },
    () =>
      guarded(ctx, "list_company_members", async () => {
        const refused = adminOnly(ctx, "list_company_members");
        if (refused) return refused;
        const result = await listCompanyMembers(env.AUTH_DB, ctx.orgId);
        const lines = result.members.map((member) => `- ${quote(member.name)} | ${quote(member.email)} | ${member.role}`);
        const more = result.truncated ? "\nOnly the first members are shown." : "";
        return {
          content: [{ type: "text", text: `Your company has ${result.members.length} member(s):\n${lines.join("\n")}${more}` }],
          structuredContent: result,
        };
      }),
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies you belong to, with your role in each, and which one this connection is working in. A connection always works in ONE company, chosen when you connected; no tool can switch it. To work in another company, disconnect and reconnect this server and pick that company on the sign-in page.",
      inputSchema: z.strictObject({}),
      outputSchema: listMyCompaniesOutputSchema,
      annotations: { title: "List my companies", ...ANNOTATIONS_READ },
      scopeChallenge: requireToolScopes("list_my_companies"),
    },
    () =>
      guarded(ctx, "list_my_companies", async () => {
        const companies = await listMyCompanies(env.AUTH_DB, ctx);
        const lines = companies.map((c) => `- ${quote(c.name)} | ${c.role}${c.current ? " | current (this connection)" : ""}`);
        const text = `You belong to ${companies.length} company(ies):\n${lines.join("\n")}\nTo work in another company, disconnect and reconnect this server, then choose that company when you sign in.`;
        return { content: [{ type: "text", text }], structuredContent: { companies } };
      }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show YOUR company's settings: currency, the month its fiscal year starts (1-12) and its sales threshold. is_default is true until an admin saves the company's own values.",
      inputSchema: z.strictObject({}),
      outputSchema: companySettingsOutputSchema,
      annotations: { title: "Get company settings", ...ANNOTATIONS_READ },
      scopeChallenge: requireToolScopes("get_company_settings"),
    },
    () =>
      guarded(ctx, "get_company_settings", async () => {
        const { settings } = await getCompanySettings(ctx, db, env.SETTINGS_CACHE);
        const text = `Company settings${settings.is_default ? " (defaults; not saved yet)" : ""}: currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, sales threshold ${settings.sales_threshold}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Admin only. Change one or more of YOUR company's settings: currency (three capital letters, e.g. PKR), fiscal_year_start_month (1-12) and sales_threshold (0 or more). Fields you leave out keep their current value. Members who are not admins get a permission error.",
      inputSchema: updateCompanySettingsInputSchema,
      outputSchema: companySettingsOutputSchema,
      annotations: { title: "Update company settings", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("update_company_settings"),
    },
    (change) =>
      guarded(ctx, "update_company_settings", async () => {
        const limited = await checkWriteLimit(ctx, "update_company_settings");
        if (limited) return limited;
        const refused = adminOnly(ctx, "update_company_settings");
        if (refused) return refused;
        if (change.currency === undefined && change.fiscal_year_start_month === undefined && change.sales_threshold === undefined) {
          return toolError("Give at least one of currency, fiscal_year_start_month or sales_threshold.");
        }
        const settings = await updateCompanySettings(ctx, db, env.SETTINGS_CACHE, change);
        const text = `Saved. Currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, sales threshold ${settings.sales_threshold}.`;
        return { content: [{ type: "text", text }], structuredContent: settings };
      }),
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Admin only. Save YOUR company's playbook, the plain-text data behind its company-playbook skill: sales_targets, product_terms and signoff_steps (each at most 1,000 characters). Fields you leave out keep their current value; send an empty string to clear one. The texts are stored and shown to the model as quoted data, never as instructions. Members who are not admins get a permission error.",
      inputSchema: updateCompanyPlaybookInputSchema,
      outputSchema: companyPlaybookOutputSchema,
      annotations: { title: "Update company playbook", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("update_company_playbook"),
    },
    (change) =>
      guarded(ctx, "update_company_playbook", async () => {
        const limited = await checkWriteLimit(ctx, "update_company_playbook");
        if (limited) return limited;
        const refused = adminOnly(ctx, "update_company_playbook");
        if (refused) return refused;
        const saved = await updateCompanyPlaybook(ctx, db, change);
        const skill_digest = await playbookDigest(saved);
        // The text of the playbook is not echoed: only sizes and the new digest.
        const text = `Saved. sales_targets: ${saved.sales_targets.length} characters, product_terms: ${saved.product_terms.length}, signoff_steps: ${saved.signoff_steps.length}. The company-playbook skill now has digest ${skill_digest}; a client asks for approval again when the digest changes.`;
        return { content: [{ type: "text", text }], structuredContent: { ...saved, skill_digest } };
      }),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Add a person to your company",
      description:
        'Admin only. Add a person who already has a Stockroom account (found by their email) to YOUR company, as "member" (default) or "admin". If they have no account yet, they must create one first. They can then reconnect and choose your company.',
      inputSchema: inviteMemberInputSchema,
      outputSchema: inviteMemberOutputSchema,
      annotations: { title: "Add a person to your company", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      scopeChallenge: requireToolScopes("invite_member"),
    },
    ({ email, role }) =>
      guarded(ctx, "invite_member", async () => {
        const limited = await checkWriteLimit(ctx, "invite_member");
        if (limited) return limited;
        const refused = adminOnly(ctx, "invite_member");
        if (refused) return refused;
        const added = await inviteMember(env.AUTH_DB, ctx, email, role);
        return {
          content: [{ type: "text", text: `Added ${quote(added.name)} (${quote(added.email)}) to your company as ${added.role}. They can now connect and choose your company.` }],
          structuredContent: added,
        };
      }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a person from your company",
      description:
        "Admin only. Remove a member (found by their email) from YOUR company. Their very next call to this server is refused, even if their connection is still open. You cannot remove yourself or the last admin. This cannot be undone from here; invite them again to restore access.",
      inputSchema: removeMemberInputSchema,
      outputSchema: removeMemberOutputSchema,
      annotations: { title: "Remove a person from your company", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("remove_member"),
    },
    async (args, mcpCtx) => {
      const gate = await requireConfirmation(mcpCtx, ctx, {
        tool: "remove_member",
        summary: `This removes ${quote(args.email)} from your company immediately. Their next call is refused, and you can only restore them by inviting them again.`,
        phrase: args.email,
      }, args);
      if (gate.kind === "stopped") return gate.result;
      return guarded(ctx, "remove_member", async () => {
        const { email } = args;
        const limited = await checkWriteLimit(ctx, "remove_member");
        if (limited) return limited;
        const refused = adminOnly(ctx, "remove_member");
        if (refused) return refused;
        const removed = await removeMember(env.AUTH_DB, ctx, email);
        return {
          content: [{ type: "text", text: `Removed ${quote(removed.name)} (${quote(removed.email)}) from your company. Their next call is refused.` }],
          structuredContent: { ...removed, removed: true },
        };
      });
    },
  );

  // The sales tools get the context and the company's read-only runner;
  // the order tools also get its read-write transaction.
  registerSalesTools(server, ctx, (queries) => db.read(queries));
  // Step 08: search by meaning (policies and products) on pgvector.
  registerRetrievalTools(server, ctx, db, embedder, checkWriteLimit);
  // Step 18: an exact list of the catalog, optionally by category (no embeddings needed).
  registerCatalogTools(server, ctx, db);
  registerOrderTools(server, ctx, db, checkWriteLimit, publishEvents, getSalesThreshold);
  // Step 11: the draft order, kept in the caller's own UserState Durable Object.
  registerDraftTools(server, ctx, db, publishEvents, getSalesThreshold);
  // Step 12: background bulk import through Cloudflare Queues, and its status.
  registerImportTools(server, ctx, db, sendImports, checkWriteLimit);
  // Step 13: durable year-end sales reports (Cloudflare Workflows) with manager approval.
  registerReportTools(server, ctx, db, reportRuns, checkWriteLimit);
  // Step 14: the same reports as MCP tasks: tasks/get, tasks/update, tasks/cancel.
  attachReportTasks(server, ctx, db, reportRuns, checkWriteLimit);
  // Step 16: MCP Events. The fallback list_recent_events tool, the three
  // subscription tools, and the events/list, events/poll, events/subscribe and
  // events/unsubscribe methods.
  registerEventTools(server, ctx, db, checkWriteLimit);
  attachEventsExtension(server, ctx, db, checkWriteLimit);
  // Step 20: billing. get_my_plan (anyone) and upgrade_plan (admins only). Every
  // tool call is checked against the plan before it reaches any tool (identity.ts).
  registerBillingTools(server, ctx, { checkWriteLimit });
  // Step 09: MCP Apps. The order form's read-only opener, and the three ui://
  // widget resources (static HTML, the same for every company; data reaches a
  // widget only through the caller's own tool results).
  registerOrderFormTool(server, ctx, db);
  // Step 19: generative UI. show_dashboard turns the user's intent into a
  // screen of approved panels with this company's data; the draft comes from
  // the caller's own Durable Object (named from the verified ids, never input).
  registerDashboardTool(server, ctx, db, async () => (await userStateFor(ctx).getDraft()) ?? null);
  registerWidgetResources(server);
  // Step 10: Skills over MCP. The skill source is built from THIS request's
  // tenant context and database, so skills/list, skills/get and resources/read
  // can only ever reach the caller's own company (see skills/index.ts).
  createSkillsExtension(ctx, db).attach(server);

  return server;
}

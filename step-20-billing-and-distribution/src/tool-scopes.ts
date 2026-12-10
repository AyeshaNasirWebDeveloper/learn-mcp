import { requireScopes } from "@modelcontextprotocol/server";
import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";

// The MCP OAuth scope token each tool requires. Scope tokens are space-free
// printable ASCII (the token grammar the SDK validates), so keep them plain:
// tools:read, tools:write, tools:admin.
//
// What the SDK checks: that the token in authInfo carries the tool's scope
// (and, through requireBearerAuth, that the token itself is valid, issued for
// this server and unexpired). What stays in the server: the finer role check,
// whether the person is an admin of THIS company, re-read from the database on
// every request. A scope says what kind of work a client may do; it does not
// say who the person is in the company.
export const TOOL_REQUIRED_SCOPES: Record<string, [string, ...string[]]> = {
  // Read-only tools (readOnlyHint: true, and no admin-only gate).
  describe_schema: ["tools:read"],
  answer_business_question: ["tools:read"],
  compare_designs: ["tools:read"],
  list_my_companies: ["tools:read"],
  get_company_settings: ["tools:read"],
  get_sales_summary: ["tools:read"],
  get_report_status: ["tools:read"],
  get_import_status: ["tools:read"],
  search_sales_policy: ["tools:read"],
  find_products: ["tools:read"],
  list_products: ["tools:read"],
  list_orders: ["tools:read"],
  open_order_form: ["tools:read"],
  view_draft: ["tools:read"],
  list_recent_events: ["tools:read"],
  list_event_subscriptions: ["tools:read"],
  // Step 19: the generative-UI dashboard (read-only).
  show_dashboard: ["tools:read"],
  // Step 20: the caller's own plan and usage (never counted against the limit).
  get_my_plan: ["tools:read"],

  // Mutating tools: they write, place an order or start background work.
  create_order: ["tools:write"],
  start_sales_report: ["tools:write"],
  generate_sales_report: ["tools:write"],
  cancel_sales_report: ["tools:write"],
  add_to_draft: ["tools:write"],
  clear_draft: ["tools:write"],
  submit_draft: ["tools:write"],
  subscribe_to_events: ["tools:write"],
  unsubscribe_from_events: ["tools:write"],

  // Admin-only tools. tools:admin is the coarse gate; each handler still checks
  // the person's current role in the database.
  list_company_members: ["tools:admin"],
  update_company_settings: ["tools:admin"],
  update_company_playbook: ["tools:admin"],
  invite_member: ["tools:admin"],
  remove_member: ["tools:admin"],
  add_policy_document: ["tools:admin"],
  bulk_import_orders: ["tools:admin"],
  approve_report: ["tools:admin"],
  // Step 20: starts a Stripe Checkout for the company (admins only; the handler re-checks the role).
  upgrade_plan: ["tools:admin"],
};

/** The scope gate for one tool: the token must carry the tool's scope. */
export function requireToolScopes(toolName: string): ScopeChallengeHandler {
  const scopes = TOOL_REQUIRED_SCOPES[toolName];
  if (scopes === undefined) {
    throw new Error(`No required scope is declared for tool ${toolName}`);
  }
  return requireScopes(...scopes);
}

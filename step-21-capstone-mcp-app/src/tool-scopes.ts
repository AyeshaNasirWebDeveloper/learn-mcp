import { requireScopes } from "@modelcontextprotocol/server";
import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";

// The MCP OAuth scope each tool requires: tools:read, tools:write or tools:admin.
// The SDK checks that the token carries the scope. The finer role check (is this
// person a manager of THIS company right now?) stays in the handler and is read
// from the database on every request. A scope says what kind of work a client
// may do; it does not say who the person is in the company.
export const TOOL_REQUIRED_SCOPES: Record<string, [string, ...string[]]> = {
  // Read-only tools.
  list_products: ["tools:read"],
  get_product: ["tools:read"],
  check_stock_level: ["tools:read"],
  list_suppliers: ["tools:read"],
  get_supplier: ["tools:read"],
  list_purchase_orders: ["tools:read"],
  get_purchase_order: ["tools:read"],
  review_low_stock: ["tools:read"],
  run_weekly_reorder_review: ["tools:read"],
  show_kpi_dashboard: ["tools:read"],
  open_reorder_form: ["tools:read"],
  // Writes: they change stock, orders or the playbook. Each handler checks the role.
  record_stock_movement: ["tools:write"],
  create_purchase_order: ["tools:write"],
  reorder_stock: ["tools:write"],
  update_purchase_order_status: ["tools:write"],
  // Manager-only settings.
  update_inventory_playbook: ["tools:admin"],
};

/** The scope gate for one tool. A tool with no declared scope is a programming error, so it fails loudly. */
export function requireToolScopes(toolName: string): ScopeChallengeHandler {
  const scopes = TOOL_REQUIRED_SCOPES[toolName];
  if (scopes === undefined) {
    throw new Error(`No required scope is declared for tool ${toolName}`);
  }
  return requireScopes(...scopes);
}

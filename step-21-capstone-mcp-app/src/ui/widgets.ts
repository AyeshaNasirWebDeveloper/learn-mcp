// The four MCP Apps screens of Stockroom Inventory (standard ui:// resources).
//
// How it works (book lesson 20.3):
// 1. Each screen is a self-contained HTML page (React + the ext-apps App class,
//    inlined by scripts/build-widgets.mjs; nothing loads from a network).
// 2. The server registers it as a resource with a ui:// URI and the MCP Apps MIME type.
// 3. A tool points at ONE screen with _meta.ui.resourceUri. The model picks the
//    tool from the user's intent, so the screen follows the intent: a stock
//    question shows the stock table, a purchase request shows the reorder form.
// 4. The tool still returns plain data (text + structuredContent). A host that
//    cannot show screens just shows the text, so every tool works everywhere.
//
// The HTML is the same for every company and user: it holds code and styles,
// never data. Data reaches a screen only through tool results for the caller's company.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML, type WidgetFile } from "./generated/widget-html";

type Screen = { uri: string; name: string; description: string; file: WidgetFile };

export const WIDGETS = {
  stockTable: {
    uri: "ui://stockroom-inventory/stock-table-v2.html",
    name: "Stock table",
    description: "Searchable stock table: product, SKU, on hand, reorder level, supplier and stock status (used by list_products and review_low_stock).",
    file: "stock-table",
  },
  reorderForm: {
    uri: "ui://stockroom-inventory/reorder-form.html",
    name: "Reorder form",
    description: "Form to raise a draft purchase order for one product. Creates the draft only when the user presses Create draft (used by open_reorder_form).",
    file: "reorder-form",
  },
  purchaseOrderCard: {
    uri: "ui://stockroom-inventory/purchase-order-card.html",
    name: "Purchase order card",
    description: "One purchase order: number, supplier, lines, quantities, status and totals, with the actions the caller's role allows (used by get_purchase_order and the order tools).",
    file: "purchase-order-card",
  },
  kpiDashboard: {
    uri: "ui://stockroom-inventory/kpi-dashboard.html",
    name: "Inventory KPIs",
    description: "Dashboard of total products, low-stock items, inventory value where costs are known, open purchase orders and recent stock movements (used by show_kpi_dashboard).",
    file: "kpi-dashboard",
  },
} as const satisfies Record<string, Screen>;

/** The _meta a tool needs so the host shows this screen with its result. */
export function screenMeta(screen: Screen): { ui: { resourceUri: string } } {
  return { ui: { resourceUri: screen.uri } };
}

export function registerScreenResources(server: McpServer): void {
  for (const screen of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      screen.name,
      screen.uri,
      { description: screen.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: screen.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: WIDGET_HTML[screen.file],
            // No csp block: the default blocks every external origin, and these
            // screens need nothing external. Data calls go back through this
            // server's /mcp with the user's own token.
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}

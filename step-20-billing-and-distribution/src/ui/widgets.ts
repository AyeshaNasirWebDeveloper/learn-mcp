// Step 09: the MCP Apps widgets (five since Step 19) (UI resources) this server offers.
//
// How MCP Apps works here (book lesson 20.3):
// 1. Each widget is a self-contained HTML page (React + the ext-apps App class,
//    all inlined by scripts/build-widgets.mjs; nothing is loaded from a CDN).
// 2. The server registers it as a resource with a ui:// URI and the MCP Apps
//    MIME type, text/html;profile=mcp-app.
// 3. A tool points to it with _meta.ui.resourceUri. The tool still returns
//    plain DATA (text + structuredContent), never HTML. A host that supports
//    MCP Apps reads the resource, renders it in a sandboxed iframe and passes
//    the tool result to it (ontoolresult). A host that does not simply shows
//    the text, so every tool keeps working everywhere.
//
// The HTML is the same for every company and every user: it contains code and
// styles only, never data. Data reaches a widget only through tool results,
// which are produced per request for the verified caller's company.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_HTML, type WidgetFile } from "./generated/widget-html";

type Widget = { uri: string; name: string; description: string; file: WidgetFile };

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    name: "Orders table",
    description: "Interactive table of the signed-in company's orders (used by list_orders).",
    file: "orders-table",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    name: "Sales chart",
    description: "Chart of the signed-in company's sales by month, product or customer (used by get_sales_summary).",
    file: "sales-chart",
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    name: "Order form",
    description: "Order-entry form that creates an order only when the user presses Create order (used by open_order_form).",
    file: "order-form",
  },
  // Step 14: progress of a sales report task, then the finished report.
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    name: "Report task status",
    description: "Progress of the signed-in company's sales report (a background task), then the finished report (used by generate_sales_report and get_report_status).",
    file: "task-status",
  },
  // Step 19: the generative-UI dashboard. It draws ONLY panels from the approved
  // library (KPI card, table, chart, period form, report list), validated with
  // the same Zod schema the server used to build them (src/dashboard/spec.ts).
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    name: "Sales dashboard",
    description: "Dashboard composed from approved panels (KPI cards, charts, tables, a period form, a report list) for the intents the model chose, with the signed-in company's data (used by show_dashboard).",
    file: "dashboard",
  },
  // Step 20: the plan and usage card. It holds no checkout and no link.
  planStatus: {
    uri: "ui://stockroom/plan-status.html",
    name: "Plan and usage",
    description: "The signed-in company's plan, tool calls used this month, the limit and when it resets (used by get_my_plan).",
    file: "plan-status",
  },
} as const satisfies Record<string, Widget>;

/** The _meta a tool needs so the host shows this widget with its result. */
export function widgetMeta(widget: Widget): { ui: { resourceUri: string } } {
  return { ui: { resourceUri: widget.uri } };
}

export function registerWidgetResources(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: WIDGET_HTML[widget.file],
            // No csp block: the default is "block everything external", and
            // these widgets need nothing external (no fetch, fonts, images or
            // scripts from other origins). Every data call goes through
            // app.callServerTool, i.e. back through this server's /mcp with
            // the user's own token.
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}

// A LOCAL PREVIEW HOST for the widgets (npm run preview:widgets). Not part of
// the Worker and never deployed.
//
// It plays the part Claude or ChatGPT plays, with the real MCP Apps host-side
// class (AppBridge from @modelcontextprotocol/ext-apps/app-bridge):
// - loads a widget page into an <iframe sandbox="allow-scripts"> (no
//   allow-same-origin: the page gets an opaque origin, so it cannot read this
//   page's DOM, cookies or storage), with a block-everything CSP added to the
//   page, like a real host does;
// - sends the tool input and a tool result, and theme changes;
// - answers the widget's callServerTool and updateModelContext requests with
//   SAFE MOCK DATA (below; invented sample values, no real company data) and
//   logs every request, so you can see exactly what a widget asks the host.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

declare const WIDGET_PAGES: Record<string, string>;

// ---------- mock data (preview only) ----------
const MOCK_ORDERS = Array.from({ length: 12 }, (_, i) => ({
  order_id: `SO-PREVIEW-${String(120 - i)}`,
  order_date: `2025-12-${String(28 - i * 2).padStart(2, "0")}`,
  customer_id: 1 + (i % 4),
  customer_name: ["Preview Mart", "Sample Store", "Demo Traders", "Test Retail <b>bold?</b>"][i % 4],
  lines: 1 + (i % 3),
  total: (500 + i * 137.5).toFixed(2),
}));
const MOCK_MONTHS = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"].map((m, i) => ({
  key: `2025-${m}`,
  id: null,
  orders: 10 + i,
  units: 40 + i * 3,
  revenue: (20000 + Math.round(Math.sin(i) * 6000) + i * 900).toFixed(2),
}));
const MOCK_PRODUCTS = [
  { key: "Milk Powder", id: 1, orders: 40, units: 120, revenue: "54000.00" },
  { key: "Dishwash Liquid", id: 3, orders: 35, units: 210, revenue: "25200.00" },
  { key: "Basmati Rice 5kg", id: 2, orders: 20, units: 60, revenue: "21000.00" },
];
function summary(group: string) {
  const rows = group === "month" ? MOCK_MONTHS : group === "product" ? MOCK_PRODUCTS : MOCK_PRODUCTS.map((r, i) => ({ ...r, key: `Preview Customer ${i + 1}` }));
  const totals = rows.reduce(
    (t, r) => ({ orders: t.orders + r.orders, units: t.units + r.units, revenue: (Number(t.revenue) + Number(r.revenue)).toFixed(2) }),
    { orders: 0, units: 0, revenue: "0.00" },
  );
  return { group_by: group, from: "2025-01-01", to: "2026-01-01", rows, totals };
}
const MOCK_FORM = {
  customers: [
    { customer_id: 1, name: "Preview Mart", city: "Karachi" },
    { customer_id: 2, name: "Sample Store", city: "Lahore" },
  ],
  products: [
    { product_id: 1, name: "Milk Powder", unit_price: "450.00" },
    { product_id: 3, name: "Dishwash Liquid", unit_price: "120.00" },
  ],
  prefill: { customer_id: null, product_id: 1, quantity: 2 },
  truncated: false,
};

const SCENARIOS: Record<string, { page: string; tool: string; input: Record<string, unknown>; result: () => unknown }> = {
  orders: { page: "orders-table", tool: "list_orders", input: { limit: 5 }, result: () => ({ orders: MOCK_ORDERS.slice(0, 5), next_cursor: "PAGE2" }) },
  "orders-empty": { page: "orders-table", tool: "list_orders", input: {}, result: () => ({ orders: [], next_cursor: null }) },
  "orders-bad": { page: "orders-table", tool: "list_orders", input: {}, result: () => ({ orders: "not-a-list" }) },
  chart: { page: "sales-chart", tool: "get_sales_summary", input: { group_by: "month" }, result: () => summary("month") },
  form: { page: "order-form", tool: "open_order_form", input: { product_name: "Milk Powder", quantity: 2 }, result: () => MOCK_FORM },
  "form-ready": { page: "order-form", tool: "open_order_form", input: { product_name: "Milk Powder", customer_name: "Preview Mart", quantity: 2 }, result: () => ({ ...MOCK_FORM, prefill: { customer_id: 1, product_id: 1, quantity: 2 } }) },
};

// ---------- what the "server" answers to callServerTool (mock) ----------
let failNextOrder = false;
function callTool(name: string, args: Record<string, unknown>) {
  if (name === "list_orders") return { content: [{ type: "text" as const, text: "page 2" }], structuredContent: { orders: MOCK_ORDERS.slice(5, 10), next_cursor: null } };
  if (name === "get_sales_summary") return { content: [{ type: "text" as const, text: "summary" }], structuredContent: summary(String(args.group_by)) };
  if (name === "create_order") {
    if (failNextOrder) {
      failNextOrder = false;
      return { isError: true, content: [{ type: "text" as const, text: "No customer with id 2 was found. (mock failure)" }] };
    }
    const items = args.items as { product_id: number; quantity: number }[];
    const product = MOCK_FORM.products.find((p) => p.product_id === items[0]?.product_id);
    const customer = MOCK_FORM.customers.find((c) => c.customer_id === args.customer_id);
    const total = (Number(product?.unit_price ?? 0) * (items[0]?.quantity ?? 0)).toFixed(2);
    return {
      content: [{ type: "text" as const, text: "created" }],
      structuredContent: {
        order_id: "WEB-PREVIEW-0001",
        order_date: "2026-12-02",
        customer_id: Number(args.customer_id),
        customer_name: customer?.name ?? "?",
        lines: items.map((l) => ({ product_id: l.product_id, product_name: product?.name ?? "?", quantity: l.quantity, unit_price: product?.unit_price ?? "0" })),
        total,
      },
    };
  }
  return { isError: true, content: [{ type: "text" as const, text: `Unknown tool ${name}` }] };
}

// ---------- the host ----------
const log = document.getElementById("log") as HTMLPreElement;
const say = (line: string) => {
  log.textContent += `${new Date().toISOString().slice(11, 19)} ${line}\n`;
  (window as unknown as { previewLog: string[] }).previewLog.push(line);
};
(window as unknown as { previewLog: string[] }).previewLog = [];

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'">`;
// Preview only: reports any uncaught error or CSP violation inside the widget
// to the log below, so "no runtime errors, no CSP violations" can be checked.
const ERROR_REPORTER = `<script>addEventListener("error",function(e){parent.postMessage({previewError:String(e.message)},"*")});addEventListener("unhandledrejection",function(e){parent.postMessage({previewError:"unhandled rejection: "+String(e.reason)},"*")});addEventListener("securitypolicyviolation",function(e){parent.postMessage({previewError:"CSP violation: "+e.violatedDirective+" "+e.blockedURI},"*")});</script>`;
window.addEventListener("message", (event) => {
  const data = event.data as { previewError?: string } | null;
  if (data && typeof data.previewError === "string") say(`WIDGET ERROR ${data.previewError}`);
});
let theme: "light" | "dark" = "light";
let bridge: AppBridge | null = null;

async function show(name: string): Promise<void> {
  const scenario = SCENARIOS[name];
  const frame = document.getElementById("frame") as HTMLIFrameElement;
  // A brand-new iframe each time (like a host: one fresh frame per tool call).
  const fresh = document.createElement("iframe");
  fresh.id = "frame";
  fresh.title = `${scenario.page} widget`;
  frame.replaceWith(fresh);
  fresh.setAttribute("sandbox", "allow-scripts");

  bridge = new AppBridge(null, { name: "PreviewHost", version: "1.0.0" }, { serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } }, {
    hostContext: { theme, displayMode: "inline" },
  });
  bridge.oncalltool = async (params) => {
    say(`callServerTool ${params.name} ${JSON.stringify(params.arguments)}`);
    return callTool(params.name, params.arguments ?? {});
  };
  bridge.onupdatemodelcontext = async (params) => {
    say(`updateModelContext ${JSON.stringify(params.content)}`);
    return {};
  };
  bridge.onmessage = async (params) => {
    say(`sendMessage ${JSON.stringify(params)}`);
    return {};
  };
  bridge.onsizechange = ({ height }) => {
    if (height) fresh.style.height = `${height}px`;
  };
  bridge.oninitialized = async () => {
    say(`${scenario.page}: initialized; sending input and result of ${scenario.tool}`);
    await bridge!.sendToolInput({ arguments: scenario.input });
    await bridge!.sendToolResult({ content: [{ type: "text", text: "text fallback" }], structuredContent: scenario.result() as Record<string, unknown> });
  };
  // Listen BEFORE the page loads: the widget sends ui/initialize as soon as
  // its script runs. (The iframe's WindowProxy stays the same when srcdoc
  // navigates it, so the transport still recognises its messages.)
  await bridge.connect(new PostMessageTransport(fresh.contentWindow!, fresh.contentWindow!));
  fresh.srcdoc = WIDGET_PAGES[scenario.page].replace("<head>", `<head>${CSP}${ERROR_REPORTER}`);
}

document.querySelectorAll<HTMLButtonElement>("[data-scenario]").forEach((b) => b.addEventListener("click", () => show(b.dataset.scenario!)));
document.getElementById("theme")!.addEventListener("click", () => {
  theme = theme === "light" ? "dark" : "light";
  document.body.dataset.theme = theme;
  say(`host theme -> ${theme}`);
  void bridge?.sendHostContextChange({ theme });
});
document.getElementById("fail")!.addEventListener("click", () => {
  failNextOrder = true;
  say("next create_order will fail (mock)");
});
(window as unknown as { previewShow: typeof show }).previewShow = show;
void show("orders");

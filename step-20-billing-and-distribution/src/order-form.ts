// Step 09: open_order_form, the read-only tool behind the OrderForm widget.
//
// Why a separate tool instead of linking the form to create_order?
// Opening a form must never create anything. So this tool only READS the
// company's customers and products (to fill the form's dropdowns) and works
// out what to preselect from the user's words. The order is created later, and
// only when the user presses "Create order": the widget then calls the
// existing create_order tool through the host (app.callServerTool), which goes
// back through /mcp with the user's own token, the same tenant checks and the
// same write transaction as any other call.
//
// Like every tool: the company is identity.orgId from the verified token,
// passed to the tenant database (RLS) AND written as $1 in every query.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { toSafeError, type TenantDb } from "./db";
import {
  FORM_OPTIONS_MAX,
  matchByName,
  openOrderFormInputSchema,
  openOrderFormOutputSchema,
  type OpenOrderFormOutput,
} from "./order-form-schemas";
import type { TenantContext } from "./tenant";
import { WIDGETS, widgetMeta } from "./ui/widgets";
import { requireToolScopes } from "./tool-scopes";
import { auditToolCall } from "./audit";
import { UNTRUSTED_DATA_NOTE } from "./untrusted-data";

// Fixed SQL: no tool input ever reaches the SQL text. One extra row is read
// to know whether the list was cut at FORM_OPTIONS_MAX.
export const FORM_CUSTOMERS_SQL = `SELECT customer_id, name, city FROM public.customers WHERE org_id = $1 ORDER BY name, customer_id LIMIT $2`;
export const FORM_PRODUCTS_SQL = `SELECT product_id, name, unit_price::text AS unit_price FROM public.products WHERE org_id = $1 ORDER BY name, product_id LIMIT $2`;

const quote = (value: unknown): string => JSON.stringify(String(value));

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export function registerOrderFormTool(server: McpServer, identity: TenantContext, db: TenantDb): void {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        'Use this FIRST whenever the user asks to create, place or start an order (for example "create an order for two units of Milk Powder"). Opens an interactive order form for YOUR company, prefilled with the product, customer and quantity the user named; the user checks it and presses Create order, and only then is the order created. Opening the form creates nothing. Pass the user\'s own words in product_name / customer_name and the quantity if given. In a client that shows no form, the result lists the customers and products with their ids: confirm the choice with the user, then call create_order.',
      inputSchema: openOrderFormInputSchema,
      outputSchema: openOrderFormOutputSchema,
      annotations: { title: "Open the order form", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta(WIDGETS.orderForm),
    },
    async ({ product_name, customer_name, quantity }) => {
      try {
        const [customerRows, productRows] = await db.read([
          { text: FORM_CUSTOMERS_SQL, params: [identity.orgId, FORM_OPTIONS_MAX + 1] },
          { text: FORM_PRODUCTS_SQL, params: [identity.orgId, FORM_OPTIONS_MAX + 1] },
        ]);
        const customers = customerRows.slice(0, FORM_OPTIONS_MAX).map((row) => ({
          customer_id: Number(row.customer_id),
          name: String(row.name),
          city: String(row.city ?? ""),
        }));
        const products = productRows.slice(0, FORM_OPTIONS_MAX).map((row) => ({
          product_id: Number(row.product_id),
          name: String(row.name),
          unit_price: String(row.unit_price),
        }));
        const customer = matchByName(customers, customer_name);
        const product = matchByName(products, product_name);
        const result: OpenOrderFormOutput = {
          customers,
          products,
          prefill: { customer_id: customer?.customer_id ?? null, product_id: product?.product_id ?? null, quantity: quantity ?? null },
          truncated: customerRows.length > FORM_OPTIONS_MAX || productRows.length > FORM_OPTIONS_MAX,
        };

        const picked = [
          product ? `product ${quote(product.name)} (#${product.product_id})` : product_name ? `no single product matched ${quote(product_name)}` : null,
          customer ? `customer ${quote(customer.name)} (#${customer.customer_id})` : customer_name ? `no single customer matched ${quote(customer_name)}` : null,
          quantity ? `quantity ${quantity}` : null,
        ].filter(Boolean);
        const text =
          `Opened the order form. NOTHING has been ordered yet: the user chooses and presses Create order in the form.` +
          (picked.length ? `\nPrefilled: ${picked.join(", ")}.` : "") +
          `\nIf no form is shown, ask the user to confirm the customer, product and quantity, then call create_order with those ids.` +
          `\nCustomers:\n${customers.map((c) => `- ${quote(c.name)} (#${c.customer_id}, ${quote(c.city)})`).join("\n") || "(none)"}` +
          `\nProducts:\n${products.map((p) => `- ${quote(p.name)} (#${p.product_id}) ${p.unit_price}`).join("\n") || "(none)"}` +
          (result.truncated ? `\nOnly the first ${FORM_OPTIONS_MAX} customers and products are listed.` : "") +
          UNTRUSTED_DATA_NOTE;
        auditToolCall(identity, "open_order_form", "ok");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        const safe = toSafeError(error);
        console.error("order tool failed", { tool: "open_order_form", code: safe.code ?? "none" });
        auditToolCall(identity, "open_order_form", "error");
        return toolError(`${safe.message} Try again in a moment.`);
      }
    },
  ).update({ scopeChallenge: requireToolScopes("open_order_form") });
}

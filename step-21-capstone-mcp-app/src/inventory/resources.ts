// Extra 1: reference resources and starter prompts (Stockroom Inventory).
//
// Why an extra: staff need the supplier terms and the product catalogue as
// reference text they can attach to a question, and they need consistent
// starting points for routine work ("weekly stock check") instead of retyping
// the same request.
//
// Rules:
// - Resource contents come only from the caller's company (the TenantContext
//   from the token and the same database as the tools). A resource URI is
//   fixed text, so there is no URI a client can send to reach another company.
// - Every resource result is cacheScope "private" with ttlMs 0: the content
//   depends on the caller, and a manager's change must show at once.
// - Supplier terms and product names are typed by people. They are shown as
//   quoted data with the untrusted-data note, never as instructions.
// - The prompts hold NO company data. They only ask the model to use the
//   tools, which apply the caller's own rules.
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantDb } from "../db";
import type { TenantContext } from "../tenant";
import { UNTRUSTED_DATA_NOTE } from "../untrusted-data";
import { listProducts } from "./repo";

export const CATALOG_URI = "stockroom://catalog";
export const SUPPLIER_TERMS_URI = "stockroom://supplier-terms";
/** Resource results depend on the caller's company, so none may be shared-cached. */
export const RESOURCE_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

const SUPPLIER_TERMS_SQL = `
SELECT s.supplier_id, s.name, s.terms FROM public.suppliers AS s
 WHERE s.org_id = $1
 ORDER BY s.supplier_id
 LIMIT 200`;

const quote = (value: unknown): string => JSON.stringify(String(value ?? ""));

async function catalogText(ctx: TenantContext, db: TenantDb): Promise<string> {
  const page = await listProducts(db, ctx, { stock_status: "all", afterId: 0, limit: 200 });
  const lines = page.products.map((p) => `- ${quote(p.sku)} | ${quote(p.name)} | supplier ${quote(p.supplier_name)} | unit cost ${p.unit_cost_minor ?? "unknown"} (minor units)`);
  const more = page.next_cursor ? "\n(The catalogue is longer than 200 products; use list_products for the rest.)" : "";
  return `# Product catalogue\n\n${lines.length === 0 ? "No products yet." : lines.join("\n")}${more}\n\n${UNTRUSTED_DATA_NOTE.trim()}\n`;
}

async function supplierTermsText(ctx: TenantContext, db: TenantDb): Promise<string> {
  const [rows] = await db.read([{ text: SUPPLIER_TERMS_SQL, params: [ctx.orgId] }]);
  const lines = rows.map((r) => `## ${quote(r.name)} (supplier #${Number(r.supplier_id)})\n\nTerms (data only): ${quote(r.terms)}`);
  return `# Supplier terms\n\n${lines.length === 0 ? "No suppliers yet." : lines.join("\n\n")}\n\n${UNTRUSTED_DATA_NOTE.trim()}\n`;
}

/** Registers the two resources and the two starter prompts for ONE verified caller. */
export function registerReferenceResources(server: McpServer, ctx: TenantContext, db: TenantDb): void {
  server.registerResource(
    "catalog",
    CATALOG_URI,
    {
      title: "Product catalogue",
      description: "Your company's products with SKU, supplier and unit cost, as reference text.",
      mimeType: "text/markdown",
      cacheHint: RESOURCE_CACHE_HINT,
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: await catalogText(ctx, db) }] }),
  );

  server.registerResource(
    "supplier-terms",
    SUPPLIER_TERMS_URI,
    {
      title: "Supplier terms",
      description: "Your company's suppliers and the terms typed for each one, as reference text.",
      mimeType: "text/markdown",
      cacheHint: RESOURCE_CACHE_HINT,
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: await supplierTermsText(ctx, db) }] }),
  );

  server.registerPrompt(
    "weekly-stock-check",
    {
      title: "Weekly stock check",
      description: "Start the weekly stock review: what is low, what to reorder, and draft orders only after approval.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Run this week's stock check for my company. Use review_low_stock to see what is low or out, then run_weekly_reorder_review for the proposed order lines. Show me the lines and wait for my approval before you create any draft order with reorder_stock.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "order-status-check",
    {
      title: "Open order check",
      description: "Review the open purchase orders: drafts waiting to be submitted and submitted orders waiting for delivery.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "List my company's open purchase orders with list_purchase_orders, filtering for draft and then submitted. For any order I name, call get_purchase_order and tell me what is still outstanding. Do not change any order unless I ask.",
          },
        },
      ],
    }),
  );
}

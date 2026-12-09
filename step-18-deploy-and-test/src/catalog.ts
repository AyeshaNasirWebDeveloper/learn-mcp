// Step 18: list_products, a plain read of YOUR company's product catalog,
// optionally for one category.
//
// Why it exists: the manual evals asked "what do we sell in the category of
// beverages?". find_products searches by MEANING (and needs embeddings), the
// business questions only aggregate sales, and open_order_form lists products
// without their category. Nothing could simply list the catalog by category,
// so clients guessed from sales rows and gave incomplete lists. This tool
// answers that question exactly, from the products and categories tables.
//
// Tenant rules, as everywhere: the company is identity.orgId from the verified
// token, used for row-level security (TenantDb) AND as $1 in every query. The
// category name is a bound parameter ($2), never part of the SQL text.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toSafeError, type TenantDb } from "./db";
import type { TenantContext } from "./tenant";
import { requireToolScopes } from "./tool-scopes";
import { auditToolCall } from "./audit";
import { UNTRUSTED_DATA_NOTE } from "./untrusted-data";

export const CATALOG_MAX = 50;

export const listProductsInputSchema = z.object({
  category: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .optional()
    .describe('One category name, for example "Beverages" (case does not matter). Leave it out to list every product.'),
  limit: z.number().int().min(1).max(CATALOG_MAX).default(CATALOG_MAX).describe(`How many products at most (1-${CATALOG_MAX}, default ${CATALOG_MAX}).`),
});

export const listProductsOutputSchema = z.object({
  category: z.string().nullable(),
  category_found: z.boolean(),
  categories: z.array(z.string()),
  products: z.array(
    z.object({
      product_id: z.number().int(),
      name: z.string(),
      category: z.string(),
      unit_price: z.string(),
    }),
  ),
  truncated: z.boolean(),
});

// Fixed SQL. Composite joins on (org_id, id), like every other query.
export const CATALOG_CATEGORIES_SQL = `SELECT name FROM public.categories WHERE org_id = $1 ORDER BY name`;
export const CATALOG_PRODUCTS_SQL = `
SELECT p.product_id, p.name, c.name AS category, p.unit_price::text AS unit_price
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1 AND ($2::text IS NULL OR lower(c.name) = lower($2::text))
ORDER BY c.name, p.name, p.product_id
LIMIT $3`;

const quote = (value: unknown): string => JSON.stringify(String(value));

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

export function registerCatalogTools(server: McpServer, identity: TenantContext, db: TenantDb): void {
  server.registerTool(
    "list_products",
    {
      title: "List products",
      description:
        'Use this to LIST the products YOUR company sells, all of them or one category (for example "what do we sell in Beverages?", "list our dairy products with their ids"). Returns every matching product with its id, name, category and current price (PKR), plus the list of category names. It is an exact list from the catalog, not a search: for "do we have something for ..." descriptions use find_products, and for sales figures use get_sales_summary.',
      inputSchema: listProductsInputSchema,
      outputSchema: listProductsOutputSchema,
      annotations: { title: "List products", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("list_products"),
    },
    async ({ category, limit }) => {
      try {
        const [categoryRows, productRows] = await db.read([
          { text: CATALOG_CATEGORIES_SQL, params: [identity.orgId] },
          // One extra row tells us whether the list was cut at the limit.
          { text: CATALOG_PRODUCTS_SQL, params: [identity.orgId, category ?? null, limit + 1] },
        ]);
        const categories = categoryRows.map((row) => String(row.name));
        const wanted = category ?? null;
        const categoryFound = wanted === null || categories.some((name) => name.toLowerCase() === wanted.toLowerCase());
        const products = productRows.slice(0, limit).map((row) => ({
          product_id: Number(row.product_id),
          name: String(row.name),
          category: String(row.category),
          unit_price: String(row.unit_price),
        }));
        const truncated = productRows.length > limit;
        const result = { category: wanted, category_found: categoryFound, categories, products, truncated };

        const header = !categoryFound
          ? `There is no category named ${quote(wanted)} in your catalog. Categories: ${categories.map(quote).join(", ") || "(none)"}. Tell the user and offer one of these.`
          : `${products.length} product(s)${wanted ? ` in ${quote(products[0]?.category ?? wanted)}` : ""}, the complete list${truncated ? ` up to the limit of ${limit} (more exist: call again with a larger limit or a category)` : ""}:`;
        const lines = products.map((p) => `- #${p.product_id} ${quote(p.name)} [${quote(p.category)}] ${p.unit_price}`);
        const text = `${header}${lines.length ? `\n${lines.join("\n")}` : ""}${categoryFound && !wanted ? `\nCategories: ${categories.map(quote).join(", ")}.` : ""}${UNTRUSTED_DATA_NOTE}`;
        auditToolCall(identity, "list_products", "ok");
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (error) {
        const safe = toSafeError(error);
        console.error("catalog tool failed", { tool: "list_products", code: safe.code ?? "none" });
        auditToolCall(identity, "list_products", "error");
        return toolError(`${safe.message} Try again in a moment.`);
      }
    },
  );
}

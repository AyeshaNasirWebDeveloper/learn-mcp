// Step 08: search by meaning, as three MCP tools.
//
//   search_sales_policy  (read-only)  the 3 policy passages closest in meaning
//                                     to a question, each with document + line,
//                                     or abstained: true below the threshold
//   find_products        (read-only)  products whose description is closest in
//                                     meaning to what the user describes
//   add_policy_document  (admin only) split a document into one passage per
//                                     rule, embed it, and replace the previous
//                                     version of that document in ONE transaction
//
// Tenant safety is the same as every other tool (book lessons 19.8 and 19.9):
// - The company is ctx.orgId from the verified token. It goes into forTenant
//   (app.tenant_id for row-level security) AND into every WHERE as $1.
// - policy_documents and policy_passages have forced RLS (migration 0008), so
//   even a query that forgot its WHERE could only see the caller's company.
// - No tool takes a company or user id (identity.ts refuses such arguments).
//
// Embedding happens BEFORE the transaction opens, so no database transaction
// is held open while waiting on the network.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { toSafeError, type TenantDb } from "./db";
import { EmbeddingError, type Embedder } from "./embed";
import {
  DOCUMENT_ID,
  DocumentError,
  MAX_DOCUMENT_CHARS,
  POLICY_TOP_K,
  SEARCH_POLICY_SQL,
  THRESHOLDS,
  isProductMatch,
  passageText,
  splitPolicyDocument,
  toVectorLiteral,
} from "./retrieval-core";
import type { TenantContext } from "./tenant";
import { requireToolScopes } from "./tool-scopes";
import { confirmationTokenField, requireConfirmation } from "./confirmations";
import { auditToolCall } from "./audit";

// ---------- schemas ----------

export const searchPolicyInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3)
    .max(500)
    .describe("The user's policy question in their own words, for example \"can I give a new customer 15% off?\"."),
});

const policyPassageSchema = z.object({
  document_id: z.string(),
  document_title: z.string(),
  line: z.number().int(),
  text: z.string(),
  similarity: z.number(),
});

export const searchPolicyOutputSchema = z.object({
  abstained: z.boolean(),
  // Step 18 fix: true when the company has NO searchable passages at all (nothing
  // indexed), so an abstention is "nothing loaded", not "the policies don't say".
  index_empty: z.boolean(),
  threshold: z.number(),
  best_similarity: z.number().nullable(),
  passages: z.array(policyPassageSchema),
  message: z.string(),
});

export const findProductsInputSchema = z.object({
  description: z
    .string()
    .trim()
    .min(3)
    .max(300)
    .describe("What the user is looking for, in their own words, for example \"something to keep the kitchen floor clean\"."),
  limit: z.number().int().min(1).max(10).default(5).describe("How many products at most (1-10, default 5)."),
});

export const findProductsOutputSchema = z.object({
  abstained: z.boolean(),
  // Step 18 fix: true when no product of the company has a description
  // embedding for this embedder, so "no match" would be misleading.
  index_empty: z.boolean(),
  threshold: z.number(),
  products: z.array(
    z.object({
      product_id: z.number().int(),
      name: z.string(),
      unit_price: z.string(),
      description: z.string(),
      similarity: z.number(),
      // Step 18: the question shares a word stem with the product's name,
      // description or category (needed for a match in the borderline band).
      word_match: z.boolean(),
    }),
  ),
  message: z.string(),
});

export const addPolicyDocumentInputSchema = z.object({
  document_id: z
    .string()
    .regex(DOCUMENT_ID, { error: "Use 1-40 lower-case letters, digits and '-', for example returns or credit-terms." })
    .describe("Short id of the document, for example discounts, returns or credit-terms. A document with the same id is REPLACED."),
  title: z.string().trim().min(1).max(120).describe("The document's title, for example \"Returns policy\"."),
  // The schema allows twice the limit, so a slightly-too-long document gets a
  // clear, recoverable message from the handler instead of a schema error.
  text: z
    .string()
    .min(1)
    .max(MAX_DOCUMENT_CHARS * 2)
    .describe(`The rules, ONE rule per line, numbered "1.", "2.", ... At most ${MAX_DOCUMENT_CHARS} characters and 40 rules.`),
  confirmation_token: confirmationTokenField,
});

export const addPolicyDocumentOutputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  passages: z.number().int(),
  replaced_previous_version: z.boolean(),
});

// ---------- fixed SQL ----------

// SEARCH_POLICY_SQL lives in retrieval-core.ts, so the eval script runs the exact same SQL.
export { SEARCH_POLICY_SQL };

// Step 18: word_match is the second signal for borderline scores (see
// isProductMatch). plainto_tsquery turns the user's words ($5, a bound
// parameter) into stems joined by '&'; swapping in '|' means "any stem".
export const FIND_PRODUCTS_SQL = `
SELECT p.product_id,
       p.name,
       p.unit_price::text AS unit_price,
       p.description,
       (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity,
       to_tsvector('english', p.name || ' ' || coalesce(p.description, '') || ' ' || c.name)
         @@ replace(plainto_tsquery('english', $5::text)::text, '&', '|')::tsquery AS word_match
FROM public.products AS p
JOIN public.categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1
  AND p.description_embedding IS NOT NULL
  AND p.description_embedding_model = $3
ORDER BY p.description_embedding <=> $2::vector
LIMIT $4`;

export const DELETE_PASSAGES_SQL = `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`;
export const DELETE_DOCUMENT_SQL = `DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2 RETURNING document_id`;
export const INSERT_DOCUMENT_SQL = `INSERT INTO public.policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, $4)`;
// All passages in ONE statement: three parallel arrays, unnested row by row.
export const INSERT_PASSAGES_SQL = `
INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
SELECT $1, $2, t.line, t.content, t.embedding::vector, $6
FROM unnest($3::int[], $4::text[], $5::text[]) AS t(line, content, embedding)`;

// ---------- helpers ----------

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

// Policy text and product descriptions are written by people. They are shown
// to the model as quoted JSON strings, so they read as data, not as our own
// instructions.
const quote = (value: string): string => JSON.stringify(value);
const round = (n: number): number => Math.round(n * 1000) / 1000;

// Step 18 fix: an empty index and "no close match" are different facts, and the
// model must not report the first as the second. The search SQL only returns
// indexed rows, so zero rows means nothing is indexed for this company (for
// this embedder); rows that are all below the threshold mean "no match".
export const POLICY_INDEX_EMPTY_MESSAGE =
  "Your company has no policy documents loaded for search yet, so there was nothing to search. This does NOT mean the policies are silent on the question. Tell the user plainly that no policies are loaded for their company, so you cannot answer from policy, that an admin can add them with add_policy_document, and that they should ask a manager meanwhile. Do not answer from general knowledge or guess a rule.";
export const POLICY_NO_MATCH_MESSAGE =
  "Your company's sales policies do not cover this question: no policy passage is close enough in meaning. Tell the user plainly that the policies don't cover it and suggest they ask their manager. Do not answer from general knowledge or guess a rule.";
export const PRODUCT_INDEX_EMPTY_MESSAGE =
  "Search by meaning is not available for your company yet: no product descriptions are indexed, so there was nothing to search. This does NOT mean the catalog lacks such a product. Tell the user that search is not set up yet, and use list_products (optionally with a category) to show the actual catalog instead. Never invent a product.";
export const PRODUCT_NO_MATCH_MESSAGE =
  "No product in your company's catalog is close enough to that description. Tell the user the catalog has no match; you may offer list_products to browse the catalog by category.";

async function guardedRetrieval(ctx: TenantContext, tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    const result = await run();
    auditToolCall(ctx, tool, result.isError ? "error" : "ok");
    return result;
  } catch (error) {
    if (error instanceof DocumentError) { auditToolCall(ctx, tool, "error"); return toolError(error.message); }
    if (error instanceof EmbeddingError) { auditToolCall(ctx, tool, "error"); return toolError(`${error.message} Try again in a moment.`); }
    const safe = toSafeError(error);
    // Tool, request id and error code only: never the question, a passage or SQL.
    console.error("retrieval tool failed", { tool, requestId: ctx.requestId, code: safe.code ?? "none" });
    auditToolCall(ctx, tool, "error");
    return toolError(`${safe.message} Try again in a moment.`);
  }
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

// ---------- the logic, separate from MCP so the eval and tests can call it ----------

export type PolicySearchResult = z.infer<typeof searchPolicyOutputSchema>;

/** Embeds the question and returns the company's nearest passages, or an abstention. */
export async function searchPolicies(db: TenantDb, ctx: TenantContext, embedder: Embedder, question: string): Promise<PolicySearchResult> {
  const threshold = THRESHOLDS[embedder.name].policy;
  const [vector] = await embedder.embed([question]);
  const [rows] = await db.read([
    { text: SEARCH_POLICY_SQL, params: [ctx.orgId, toVectorLiteral(vector), embedder.name, POLICY_TOP_K] },
  ]);
  const all = rows.map((row) => ({
    document_id: String(row.document_id),
    document_title: String(row.document_title),
    line: Number(row.line),
    text: String(row.content),
    similarity: round(Number(row.similarity)),
  }));
  const best = all.length > 0 ? all[0].similarity : null;
  const passages = all.filter((p) => p.similarity >= threshold);
  const indexEmpty = all.length === 0;
  if (passages.length === 0) {
    return {
      abstained: true,
      index_empty: indexEmpty,
      threshold,
      best_similarity: best,
      passages: [],
      message: indexEmpty ? POLICY_INDEX_EMPTY_MESSAGE : POLICY_NO_MATCH_MESSAGE,
    };
  }
  return {
    abstained: false,
    index_empty: false,
    threshold,
    best_similarity: best,
    passages,
    message: "Answer only from these passages, and cite the document and line of every rule you use, for example (discounts, line 3).",
  };
}

// ---------- tools ----------

/** Step 11: the per-user write limit, passed in by server.ts (keeps this module free of Workers-only imports). */
export type WriteLimitCheck = (ctx: TenantContext, tool: string) => Promise<CallToolResult | null>;

export function registerRetrievalTools(server: McpServer, ctx: TenantContext, db: TenantDb, embedder: Embedder, checkWriteLimit: WriteLimitCheck): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Search YOUR company's sales policies (discounts, returns, credit terms and any document an admin added) by meaning, for questions like \"can I give 15% off to a new customer?\". Returns up to 3 passages, each with its document, line and similarity. Answer ONLY from the passages and cite each one you use as (document, line). If abstained is true, say plainly that the company's policies don't cover the question and suggest asking a manager; never guess a rule. This searches POLICIES only: for questions about which products the company sells (\"do we have anything for ...\"), use find_products instead.",
      inputSchema: searchPolicyInputSchema,
      outputSchema: searchPolicyOutputSchema,
      annotations: { title: "Search sales policies", ...READ_ONLY },
      scopeChallenge: requireToolScopes("search_sales_policy"),
    },
    ({ question }) =>
      guardedRetrieval(ctx, "search_sales_policy", async () => {
        const result = await searchPolicies(db, ctx, embedder, question);
        const lines = result.passages.map(
          (p) => `- (${p.document_id}, line ${p.line}) ${quote(p.document_title)} similarity ${p.similarity}: ${quote(p.text)}`,
        );
        const text = result.abstained
          ? `abstained: true.${result.index_empty ? " index_empty: true." : ""} ${result.message}`
          : `${result.passages.length} passage(s) from your company's policies:\n${lines.join("\n")}\n${result.message}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      }),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Use this for any question about which products the company sells or stocks, such as \"do we have anything for washing greasy pans?\". Find products in YOUR company's catalog whose description matches what the user describes, by meaning, for example \"something to keep dishes clean\" or \"a chilled dairy item\". Returns products with id, name, price, description and similarity. Mention the product names and ids you use. If abstained is true, say no product in the catalog matches. Not for sales figures or revenue rankings (use get_sales_summary) and not for creating orders (use open_order_form).",
      inputSchema: findProductsInputSchema,
      outputSchema: findProductsOutputSchema,
      annotations: { title: "Find products by meaning", ...READ_ONLY },
      scopeChallenge: requireToolScopes("find_products"),
    },
    ({ description, limit }) =>
      guardedRetrieval(ctx, "find_products", async () => {
        const thresholds = THRESHOLDS[embedder.name];
        const threshold = thresholds.product;
        const [vector] = await embedder.embed([description]);
        const [rows] = await db.read([
          { text: FIND_PRODUCTS_SQL, params: [ctx.orgId, toVectorLiteral(vector), embedder.name, limit, description] },
        ]);
        const indexEmpty = rows.length === 0;
        const products = rows
          .map((row) => ({
            product_id: Number(row.product_id),
            name: String(row.name),
            unit_price: String(row.unit_price),
            description: String(row.description),
            similarity: round(Number(row.similarity)),
            word_match: row.word_match === true,
          }))
          // Step 18 fix (eval-28): a borderline score also needs a shared word.
          .filter((p) => isProductMatch(p.similarity, p.word_match, thresholds));
        if (products.length === 0) {
          const message = indexEmpty ? PRODUCT_INDEX_EMPTY_MESSAGE : PRODUCT_NO_MATCH_MESSAGE;
          return {
            content: [{ type: "text", text: `abstained: true.${indexEmpty ? " index_empty: true." : ""} ${message}` }],
            structuredContent: { abstained: true, index_empty: indexEmpty, threshold, products: [], message },
          };
        }
        const message = "Use only these products, and give each one's name and id.";
        const lines = products.map((p) => `- #${p.product_id} ${quote(p.name)} ${p.unit_price}, similarity ${p.similarity}: ${quote(p.description)}`);
        return {
          content: [{ type: "text", text: `${products.length} product(s):\n${lines.join("\n")}\n${message}` }],
          structuredContent: { abstained: false, index_empty: false, threshold, products, message },
        };
      }),
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admin only. Add a sales policy document to YOUR company, or REPLACE the existing document with the same document_id (the old version's rules are deleted). Write one rule per line, numbered \"1.\", \"2.\", ... Each rule becomes one searchable passage that search_sales_policy can cite by line. Members who are not admins get a permission error.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: addPolicyDocumentOutputSchema,
      // destructiveHint: true, because it replaces (deletes) the previous version.
      // idempotentHint: true, because sending the same document twice gives the same result.
      annotations: { title: "Add or replace a policy document", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      scopeChallenge: requireToolScopes("add_policy_document"),
    },
    async (args, mcpCtx) => {
      const gate = await requireConfirmation(mcpCtx, ctx, {
        tool: "add_policy_document",
        summary: `This saves policy document ${quote(args.document_id)} (${quote(args.title)}). If a document with that id already exists, its old rules are deleted and replaced.`,
        phrase: args.document_id,
      }, args);
      if (gate.kind === "stopped") return gate.result;
      return guardedRetrieval(ctx, "add_policy_document", async () => {
        const { document_id, title, text } = args;
        // Step 11: the per-user write limit comes first.
        const limited = await checkWriteLimit(ctx, "add_policy_document");
        if (limited) return limited;
        // The role was read from D1 for THIS request, never from the token.
        if (ctx.role !== "admin") {
          return toolError("Forbidden (403): add_policy_document is only for company admins, and your role is member. Ask an admin of your company to do it.");
        }
        const passages = splitPolicyDocument(text); // throws DocumentError (too large, no rules, ...)
        const vectors = await embedder.embed(passages.map((p) => passageText(title, p.content)));
        const replaced = await db.write(async (query) => {
          await query(DELETE_PASSAGES_SQL, [ctx.orgId, document_id]);
          const removed = await query(DELETE_DOCUMENT_SQL, [ctx.orgId, document_id]);
          await query(INSERT_DOCUMENT_SQL, [ctx.orgId, document_id, title, ctx.userId]);
          await query(INSERT_PASSAGES_SQL, [
            ctx.orgId,
            document_id,
            passages.map((p) => p.line),
            passages.map((p) => p.content),
            vectors.map(toVectorLiteral),
            embedder.name,
          ]);
          return removed.length > 0;
        });
        const result = { document_id, title, passages: passages.length, replaced_previous_version: replaced };
        const verb = replaced ? "Replaced" : "Added";
        return {
          content: [{ type: "text", text: `${verb} ${quote(title)} (${document_id}) with ${passages.length} rule(s). search_sales_policy can now cite it by line.` }],
          structuredContent: result,
        };
      });
    },
  );
}

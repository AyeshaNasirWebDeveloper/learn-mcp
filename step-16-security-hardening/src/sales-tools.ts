// The three read-only sales tools: describe_schema, answer_business_question and
// compare_designs.
//
// - The company is identity.orgId, verified from the access token in
//   identity.ts. No tool input names a company or user; unknown extra arguments
//   are simply never read.
// - Every database call goes through `run`, which in production is
//   runReadOnly() from db.ts: one READ ONLY transaction with a statement
//   timeout. Tests pass a fake `run` to check the SQL and parameters.
// - Any database failure becomes a fixed, safe message (toSafeError).
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { FLAT_QUESTIONS, buildComparePlan, compareFindings, type AnomalyKind, type Row } from "./compare";
import { toSafeError, type ReadQuery } from "./db";
import type { TenantContext } from "./tenant";
import { QUESTIONS, buildQuestionQuery } from "./questions";
import { UNTRUSTED_DATA_NOTE } from "./untrusted-data";
import { auditToolCall } from "./audit";
import {
  answerQuestionInputSchema,
  answerQuestionOutputSchema,
  compareDesignsInputSchema,
  compareDesignsOutputSchema,
  describeSchemaInputSchema,
  describeSchemaOutputSchema,
} from "./sales-schemas";
import { COLUMNS_QUERY, CONSTRAINTS_QUERY, shapeSchema } from "./schema-info";
import { requireToolScopes } from "./tool-scopes";

/** Runs fixed queries in one read-only transaction and returns each one's rows. */
export type ReadRunner = (queries: ReadQuery[]) => Promise<Record<string, unknown>[][]>;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** Keeps only JSON-friendly cell values (strings, numbers, null). */
function cleanRow(row: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = value === null || typeof value === "number" || typeof value === "string" ? value : String(value);
  }
  return out;
}

async function guardedDb(ctx: TenantContext, tool: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    const result = await run();
    auditToolCall(ctx, tool, result.isError ? "error" : "ok");
    return result;
  } catch (error) {
    const safe = toSafeError(error);
    // Only the tool name and the Postgres error code are logged.
    console.error("sales tool failed", { tool, code: safe.code ?? "none" });
    auditToolCall(ctx, tool, "error");
    return toolError(`${safe.message} Try again in a moment; if it keeps failing, ask a narrower question (a shorter date range).`);
  }
}

const formatRows = (rows: Row[]): string =>
  rows.length === 0 ? "(no rows)" : rows.map((row) => `- ${Object.values(row).map((v) => String(v)).join(" | ")}`).join("\n");

export function registerSalesTools(server: McpServer, identity: TenantContext, run: ReadRunner): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database design: each table's purpose, its columns and its keys (primary keys, foreign keys, unique and check constraints), including the original flat spreadsheet table. Returns structure only, no business data. Use it to explain the schema or normalization; use answer_business_question for numbers.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: { title: "Describe the sales database", ...READ_ONLY },
      scopeChallenge: requireToolScopes("describe_schema"),
    },
    () =>
      guardedDb(identity, "describe_schema", async () => {
        const [columns, constraints] = await run([COLUMNS_QUERY, CONSTRAINTS_QUERY]);
        const tables = shapeSchema(columns, constraints);
        const text = tables
          .map(
            (table) =>
              `${table.name}: ${table.purpose}\n  columns: ${table.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}\n  keys: ${table.constraints.filter((c) => c.kind !== "check").map((c) => c.definition).join("; ")}`,
          )
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one of ten fixed sales questions for YOUR company from the normalized tables: monthly_revenue, top_products, best_customers, revenue_by_category, revenue_by_city, average_order_value, repeat_customers, products_never_sold, largest_orders, category_share_by_month. Optional date range (from inclusive, to exclusive, at most 366 days; default all of 2025) and a row limit (1-20, default 5) for ranked questions. Each question is a fixed, reviewed query; it never runs SQL you write. Money values are in PKR.",
      inputSchema: answerQuestionInputSchema,
      outputSchema: answerQuestionOutputSchema,
      annotations: { title: "Answer a business question", ...READ_ONLY },
      scopeChallenge: requireToolScopes("answer_business_question"),
    },
    ({ question, from, to, limit }) =>
      guardedDb(identity, "answer_business_question", async () => {
        // The company is the verified one from the token, always $1.
        const query = buildQuestionQuery(question, identity.orgId, { from, to, limit });
        const [rawRows] = await run([query]);
        const rows = rawRows.map(cleanRow);
        const text = `${question} (${QUESTIONS[question].description}) for ${from} up to ${to}:\n${formatRows(rows)}${UNTRUSTED_DATA_NOTE}`;
        return { content: [{ type: "text", text }], structuredContent: { question, from, to, rows } };
      }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized designs",
      description:
        "Run ONE of the ten business questions (same names, date range and limit as answer_business_question) twice for YOUR company: on the original flat spreadsheet (staging.flat_sales) and on the normalized tables, and explain the differences: a customer split across two cities, products crammed into one cell, a product with two prices, or a question the flat sheet cannot answer at all (products_never_sold). Use it to show why normalization matters.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: { title: "Compare flat and normalized designs", ...READ_ONLY },
      scopeChallenge: requireToolScopes("compare_designs"),
    },
    ({ question, from, to, limit }) =>
      guardedDb(identity, "compare_designs", async () => {
        // The company is the verified one from the token, always $1.
        const plan = buildComparePlan(question, identity.orgId, { from, to, limit });
        const results = (await run([...plan.queries, sheetRowsQuery(identity.orgId, from, to)])).map((rows) =>
          rows.map(cleanRow),
        );
        const [normalizedRows, flatRows] = results;
        const anomalies: Partial<Record<AnomalyKind, Row[]>> = {};
        plan.anomalyKinds.forEach((kind, index) => {
          anomalies[kind] = results[2 + index];
        });
        const sheetRows = Number(results[results.length - 1][0]?.sheet_rows ?? 0);
        const findings = compareFindings(question, flatRows, normalizedRows, anomalies, sheetRows === 0);
        const text = `${question}, flat sheet vs normalized tables, ${from} up to ${to}:\n${findings.map((line) => `- ${line}`).join("\n")}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            from,
            to,
            flat: { rows: flatRows, note: FLAT_QUESTIONS[question].note },
            normalized: { rows: normalizedRows },
            anomalies,
            findings,
          },
        };
      }),
  );
}

/** How many sheet rows the company has in the range (to say "nothing to compare"). */
function sheetRowsQuery(orgId: string, from: string, to: string): ReadQuery {
  return {
    text: `SELECT count(*) AS sheet_rows FROM staging.flat_sales AS f WHERE f.org_id = $1 AND f.order_date >= $2::date AND f.order_date < $3::date`,
    params: [orgId, from, to],
  };
}

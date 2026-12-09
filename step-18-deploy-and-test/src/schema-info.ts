// describe_schema: the design of the sales database, read from Postgres's own
// catalog (information_schema and pg_catalog). It returns METADATA only
// (tables, columns, keys), never a row of business data, so it is the same for
// every company and leaks nothing about anyone's sales.
import type { ReadQuery } from "./db";

/** The tables the model may describe, with a one-line purpose for each. */
export const DESCRIBED_TABLES = [
  { schema: "public", table: "customers", purpose: "One row per customer of a company: name, email and current city." },
  { schema: "public", table: "categories", purpose: "One row per product category of a company." },
  { schema: "public", table: "products", purpose: "The catalog: each product once, with its category and current price." },
  { schema: "public", table: "orders", purpose: "One row per order: which customer and on what date." },
  {
    schema: "public",
    table: "order_items",
    purpose: "One row per product in an order: quantity and the price charged at the time of sale (kept on purpose).",
  },
  {
    schema: "staging",
    table: "flat_sales",
    purpose: "The original spreadsheet, loaded as-is (not normalized). Kept only to show why normalization matters.",
  },
] as const;

const TABLE_FILTER = DESCRIBED_TABLES.map((_, index) => `($${index * 2 + 1}, $${index * 2 + 2})`).join(", ");
const TABLE_PARAMS = DESCRIBED_TABLES.flatMap(({ schema, table }) => [schema, table]);

/** Columns of the described tables, in table order. */
export const COLUMNS_QUERY: ReadQuery = {
  text: `
SELECT table_schema, table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE (table_schema, table_name) IN (${TABLE_FILTER})
ORDER BY table_schema, table_name, ordinal_position`,
  params: TABLE_PARAMS,
};

/** Primary keys, foreign keys, unique and check constraints of the described tables. */
export const CONSTRAINTS_QUERY: ReadQuery = {
  text: `
SELECT n.nspname                     AS table_schema,
       t.relname                     AS table_name,
       c.conname                     AS name,
       c.contype                     AS kind,
       pg_get_constraintdef(c.oid)   AS definition
FROM pg_catalog.pg_constraint AS c
JOIN pg_catalog.pg_class      AS t ON t.oid = c.conrelid
JOIN pg_catalog.pg_namespace  AS n ON n.oid = t.relnamespace
WHERE (n.nspname, t.relname) IN (${TABLE_FILTER})
  AND c.contype IN ('p', 'f', 'u', 'c')
ORDER BY n.nspname, t.relname, c.contype, c.conname`,
  params: TABLE_PARAMS,
};

const KIND: Record<string, "primary_key" | "foreign_key" | "unique" | "check"> = {
  p: "primary_key",
  f: "foreign_key",
  u: "unique",
  c: "check",
};

export type DescribedTable = {
  name: string;
  purpose: string;
  columns: { name: string; type: string; nullable: boolean }[];
  constraints: { kind: "primary_key" | "foreign_key" | "unique" | "check"; definition: string }[];
};

const KIND_LABELS = [
  { kind: "primary_key", label: "primary key", count: "PRIMARY KEY" },
  { kind: "foreign_key", label: "foreign keys", count: "FOREIGN KEY" },
  { kind: "unique", label: "unique", count: "UNIQUE" },
  { kind: "check", label: "check constraints", count: "CHECK" },
] as const;

/**
 * The text summary of describe_schema. Step 18 fix: the old summary listed only
 * "keys" and silently dropped CHECK constraints, so a client reading the text
 * concluded there were none (and that zero or negative quantities were
 * allowed). Every constraint kind now gets its own labelled line, with "none"
 * when a table really has none, and a first line with the counts read from
 * pg_constraint (never hard-coded), so an omission cannot read as an absence.
 */
export function formatSchemaText(tables: DescribedTable[]): string {
  const all = tables.flatMap((table) => table.constraints);
  const counts = KIND_LABELS.map(({ kind, count }) => `${all.filter((c) => c.kind === kind).length} ${count}`).join(", ");
  const header = `${tables.length} tables. Constraints read from pg_constraint: ${counts} (${all.length} total). Every constraint of every kind is listed below, CHECK constraints included.`;
  const body = tables.map((table) => {
    const lines = [
      `${table.name}: ${table.purpose}`,
      `  columns: ${table.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}`,
      ...KIND_LABELS.map(({ kind, label }) => {
        const defs = table.constraints.filter((c) => c.kind === kind).map((c) => c.definition);
        return `  ${label}: ${defs.length ? defs.join("; ") : "none"}`;
      }),
    ];
    return lines.join("\n");
  });
  return [header, ...body].join("\n");
}

/** Turns the two catalog results into one entry per table, in DESCRIBED_TABLES order. */
export function shapeSchema(
  columnRows: Record<string, unknown>[],
  constraintRows: Record<string, unknown>[],
): DescribedTable[] {
  return DESCRIBED_TABLES.map(({ schema, table, purpose }) => {
    const mine = (row: Record<string, unknown>) => row.table_schema === schema && row.table_name === table;
    return {
      name: `${schema}.${table}`,
      purpose,
      columns: columnRows.filter(mine).map((row) => ({
        name: String(row.column_name),
        type: String(row.data_type),
        nullable: row.is_nullable === "YES",
      })),
      constraints: constraintRows
        .filter(mine)
        .filter((row) => typeof row.kind === "string" && row.kind in KIND)
        .map((row) => ({ kind: KIND[String(row.kind)], definition: String(row.definition) })),
    };
  });
}

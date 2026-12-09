// Step 12: reading the order CSV. Pure functions, no Workers or database
// imports, so they are unit-tested directly and reused by the consumer.
//
// The format (one order with one line per CSV row, a header row first):
//
//   order_date,customer_id,product_id,quantity
//   2024-03-14,105,131,4
//
// Two kinds of problem, treated differently on purpose:
// - The FILE is wrong (no header, wrong columns, broken quotes, too big):
//   bulk_import_orders refuses the whole call, nothing is queued, and the error
//   says what to fix. These are cheap to find before any work starts.
// - A ROW is wrong (bad date, missing value, not a number): the row is
//   carried in its message and the consumer records it as FAILED with a reason,
//   while the good rows are imported. The model can then report exactly which
//   rows to fix.

export const IMPORT_COLUMNS = ["order_date", "customer_id", "product_id", "quantity"] as const;
/** Largest CSV text accepted in one call. It travels through the model's context. */
export const MAX_CSV_CHARS = 200_000;
/** Largest number of data rows in one import (40 messages of 50 rows). */
export const MAX_IMPORT_ROWS = 2_000;
/** Longest single line; keeps every queue message far below the 128 KB message limit. */
export const MAX_LINE_CHARS = 200;
export const MAX_QUANTITY = 10_000;
/** The earliest order date accepted (historical imports, but not nonsense). */
export const MIN_ORDER_DATE = "2000-01-01";

/** One data row as read from the file: its number (1 = first row after the header) and raw fields. */
export type RawRow = { n: number; f: string[] };

export type ParseResult = { ok: true; rows: RawRow[] } | { ok: false; error: string };

/**
 * Splits CSV text into records (RFC 4180 style: commas, double quotes, ""
 * inside quotes, CRLF or LF). Returns null when a quote is never closed.
 */
export function splitCsv(text: string): string[][] | null {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      field += ch;
    }
    i += 1;
  }
  if (quoted) return null;
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

const isBlank = (record: string[]): boolean => record.every((f) => f.trim() === "");

/**
 * Checks the whole file and returns its data rows, or one clear error.
 * Row-level checks are NOT done here (see validateRow).
 */
export function parseImportCsv(csv: string): ParseResult {
  if (csv.length > MAX_CSV_CHARS) {
    return { ok: false, error: `The CSV is ${csv.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller files and import each one.` };
  }
  const text = csv.replace(/^﻿/, "");
  if (text.trim() === "") return { ok: false, error: `The CSV is empty. Send a header row (${IMPORT_COLUMNS.join(",")}) and at least one data row.` };
  const longLine = text.split(/\r?\n/).findIndex((line) => line.length > MAX_LINE_CHARS);
  if (longLine !== -1) {
    return { ok: false, error: `Line ${longLine + 1} is longer than ${MAX_LINE_CHARS} characters. Each line must be one order: ${IMPORT_COLUMNS.join(",")}.` };
  }
  const records = splitCsv(text);
  if (records === null) return { ok: false, error: "The CSV has a quote (\") that is never closed. Fix the quoting and try again." };
  const nonBlank = records.filter((r) => !isBlank(r));
  const [header, ...data] = nonBlank;
  const got = (header ?? []).map((h) => h.trim().toLowerCase());
  const expected = IMPORT_COLUMNS as readonly string[];
  if (got.length !== expected.length || got.some((h, i) => h !== expected[i])) {
    return {
      ok: false,
      error: `The first row must be exactly this header: ${IMPORT_COLUMNS.join(",")}. Got: ${JSON.stringify(got.join(",").slice(0, 120))}.`,
    };
  }
  if (data.length === 0) return { ok: false, error: "The CSV has a header but no data rows. Add at least one order row." };
  if (data.length > MAX_IMPORT_ROWS) {
    return { ok: false, error: `The CSV has ${data.length} data rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it and import each part.` };
  }
  // Row numbers count data rows only (1 = first row after the header), so a
  // user can find a failed row in their spreadsheet as "row N + 1".
  return { ok: true, rows: data.map((f, index) => ({ n: index + 1, f: f.map((v) => v.trim()) })) };
}

export type ValidRow = { order_date: string; customer_id: number; product_id: number; quantity: number };
export type RowCheck = { ok: true; row: ValidRow } | { ok: false; reason: string };

const POSITIVE_INT = /^[1-9][0-9]{0,11}$/;

function isRealDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

/**
 * Checks ONE data row. `today` (YYYY-MM-DD, UTC) is passed in so tests are
 * stable. The reason is a short sentence the model can show the user.
 */
export function validateRow(fields: readonly string[], today: string): RowCheck {
  if (fields.length !== IMPORT_COLUMNS.length) {
    return { ok: false, reason: `Expected ${IMPORT_COLUMNS.length} values (${IMPORT_COLUMNS.join(",")}), found ${fields.length}.` };
  }
  const [order_date, customer, product, quantity] = fields.map((f) => f.trim());
  for (const [name, value] of [["order_date", order_date], ["customer_id", customer], ["product_id", product], ["quantity", quantity]] as const) {
    if (value === "") return { ok: false, reason: `Missing ${name}.` };
  }
  if (!isRealDate(order_date)) return { ok: false, reason: "order_date must be a real date written YYYY-MM-DD." };
  if (order_date < MIN_ORDER_DATE || order_date > today) {
    return { ok: false, reason: `order_date must be between ${MIN_ORDER_DATE} and today (${today}).` };
  }
  if (!POSITIVE_INT.test(customer)) return { ok: false, reason: "customer_id must be a whole number above 0." };
  if (!POSITIVE_INT.test(product)) return { ok: false, reason: "product_id must be a whole number above 0." };
  if (!POSITIVE_INT.test(quantity) || Number(quantity) > MAX_QUANTITY) {
    return { ok: false, reason: `quantity must be a whole number from 1 to ${MAX_QUANTITY}.` };
  }
  return { ok: true, row: { order_date, customer_id: Number(customer), product_id: Number(product), quantity: Number(quantity) } };
}

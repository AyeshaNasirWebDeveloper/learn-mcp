// Step 12: the CSV checks and the message shape (pure functions).
import { describe, expect, it } from "vitest";
import { MAX_CSV_CHARS, MAX_IMPORT_ROWS, parseImportCsv, splitCsv, validateRow } from "../../src/imports/csv";
import { ROWS_PER_MESSAGE, buildImportMessages, importedOrderId, readImportMessage } from "../../src/imports/messages";

const HEADER = "order_date,customer_id,product_id,quantity";
const TODAY = "2026-12-03";
const envelope = { orgId: "orgA", userId: "userA", requestId: "req-1" };

describe("parseImportCsv: the whole file", () => {
  it("accepts a correct CSV (CRLF, BOM, header case and spaces, quoted fields, blank lines)", () => {
    const csv = `﻿ Order_Date , CUSTOMER_ID,product_id,quantity\r\n2024-01-05,105,131,4\r\n\r\n"2024-01-06","105","131","2"\n`;
    const parsed = parseImportCsv(csv);
    expect(parsed).toEqual({ ok: true, rows: [{ n: 1, f: ["2024-01-05", "105", "131", "4"] }, { n: 2, f: ["2024-01-06", "105", "131", "2"] }] });
  });

  it.each([
    ["empty", "", "empty"],
    ["only spaces", "  \n ", "empty"],
    ["missing header", "2024-01-05,105,131,4\n", "header"],
    ["invalid header", "date,customer,product,qty\n2024-01-05,105,131,4", "header"],
    ["extra column", `${HEADER},price\n2024-01-05,105,131,4,9`, "header"],
    ["header only", `${HEADER}\n`, "no data rows"],
    ["unclosed quote", `${HEADER}\n"2024-01-05,105,131,4`, "never closed"],
    ["a line too long", `${HEADER}\n${"9".repeat(201)}`, "longer than 200"],
  ])("refuses %s", (_name, csv, fragment) => {
    const parsed = parseImportCsv(csv);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(fragment);
  });

  it("refuses an oversized CSV and too many rows", () => {
    const big = parseImportCsv("x".repeat(MAX_CSV_CHARS + 1));
    expect(big.ok === false && big.error).toContain("limit is 200000");
    const many = parseImportCsv(`${HEADER}\n${"2024-01-05,1,1,1\n".repeat(MAX_IMPORT_ROWS + 1)}`);
    expect(many.ok === false && many.error).toContain("limit is 2000");
    expect(parseImportCsv(`${HEADER}\n${"2024-01-05,1,1,1\n".repeat(MAX_IMPORT_ROWS)}`).ok).toBe(true);
  });

  it("keeps a malformed ROW (wrong number of values) for the consumer to report", () => {
    const parsed = parseImportCsv(`${HEADER}\n2024-01-05,105\n`);
    expect(parsed).toEqual({ ok: true, rows: [{ n: 1, f: ["2024-01-05", "105"] }] });
  });

  it("splitCsv handles escaped quotes and commas inside quotes", () => {
    expect(splitCsv(`a,"b,c","d""e"\n`)).toEqual([["a", "b,c", 'd"e']]);
  });
});

describe("validateRow: one row", () => {
  it("accepts a valid row", () => {
    expect(validateRow(["2024-02-29", "105", "131", "10000"], TODAY)).toEqual({ ok: true, row: { order_date: "2024-02-29", customer_id: 105, product_id: 131, quantity: 10000 } });
  });
  it.each([
    [["2024-01-05", "", "131", "4"], "Missing customer_id."],
    [["2024-01-05", "105", "131", ""], "Missing quantity."],
    [["2024-02-30", "105", "131", "4"], "real date"],
    [["05/01/2024", "105", "131", "4"], "real date"],
    [["2027-01-01", "105", "131", "4"], "between 2000-01-01 and today"],
    [["1999-12-31", "105", "131", "4"], "between 2000-01-01 and today"],
    [["2024-01-05", "abc", "131", "4"], "customer_id must be"],
    [["2024-01-05", "105", "-3", "4"], "product_id must be"],
    [["2024-01-05", "105", "131", "two"], "quantity must be"],
    [["2024-01-05", "105", "131", "0"], "quantity must be"],
    [["2024-01-05", "105", "131", "10001"], "quantity must be"],
    [["2024-01-05", "105", "131", "1.5"], "quantity must be"],
    [["2024-01-05", "105", "131"], "Expected 4 values"],
  ])("refuses %j", (fields, fragment) => {
    const check = validateRow(fields, TODAY);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain(fragment);
  });
});

describe("queue messages", () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ n: i + 1, f: ["2024-01-05", "1", "1", "1"] }));

  it("cuts rows into messages of exactly 50 (last one shorter), each with the envelope", () => {
    const messages = buildImportMessages(envelope, crypto.randomUUID(), rows);
    expect(ROWS_PER_MESSAGE).toBe(50);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages.map((m) => m.batch)).toEqual([0, 1, 2]);
    expect(messages.every((m) => m.envelope === envelope && m.v === 1)).toBe(true);
    expect(messages[1].rows[0].n).toBe(51);
    for (const m of messages) expect(readImportMessage(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });

  it("refuses a message that is not one we built", () => {
    const [m] = buildImportMessages(envelope, crypto.randomUUID(), rows.slice(0, 2));
    expect(readImportMessage({ ...m, extra: 1 })).toBeNull();
    expect(readImportMessage({ ...m, envelope: { ...envelope, orgId: "org:evil" } })).toBeNull();
    expect(readImportMessage({ ...m, envelope: { orgId: "a", userId: "b" } })).toBeNull();
    expect(readImportMessage({ ...m, importId: "not-a-uuid" })).toBeNull();
    expect(readImportMessage({ ...m, rows: [] })).toBeNull();
    expect(readImportMessage({ ...m, rows: rows.slice(0, 51) })).toBeNull();
    expect(readImportMessage("hello")).toBeNull();
  });

  it("gives every row a deterministic order id", () => {
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(importedOrderId(id, 7)).toBe("IMP-0F8FAD5BD9CB469FA16570867728950E-0007");
    expect(importedOrderId(id, 7)).toBe(importedOrderId(id, 7));
  });
});

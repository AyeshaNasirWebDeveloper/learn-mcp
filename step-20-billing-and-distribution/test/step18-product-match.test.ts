// Step 18 fix for eval-28: find_products returned Dishwash Liquid (similarity
// 0.577) for "energy saving kitchen gadgets", just above the 0.55 threshold.
//
// The scores below were MEASURED on staging with bge-m3 (2026-12-08, Alpha
// Traders catalog, read-only). They show why a single higher threshold is not
// a fix: the false positive (0.577) sits between genuine matches such as
// Mango Juice (0.578) and Saffron (0.586). The fix reads a borderline score
// (0.55 to 0.60) as a match only when the question also shares a word stem
// with the product (word_match, from Postgres full-text search).
import { createMcpHandler } from "agents/mcp/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Query, ReadQuery, TenantDb } from "../src/db";
import type { Embedder } from "../src/embed";
import { protectMcp } from "../src/identity";
import { FIND_PRODUCTS_SQL } from "../src/retrieval";
import { THRESHOLDS, isProductMatch } from "../src/retrieval-core";
import { createServer } from "../src/server";
import { callTool, setMcpFetcher, testScope, useSignedInUser } from "./helpers";

const T = THRESHOLDS["workers-ai"];

type Measured = [name: string, similarity: number, wordMatch: boolean];
// Top results per eval prompt, as measured (name, similarity, word_match).
const MEASURED: Record<string, { query: string; rows: Measured[]; expect: string[] }> = {
  "eval-28": {
    query: "energy saving kitchen gadgets",
    rows: [["Dishwash Liquid 500ml", 0.577, false], ["Floor Cleaner 1L", 0.501, true], ["Bath Soap 3pc", 0.483, false]],
    expect: [],
  },
  "cooking oil (off-catalog)": {
    query: "cooking oil",
    rows: [["Dishwash Liquid 500ml", 0.557, false], ["Butter 100g", 0.526, true]],
    expect: [],
  },
  "eval-16": {
    query: "premium olive oil substitute",
    rows: [["Dishwash Liquid 500ml", 0.448, false], ["Saffron Threads 2g", 0.425, true]],
    expect: [],
  },
  "eval-19": {
    query: "desk lamp",
    rows: [["Dishwash Liquid 500ml", 0.489, false], ["Floor Cleaner 1L", 0.472, false]],
    expect: [],
  },
  "eval-03": {
    query: "something to keep the kitchen floor clean",
    rows: [["Floor Cleaner 1L", 0.703, true], ["Dishwash Liquid 500ml", 0.6, false], ["Laundry Powder 1kg", 0.573, true]],
    expect: ["Floor Cleaner 1L", "Dishwash Liquid 500ml", "Laundry Powder 1kg"],
  },
  "eval-11": {
    query: "a chilled dairy item for my morning coffee",
    rows: [
      ["Plain Yogurt 500g", 0.661, true],
      ["Fresh Milk 1L", 0.614, true],
      ["Butter 100g", 0.59, true],
      ["Chocolate Cookies 250g", 0.589, false],
      ["Tea Rusk 200g", 0.586, false],
    ],
    // The two snacks were borderline and share no word: no longer returned.
    expect: ["Plain Yogurt 500g", "Fresh Milk 1L", "Butter 100g"],
  },
  "eval-24": {
    query: "something to keep dishes clean",
    rows: [["Dishwash Liquid 500ml", 0.639, false], ["Laundry Powder 1kg", 0.631, true], ["Floor Cleaner 1L", 0.608, false]],
    expect: ["Dishwash Liquid 500ml", "Laundry Powder 1kg", "Floor Cleaner 1L"],
  },
  "fruit juice (genuine, borderline)": {
    query: "fruit juice for a kids party",
    rows: [["Mango Juice 1L", 0.578, true], ["Salted Crackers 150g", 0.48, false]],
    expect: ["Mango Juice 1L"],
  },
  "biryani spice (genuine, borderline)": {
    query: "spice to colour biryani rice",
    rows: [["Saffron Threads 2g", 0.586, true], ["Masala Chips 120g", 0.498, false]],
    expect: ["Saffron Threads 2g"],
  },
};

describe("isProductMatch: two bands, measured scores", () => {
  it("uses 0.55 as the floor and 0.60 as the confident band for bge-m3", () => {
    expect(T).toMatchObject({ product: 0.55, productConfident: 0.6 });
  });

  for (const [id, c] of Object.entries(MEASURED)) {
    it(`${id}: ${c.expect.length ? c.expect.join(", ") : "abstains"}`, () => {
      const kept = c.rows.filter(([, s, w]) => isProductMatch(s, w, T)).map(([n]) => n);
      expect(kept).toEqual(c.expect);
    });
  }

  it("a confident score needs no shared word; a borderline one does; below the floor never", () => {
    expect(isProductMatch(0.6, false, T)).toBe(true);
    expect(isProductMatch(0.599, false, T)).toBe(false);
    expect(isProductMatch(0.599, true, T)).toBe(true);
    expect(isProductMatch(0.549, true, T)).toBe(false);
  });

  it("the test embedder has no borderline band, so earlier tests keep their meaning", () => {
    expect(THRESHOLDS.test.productConfident).toBe(THRESHOLDS.test.product);
  });
});

describe("FIND_PRODUCTS_SQL word_match", () => {
  it("binds the user's words as $5 (never in the SQL text) and joins categories on org_id", () => {
    expect(FIND_PRODUCTS_SQL).toMatch(/plainto_tsquery\('english', \$5::text\)/);
    expect(FIND_PRODUCTS_SQL).toMatch(/JOIN public\.categories AS c ON c\.org_id = p\.org_id AND c\.category_id = p\.category_id/);
    expect(FIND_PRODUCTS_SQL).toMatch(/WHERE p\.org_id = \$1/);
  });
});

// ---------- through the real tool, with a fake bge-m3 and a fake database ----------

const fake = { reads: [] as ReadQuery[][], rows: [] as Measured[] };
const fakeDb = (): TenantDb => ({
  read: async (queries) => {
    fake.reads.push(queries);
    return queries.map((q) =>
      q.text === FIND_PRODUCTS_SQL
        ? fake.rows.map(([name, similarity, word_match], i) => ({
            product_id: i + 1,
            name,
            unit_price: "100.00",
            description: `${name} description`,
            similarity,
            word_match,
          }))
        : [],
    );
  },
  write: async <R>(_fn: (query: Query) => Promise<R>): Promise<R> => {
    throw new Error("these tests never write");
  },
});
// Named "workers-ai" so the tool applies the real bge-m3 thresholds.
const fakeBgeM3: Embedder = { name: "workers-ai", embed: async (texts) => texts.map(() => new Array(1024).fill(0.01)) };

const handler = createMcpHandler((ctx) => createServer(ctx, fakeDb, fakeBgeM3));
beforeAll(() => setMcpFetcher(protectMcp((request, authInfo) => handler.fetch(request, { authInfo }))));
afterAll(() => setMcpFetcher(undefined));
useSignedInUser("Product Match Tester");
beforeEach(() => {
  fake.reads = [];
  fake.rows = [];
});

describe("find_products with the borderline rule", () => {
  it("eval-28: abstains (index_empty false), and sends the words as $5 for the token's company", async () => {
    fake.rows = MEASURED["eval-28"].rows;
    const result = await callTool("find_products", { description: "energy saving kitchen gadgets", limit: 5 });
    expect(result.structuredContent).toMatchObject({ abstained: true, index_empty: false, products: [] });
    const [q] = fake.reads.flat();
    expect(q.params[0]).toBe(testScope().orgId);
    expect(q.params[4]).toBe("energy saving kitchen gadgets");
  });

  it("eval-11: returns the dairy items and reports word_match for each", async () => {
    fake.rows = MEASURED["eval-11"].rows;
    const result = await callTool("find_products", { description: "a chilled dairy item for my morning coffee", limit: 5 });
    const out = result.structuredContent as { abstained: boolean; products: { name: string; word_match: boolean }[] };
    expect(out.abstained).toBe(false);
    expect(out.products.map((p) => p.name)).toEqual(["Plain Yogurt 500g", "Fresh Milk 1L", "Butter 100g"]);
    expect(out.products.every((p) => p.word_match)).toBe(true);
  });

  it("eval-03: keeps the floor cleaner first", async () => {
    fake.rows = MEASURED["eval-03"].rows;
    const result = await callTool("find_products", { description: "something to keep the kitchen floor clean", limit: 3 });
    expect((result.structuredContent as { products: { name: string }[] }).products[0].name).toBe("Floor Cleaner 1L");
  });
});

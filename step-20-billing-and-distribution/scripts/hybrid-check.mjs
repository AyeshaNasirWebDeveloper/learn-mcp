// Step 08: does search by WORDS help beside search by MEANING for product
// codes and exact names? A measurement, not a feature (book lesson 19.14).
//
//   npm run eval:hybrid            (bge-m3; token in .env.embed; owner DATABASE_URL, read-only)
//
// For three questions that name a product by its exact name and size, it
// compares, on the demo company's catalog (read-only, as the owner):
//   meaning  cosine similarity between the question and each description (what find_products does)
//   words    Postgres full-text search on name + description (websearch_to_tsquery, ts_rank)
//   hybrid   reciprocal rank fusion of the two lists (1/(60+rank) summed)
// and prints the rank of the expected product in each. Nothing is written.
import { Client, neonConfig } from "@neondatabase/serverless";
import { cosineSimilarity } from "../src/retrieval-core.ts";
import { embedderFor, fail } from "./retrieval-lib.mjs";
import { assertBranch } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "hybrid-check";
const QUESTIONS = [
  { q: "Do we sell Black Tea 500g?", expect: "Black Tea 500g" },
  { q: "Price of Mineral Water 1.5L", expect: "Mineral Water 1.5L" },
  { q: "Trash Bags 30pc in stock?", expect: "Trash Bags 30pc" },
];

const embedder = embedderFor(process.argv.includes("--embedder") ? process.argv[process.argv.indexOf("--embedder") + 1] : "workers-ai");
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await assertBranch(SCRIPT, client);
  await client.query("BEGIN READ ONLY");
  const { rows: products } = await client.query(
    "SELECT name, description FROM public.products WHERE org_id = 'demo' AND description IS NOT NULL ORDER BY product_id",
  );
  if (products.length === 0) fail(SCRIPT, "no demo products with descriptions (run migration 0008)");
  const productVectors = await embedder.embed(products.map((p) => p.description));
  const questionVectors = await embedder.embed(QUESTIONS.map((x) => x.q));
  const rankOf = (list, name) => list.indexOf(name) + 1 || "-";
  for (const [i, { q, expect }] of QUESTIONS.entries()) {
    const meaning = products
      .map((p, j) => ({ name: p.name, s: cosineSimilarity(questionVectors[i], productVectors[j]) }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.name);
    const { rows } = await client.query(
      `SELECT name FROM public.products
        WHERE org_id = 'demo' AND to_tsvector('simple', name || ' ' || coalesce(description, '')) @@ websearch_to_tsquery('simple', $1)
        ORDER BY ts_rank(to_tsvector('simple', name || ' ' || coalesce(description, '')), websearch_to_tsquery('simple', $1)) DESC`,
      [q.replace(/[?]/g, "").split(/\s+/).join(" OR ")],
    );
    const words = rows.map((r) => r.name);
    const fused = new Map();
    [meaning, words].forEach((list) => list.forEach((name, r) => fused.set(name, (fused.get(name) ?? 0) + 1 / (60 + r + 1))));
    const hybrid = [...fused.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
    console.log(`${JSON.stringify(q)}  expected ${expect}: rank by meaning ${rankOf(meaning, expect)}, by words ${rankOf(words, expect)}, hybrid ${rankOf(hybrid, expect)}`);
  }
  await client.query("ROLLBACK");
} finally {
  await client.end();
}

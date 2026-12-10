// Step 08: measures retrieval with the fixed question set evals/retrieval.json.
//
//   npm run eval:retrieval          test embedder, in memory (CI: no network, no database)
//   npm run eval:retrieval:real     bge-m3 on Workers AI, in memory (token in .env.embed)
//   npm run eval:retrieval:real -- --source db --org alpha-traders=<orgId> --org beta-retail=<orgId>
//        the REAL search path: the tool's own SQL, as stockroom_app, with
//        app.tenant_id set, on each company's own database (after npm run embed)
//   add --sweep to print both numbers for a range of thresholds (to tune it)
//
// Two numbers, as in book lesson 19.16:
//   found in top 3        answerable questions whose expected (document, line)
//                         is among the passages returned (above the threshold)
//   correct abstentions   off-topic questions where the search abstained
// The run exits with code 1 if either is below the acceptance values in
// evals/retrieval.json, so CI fails the build when retrieval gets worse.
//
// In memory, ranking is cosine similarity over the company's OWN passages
// only: exactly what pgvector computes as 1 - (a <=> b), with the same
// threshold and the same top 3 (src/retrieval-core.ts).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client, neonConfig } from "@neondatabase/serverless";
import {
  POLICY_TOP_K,
  SEARCH_POLICY_SQL,
  THRESHOLDS,
  cosineSimilarity,
  passageText,
  toVectorLiteral,
} from "../src/retrieval-core.ts";
import { ROOT, embedderFor, fail, loadCompanyPolicies } from "./retrieval-lib.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "eval-retrieval";

// ---- arguments ----
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const embedderName = opt("embedder", "test");
const source = opt("source", "memory");
const sweep = args.includes("--sweep");
const orgs = {};
args.forEach((arg, i) => {
  if (arg === "--org") {
    const [company, id] = String(args[i + 1]).split("=");
    orgs[company] = id;
  }
});
if (source !== "memory" && source !== "db") fail(SCRIPT, "--source must be memory or db");

let embedder;
try {
  embedder = embedderFor(embedderName);
} catch (error) {
  fail(SCRIPT, error.message);
}
const threshold = Number(opt("threshold", THRESHOLDS[embedder.name].policy));
const set = JSON.parse(await readFile(path.join(ROOT, "evals", "retrieval.json"), "utf8"));
if (set.questions.length !== 12) fail(SCRIPT, `expected 12 questions, found ${set.questions.length}`);
const companies = [...new Set(set.questions.map((q) => q.company))];

// ---- for every question: its company's 3 nearest passages, best first ----
const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
const ranked = new Map(); // question id -> [{ document, line, similarity }]

if (source === "memory") {
  for (const company of companies) {
    const docs = await loadCompanyPolicies(company);
    const passages = docs.flatMap((d) =>
      d.passages.map((p) => ({ document: d.document_id, line: p.line, text: passageText(d.title, p.content) })),
    );
    const vectors = await embedder.embed(passages.map((p) => p.text));
    set.questions.forEach((q, qi) => {
      if (q.company !== company) return; // never compare with another company's passages
      const scored = passages
        .map((p, pi) => ({ document: p.document, line: p.line, similarity: cosineSimilarity(questionVectors[qi], vectors[pi]) }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, POLICY_TOP_K);
      ranked.set(q.id, scored);
    });
  }
} else {
  const { databaseForCompany } = await import("./tenant-resolve.mjs");
  for (const company of companies) {
    if (!orgs[company]) fail(SCRIPT, `--source db needs --org ${company}=<orgId>`);
    const db = await databaseForCompany(SCRIPT, orgs[company]);
    if (!db.appUrl) fail(SCRIPT, "APP_DATABASE_URL is not set (run npm run db:app-password first)");
    const client = new Client({ connectionString: db.appUrl });
    await client.connect();
    try {
      for (const [qi, q] of set.questions.entries()) {
        if (q.company !== company) continue;
        // Same transaction shape as the Worker: READ ONLY, company set for this transaction only.
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgs[company]]);
        const { rows } = await client.query(SEARCH_POLICY_SQL, [
          orgs[company],
          toVectorLiteral(questionVectors[qi]),
          embedder.name,
          POLICY_TOP_K,
        ]);
        await client.query("COMMIT");
        ranked.set(q.id, rows.map((r) => ({ document: r.document_id, line: Number(r.line), similarity: Number(r.similarity) })));
      }
    } finally {
      await client.end();
    }
  }
}

// ---- scoring ----
function score(t) {
  let answerable = 0;
  let found = 0;
  let offTopic = 0;
  let abstained = 0;
  const rows = [];
  for (const q of set.questions) {
    const nearest = ranked.get(q.id) ?? [];
    const kept = nearest.filter((p) => p.similarity >= t);
    const best = nearest[0]?.similarity ?? null;
    const got = kept.length ? kept.map((p) => `${p.document}:${p.line}`).join(" ") : "abstained";
    if (q.expect === "abstain") {
      offTopic++;
      const ok = kept.length === 0;
      if (ok) abstained++;
      rows.push({ id: q.id, ok, expected: "abstain", got, best });
    } else {
      answerable++;
      const ok = kept.some((p) => p.document === q.expect.document && p.line === q.expect.line);
      if (ok) found++;
      rows.push({ id: q.id, ok, expected: `${q.expect.document}:${q.expect.line}`, got, best });
    }
  }
  return { foundRate: found / answerable, abstainRate: abstained / offTopic, found, answerable, abstained, offTopic, rows };
}

const result = score(threshold);
console.log(`retrieval eval | embedder ${embedder.name} | source ${source} | threshold ${threshold} | top ${POLICY_TOP_K}`);
for (const r of result.rows) {
  const best = r.best === null ? "-" : r.best.toFixed(3);
  console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(8)} expected ${r.expected.padEnd(16)} got ${r.got}  (best similarity ${best})`);
}
console.log(`found in top 3:      ${result.found}/${result.answerable} = ${result.foundRate.toFixed(2)} (acceptance >= ${set.acceptance.min_found_in_top3})`);
console.log(`correct abstentions: ${result.abstained}/${result.offTopic} = ${result.abstainRate.toFixed(2)} (acceptance >= ${set.acceptance.min_correct_abstentions})`);

if (sweep) {
  console.log("\nthreshold sweep (found in top 3 | correct abstentions):");
  for (let i = 2; i <= 16; i++) {
    const t = i * 0.05;
    const s = score(t);
    console.log(`  ${t.toFixed(2)}   ${s.found}/${s.answerable}   |   ${s.abstained}/${s.offTopic}`);
  }
}

const pass = result.foundRate >= set.acceptance.min_found_in_top3 && result.abstainRate >= set.acceptance.min_correct_abstentions;
console.log(pass ? "RESULT: PASS" : "RESULT: FAIL (below acceptance)");
process.exit(pass ? 0 : 1);

// Step 18: the deterministic eval gate (npm run evals).
//
// 1. Runs the deterministic eval harness (evals/deterministic/*.eval.ts) in the
//    Workers runtime with Vitest, writing a JSON report.
// 2. Scores it by category (the top-level describe block of each check) and
//    applies evals/gate.json: a pass-rate threshold per category, a minimum
//    number of checks per category and overall (so a skipped or deleted check
//    fails the gate), and 100% for the security-critical categories.
// 3. Writes evals/results/deterministic-summary.json and .md, prints a table,
//    and exits 1 if the gate fails. CI blocks the release on that exit code.
//
// No LLM and no external API is called: this is NOT an Anthropic-powered eval.
//   node scripts/eval-gate.mjs                 run the harness, then score it
//   node scripts/eval-gate.mjs --report <file> score an existing Vitest JSON report
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const RESULTS = path.join(ROOT, "evals", "results");
const gate = JSON.parse(readFileSync(path.join(ROOT, "evals", "gate.json"), "utf8"));
mkdirSync(RESULTS, { recursive: true });

const reportArg = process.argv.indexOf("--report");
let reportPath = reportArg > 0 ? path.resolve(process.argv[reportArg + 1]) : path.join(RESULTS, "vitest-evals.json");

if (reportArg < 0) {
  const vitest = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
  const run = spawnSync(
    process.execPath,
    [vitest, "run", "--config", "vitest.evals.config.ts", "--reporter=default", "--reporter=json", `--outputFile.json=${reportPath}`],
    { cwd: ROOT, stdio: "inherit" },
  );
  // A failing check makes Vitest exit 1; the gate below still scores and reports it.
  if (run.error) {
    console.error(`eval-gate: could not start Vitest: ${run.error.message}`);
    process.exit(1);
  }
}

let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch {
  console.error(`eval-gate: no readable report at ${reportPath}: the harness did not run, so the gate FAILS`);
  process.exit(1);
}

const byCategory = new Map();
for (const file of report.testResults ?? []) {
  // A file that failed to load has no assertion results: count it as a failure.
  if ((file.assertionResults ?? []).length === 0) {
    const entry = byCategory.get("(load errors)") ?? { passed: 0, failed: 0, skipped: 0, failures: [] };
    entry.failed += 1;
    entry.failures.push(`${path.basename(file.name)}: ${String(file.message ?? "failed to load").split("\n")[0]}`);
    byCategory.set("(load errors)", entry);
  }
  for (const a of file.assertionResults ?? []) {
    const category = a.ancestorTitles?.[0] ?? "(uncategorised)";
    const entry = byCategory.get(category) ?? { passed: 0, failed: 0, skipped: 0, failures: [] };
    if (a.status === "passed") entry.passed += 1;
    else if (a.status === "failed") {
      entry.failed += 1;
      entry.failures.push(`${a.title}: ${String(a.failureMessages?.[0] ?? "").split("\n")[0].slice(0, 300)}`);
    } else entry.skipped += 1; // skipped/todo/pending never count as a pass
    byCategory.set(category, entry);
  }
}

const problems = [];
const rows = [];
let total = 0;
let passed = 0;
for (const [name, rule] of Object.entries(gate.categories)) {
  const e = byCategory.get(name) ?? { passed: 0, failed: 0, skipped: 0, failures: [] };
  const ran = e.passed + e.failed + e.skipped;
  const rate = ran === 0 ? 0 : (100 * e.passed) / ran;
  const threshold = rule.critical ? 100 : rule.minPassRate;
  const ok = ran >= rule.minChecks && rate >= threshold;
  if (ran < rule.minChecks) problems.push(`${name}: only ${ran} checks ran, at least ${rule.minChecks} required`);
  if (rate < threshold) problems.push(`${name}: pass rate ${rate.toFixed(1)}% is below ${threshold}%`);
  for (const f of e.failures) problems.push(`${name}: ${f}`);
  rows.push({ category: name, critical: Boolean(rule.critical), passed: e.passed, failed: e.failed, skipped: e.skipped, passRate: Number(rate.toFixed(1)), threshold, minChecks: rule.minChecks, ok });
  total += ran;
  passed += e.passed;
}
for (const [name, e] of byCategory) {
  if (!(name in gate.categories)) {
    problems.push(`${name}: a category not in evals/gate.json (${e.passed + e.failed + e.skipped} checks); add it to the gate`);
    for (const f of e.failures) problems.push(`${name}: ${f}`);
    total += e.passed + e.failed + e.skipped;
    passed += e.passed;
  }
}
const overall = total === 0 ? 0 : (100 * passed) / total;
if (total < gate.minTotalChecks) problems.push(`only ${total} checks ran, at least ${gate.minTotalChecks} required`);
if (overall < gate.minOverallPassRate) problems.push(`overall pass rate ${overall.toFixed(1)}% is below ${gate.minOverallPassRate}%`);

const verdict = problems.length === 0 ? "PASS" : "FAIL";
const summary = {
  kind: "deterministic (no LLM; not an Anthropic-powered eval)",
  ranAt: new Date().toISOString(),
  verdict,
  total,
  passed,
  overallPassRate: Number(overall.toFixed(1)),
  categories: rows,
  problems,
};
writeFileSync(path.join(RESULTS, "deterministic-summary.json"), JSON.stringify(summary, null, 2) + "\n");

const md = [
  `# Deterministic eval gate: ${verdict}`,
  "",
  `Run at ${summary.ranAt}. ${passed}/${total} checks passed (${summary.overallPassRate}%). No LLM was called.`,
  "",
  "| Category | Critical | Passed | Failed | Skipped | Pass rate | Threshold | Min checks | Result |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...rows.map((r) => `| ${r.category} | ${r.critical ? "yes" : "no"} | ${r.passed} | ${r.failed} | ${r.skipped} | ${r.passRate}% | ${r.threshold}% | ${r.minChecks} | ${r.ok ? "pass" : "FAIL"} |`),
  "",
  ...(problems.length ? ["## Problems", "", ...problems.map((p) => `- ${p}`)] : []),
  "",
].join("\n");
writeFileSync(path.join(RESULTS, "deterministic-summary.md"), md);

console.log(`\n${md}`);
process.exit(verdict === "PASS" ? 0 : 1);

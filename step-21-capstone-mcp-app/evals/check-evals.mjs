// Deterministic eval checker (no network, no model). It checks that the prompt set is
// well formed, that every company variant is present, that each prompt's role, permission,
// read/write class and confirmation are stated, and that every expected tool, screen and
// resource exists in the code. It does NOT run any prompt: live results are recorded by hand
// in NOTES.md, per client and per company.
import { readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const set = JSON.parse(readFileSync(path.join(root, "evals/prompts.json"), "utf8"));
const failures = [];

const toolSource = readFileSync(path.join(root, "src/inventory/tools.ts"), "utf8");
const toolNames = new Set([...toolSource.matchAll(/server\.registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]));
const widgetSource = readFileSync(path.join(root, "src/ui/widgets.ts"), "utf8");
const screenUris = new Set([...widgetSource.matchAll(/uri:\s*"(ui:\/\/[^"]+)"/g)].map((m) => m[1]));
const resourceSource = readFileSync(path.join(root, "src/inventory/resources.ts"), "utf8");
const resourceUris = new Set([...resourceSource.matchAll(/"(stockroom:\/\/[a-z-]+)"/g)].map((m) => m[1]));

const CLASSES = new Set(["read-only", "write", "refused"]);
const COMPANIES = ["alpha", "beta"];
const ids = new Set();
const personas = new Set(["Staff", "Manager"]);
const screensUsed = new Set();

if (!Array.isArray(set.clients) || set.clients.length !== 3) failures.push("clients must list the three required clients");

for (const p of set.prompts) {
  if (ids.has(p.id)) failures.push(`${p.id}: duplicate id`);
  ids.add(p.id);
  if (!/^E\d{2}$/.test(p.id)) failures.push(`${p.id}: id must look like E01`);
  if (!personas.has(p.persona)) failures.push(`${p.id}: unknown persona ${p.persona}`);
  if (!p.coverage) failures.push(`${p.id}: missing coverage`);
  if (!p.permission) failures.push(`${p.id}: missing permission expectation`);
  if (!CLASSES.has(p.classification)) failures.push(`${p.id}: classification must be read-only, write or refused`);
  if (!p.confirmation) failures.push(`${p.id}: missing confirmation field`);
  if (!p.side_effects) failures.push(`${p.id}: missing side_effects`);
  if (typeof p.requires_staff_account !== "boolean") failures.push(`${p.id}: requires_staff_account must be true or false`);
  if (p.persona === "Staff" && p.requires_staff_account !== true) failures.push(`${p.id}: Staff prompts must require a Staff account`);
  if (p.classification === "write" && /^none/.test(p.side_effects)) failures.push(`${p.id}: a write prompt must name its side effect`);
  if (p.expected_tool !== null && !toolNames.has(p.expected_tool)) failures.push(`${p.id}: expected tool "${p.expected_tool}" is not registered`);
  if (p.expected_screen !== null) {
    if (!screenUris.has(p.expected_screen)) failures.push(`${p.id}: expected screen "${p.expected_screen}" is not a known widget`);
    screensUsed.add(p.expected_screen);
  }
  if (p.expected_resource !== null && !resourceUris.has(p.expected_resource)) failures.push(`${p.id}: expected resource "${p.expected_resource}" is not registered`);
  if (p.expected_tool === null && p.expected_resource === null) failures.push(`${p.id}: needs an expected tool or resource`);
  for (const company of COMPANIES) {
    const v = p.variants?.[company];
    if (!v || !v.prompt || !v.expected_behaviour || !v.data) failures.push(`${p.id}: missing ${company} variant (prompt, data, expected_behaviour)`);
  }
}

if (set.prompts.length !== 25) failures.push(`expected 25 prompts, found ${set.prompts.length}`);
for (let i = 1; i <= 25; i++) {
  const id = `E${String(i).padStart(2, "0")}`;
  if (!ids.has(id)) failures.push(`missing ${id}`);
}
const REQUIRED_SCREENS = [
  "ui://stockroom-inventory/stock-table-v2.html",
  "ui://stockroom-inventory/reorder-form.html",
  "ui://stockroom-inventory/purchase-order-card.html",
  "ui://stockroom-inventory/kpi-dashboard.html",
];
for (const screen of REQUIRED_SCREENS) if (!screensUsed.has(screen)) failures.push(`no prompt selects the screen ${screen}`);

const personaCounts = set.prompts.reduce((acc, p) => ({ ...acc, [p.persona]: (acc[p.persona] ?? 0) + 1 }), {});
const classCounts = set.prompts.reduce((acc, p) => ({ ...acc, [p.classification]: (acc[p.classification] ?? 0) + 1 }), {});
if (!personaCounts.Staff || !personaCounts.Manager) failures.push("both Staff and Manager scenarios are required");

if (failures.length > 0) {
  console.error("Eval set check FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`Eval set check passed: ${set.prompts.length} prompts (${JSON.stringify(personaCounts)}), each with Alpha and Beta variants; classes ${JSON.stringify(classCounts)}; all four screens selected; tools, screens and resources exist in the code.`);
console.log(`Live client runs: NOT RUN (${set.clients.join(", ")}, for each company). Record them in NOTES.md with evidence.`);

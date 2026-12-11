// Architecture check (npm run test:architecture). It reads the source files and
// fails when a change crosses a boundary written in ARCHITECTURE.md. Run in CI.
// Rules change only together with ARCHITECTURE.md (never in the same change as the code they govern).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const failures = [];

function files(dir, out = []) {
  for (const name of readdirSync(path.join(root, dir))) {
    const rel = path.posix.join(dir, name);
    if (statSync(path.join(root, rel)).isDirectory()) files(rel, out);
    else if (/\.(ts|tsx|mts)$/.test(name)) out.push(rel);
  }
  return out;
}
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const sourceFiles = files("src");
const widgetFiles = files("widgets");

// 1. Only the tenant database module opens connections, transactions or sets the company.
for (const rel of sourceFiles) {
  const text = read(rel);
  if (rel === "src/db.ts") continue;
  if (/from ["']pg["']/.test(text)) failures.push(`${rel}: imports the database driver; only src/db.ts may (rule 1)`);
  if (/set_config\(|\bBEGIN\b/.test(text)) failures.push(`${rel}: sets the tenant or opens a transaction; only src/db.ts may (rule 1)`);
}

// 2. Tools, resources, skills and widgets never open the database: they get a TenantDb as a parameter.
//    The only value they may take from the database module is the error sanitizer, toSafeError.
for (const rel of sourceFiles.filter((f) => /^src\/(inventory\/(tools|resources)|skills\/|ui\/)/.test(f))) {
  const text = read(rel);
  for (const match of text.matchAll(/^import\s+(?!type\s)(.*?)from\s+["']([^"']+)["']/gms)) {
    const specifiers = match[1].replace(/[{}]/g, "").split(",").map((x) => x.trim()).filter(Boolean);
    const isDb = /(^|\/)db(\.ts)?$/.test(match[2]) || match[2] === "pg";
    if (!isDb) continue;
    const bad = specifiers.filter((x) => !x.startsWith("type ") && x !== "toSafeError");
    if (bad.length) failures.push(`${rel}: value import of ${bad.join(", ")} from "${match[2]}"; only toSafeError may be imported there (rule 2)`);
  }
}

// 3. Business SQL (the public schema, Neon) lives only in the repository module. D1 membership SQL
//    lives only in the two auth files that check who may act for a company.
for (const rel of sourceFiles.filter((f) => f !== "src/inventory/repo.ts" && f !== "src/db.ts")) {
  const text = read(rel);
  if (/["`'](SELECT|INSERT INTO|UPDATE|DELETE FROM)\b[^"`']*public\./i.test(text)) failures.push(`${rel}: business SQL on public tables; it belongs in src/inventory/repo.ts (rule 3)`);
  if (/FROM "member"/.test(text) && rel !== "src/auth.ts" && rel !== "src/tenant.ts") failures.push(`${rel}: reads D1 membership; only src/auth.ts and src/tenant.ts may (rule 3)`);
}

// 4. Widgets render data only: they import the shared Zod schemas and nothing from the server otherwise.
for (const rel of widgetFiles) {
  for (const match of read(rel).matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g)) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), match[1]));
    if (target.startsWith("src/") && target !== "src/inventory/schemas") failures.push(`${rel}: imports "${target}"; widgets may import only src/inventory/schemas (rule 4)`);
  }
  if (/process\.env|\benv\.|HYPERDRIVE|BETTER_AUTH/.test(read(rel))) failures.push(`${rel}: reads server configuration in a widget (rule 4)`);
}

// 5. Tenant identity comes only from the verified token: no tool or repo function accepts a company id.
const tools = read("src/inventory/tools.ts");
if (/z\.(object|strictObject)\(\{[^}]*\b(org_?id|company_?id|tenant_?id|user_?id)\b/i.test(tools)) failures.push("src/inventory/tools.ts: a tool input names a company or user id (rule 5)");

if (failures.length > 0) {
  console.error("Architecture check FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`Architecture check passed: ${sourceFiles.length} source files and ${widgetFiles.length} widget files checked against 5 rules.`);

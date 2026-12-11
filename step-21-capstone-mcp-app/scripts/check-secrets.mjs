// Secret scan (SECURITY.md, risk R12). Fails when a file in the step carries a value
// that looks like a real credential. Runs in `npm test` and in CI, with no network and
// no secrets. Test-only placeholders (db.invalid, example.test, "test-only") are allowed.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const SCANNED_DIRS = ["src", "scripts", "widgets", "tests", "test", "evals", "migrations", "db", "ci"];
const SCANNED_FILES = ["wrangler.jsonc", ".dev.vars.example", "package.json", "README.md", "NOTES.md", "CLIENT.md", "SECURITY.md", "ARCHITECTURE.md"];
const SKIP_DIRS = new Set(["node_modules", "dist", "generated", ".wrangler"]);

// Each rule: a name and a pattern. A match in a line that also has an allowed placeholder is ignored.
const RULES = [
  { name: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "live Stripe key", pattern: /sk_live_[A-Za-z0-9]{10,}/ },
  { name: "AWS access key id", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "connection string with a password", pattern: /postgres(?:ql)?:\/\/[^\s:'"`]+:[^\s@'"`]{4,}@[^\s'"`]+/ },
  { name: "bearer token literal", pattern: /Bearer\s+[A-Za-z0-9._~+/-]{32,}/ },
  { name: "assigned secret value", pattern: /\b(?:BETTER_AUTH_SECRET|CONFIRMATION_HMAC_SECRET|STRIPE_SECRET_KEY|DATABASE_URL)\s*[:=]\s*["']?[A-Za-z0-9+/_-]{24,}/ },
];
const ALLOWED = /db\.invalid|example\.test|example\.com|test-only|placeholder|replace-with|OWNER_USER|OWNER_PASSWORD|CONNECTOR_PASSWORD|@HOST\/|<[^>]+>|your-/i;

const findings = [];

function walk(rel, out) {
  const full = path.join(root, rel);
  if (statSync(full).isDirectory()) {
    for (const name of readdirSync(full)) {
      if (SKIP_DIRS.has(name)) continue;
      walk(path.posix.join(rel, name), out);
    }
  } else if (/\.(ts|tsx|mts|mjs|cjs|js|json|jsonc|sql|md|yml|yaml)$/.test(rel) || SCANNED_FILES.includes(rel)) {
    out.push(rel);
  }
  return out;
}

const files = [];
for (const dir of SCANNED_DIRS) {
  try {
    walk(dir, files);
  } catch {
    // A folder that does not exist in this step is skipped.
  }
}
for (const file of SCANNED_FILES) {
  try {
    statSync(path.join(root, file));
    files.push(file);
  } catch {
    // Skipped when absent.
  }
}

for (const rel of [...new Set(files)]) {
  const lines = readFileSync(path.join(root, rel), "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (ALLOWED.test(line)) return;
    for (const rule of RULES) {
      if (rule.pattern.test(line)) findings.push(`${rel}:${index + 1} (${rule.name})`);
    }
  });
}

if (findings.length > 0) {
  console.error("Secret scan FAILED. Remove the value, rotate it if it was real, and use .dev.vars or wrangler secret put:");
  for (const finding of findings) console.error(`  - ${finding}`);
  process.exit(1);
}
console.log(`Secret scan passed: ${new Set(files).size} files checked, no credential-shaped values found.`);

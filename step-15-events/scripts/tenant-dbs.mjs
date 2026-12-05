// Shared by the tenant-database scripts: reads db/tenant-databases.json and
// builds each database's OWNER connection string from DATABASE_URL (.dev.vars)
// by swapping only the database name. Nothing here is ever printed.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NAME = /^[a-z][a-z0-9_]{0,62}$/;

// Branches this step must never touch: Step 06 production and development, and
// the Step 06 to 14 branches (still graded; step-14, br-noisy-cherry-bevm0gk7, is the PARENT of step-15).
export const PROTECTED_BRANCHES = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7"]);

export function fail(script, message) {
  console.error(`${script}: ${message}`);
  process.exit(1);
}

/** Only the Postgres error code survives; everything else stays private. */
export const safe = (error) =>
  `database error (Postgres code ${typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown"})`;

export async function tenantDatabases(script) {
  const config = JSON.parse(await readFile(path.join(ROOT, "db", "tenant-databases.json"), "utf8"));
  if (!process.env.DATABASE_URL) fail(script, "DATABASE_URL is not set (expected in .dev.vars)");
  if (!process.env.NEON_DEV_BRANCH_ID) fail(script, "NEON_DEV_BRANCH_ID is not set (expected in .dev.vars)");
  if (PROTECTED_BRANCHES.has(process.env.NEON_DEV_BRANCH_ID)) fail(script, "NEON_DEV_BRANCH_ID is a protected earlier-step branch: refusing");
  return config.databases.map((entry) => {
    if (!NAME.test(entry.database)) fail(script, `bad database name in tenant-databases.json: ${entry.name}`);
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${entry.database}`;
    return { ...entry, url: url.toString() };
  });
}

/** Refuses unless the connection is on NEON_DEV_BRANCH_ID (the step-15 branch). */
export async function assertBranch(script, client) {
  const { rows } = await client.query("SELECT current_setting('neon.branch_id', true) AS branch");
  const branch = rows[0]?.branch;
  if (!branch || branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED_BRANCHES.has(branch)) {
    fail(script, "the database is not on NEON_DEV_BRANCH_ID: refusing, nothing was changed");
  }
}

// Step 08: finds WHICH tenant database holds a company, the same way the
// Worker's tenant router does: a `tenant` row in the step-18 auth D1 (remote)
// says "dedicated" and names the binding; no row means the shared database.
// Used by the embed and eval scripts so they never write a company's data
// into the wrong database. Nothing secret is printed.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authD1Name, fail, tenantDatabases } from "./tenant-dbs.mjs";

const d1Name = () => authD1Name("tenant-resolve");
export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const wrangler = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "wrangler", "bin", "wrangler.js");

function d1(script, sql) {
  const result = spawnSync(process.execPath, [wrangler, "d1", "execute", d1Name(), "--remote", "--json", `--command=${sql}`], { encoding: "utf8" });
  if (result.status !== 0) fail(script, `wrangler d1 execute failed (status ${result.status})`);
  return JSON.parse(result.stdout)[0]?.results ?? [];
}

/**
 * { name, tier, database, binding, url (owner), appUrl (stockroom_app or null) }
 * for the company's database. Fails if the company does not exist in D1.
 */
export async function databaseForCompany(script, orgId) {
  if (!SAFE_ID.test(orgId ?? "") || orgId === "demo") fail(script, "give a real company id (Better Auth organization id)");
  // orgId passed SAFE_ID, so it cannot break out of the quotes.
  if (d1(script, `SELECT "id" FROM "organization" WHERE "id" = '${orgId}'`).length !== 1) {
    fail(script, `no such company in ${d1Name()}`);
  }
  const row = d1(script, `SELECT "tier", "db_binding" FROM "tenant" WHERE "org_id" = '${orgId}'`)[0];
  const dbs = await tenantDatabases(script);
  const entry = row?.tier === "dedicated" ? dbs.find((db) => db.binding === row.db_binding) : dbs.find((db) => db.tier === "shared");
  if (!entry) fail(script, "the company's database binding is not in db/tenant-databases.json");
  let appUrl = null;
  if (process.env.APP_DATABASE_URL && !process.env.APP_DATABASE_URL.includes("GENERATED_BY_SCRIPT")) {
    const url = new URL(process.env.APP_DATABASE_URL);
    url.pathname = `/${entry.database}`;
    appUrl = url.toString();
  }
  return { ...entry, appUrl };
}

// Creates ONE Hyperdrive config for a tenant database on the step-16 branch,
// connecting as the connector role stockroom_app, with query caching DISABLED
// (a cache does not see the per-transaction company setting; book lesson 19.9).
//
//   npm run hyperdrive:create -- <config-name> <tenant-db-name from db/tenant-databases.json>
//
// The connection string is built from APP_DATABASE_URL (.dev.vars) and handed
// to Wrangler as an argument of a child process; it is never printed. Only the
// new config's id is shown.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fail, tenantDatabases } from "./tenant-dbs.mjs";

const SCRIPT = "create-hyperdrive";
const [configName, dbName] = process.argv.slice(2);
if (!/^learn-mcp-step-16-[a-z0-9-]{1,40}$/.test(configName ?? "")) fail(SCRIPT, "the config name must start with learn-mcp-step-16-");
const entry = (await tenantDatabases(SCRIPT)).find((db) => db.name === dbName);
if (!entry) fail(SCRIPT, `unknown tenant database ${dbName}`);
if (!process.env.APP_DATABASE_URL) fail(SCRIPT, "APP_DATABASE_URL is not set (run npm run db:app-password first)");
const url = new URL(process.env.APP_DATABASE_URL);
if (decodeURIComponent(url.username) !== "stockroom_app") fail(SCRIPT, "APP_DATABASE_URL must use the stockroom_app role");
url.pathname = `/${entry.database}`;
url.searchParams.delete("channel_binding");

const wrangler = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "wrangler", "bin", "wrangler.js");
const result = spawnSync(
  process.execPath,
  [wrangler, "hyperdrive", "create", configName, `--connection-string=${url}`, "--caching-disabled"],
  { encoding: "utf8" },
);
const output = `${result.stdout}\n${result.stderr}`;
const id = output.match(/"id":\s*"([0-9a-f]{32})"/)?.[1] ?? output.match(/\b([0-9a-f]{32})\b/)?.[1];
if (result.status !== 0 || !id) {
  // Wrangler's own error text could quote the origin; print only a fixed message.
  fail(SCRIPT, `wrangler exited with status ${result.status}; nothing printed for safety (check the dashboard)`);
}
console.log(`${configName}: created, id ${id}, caching disabled, database ${entry.database} as stockroom_app`);

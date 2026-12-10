// Runs one SQL DEMO file against the Neon database in DATABASE_URL and prints
// what each statement returned. Used by `npm run db:demo:anomalies`.
//
//   node --env-file=.dev.vars scripts/run-sql.mjs db/demos/anomalies.sql
//
// Safety: it only runs files that start with BEGIN and end with ROLLBACK, so a
// demo can change rows to show a point but can never keep a change. Schema
// changes belong in db/migrations/ and `npm run db:migrate`, not here.
// Errors print only the Postgres error code, never SQL text or the connection string.
import { readFile } from "node:fs/promises";
import { Pool, neonConfig } from "@neondatabase/serverless";

neonConfig.webSocketConstructor = globalThis.WebSocket;

function fail(message) {
  console.error(`run-sql: ${message}`);
  process.exit(1);
}
const safe = (error) =>
  `database error (Postgres code ${typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown"})`;

const file = process.argv[2];
if (!file) fail("usage: run-sql.mjs <file.sql>");
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (expected in .dev.vars)");

const text = await readFile(file, "utf8").catch(() => fail(`cannot read ${file}`));
// Strip comments and blank lines to check how the file starts and ends.
const code = text
  .split(/\r?\n/)
  .map((line) => line.replace(/--.*$/, "").trim())
  .filter(Boolean)
  .join("\n");
if (!/^BEGIN;/i.test(code) || !/ROLLBACK;$/i.test(code)) {
  fail("refusing to run: a demo file must start with BEGIN; and end with ROLLBACK;");
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect().catch((error) => fail(`could not connect: ${safe(error)}`));
try {
  // Simple protocol: the whole file runs as one multi-statement query.
  const results = [await client.query(text)].flat();
  results.forEach((result, index) => {
    const label = `#${index} ${result.command ?? ""}`.trim();
    if (result.command === "SELECT") {
      console.log(`${label}: ${result.rowCount} row(s)`);
      if (result.rows.length > 0) console.table(result.rows.slice(0, 20));
    } else {
      console.log(`${label}${result.rowCount === null ? "" : ` ${result.rowCount}`}`);
    }
  });
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  fail(safe(error));
} finally {
  client.release();
  await pool.end();
}

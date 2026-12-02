// Creates every database listed in db/tenant-databases.json that does not exist
// yet on the step-10 branch (CREATE DATABASE, as the owner). Never drops or
// changes an existing database. Run once:  npm run db:create-tenant-dbs
import { Client, neonConfig } from "@neondatabase/serverless";
import { assertBranch, fail, safe, tenantDatabases } from "./tenant-dbs.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;
const SCRIPT = "create-tenant-databases";

const dbs = await tenantDatabases(SCRIPT);
const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect().catch((error) => fail(SCRIPT, `could not connect: ${safe(error)}`));
try {
  await assertBranch(SCRIPT, client);
  for (const db of dbs) {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [db.database]);
    if (rowCount > 0) {
      console.log(`${db.name}: database ${db.database} already exists (unchanged)`);
      continue;
    }
    // CREATE DATABASE cannot take a parameter; the name was checked against
    // ^[a-z][a-z0-9_]*$ in tenant-dbs.mjs, and is quoted as an identifier.
    await client.query(`CREATE DATABASE "${db.database}"`);
    console.log(`${db.name}: database ${db.database} created`);
  }
} catch (error) {
  fail(SCRIPT, safe(error));
} finally {
  await client.end();
}

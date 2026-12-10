// Cross-tenant suite against the REAL Neon databases of the step-16 branch,
// connected AS the Worker's role stockroom_app (no BYPASSRLS), on BOTH tenant
// databases: the shared pool (neondb) and the dedicated one
// (stockroom_enterprise). Run with `npm run test:db` (never part of npm test).
//
// Every statement runs inside a transaction that is ROLLED BACK: nothing is
// ever written. The owner connection (DATABASE_URL) is used only to READ which
// companies exist, so the tests can aim at real ids.
// Company ids are never printed; failures name "company A/B/E" only.
import { Client, type ClientConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const enabled = Boolean(process.env.RUN_DB_TESTS && process.env.APP_DATABASE_URL && process.env.DATABASE_URL);
const USER = "test-user";
const PROTECTED = new Set(["br-falling-night-be9z9405", "br-sparkling-credit-be934jer", "br-dry-math-beut1k6m", "br-aged-band-bervnmpj", "br-blue-fire-bea8l9q8", "br-blue-paper-bezjtnxm", "br-shy-wind-beetwosf", "br-crimson-bonus-be5odyek", "br-autumn-firefly-bespm01r", "br-noisy-cherry-bevm0gk7", "br-misty-shape-beunk2x4"]);

function urlFor(base: string | undefined, database: string): string {
  const url = new URL(base ?? "postgresql://invalid");
  url.pathname = `/${database}`;
  return url.toString();
}

type Db = { app: Client; owner: Client };
const shared = {} as Db;
const dedicated = {} as Db;
let A = ""; // a shared-tier company with data
let B = ""; // another shared-tier company with data
let E = ""; // the company with data in the dedicated database

async function open(config: ClientConfig): Promise<Client> {
  const client = new Client(config);
  await client.connect();
  return client;
}

/** Runs fn as stockroom_app in ONE transaction for `orgId` (or none) and always rolls back. */
async function asTenant<T>(db: Db, orgId: string | null, fn: (c: Client) => Promise<T>): Promise<T> {
  await db.app.query("BEGIN");
  try {
    if (orgId !== null) await db.app.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return await fn(db.app);
  } finally {
    await db.app.query("ROLLBACK");
  }
}

/** The Postgres error code of fn, or "ok". Uses a savepoint so the transaction survives. */
async function codeOf(c: Client, text: string, params: unknown[] = []): Promise<string> {
  await c.query("SAVEPOINT attempt");
  try {
    await c.query(text, params);
    await c.query("RELEASE SAVEPOINT attempt");
    return "ok";
  } catch (error) {
    await c.query("ROLLBACK TO SAVEPOINT attempt");
    return String((error as { code?: string }).code ?? "unknown");
  }
}

const READABLE = [
  "public.categories", "public.customers", "public.products", "public.orders", "public.order_items", "staging.flat_sales",
  "public.company_settings", "public.policy_documents", "public.policy_passages", "public.company_playbook", // Step 07, Step 08, Step 10
  "public.imports", "public.import_rows", // Step 12
  "public.reports", // Step 13
  "public.events_outbox", "public.event_subscriptions", // Step 16
];

describe.skipIf(!enabled)("cross-tenant isolation on the real step-16 databases (as stockroom_app)", () => {
  beforeAll(async () => {
    shared.owner = await open({ connectionString: process.env.DATABASE_URL });
    const [{ branch }] = (await shared.owner.query("SELECT current_setting('neon.branch_id', true) AS branch")).rows;
    if (branch !== process.env.NEON_DEV_BRANCH_ID || PROTECTED.has(branch)) throw new Error("not the step-16 branch: refusing to run");
    shared.app = await open({ connectionString: process.env.APP_DATABASE_URL });
    dedicated.owner = await open({ connectionString: urlFor(process.env.DATABASE_URL, "stockroom_enterprise") });
    dedicated.app = await open({ connectionString: urlFor(process.env.APP_DATABASE_URL, "stockroom_enterprise") });
    for (const c of [shared.app, dedicated.app]) {
      const [{ who, br }] = (await c.query("SELECT current_user AS who, current_setting('neon.branch_id', true) AS br")).rows;
      if (who !== "stockroom_app" || br !== branch) throw new Error("connector is not stockroom_app on the step-16 branch");
    }
    const orgs = (await shared.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 2")).rows;
    if (orgs.length < 2) throw new Error("the shared database needs two companies with orders");
    [A, B] = [orgs[0].org_id, orgs[1].org_id];
    const ent = (await dedicated.owner.query("SELECT org_id FROM public.orders GROUP BY org_id ORDER BY count(*) DESC, org_id LIMIT 1")).rows;
    if (ent.length < 1) throw new Error("the dedicated database needs a company with orders");
    E = ent[0].org_id;
  });

  afterAll(async () => {
    for (const c of [shared.app, shared.owner, dedicated.app, dedicated.owner]) await c?.end().catch(() => {});
  });

  it("a query with its WHERE clause removed still returns only company A's rows (RLS), on every readable table", async () => {
    for (const table of READABLE) {
      const ownerCount = Number((await shared.owner.query(`SELECT count(*) AS n FROM ${table} WHERE org_id = $1`, [A])).rows[0].n);
      const rows = await asTenant(shared, A, async (c) => (await c.query(`SELECT org_id FROM ${table}`)).rows);
      expect(rows.length, table).toBe(ownerCount);
      expect(rows.every((r) => r.org_id === A), table).toBe(true);
    }
  });

  it("with no company set, every readable table shows 0 rows (fails closed)", async () => {
    for (const table of READABLE) {
      const n = await asTenant(shared, null, async (c) => (await c.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
      expect(Number(n), table).toBe(0);
    }
  });

  it("company B's real order id, guessed by company A, is not found", async () => {
    const { order_id } = (await shared.owner.query("SELECT order_id FROM public.orders WHERE org_id = $1 ORDER BY order_id LIMIT 1", [B])).rows[0];
    const rows = await asTenant(shared, A, async (c) =>
      (await c.query("SELECT * FROM public.orders WHERE order_id = $1 AND org_id = $2", [order_id, B])).rows,
    );
    expect(rows).toHaveLength(0);
    const lines = await asTenant(shared, A, async (c) => (await c.query("SELECT * FROM public.order_items WHERE org_id = $1", [B])).rows);
    expect(lines).toHaveLength(0);
  });

  it("company A cannot write rows labelled company B (orders, order_items, company_settings)", async () => {
    await asTenant(shared, A, async (c) => {
      const customer = (await c.query("SELECT customer_id FROM public.customers LIMIT 1")).rows[0].customer_id;
      expect(await codeOf(c, "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'T7-X', $2, '2025-12-31')", [B, customer])).toBe("42501");
      expect(await codeOf(c, "INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 'T7-X', 1, 1, 1)", [B])).toBe("42501");
      expect(
        await codeOf(c, "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 0, 'test')", [B]),
      ).toBe("42501");
      // Control: the same insert for its OWN company works (and is rolled back).
      expect(
        await codeOf(c, "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 0, 'test')", [A]),
      ).toBe("ok");
    });
  });

  it("company A's UPDATE aimed at company B's settings changes nothing", async () => {
    await asTenant(shared, B, async (c) => {
      // Make sure B has a settings row inside this (rolled-back) transaction ...
      // (Since Step 08: on a branch copied from an earlier step, B may already have
      // one saved earlier, so the insert must not fail on the primary key.)
      await c.query("INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 1, 'test') ON CONFLICT (org_id) DO NOTHING", [B]);
      expect((await c.query("SELECT count(*)::int AS n FROM public.company_settings")).rows[0].n).toBe(1);
      // ... then switch the transaction to A (as a second request would) and try to change it.
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      const result = await c.query("UPDATE public.company_settings SET currency = 'XXX' WHERE org_id = $1", [B]);
      expect(result.rowCount).toBe(0);
    });
  });

  it("the connector cannot DELETE, TRUNCATE or read the unexposed staging tables", async () => {
    await asTenant(shared, A, async (c) => {
      expect(await codeOf(c, "DELETE FROM public.orders")).toBe("42501");
      expect(await codeOf(c, "DELETE FROM public.company_settings")).toBe("42501");
      expect(await codeOf(c, "TRUNCATE public.company_settings")).toBe("42501");
      expect(await codeOf(c, "SELECT 1 FROM staging.orders_2nf")).toBe("42501");
    });
  });

  it("the company setting lasts for one transaction only (a pooled connection never leaks it)", async () => {
    await asTenant(shared, A, async (c) => {
      expect(Number((await c.query("SELECT count(*) AS n FROM public.orders")).rows[0].n)).toBeGreaterThan(0);
    });
    const after = await asTenant(shared, null, async (c) => (await c.query("SELECT count(*) AS n FROM public.orders")).rows[0].n);
    expect(Number(after)).toBe(0);
  });

  it("the dedicated database holds none of the shared companies' rows (silo), and RLS applies inside it too", async () => {
    for (const org of [A, B]) {
      if (org === E) continue;
      const ownerCount = Number((await dedicated.owner.query("SELECT count(*) AS n FROM public.orders WHERE org_id = $1", [org])).rows[0].n);
      expect(ownerCount).toBe(0);
      const seen = await asTenant(dedicated, org, async (c) => (await c.query("SELECT count(*) AS n FROM public.orders")).rows[0].n);
      expect(Number(seen)).toBe(0);
    }
    const own = await asTenant(dedicated, E, async (c) => (await c.query("SELECT org_id FROM public.orders")).rows);
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((r) => r.org_id === E)).toBe(true);
    const none = await asTenant(dedicated, null, async (c) => (await c.query("SELECT count(*) AS n FROM public.orders")).rows[0].n);
    expect(Number(none)).toBe(0);
  });

  it("events and subscriptions never cross companies, and a claimed event is claimed once", async () => {
    await asTenant(shared, A, async (c) => {
      const eventId = crypto.randomUUID();
      expect(await codeOf(c, "INSERT INTO public.events_outbox (event_id, org_id, event_type, payload) VALUES ($1::uuid, $2, 'order.created', '{}'::jsonb)", [eventId, A])).toBe("ok");
      expect(await codeOf(c, "INSERT INTO public.events_outbox (event_id, org_id, event_type, payload) VALUES ($1::uuid, $2, 'order.created', '{}'::jsonb)", [crypto.randomUUID(), B])).toBe("42501");
      expect((await c.query("SELECT count(*)::int AS n FROM public.events_outbox")).rows[0].n).toBe(1);
      expect((await c.query("SELECT count(*)::int AS n FROM public.events_outbox WHERE org_id = $1", [B])).rows[0].n).toBe(0);

      // The atomic claim (step 16 consumer): one delivery wins, a duplicate gets no row.
      const claim = "UPDATE public.events_outbox SET status = 'publishing', claimed_at = now() WHERE event_id = $1::uuid AND org_id = $2 AND (status = 'pending' OR (status = 'publishing' AND claimed_at < now() - interval '5 minutes')) RETURNING event_id";
      expect((await c.query(claim, [eventId, A])).rowCount).toBe(1);
      expect((await c.query(claim, [eventId, A])).rowCount).toBe(0);

      // A webhook subscription for A works; one labelled B is refused by RLS.
      const secret = "whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
      expect(
        await codeOf(
          c,
          "INSERT INTO public.event_subscriptions (org_id, user_id, event_type, delivery_mode, target_url, secret) VALUES ($1, $2, 'order.created', 'webhook', 'https://hooks.example.com/a', $3)",
          [A, USER, secret],
        ),
      ).toBe("ok");
      expect(
        await codeOf(
          c,
          "INSERT INTO public.event_subscriptions (org_id, user_id, event_type, delivery_mode, target_url, secret) VALUES ($1, $2, 'order.created', 'webhook', 'https://hooks.example.com/b', $3)",
          [B, USER, secret],
        ),
      ).toBe("42501");
      expect((await c.query("SELECT count(*)::int AS n FROM public.event_subscriptions")).rows[0].n).toBe(1);
    });
  });

  it("both tenant databases are at the same migration version", async () => {
    const a = (await shared.owner.query("SELECT version, checksum FROM public.schema_migrations ORDER BY version")).rows;
    const b = (await dedicated.owner.query("SELECT version, checksum FROM public.schema_migrations ORDER BY version")).rows;
    expect(b).toEqual(a);
    expect(a.map((r) => r.version)).toContain("0007");
  });
});

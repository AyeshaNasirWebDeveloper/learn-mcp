// Row-level security on the REAL Neon branch (npm run test:db). Not part of `npm test`.
// NOT RUN YET: needs the Step 21 Neon branch, created with your approval (see NOTES.md).
//
// Two connections, from git-ignored .dev.vars only:
//   DATABASE_URL            the owner role: seeds two test companies (owners bypass RLS)
//   CONNECTOR_DATABASE_URL  the stockroom_inventory_app role: what the Worker uses
// It creates only rows with the test company ids below, and removes exactly those rows afterwards.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";

const OWNER = process.env.DATABASE_URL;
const CONNECTOR = process.env.CONNECTOR_DATABASE_URL;
const enabled = process.env.RUN_DB_TESTS === "1" && Boolean(OWNER) && Boolean(CONNECTOR);
const ORG_A = "test-rls-company-a-step21";
const ORG_B = "test-rls-company-b-step21";

describe.skipIf(!enabled)("row-level security on Neon (the connector role)", () => {
  let owner: pg.Client;
  let supplierB = 0;

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    await owner.query("DELETE FROM public.suppliers WHERE org_id IN ($1, $2)", [ORG_A, ORG_B]);
    await owner.query("INSERT INTO public.suppliers (org_id, name) VALUES ($1, 'RLS test supplier A'), ($2, 'RLS test supplier B')", [ORG_A, ORG_B]);
    const { rows } = await owner.query("SELECT supplier_id FROM public.suppliers WHERE org_id = $1", [ORG_B]);
    supplierB = Number(rows[0].supplier_id);
  });

  afterAll(async () => {
    await owner?.query("DELETE FROM public.suppliers WHERE org_id IN ($1, $2)", [ORG_A, ORG_B]);
    await owner?.end();
  });

  it("company A sees only its own supplier", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    const [rows] = await db.read([{ text: "SELECT org_id, name FROM public.suppliers WHERE org_id = $1 OR org_id = $2", params: [ORG_A, ORG_B] }]);
    expect(rows.map((r) => r.org_id)).toEqual([ORG_A]);
  });

  it("company A asking for company B's supplier by id gets nothing", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    const [rows] = await db.read([{ text: "SELECT supplier_id FROM public.suppliers WHERE supplier_id = $1", params: [supplierB] }]);
    expect(rows).toHaveLength(0);
  });

  it("company A cannot insert a row for company B (WITH CHECK refuses it)", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    await expect(db.write((q) => q("INSERT INTO public.suppliers (org_id, name) VALUES ($1, 'sneaky')", [ORG_B]))).rejects.toThrow();
  });

  it("with no company set, the connector sees no rows at all (fails closed)", async () => {
    const client = new pg.Client({ connectionString: CONNECTOR });
    await client.connect();
    try {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM public.suppliers WHERE org_id IN ($1, $2)", [ORG_A, ORG_B]);
      expect(rows[0].n).toBe(0);
    } finally {
      await client.end();
    }
  });
});

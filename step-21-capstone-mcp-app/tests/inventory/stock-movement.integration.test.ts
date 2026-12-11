// Stock movements on Neon, through the connector role and row-level security.
// Runs ONLY with `npm run test:db` against a DISPOSABLE test branch
// (.dev.vars: DATABASE_URL = owner, CONNECTOR_DATABASE_URL = connector).
// It creates and deletes its own test companies. It never runs in `npm test`.
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db";
import { InventoryError, recordMovement } from "../../src/inventory/repo";
import type { TenantContext } from "../../src/tenant";

const OWNER = process.env.DATABASE_URL;
const CONNECTOR = process.env.CONNECTOR_DATABASE_URL;
const enabled = process.env.RUN_DB_TESTS === "1" && Boolean(OWNER) && Boolean(CONNECTOR);
const ORG_A = "test-stock-company-a-step21";
const ORG_B = "test-stock-company-b-step21";

const ctxFor = (orgId: string, role: "admin" | "member" = "admin"): TenantContext => ({
  orgId, userId: "test-user", role, requestId: "test-request",
});

describe.skipIf(!enabled)("stock movements on Neon (the connector role)", () => {
  let owner: pg.Client;
  let productA = 0;
  let productB = 0;

  // Company A starts with 4 units of product A (a receipt), so a sale of 3 is allowed once.
  const onHand = async (orgId: string, productId: number) => {
    const { rows } = await owner.query(
      "SELECT COALESCE(SUM(quantity_change), 0)::int AS n FROM public.stock_movements WHERE org_id = $1 AND product_id = $2",
      [orgId, productId],
    );
    return rows[0].n as number;
  };

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: OWNER });
    await owner.connect();
    await cleanup();
    for (const org of [ORG_A, ORG_B]) {
      const { rows: [s] } = await owner.query(
        "INSERT INTO public.suppliers (org_id, name) VALUES ($1, 'Stock test supplier') RETURNING supplier_id", [org]);
      const { rows: [p] } = await owner.query(
        "INSERT INTO public.products (org_id, sku, name, supplier_id, unit_cost_minor) VALUES ($1, 'TEST-STOCK-1', 'Test item', $2, 100) RETURNING product_id",
        [org, s.supplier_id]);
      await owner.query(
        "INSERT INTO public.stock_movements (org_id, product_id, quantity_change, reason, note, created_by) VALUES ($1, $2, 4, 'receipt', 'test seed', 'test-user')",
        [org, p.product_id]);
      if (org === ORG_A) productA = Number(p.product_id);
      else productB = Number(p.product_id);
    }
  });

  afterAll(async () => {
    await cleanup();
    await owner?.end();
  });

  async function cleanup() {
    for (const table of ["stock_movements", "products", "suppliers"]) {
      await owner.query(`DELETE FROM public.${table} WHERE org_id IN ($1, $2)`, [ORG_A, ORG_B]);
    }
  }

  it("records a sale and lowers stock by the sold quantity", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    const result = await recordMovement(db, ctxFor(ORG_A), { productId: productA, reason: "sale", change: -1, note: "test sale" });
    expect(result.on_hand_before).toBe(4);
    expect(result.on_hand_after).toBe(3);
    expect(await onHand(ORG_A, productA)).toBe(3);
  });

  it("records a count adjustment in either direction", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    const result = await recordMovement(db, ctxFor(ORG_A), { productId: productA, reason: "count_adjustment", change: 1, note: "test count" });
    expect(result.on_hand_after).toBe(4);
    expect(await onHand(ORG_A, productA)).toBe(4);
  });

  it("refuses a sale that would take stock below zero, and records nothing", async () => {
    const db = forTenant(CONNECTOR!, ORG_A);
    const before = await onHand(ORG_A, productA);
    await expect(recordMovement(db, ctxFor(ORG_A), { productId: productA, reason: "sale", change: -99, note: "too many" }))
      .rejects.toBeInstanceOf(InventoryError);
    expect(await onHand(ORG_A, productA)).toBe(before);
  });

  it("two sales that together exceed stock: exactly one succeeds (no oversell)", async () => {
    // Each call opens its own connection and transaction, as two Worker requests would.
    const sale = () => recordMovement(forTenant(CONNECTOR!, ORG_A), ctxFor(ORG_A), { productId: productA, reason: "sale", change: -3, note: "race" });
    const before = await onHand(ORG_A, productA);
    const results = await Promise.allSettled([sale(), sale()]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(InventoryError);
    expect(await onHand(ORG_A, productA)).toBe(before - 3);
  });

  it("company B cannot move company A's product (not found, nothing recorded)", async () => {
    const db = forTenant(CONNECTOR!, ORG_B);
    const before = await onHand(ORG_A, productA);
    await expect(recordMovement(db, ctxFor(ORG_B), { productId: productA, reason: "sale", change: -1, note: "cross-tenant" }))
      .rejects.toThrow("No product with that id in your company");
    expect(await onHand(ORG_A, productA)).toBe(before);
  });

  it("company B's own product is unaffected by company A's sales", async () => {
    expect(await onHand(ORG_B, productB)).toBe(4);
  });
});

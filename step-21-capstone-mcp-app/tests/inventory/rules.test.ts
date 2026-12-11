// The inventory business rules, tested exactly. These are the rules that decide
// stock, money and approvals, so every branch has a case here.
import { describe, expect, it } from "vitest";
import {
  checkPoTransition,
  movementSignIsValid,
  onHandAfter,
  onHandFromMovements,
  outstandingQuantity,
  parseCursor,
  poTotalMinor,
  proposeReorders,
  reasonsAllowedFor,
  stockStatus,
} from "../../src/inventory/rules";
import { escapeLike } from "../../src/inventory/repo";
import { findTenantArgument, findTenantArgumentInRpc, parseRole, roleLabel, tenantKey, type TenantContext } from "../../src/tenant";

describe("stock on hand and status", () => {
  it("on hand is the sum of the movement ledger", () => {
    expect(onHandFromMovements([])).toBe(0);
    expect(onHandFromMovements([10, -3, 5, -12])).toBe(0);
  });

  it("out at zero or below, low at or under the scaled reorder level, otherwise ok", () => {
    expect(stockStatus(0, 10, 100)).toBe("out");
    expect(stockStatus(-2, 10, 100)).toBe("out");
    expect(stockStatus(10, 10, 100)).toBe("low");
    expect(stockStatus(11, 10, 100)).toBe("ok");
    // A 150 percent playbook lifts the line: 15 is the threshold for reorder level 10.
    expect(stockStatus(15, 10, 150)).toBe("low");
    expect(stockStatus(16, 10, 150)).toBe("ok");
    // A 50 percent playbook: 5 is the threshold for reorder level 10.
    expect(stockStatus(6, 10, 50)).toBe("ok");
    expect(stockStatus(5, 10, 50)).toBe("low");
  });

  it("a product with no reorder level is only ever out or ok", () => {
    expect(stockStatus(0, 0, 100)).toBe("out");
    expect(stockStatus(1, 0, 100)).toBe("ok");
  });
});

describe("stock movements", () => {
  it("receipts and returns add, sales remove, count adjustments may go either way", () => {
    expect(movementSignIsValid("receipt", 5)).toBe(true);
    expect(movementSignIsValid("receipt", -5)).toBe(false);
    expect(movementSignIsValid("return", 1)).toBe(true);
    expect(movementSignIsValid("return", -1)).toBe(false);
    expect(movementSignIsValid("sale", -2)).toBe(true);
    expect(movementSignIsValid("sale", 2)).toBe(false);
    expect(movementSignIsValid("count_adjustment", 3)).toBe(true);
    expect(movementSignIsValid("count_adjustment", -3)).toBe(true);
  });

  it("a zero or non-integer change is never valid", () => {
    expect(movementSignIsValid("count_adjustment", 0)).toBe(false);
    expect(movementSignIsValid("receipt", 1.5)).toBe(false);
  });

  it("a sale that would take stock below zero is refused (null)", () => {
    expect(onHandAfter(5, -5)).toBe(0);
    expect(onHandAfter(5, -6)).toBeNull();
    expect(onHandAfter(0, 4)).toBe(4);
  });

  it("staff may record receipt, return and sale only; count adjustments are manager-only", () => {
    expect(reasonsAllowedFor("member")).toEqual(["receipt", "return", "sale"]);
    expect(reasonsAllowedFor("admin")).toContain("count_adjustment");
  });
});

describe("purchase-order state machine", () => {
  const base = { totalMinor: 10_000, staffSubmitLimitMinor: 50_000 };

  it("a manager may submit, receive and cancel", () => {
    expect(checkPoTransition({ ...base, from: "draft", to: "submitted", role: "admin" }).ok).toBe(true);
    expect(checkPoTransition({ ...base, from: "submitted", to: "received", role: "admin" }).ok).toBe(true);
    expect(checkPoTransition({ ...base, from: "submitted", to: "cancelled", role: "admin" }).ok).toBe(true);
    expect(checkPoTransition({ ...base, from: "draft", to: "cancelled", role: "admin" }).ok).toBe(true);
  });

  it("staff may submit only within the company's limit", () => {
    expect(checkPoTransition({ ...base, from: "draft", to: "submitted", role: "member" }).ok).toBe(true);
    expect(checkPoTransition({ ...base, totalMinor: 50_001, from: "draft", to: "submitted", role: "member" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, totalMinor: null, from: "draft", to: "submitted", role: "member" }).ok).toBe(false);
  });

  it("with a limit of zero, staff never submit", () => {
    const result = checkPoTransition({ totalMinor: 1, staffSubmitLimitMinor: 0, from: "draft", to: "submitted", role: "member" });
    expect(result.ok).toBe(false);
  });

  it("staff can never receive or cancel, even a draft", () => {
    expect(checkPoTransition({ ...base, from: "submitted", to: "received", role: "member" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, from: "submitted", to: "cancelled", role: "member" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, from: "draft", to: "cancelled", role: "member" }).ok).toBe(false);
  });

  it("no move is allowed out of a closed order, or skipping submission", () => {
    expect(checkPoTransition({ ...base, from: "received", to: "cancelled", role: "admin" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, from: "cancelled", to: "submitted", role: "admin" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, from: "draft", to: "received", role: "admin" }).ok).toBe(false);
    expect(checkPoTransition({ ...base, from: "received", to: "received", role: "admin" }).ok).toBe(false);
  });
});

describe("order totals and receipts", () => {
  it("totals are quantity times unit cost, in minor units", () => {
    expect(poTotalMinor([{ quantity: 3, unit_cost_minor: 250 }, { quantity: 2, unit_cost_minor: 1000 }])).toBe(2750);
    expect(poTotalMinor([])).toBe(0);
  });

  it("a line with no unit cost makes the total unknown (null)", () => {
    expect(poTotalMinor([{ quantity: 1, unit_cost_minor: 100 }, { quantity: 1, unit_cost_minor: null }])).toBeNull();
  });

  it("outstanding quantity never goes below zero", () => {
    expect(outstandingQuantity({ quantity: 10, received_quantity: 4 })).toBe(6);
    expect(outstandingQuantity({ quantity: 10, received_quantity: 10 })).toBe(0);
  });
});

describe("weekly reorder proposals", () => {
  const item = (over: Partial<Parameters<typeof proposeReorders>[0][number]>) => ({
    product_id: 1, sku: "SKU-1", supplier_id: 7, on_hand: 20, inbound: 0, reorder_level: 10, reorder_quantity: 25, ...over,
  });

  it("proposes the reorder quantity when on hand plus inbound is at or under the threshold", () => {
    const [p] = proposeReorders([item({ on_hand: 10 })], 100);
    expect(p).toMatchObject({ quantity: 25, reason: "below_reorder_level" });
  });

  it("a product that is out is proposed as out_of_stock", () => {
    expect(proposeReorders([item({ on_hand: 0 })], 100)[0]?.reason).toBe("out_of_stock");
  });

  it("does not propose again when an order is already on the way", () => {
    expect(proposeReorders([item({ on_hand: 5, inbound: 30 })], 100)).toHaveLength(0);
  });

  it("a healthy product is not proposed", () => {
    expect(proposeReorders([item({ on_hand: 50 })], 100)).toHaveLength(0);
  });

  it("the playbook threshold changes which products are proposed", () => {
    expect(proposeReorders([item({ on_hand: 12 })], 100)).toHaveLength(0);
    expect(proposeReorders([item({ on_hand: 12 })], 150)).toHaveLength(1);
  });

  it("the result is ordered by supplier, then product", () => {
    const result = proposeReorders(
      [item({ product_id: 2, supplier_id: 9, on_hand: 0 }), item({ product_id: 3, supplier_id: 4, on_hand: 0 }), item({ product_id: 1, supplier_id: 4, on_hand: 0 })],
      100,
    );
    expect(result.map((p) => [p.supplier_id, p.product_id])).toEqual([[4, 1], [4, 3], [9, 2]]);
  });
});

describe("paging and search input", () => {
  it("a cursor is digits only, and an empty cursor starts at zero", () => {
    expect(parseCursor(undefined)).toBe(0);
    expect(parseCursor("")).toBe(0);
    expect(parseCursor("42")).toBe(42);
    expect(parseCursor("4; DROP TABLE x")).toBeNull();
    expect(parseCursor("1".repeat(16))).toBeNull();
  });

  it("LIKE wildcards in search text are escaped", () => {
    expect(escapeLike("50%_off\\x")).toBe("50\\%\\_off\\\\x");
  });
});

describe("tenant identity helpers", () => {
  it("roles parse from Better Auth's stored form and display as Manager or Staff", () => {
    expect(parseRole("admin")).toBe("admin");
    expect(parseRole("owner")).toBe("admin");
    expect(parseRole("member")).toBe("member");
    expect(roleLabel("admin")).toBe("Manager");
    expect(roleLabel("member")).toBe("Staff");
  });

  it("a tenant key carries the company and refuses a key part that could shift it", () => {
    const ctx = { orgId: "org_A", userId: "u1", role: "member", requestId: "r" } as TenantContext;
    expect(tenantKey(ctx, "catalog")).toBe("org:org_A:catalog");
    expect(() => tenantKey(ctx, "a:b")).toThrow();
  });

  it("company, user and role names are found in arguments at any depth, including arrays", () => {
    expect(findTenantArgument({ search: "milk" })).toBeNull();
    expect(findTenantArgument({ org_id: "x" })).toBe("org_id");
    expect(findTenantArgument({ items: [{ product_id: 1 }, { nested: { userId: "u" } }] })).toBe("userId");
    expect(findTenantArgument({ role: "admin" })).toBe("role");
    expect(findTenantArgument({ filter: { companyId: "c" } })).toBe("companyId");
  });

  it("the JSON-RPC check looks only at tools/call and prompts/get arguments", () => {
    expect(findTenantArgumentInRpc({ method: "tools/call", params: { arguments: { tenant_id: "t" } } })).toBe("tenant_id");
    expect(findTenantArgumentInRpc({ method: "tools/list", params: { org_id: "x" } })).toBeNull();
    expect(findTenantArgumentInRpc([{ method: "prompts/get", params: { arguments: { user: "u" } } }])).toBe("user");
  });
});

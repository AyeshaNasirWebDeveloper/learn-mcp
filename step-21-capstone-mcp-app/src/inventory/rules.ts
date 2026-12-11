// The inventory business rules, as pure functions. No database, no network, no
// MCP: every rule that matters for money or stock lives here, so it can be
// unit-tested exactly, and the SQL layer (repo.ts) only stores what these
// functions decided.
import type { Role } from "../roles";

export const PO_STATUSES = ["draft", "submitted", "received", "cancelled"] as const;
export type PoStatus = (typeof PO_STATUSES)[number];

export const MOVEMENT_REASONS = ["receipt", "return", "sale", "count_adjustment"] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

export type StockStatus = "out" | "low" | "ok";

/** Stock on hand is the sum of the movement ledger; this is the same sum in code. */
export function onHandFromMovements(changes: readonly number[]): number {
  return changes.reduce((total, change) => total + change, 0);
}

/**
 * A product is "out" at zero or below, "low" when on hand is at or under its
 * reorder level scaled by the company's low-stock percentage, and "ok" otherwise.
 * Example: reorder level 10 and 100 percent: low at 10 or fewer.
 */
export function stockStatus(onHand: number, reorderLevel: number, lowStockPercent: number): StockStatus {
  if (onHand <= 0) return "out";
  const threshold = Math.floor((reorderLevel * lowStockPercent) / 100);
  return onHand <= threshold ? "low" : "ok";
}

/** Which movement reasons a role may record. Count adjustments are manager-only. */
export function reasonsAllowedFor(role: Role): readonly MovementReason[] {
  return role === "admin" ? MOVEMENT_REASONS : (["receipt", "return", "sale"] as const);
}

/** The sign rule: receipts and returns add stock, sales remove it. A count adjustment may go either way. */
export function movementSignIsValid(reason: MovementReason, quantityChange: number): boolean {
  if (!Number.isInteger(quantityChange) || quantityChange === 0) return false;
  if (reason === "receipt" || reason === "return") return quantityChange > 0;
  if (reason === "sale") return quantityChange < 0;
  return true;
}

/**
 * Returns the stock after a movement, or null when it would go negative. A sale
 * that would take stock below zero is refused, so the company never sells stock
 * it does not have. The caller must hold the product row lock (FOR UPDATE)
 * while reading on-hand and writing the movement, so two sales cannot both pass.
 */
export function onHandAfter(onHand: number, change: number): number | null {
  const next = onHand + change;
  return next < 0 ? null : next;
}

export type PoTransitionCheck = { ok: true } | { ok: false; reason: string };

/**
 * The purchase-order state machine:
 *   draft      -> submitted   manager, or staff when the total is within the staff limit
 *   draft      -> cancelled   manager
 *   submitted  -> received    manager (goods arrived; stock is booked from the lines)
 *   submitted  -> cancelled   manager
 * Anything else is refused. `totalMinor` is null when a line has no unit cost,
 * which counts as "above the staff limit": staff cannot submit an order whose
 * value is unknown.
 */
export function checkPoTransition(args: {
  from: PoStatus;
  to: PoStatus;
  role: Role;
  totalMinor: number | null;
  staffSubmitLimitMinor: number;
}): PoTransitionCheck {
  const { from, to, role, totalMinor, staffSubmitLimitMinor } = args;
  if (from === "draft" && to === "submitted") {
    if (role === "admin") return { ok: true };
    if (staffSubmitLimitMinor <= 0) return { ok: false, reason: "Staff cannot submit purchase orders for this company. A manager must submit it." };
    if (totalMinor === null || totalMinor > staffSubmitLimitMinor) {
      return { ok: false, reason: "This order is above the staff submit limit (or has no known total). A manager must submit it." };
    }
    return { ok: true };
  }
  if (role !== "admin" && (to === "received" || to === "cancelled" || (from === "draft" && to === "submitted"))) {
    return { ok: false, reason: `Only a manager can change an order from ${from} to ${to}.` };
  }
  if (from === "draft" && (to === "cancelled")) return { ok: true };
  if (from === "submitted" && (to === "received" || to === "cancelled")) return { ok: true };
  return { ok: false, reason: `An order cannot move from ${from} to ${to}.` };
}

/** Total of a purchase order in minor units, or null if any line has no unit cost. */
export function poTotalMinor(lines: readonly { quantity: number; unit_cost_minor: number | null }[]): number | null {
  let total = 0;
  for (const line of lines) {
    if (line.unit_cost_minor === null) return null;
    total += line.quantity * line.unit_cost_minor;
  }
  return total;
}

/** Quantity still to arrive on an order line. */
export function outstandingQuantity(line: { quantity: number; received_quantity: number }): number {
  return Math.max(0, line.quantity - line.received_quantity);
}

export type ReorderCandidate = {
  product_id: number;
  sku: string;
  supplier_id: number;
  on_hand: number;
  inbound: number;
  reorder_level: number;
  reorder_quantity: number;
};

export type ReorderProposal = {
  product_id: number;
  sku: string;
  supplier_id: number;
  quantity: number;
  reason: "out_of_stock" | "below_reorder_level";
};

/**
 * The weekly reorder rule: a product needs a reorder when on hand PLUS what is
 * already on order is at or under its reorder level (scaled by the company's
 * percentage). The proposal is the product's reorder quantity. Products with
 * an order already on the way are not proposed twice.
 */
export function proposeReorders(candidates: readonly ReorderCandidate[], lowStockPercent: number): ReorderProposal[] {
  const proposals: ReorderProposal[] = [];
  for (const item of candidates) {
    const threshold = Math.floor((item.reorder_level * lowStockPercent) / 100);
    const position = item.on_hand + item.inbound;
    if (position > threshold) continue;
    proposals.push({
      product_id: item.product_id,
      sku: item.sku,
      supplier_id: item.supplier_id,
      quantity: item.reorder_quantity,
      reason: item.on_hand <= 0 ? "out_of_stock" : "below_reorder_level",
    });
  }
  return proposals.sort((a, b) => a.supplier_id - b.supplier_id || a.product_id - b.product_id);
}

/** Pagination: a cursor is the last id returned (keyset paging), so pages stay stable. */
export const PAGE_MAX = 50;
export const PAGE_DEFAULT = 20;

export function parseCursor(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === "") return 0;
  if (!/^[0-9]{1,15}$/.test(cursor)) return null;
  return Number(cursor);
}

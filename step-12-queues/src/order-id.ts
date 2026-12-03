import { randomBytes } from "node:crypto";

/** A new order id: WEB-YYYYMMDD-<8 hex>. Random, so two calls never collide in practice. */
export function newOrderId(date: string): string {
  return `WEB-${date.replace(/-/g, "")}-${randomBytes(4).toString("hex").toUpperCase()}`;
}

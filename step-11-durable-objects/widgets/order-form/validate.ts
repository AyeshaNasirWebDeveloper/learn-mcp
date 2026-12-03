// Pure validation for the order form, tested on its own. The server's
// create_order schema checks everything again (the widget is a convenience,
// never the security boundary).
import type { OrderFormCustomer, OrderFormProduct } from "../../src/order-form-schemas";

export type FormValues = { customerId: string; productId: string; quantity: string };
export type FormErrors = Partial<Record<keyof FormValues, string>>;
export type ValidOrder = { customer_id: number; items: [{ product_id: number; quantity: number }] };

export const MAX_QUANTITY = 10_000;

export function validateOrder(
  values: FormValues,
  customers: OrderFormCustomer[],
  products: OrderFormProduct[],
): { ok: true; order: ValidOrder } | { ok: false; errors: FormErrors } {
  const errors: FormErrors = {};
  const customerId = Number(values.customerId);
  const productId = Number(values.productId);
  if (!values.customerId) errors.customerId = "Choose a customer.";
  else if (!customers.some((c) => c.customer_id === customerId)) errors.customerId = "Choose a customer from the list.";
  if (!values.productId) errors.productId = "Choose a product.";
  else if (!products.some((p) => p.product_id === productId)) errors.productId = "Choose a product from the list.";
  const q = values.quantity.trim();
  const quantity = Number(q);
  if (!q) errors.quantity = "Enter a quantity.";
  else if (!/^\d+$/.test(q) || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    errors.quantity = `Enter a whole number from 1 to ${MAX_QUANTITY}.`;
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, order: { customer_id: customerId, items: [{ product_id: productId, quantity }] } };
}

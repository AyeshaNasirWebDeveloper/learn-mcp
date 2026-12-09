// Step 09: input and output of open_order_form, the read-only tool that opens
// the OrderForm widget. Kept in its own pure file so the server, the tests and
// the widget bundle (widgets/order-form) all use the SAME schema: the widget
// checks the data it receives against exactly what the server promises.
//
// Like every other tool, it takes no company or user id. The company is the
// one in the verified token.
import { z } from "zod";

/** At most this many customers and products are sent to the form (payload budget). */
export const FORM_OPTIONS_MAX = 100;

export const openOrderFormInputSchema = z.strictObject({
  product_name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('The product the user named, in their words (for example "Milk Powder"), to preselect in the form. Leave it out if they named none.'),
  customer_name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe("The customer the user named, to preselect in the form. Leave it out if they named none."),
  quantity: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe("How many units the user asked for, 1 to 10000, to prefill. Leave it out if they did not say."),
});

export const orderFormCustomerSchema = z.object({ customer_id: z.number(), name: z.string(), city: z.string() });
export const orderFormProductSchema = z.object({ product_id: z.number(), name: z.string(), unit_price: z.string() });

export const openOrderFormOutputSchema = z.object({
  customers: z.array(orderFormCustomerSchema),
  products: z.array(orderFormProductSchema),
  // What to preselect. null means "the user did not say" or "no single match".
  prefill: z.object({
    customer_id: z.number().nullable(),
    product_id: z.number().nullable(),
    quantity: z.number().nullable(),
  }),
  // true when the company has more than FORM_OPTIONS_MAX customers or products.
  truncated: z.boolean(),
});

export type OrderFormCustomer = z.infer<typeof orderFormCustomerSchema>;
export type OrderFormProduct = z.infer<typeof orderFormProductSchema>;
export type OpenOrderFormOutput = z.infer<typeof openOrderFormOutputSchema>;

/**
 * Picks the ONE option whose name matches what the user typed: an exact match
 * (ignoring case) first, then a single "contains" match. Anything ambiguous
 * gives null, so the user chooses in the form instead of us guessing.
 */
export function matchByName<T extends { name: string }>(options: T[], wanted: string | undefined): T | null {
  if (!wanted) return null;
  const w = wanted.trim().toLowerCase();
  const exact = options.filter((o) => o.name.toLowerCase() === w);
  if (exact.length === 1) return exact[0];
  const partial = options.filter((o) => o.name.toLowerCase().includes(w));
  return partial.length === 1 ? partial[0] : null;
}

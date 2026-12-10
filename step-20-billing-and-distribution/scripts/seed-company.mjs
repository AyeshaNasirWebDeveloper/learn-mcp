// Copies the demo company's sample data into ONE real company, so a signed-in
// user of that company can try the sales tools on their own data.
//
//   npm run db:seed:company -- <orgId>
//   (= node --env-file=.dev.vars scripts/seed-company.mjs <orgId>)
//
// <orgId> is the Better Auth organization id of YOUR company (from the
// "organization" table in D1). It is required: the script never guesses one.
//
// What it copies, all from org 'demo' into <orgId>, in ONE transaction:
//   staging.flat_sales (the original sheet, so compare_designs works too),
//   categories, customers, products (with Rose Water), orders, order_items.
// New ids are generated for the target company; rows are matched by their
// natural keys (category name, customer email, product name, order id).
// The 1NF/2NF staging tables are not copied: no tool reads them.
//
// Idempotent: if the target company already has any of this data, it changes
// nothing and says so. It never touches the demo rows or any other company.
// Errors print only the Postgres error code.
import { Pool, neonConfig } from "@neondatabase/serverless";

neonConfig.webSocketConstructor = globalThis.WebSocket;

const SOURCE = "demo";
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/; // same rule as identity.ts

function fail(message) {
  console.error(`seed-company: ${message}`);
  process.exit(1);
}
const safe = (error) =>
  `database error (Postgres code ${typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown"})`;

const target = process.argv[2];
if (!target) fail("usage: seed-company.mjs <orgId>  (your company's Better Auth organization id)");
if (!SAFE_ID.test(target)) fail("the org id must be 1-64 letters, digits, '_' or '-'");
if (target === SOURCE) fail(`refusing to copy '${SOURCE}' onto itself`);
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set (expected in .dev.vars)");

const STEPS = [
  [
    "staging.flat_sales",
    `INSERT INTO staging.flat_sales
       (org_id, order_id, order_date, customer_name, customer_email, customer_city,
        category_name, product_name, unit_price, quantity, line_total)
     SELECT $1, order_id, order_date, customer_name, customer_email, customer_city,
            category_name, product_name, unit_price, quantity, line_total
     FROM staging.flat_sales WHERE org_id = $2 ORDER BY row_id`,
  ],
  [
    "categories",
    `INSERT INTO public.categories (org_id, name)
     SELECT $1, name FROM public.categories WHERE org_id = $2 ORDER BY category_id`,
  ],
  [
    "customers",
    `INSERT INTO public.customers (org_id, name, email, city)
     SELECT $1, name, email, city FROM public.customers WHERE org_id = $2 ORDER BY customer_id`,
  ],
  [
    "products",
    // Step 08: the description is copied too; its embedding is NOT (npm run
    // embed makes it for the target company).
    `INSERT INTO public.products (org_id, category_id, name, unit_price, description)
     SELECT $1, tc.category_id, sp.name, sp.unit_price, sp.description
     FROM public.products AS sp
     JOIN public.categories AS sc ON sc.org_id = sp.org_id AND sc.category_id = sp.category_id
     JOIN public.categories AS tc ON tc.org_id = $1 AND tc.name = sc.name
     WHERE sp.org_id = $2
     ORDER BY sp.product_id`,
  ],
  [
    "orders",
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
     SELECT $1, so.order_id, tcu.customer_id, so.order_date
     FROM public.orders AS so
     JOIN public.customers AS scu ON scu.org_id = so.org_id AND scu.customer_id = so.customer_id
     JOIN public.customers AS tcu ON tcu.org_id = $1 AND tcu.email = scu.email
     WHERE so.org_id = $2
     ORDER BY so.order_id`,
  ],
  [
    "order_items",
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, si.order_id, tp.product_id, si.quantity, si.unit_price
     FROM public.order_items AS si
     JOIN public.products AS sp ON sp.org_id = si.org_id AND sp.product_id = si.product_id
     JOIN public.products AS tp ON tp.org_id = $1 AND tp.name = sp.name
     WHERE si.org_id = $2
     ORDER BY si.order_id, tp.product_id`,
  ],
];

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const client = await pool.connect().catch((error) => fail(`could not connect: ${safe(error)}`));
try {
  await client.query("BEGIN");
  await client.query("SELECT pg_advisory_xact_lock(hashtext('learn-mcp-step-05:seed'))");

  const existing = await client.query(
    `SELECT (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)
          + (SELECT count(*) FROM public.categories WHERE org_id = $1)
          + (SELECT count(*) FROM public.customers  WHERE org_id = $1)
          + (SELECT count(*) FROM public.products   WHERE org_id = $1)
          + (SELECT count(*) FROM public.orders     WHERE org_id = $1) AS rows`,
    [target],
  );
  if (Number(existing.rows[0].rows) > 0) {
    await client.query("ROLLBACK");
    console.log("this company already has sales data: nothing copied");
  } else {
    for (const [table, sql] of STEPS) {
      const result = await client.query(sql, [target, SOURCE]);
      console.log(`${table}: ${result.rowCount} row(s) copied`);
    }
    await client.query("COMMIT");
    console.log("done");
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  fail(`nothing was copied (rolled back): ${safe(error)}`);
} finally {
  client.release();
  await pool.end();
}

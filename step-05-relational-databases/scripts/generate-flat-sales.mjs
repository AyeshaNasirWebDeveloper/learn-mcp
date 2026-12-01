// Generates db/migrations/0001_staging_flat_sales.sql: a year (2025) of sales
// for the demo company, as ONE flat, unnormalized table, the way the data
// arrives from a spreadsheet export.
//
//   node scripts/generate-flat-sales.mjs          writes the migration file
//   node scripts/generate-flat-sales.mjs --stats  also prints counts as JSON
//
// It is deterministic: a seeded PRNG (mulberry32, SEED below), no Math.random
// and no clock, so running it twice gives a byte-identical file. The migration
// is generated once and committed; it is never regenerated after it has been
// applied (the migration runner's checksum would refuse a changed file).
//
// The data deliberately contains the problems a flat sheet causes:
//   (a) a customer whose city changes partway through the year
//       (Mehran Retail: Karachi, then Hyderabad from 2025-06-15)
//   (b) a product sold at two prices over time
//       (Green Tea 100g: 450.00, then 495.00 from 2025-07-01)
//   (c) five rows where one cell lists several products (a 1NF violation),
//       e.g. product_name 'Tea Rusk 200g; Fresh Milk 1L', quantity '2; 1'
//   (d) a product sold exactly once (Saffron Threads 2g), used by the
//       deletion-anomaly demo
// A product that has NEVER been sold (Rose Water 250ml) cannot appear in this
// table at all: a sales sheet has no place for it. That is the insertion
// anomaly; the product is added to the normalized catalog in a later migration.
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEED = 20250101;
const ORG_ID = "demo";
const ORDER_COUNT = 250;
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations", "0001_staging_flat_sales.sql");

// mulberry32: a tiny, well-known seeded PRNG. Same seed, same sequence.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);
const pick = (list) => list[Math.floor(rand() * list.length)];
const between = (low, high) => low + Math.floor(rand() * (high - low + 1));

// ---------- Master data (what a normalized design will later hold once) ----------

const CUSTOMERS = [
  ["Mehran Retail", "orders@mehran-retail.example", "Karachi"], // city changes (a)
  ["Indus Mart", "buying@indus-mart.example", "Sukkur"],
  ["Ravi Grocers", "ravi.grocers@shop.example", "Lahore"],
  ["Margalla Stores", "accounts@margalla.example", "Islamabad"],
  ["Khyber Traders", "khyber@traders.example", "Peshawar"],
  ["Bolan Wholesale", "info@bolan-wholesale.example", "Quetta"],
  ["Chenab Supermart", "chenab@supermart.example", "Faisalabad"],
  ["Sialkot Corner Shop", "corner@sialkot-shop.example", "Sialkot"],
  ["Shalimar Foods", "purchasing@shalimar-foods.example", "Lahore"],
  ["Clifton Convenience", "clifton@convenience.example", "Karachi"],
  ["Gulberg Mini Mart", "gulberg@minimart.example", "Lahore"],
  ["Saddar Distributors", "saddar@distributors.example", "Rawalpindi"],
  ["Multan Bazaar", "multan@bazaar.example", "Multan"],
  ["Hyderabad Fresh", "fresh@hyderabad-fresh.example", "Hyderabad"],
  ["Gwadar Supplies", "gwadar@supplies.example", "Gwadar"],
];
const CITY_CHANGE = { email: "orders@mehran-retail.example", from: "2025-06-15", city: "Hyderabad" };

// name, category, unit price (PKR)
const PRODUCTS = [
  ["Green Tea 100g", "Beverages", "450.00"], // price changes (b)
  ["Black Tea 500g", "Beverages", "980.00"],
  ["Mango Juice 1L", "Beverages", "320.00"],
  ["Mineral Water 1.5L", "Beverages", "110.00"],
  ["Tea Rusk 200g", "Snacks", "180.00"],
  ["Salted Crackers 150g", "Snacks", "140.00"],
  ["Masala Chips 120g", "Snacks", "120.00"],
  ["Chocolate Cookies 250g", "Snacks", "260.00"],
  ["Fresh Milk 1L", "Dairy", "230.00"],
  ["Plain Yogurt 500g", "Dairy", "190.00"],
  ["Cheddar Cheese 200g", "Dairy", "650.00"],
  ["Butter 100g", "Dairy", "310.00"],
  ["Dishwash Liquid 500ml", "Household", "280.00"],
  ["Laundry Powder 1kg", "Household", "540.00"],
  ["Floor Cleaner 1L", "Household", "390.00"],
  ["Trash Bags 30pc", "Household", "250.00"],
  ["Herbal Shampoo 400ml", "Personal Care", "720.00"],
  ["Bath Soap 3pc", "Personal Care", "330.00"],
  ["Toothpaste 150g", "Personal Care", "290.00"],
  ["Saffron Threads 2g", "Beverages", "1500.00"], // sold exactly once (d)
];
// Rose Water 250ml (Personal Care, 380.00) is in the catalog but never sold,
// so it is deliberately NOT in this list (see the header).
const PRICE_CHANGE = { product: "Green Tea 100g", from: "2025-07-01", price: "495.00" };
const SOLD_ONCE = "Saffron Threads 2g";
const SOLD_ONCE_ORDER = 137;
const MULTI_PRODUCT_ORDERS = [25, 75, 125, 175, 225];

const regular = PRODUCTS.filter(([name]) => name !== SOLD_ONCE);

// ---------- Orders ----------

// 250 order dates spread over 2025, sorted so order numbers follow time.
const startUtc = Date.UTC(2025, 0, 1);
const dayOffsets = Array.from({ length: ORDER_COUNT }, () => between(0, 364)).sort((x, y) => x - y);
const isoDate = (offset) => new Date(startUtc + offset * 86_400_000).toISOString().slice(0, 10);

const money = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
const cents = (price) => Math.round(Number(price) * 100);

function customerFor(email, date) {
  const [name, mail, city] = CUSTOMERS.find((customer) => customer[1] === email);
  return { name, email: mail, city: email === CITY_CHANGE.email && date >= CITY_CHANGE.from ? CITY_CHANGE.city : city };
}
function priceFor(product, date) {
  return product[0] === PRICE_CHANGE.product && date >= PRICE_CHANGE.from ? PRICE_CHANGE.price : product[2];
}

const rows = [];
for (let n = 1; n <= ORDER_COUNT; n++) {
  const orderId = `SO-2025-${String(n).padStart(4, "0")}`;
  const date = isoDate(dayOffsets[n - 1]);
  const customer = customerFor(pick(CUSTOMERS)[1], date);

  let lines;
  if (n === SOLD_ONCE_ORDER) {
    lines = [[PRODUCTS.find(([name]) => name === SOLD_ONCE), 1]];
  } else {
    const count = MULTI_PRODUCT_ORDERS.includes(n) ? 2 : between(1, 3);
    const chosen = [];
    while (chosen.length < count) {
      const product = pick(regular);
      if (!chosen.some(([p]) => p === product)) chosen.push([product, between(1, 6)]);
    }
    lines = chosen;
  }

  const priced = lines.map(([product, quantity]) => {
    const unitPrice = priceFor(product, date);
    return { name: product[0], category: product[1], unitPrice, quantity, total: cents(unitPrice) * quantity };
  });

  const base = { orderId, date, customer };
  if (MULTI_PRODUCT_ORDERS.includes(n)) {
    // (c) the sheet crammed the whole order into one row: several values per cell.
    rows.push({
      ...base,
      category: priced.map((line) => line.category).join("; "),
      product: priced.map((line) => line.name).join("; "),
      unitPrice: priced.map((line) => line.unitPrice).join("; "),
      quantity: priced.map((line) => String(line.quantity)).join("; "),
      total: priced.reduce((sum, line) => sum + line.total, 0),
      multi: true,
    });
  } else {
    for (const line of priced) {
      rows.push({ ...base, category: line.category, product: line.name, unitPrice: line.unitPrice, quantity: String(line.quantity), total: line.total, multi: false });
    }
  }
}

// ---------- Checks: the deliberate problems really are in the data ----------

const assert = (condition, message) => {
  if (!condition) throw new Error(`generator check failed: ${message}`);
};
const mehranCities = new Set(rows.filter((row) => row.customer.email === CITY_CHANGE.email).map((row) => row.customer.city));
assert(mehranCities.size === 2, "Mehran Retail must appear with two cities");
const teaPrices = new Set(rows.filter((row) => !row.multi && row.product === PRICE_CHANGE.product).map((row) => row.unitPrice));
assert(teaPrices.size === 2, "Green Tea 100g must be sold at two prices");
assert(rows.filter((row) => row.product.includes(SOLD_ONCE)).length === 1, "Saffron must be sold exactly once");
assert(rows.filter((row) => row.multi).length === MULTI_PRODUCT_ORDERS.length, "five multi-product rows");

// ---------- SQL ----------

const q = (value) => `'${String(value).replaceAll("'", "''")}'`;
const valueRow = (row) =>
  `  (${[ORG_ID, row.orderId, row.date, row.customer.name, row.customer.email, row.customer.city, row.category, row.product, row.unitPrice, row.quantity].map(q).join(", ")}, ${money(row.total)})`;

const BATCH = 100;
const inserts = [];
for (let i = 0; i < rows.length; i += BATCH) {
  inserts.push(
    `INSERT INTO staging.flat_sales\n  (org_id, order_id, order_date, customer_name, customer_email, customer_city, category_name, product_name, unit_price, quantity, line_total)\nVALUES\n${rows.slice(i, i + BATCH).map(valueRow).join(",\n")};`,
  );
}

const sql = `-- GENERATED FILE: do not edit by hand.
-- Produced by scripts/generate-flat-sales.mjs with seed ${SEED}; running the
-- script again produces this exact file (it is deterministic).
--
-- Migration 0001: the flat sales spreadsheet, loaded as-is into a staging table.
-- One row per order line, repeating the customer's name, email and city and the
-- product's name, category and price on every row. This table is deliberately
-- NOT normalized: later migrations only READ from it to build the normalized
-- tables, and its original (sometimes conflicting) values are never changed.
--
-- Why some columns are text: a spreadsheet cell can hold anything, and five rows
-- hold several products in one cell ('A; B'), so product_name, category_name,
-- unit_price and quantity cannot be typed columns here. That is a 1NF violation,
-- kept on purpose so the normalization steps have something to fix.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          text    NOT NULL,        -- the company the sheet belongs to
  order_id        text,                    -- repeated on every line of the order
  order_date      date,
  customer_name   text,                    -- customer facts, repeated per row
  customer_email  text,
  customer_city   text,
  category_name   text,                    -- product facts, repeated per row
  product_name    text,                    -- may list several products: 'A; B'
  unit_price      text,                    -- may list several prices:   '120.00; 80.00'
  quantity        text,                    -- may list several numbers:  '2; 1'
  line_total      numeric(12, 2)           -- the row's total as exported
);

${inserts.join("\n\n")}
`;

writeFileSync(OUT, sql);

if (process.argv.includes("--stats")) {
  const singleRows = rows.filter((row) => !row.multi);
  const stats = {
    seed: SEED,
    rows: rows.length,
    orders: new Set(rows.map((row) => row.orderId)).size,
    customers: new Set(rows.map((row) => row.customer.email)).size,
    productsSold: new Set(rows.flatMap((row) => row.product.split("; "))).size,
    multiProductRows: rows.filter((row) => row.multi).length,
    mehranRowsByCity: Object.fromEntries([...mehranCities].map((city) => [city, rows.filter((row) => row.customer.email === CITY_CHANGE.email && row.customer.city === city).length])),
    greenTeaRowsByPrice: Object.fromEntries([...teaPrices].map((price) => [price, singleRows.filter((row) => row.product === PRICE_CHANGE.product && row.unitPrice === price).length])),
    indusMartRows: rows.filter((row) => row.customer.email === "buying@indus-mart.example").length,
    indusMartRowsBeforeApril: rows.filter((row) => row.customer.email === "buying@indus-mart.example" && row.date < "2025-04-01").length,
    saffronOrder: rows.find((row) => row.product === SOLD_ONCE)?.orderId,
    saffronOrderRows: rows.filter((row) => row.orderId === rows.find((r) => r.product === SOLD_ONCE)?.orderId).length,
    sha256: createHash("sha256").update(sql).digest("hex"),
  };
  console.log(JSON.stringify(stats, null, 2));
}

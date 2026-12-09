// Small formatting helpers. Money arrives as exact decimal TEXT from Postgres
// ("1350.00"); we only turn it into a number for drawing and display.

/** A money string as a number, or null if it is not a valid amount. */
export function toAmount(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

const money = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** "PKR 1,350.00", or "—" when the amount is missing or invalid. */
export function formatMoney(value: string | number | null | undefined): string {
  const n = toAmount(value);
  return n === null ? "—" : `PKR ${money.format(n)}`;
}

/** "1.4K" for chart axis labels. */
export function formatCompact(n: number): string {
  return compact.format(n);
}

/** "2025-03" -> "Mar 2025"; anything else is returned unchanged. */
export function formatMonth(key: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(key);
  if (!m) return key;
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const month = names[Number(m[2]) - 1];
  return month ? `${month} ${m[1]}` : key;
}

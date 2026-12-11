// Server-side money text. Amounts are stored as integer minor units (cents).
// This file converts them to the decimal text the model and the client see,
// using integer arithmetic only, so no floating-point division is involved.
// The app stores no currency, so no currency label is ever added.

/**
 * Minor units to a plain decimal amount: 1200 -> "12.00", 25950 -> "259.50",
 * 5 -> "0.05", 0 -> "0.00", -250 -> "-2.50", 123456789 -> "1,234,567.89".
 * Returns null when the value is missing or is not a safe integer.
 */
export function formatMinorAmount(minor: number | null | undefined): string | null {
  if (minor === null || minor === undefined || !Number.isSafeInteger(minor)) return null;
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  return `${sign}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

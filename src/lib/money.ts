export function formatUAH(kop: number): string {
  const v = kop / 100;
  return `${v.toLocaleString("uk-UA", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })} ₴`;
}
export const DELIVERY_FEE = 4900;

/**
 * Parses a hryvnia amount typed by a person into integer kopecks:
 * "100", "100 грн", "100,50", "100.5 ₴", "1 000,25 UAH" → 10000, 10050, 10050, 100025.
 * Returns null for anything ambiguous or malformed ("", "abc", "1,000.50", "10.123", "-5"),
 * so a typo can never silently turn into "refund everything".
 */
export function parseUAH(input: string): number | null {
  const s = input
    .toLowerCase()
    .replace(/[\s  '’]/g, "")
    .replace(/(грн\.?|₴|uah|hrn)$/u, "");
  const m = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) return null;
  const whole = Number(m[1]);
  const frac = m[2] ? Number(m[2].padEnd(2, "0")) : 0;
  return whole * 100 + frac;
}

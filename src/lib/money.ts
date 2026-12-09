export function formatUAH(kop: number): string {
  const v = kop / 100;
  return `${v.toLocaleString("uk-UA", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 })} ₴`;
}
export const DELIVERY_FEE = 4900;

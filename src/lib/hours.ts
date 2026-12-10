/**
 * Opening hours, computed from the clock at the moment of the request / render — never cached.
 * `open`/`close` are minutes from local midnight; close < open means "past midnight"; 0..1440 = 24/7.
 * Pure and dependency-free so the browser can re-evaluate it every minute.
 */
export function minutesNow(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

export function isOpenAt(open: number, close: number, now: Date, timeZone: string): boolean {
  if (open === 0 && close === 1440) return true;
  const t = minutesNow(now, timeZone);
  return open < close ? t >= open && t < close : t >= open || t < close;
}

/** Milliseconds until the open/closed state can next change (next minute boundary in that zone). */
export function msToNextMinute(now: Date): number {
  return 60_000 - (now.getTime() % 60_000) + 50;
}

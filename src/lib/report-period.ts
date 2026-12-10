/**
 * One definition of "a day" for every report: a calendar day in ONE explicit time zone
 * (`APP_TIMEZONE`, Europe/Kyiv), converted to UTC instants with Intl — DST-safe (23/25-hour days),
 * independent of the server's or the browser's local zone. Pure: used by the API and the browser.
 */
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isIsoDate(s: string): boolean {
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === s;
}

/** Offset of `timeZone` from UTC at instant `at`, in ms (e.g. +2h in Kyiv winter, +3h in summer). */
export function zoneOffsetMs(at: Date, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** UTC instant of 00:00 local time of `date` (YYYY-MM-DD) in `timeZone`. */
export function startOfDay(date: string, timeZone: string): Date {
  const m = DATE_RE.exec(date);
  if (!m || !isIsoDate(date)) throw new Error(`bad date ${date}`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  let t = wall - zoneOffsetMs(new Date(wall), timeZone);
  t = wall - zoneOffsetMs(new Date(t), timeZone); // second pass: offset at the real instant
  return new Date(t);
}

export function addDays(date: string, n: number): string {
  const m = DATE_RE.exec(date)!;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

/** [from 00:00, (to + 1 day) 00:00) local time, as UTC instants. `to` is inclusive. */
export function periodRange(from: string, to: string, timeZone: string): { start: Date; end: Date } {
  return { start: startOfDay(from, timeZone), end: startOfDay(addDays(to, 1), timeZone) };
}

export function todayIn(timeZone: string, now = new Date()): string {
  return now.toLocaleDateString("sv-SE", { timeZone });
}

/** "2026-11-20T00:15:00+02:00": local wall time with its offset (unambiguous in CSV). */
export function formatZoned(at: Date, timeZone: string): string {
  const off = zoneOffsetMs(at, timeZone);
  const local = new Date(Math.floor(at.getTime() / 1000) * 1000 + off).toISOString().slice(0, 19);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off) / 60000;
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Orders that count in reports (CSV and daily summary alike): paid ones. */
export const REPORT_ORDERS_SQL = "o.status NOT IN ('pending_payment', 'payment_failed')";

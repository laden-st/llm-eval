import type { Pricing } from "./snapshot.ts";

type Calendar = Pick<Pricing, "peakWindowsUtc" | "holidays">;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * Peak is Monday to Friday inside a window, except on holidays. Weekends are always off-peak, also a Sunday on which China
 * works to make up for a holiday. Days are counted in UTC, which inside the windows of DeepSeek is the day in Beijing too.
 */
export function isPeak(at: Date, { peakWindowsUtc, holidays }: Calendar): boolean {
  const weekday = at.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const day = at.toISOString().slice(0, 10);
  const periods = holidays[day.slice(0, 4)] ?? [];
  if (periods.some(({ first, last }) => first <= day && day <= last)) return false;
  const time = at.getTime() % DAY;
  return peakWindowsUtc.some(({ start, end }) => toMs(start) <= time && time < toMs(end));
}

/** True if any moment from `from` to `until`, both included, is at peak. */
export function touchesPeak(from: Date, until: Date, calendar: Calendar): boolean {
  if (isPeak(from, calendar)) return true;
  // Peak can only begin at the start of a window.
  for (let day = from.getTime() - (from.getTime() % DAY); day <= until.getTime(); day += DAY) {
    for (const { start } of calendar.peakWindowsUtc) {
      const begin = day + toMs(start);
      if (begin > from.getTime() && begin <= until.getTime() && isPeak(new Date(begin), calendar)) return true;
    }
  }
  return false;
}

/** A warning if the list does not have the year, because all its weekdays then count as working days. */
export function holidayWarning(at: Date, { holidays }: Pick<Pricing, "holidays">): string | null {
  const year = String(at.getUTCFullYear());
  if (Object.hasOwn(holidays, year)) return null;
  return `The list of holidays does not have the year ${year}, so its holidays on weekdays count as normal days`;
}

function toMs(time: string): number {
  const [hours, minutes] = time.split(":");
  return (Number(hours) * 60 + Number(minutes)) * MINUTE;
}

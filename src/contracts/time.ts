import { NY_TZ, TIMING } from "./config";
import type { CalendarDay } from "./types";

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: NY_TZ,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function nyParts(d: Date): { date: string; hhmm: string; minutes: number } {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(d)) p[part.type] = part.value;
  const hh = p.hour === "24" ? "00" : p.hour;
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${hh}:${p.minute}`, minutes: Number(hh) * 60 + Number(p.minute) };
}

export function hhmmToMinutes(s: string): number {
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}

/** Convert a New York wall-clock date + HH:MM to a UTC instant (DST-safe). */
export function nyToUtc(date: string, hhmm: string): Date {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = hhmm.split(":").map(Number);
  const target = Date.UTC(y, mo - 1, d, h, mi);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = nyParts(new Date(guess));
    const [py, pmo, pd] = p.date.split("-").map(Number);
    const wall = Date.UTC(py, pmo - 1, pd, Math.floor(p.minutes / 60), p.minutes % 60);
    guess += target - wall;
  }
  return new Date(guess);
}

/** Buys allowed 09:35 <= t < 15:00 New York on a market day. Boundaries: 09:35 in, 15:00 out. */
export function inBuyWindow(now: Date, calendar: CalendarDay[]): boolean {
  const p = nyParts(now);
  const day = calendar.find((c) => c.date === p.date);
  if (!day) return false;
  const start = Math.max(hhmmToMinutes(TIMING.buyWindowStart), hhmmToMinutes(day.open) + 5);
  const end = Math.min(hhmmToMinutes(TIMING.buyWindowEnd), hhmmToMinutes(day.close) - 60);
  return p.minutes >= start && p.minutes < end;
}

/**
 * Sell-by instant: buy day is trading day 1, sell at 15:45 NY on trading day 3
 * (or close minus buffer on an early-close day), or at pilot end if sooner.
 * `calendar` must cover the buy date and the following ~10 days.
 */
export function sellByInstant(buyDate: string, calendar: CalendarDay[], pilotEnd: string): Date {
  const days = calendar.filter((c) => c.date >= buyDate).sort((a, b) => a.date.localeCompare(b.date));
  const idx = Math.min(TIMING.sellByTradingDays - 1, days.length - 1);
  let target = days[idx];
  const pilot = days.find((c) => c.date === pilotEnd);
  if (pilot && (!target || pilot.date < target.date)) target = pilot;
  if (!target) throw new Error("calendar does not cover sell-by date");
  const sellMin = Math.min(hhmmToMinutes(TIMING.sellByTime), hhmmToMinutes(target.close) - TIMING.earlyCloseBufferMin);
  const hh = String(Math.floor(sellMin / 60)).padStart(2, "0");
  const mm = String(sellMin % 60).padStart(2, "0");
  return nyToUtc(target.date, `${hh}:${mm}`);
}

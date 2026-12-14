// Pure, deterministic rule engine. No I/O, no LLM. Everything that can lose money is decided here.

export interface Config {
  trading_paused: boolean;
  position_cap_pct: number; // default 6, hard max 10
  position_min_pct: number; // sizing band
  position_max_pct: number;
  max_hold_days: number; // trading days, hard max 3
  confidence_threshold: number;
  max_entries_per_day: number;
  excluded_tickers: string[];
  allowed_tickers: string[] | null;
  allowed_sectors: string[] | null;
  excluded_sectors: string[];
  stop_loss_pct: number;
  take_profit_pct: number;
  daily_loss_brake_pct: number;
  max_move_since_news_pct: number;
  min_price: number;
  min_avg_volume: number;
  min_trust: number;
  cash_reserve_pct: number;
  require_corroboration: boolean;
}

export const HARD_MAX_POSITION_PCT = 10;
export const HARD_MAX_HOLD_DAYS = 3;
export const FORCE_EXIT_BEFORE_CLOSE_MIN = 15;
/** The exit job fires this many minutes earlier than the deadline, to absorb cron delay. */
export const EXIT_TRIGGER_BUFFER_MIN = 30;
export const ENTRY_DELAY_AFTER_OPEN_MIN = 10;
export const NO_ENTRY_BEFORE_CLOSE_MIN = 45;

export const DEFAULT_CONFIG: Config = {
  trading_paused: false,
  position_cap_pct: 6,
  position_min_pct: 3,
  position_max_pct: 5,
  max_hold_days: 3,
  confidence_threshold: 0.7,
  max_entries_per_day: 5,
  excluded_tickers: [],
  allowed_tickers: null,
  allowed_sectors: null,
  excluded_sectors: [],
  stop_loss_pct: 4,
  take_profit_pct: 8,
  daily_loss_brake_pct: 2,
  max_move_since_news_pct: 4,
  min_price: 5,
  min_avg_volume: 500_000,
  min_trust: 0.35,
  cash_reserve_pct: 10,
  require_corroboration: true,
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** Effective cap as a percentage, never above the 10% hard limit. */
export function effectiveCapPct(cfg: Config): number {
  return clamp(cfg.position_cap_pct, 0, HARD_MAX_POSITION_PCT);
}

export function effectiveHoldDays(cfg: Config): number {
  return clamp(Math.floor(cfg.max_hold_days), 1, HARD_MAX_HOLD_DAYS);
}

// ---------- time helpers ----------

function tzOffsetMs(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Convert an exchange-local (America/New_York) date + HH:MM into a UTC Date. */
export function etToDate(date: string, hhmm: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off = tzOffsetMs(new Date(guess), "America/New_York");
  let t = guess - off;
  const off2 = tzOffsetMs(new Date(t), "America/New_York");
  if (off2 !== off) t = guess - off2;
  return new Date(t);
}

export interface CalendarDay {
  date: string; // YYYY-MM-DD
  open: string; // HH:MM (ET)
  close: string; // HH:MM (ET)
}

/**
 * Deadline for a position: close of the Nth trading day (entry day is day 1) minus 15 minutes.
 * `days` is the Alpaca trading calendar from the entry date onward (sorted).
 */
export function computeExitBy(entryDate: string, days: CalendarDay[], holdDays: number): Date {
  const n = clamp(Math.floor(holdDays), 1, HARD_MAX_HOLD_DAYS);
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date)).filter((d) => d.date >= entryDate);
  if (sorted.length < n) throw new Error(`Trading calendar too short: need ${n} days from ${entryDate}, got ${sorted.length}`);
  const last = sorted[n - 1];
  return new Date(etToDate(last.date, last.close).getTime() - FORCE_EXIT_BEFORE_CLOSE_MIN * 60_000);
}

/** True once the forced-exit job should close the position (deadline minus cron-delay buffer). */
export function isExitDue(exitBy: Date, now: Date): boolean {
  return now.getTime() >= exitBy.getTime() - EXIT_TRIGGER_BUFFER_MIN * 60_000;
}

export interface EntryWindow {
  ok: boolean;
  reason?: string;
}

/** New buys only after the first 10 minutes of the session and not in the last 45 minutes. */
export function entryWindow(now: Date, open: Date, close: Date): EntryWindow {
  const t = now.getTime();
  if (t < open.getTime() || t >= close.getTime()) return { ok: false, reason: "market closed" };
  if (t < open.getTime() + ENTRY_DELAY_AFTER_OPEN_MIN * 60_000)
    return { ok: false, reason: "first 10 minutes of the session: no entries" };
  if (t > close.getTime() - NO_ENTRY_BEFORE_CLOSE_MIN * 60_000)
    return { ok: false, reason: "too close to the close for a new entry" };
  return { ok: true };
}

// ---------- text helpers ----------

const STOP = new Set(
  "a an and are as at be by for from has have in into is it its of on or that the their this to was were will with after over says say new stock stocks shares share inc corp co ltd plc".split(" "),
);

export function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

export function headlineSimilarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/** Strip tracking params and fragments so the same article dedupes by URL. */
export function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    url.hash = "";
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|mc_|cmpid|ocid)/i.test(k)) url.searchParams.delete(k);
    }
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return u;
  }
}

export function isValidTicker(t: unknown): t is string {
  return typeof t === "string" && /^[A-Z]{1,5}(\.[A-Z])?$/.test(t);
}

export function isHttpUrl(u: unknown): u is string {
  if (typeof u !== "string") return false;
  try {
    const p = new URL(u).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

// ---------- trust ----------

export const TRUST_MIN = 0.2;
export const TRUST_MAX = 1.5;

/** EMA of a trust target derived from excess return vs SPY (percentage points), clamped 0.2–1.5. */
export function updateTrust(old: number, excessReturnPct: number, alpha = 0.2): number {
  const target = clamp(1 + excessReturnPct / 3, TRUST_MIN, TRUST_MAX);
  return clamp((1 - alpha) * old + alpha * target, TRUST_MIN, TRUST_MAX);
}

// ---------- account checks ----------

export function brakeTripped(equity: number, lastEquity: number, brakePct: number): boolean {
  if (!(lastEquity > 0)) return false;
  return ((equity - lastEquity) / lastEquity) * 100 <= -Math.abs(brakePct);
}

export interface Sized {
  qty: number;
  notional: number;
  pct: number;
}

/**
 * Size a position: 3–5% of equity by confidence, scaled down for low-trust sources,
 * limited by the cap (<=10% hard), existing exposure, and cash minus a reserve.
 * Returns qty 0 with a reason when nothing fits.
 */
export function sizePosition(args: {
  cfg: Config;
  adjConfidence: number;
  trust: number;
  price: number;
  equity: number;
  cash: number;
  heldNotional: number;
}): Sized & { reason?: string } {
  const { cfg, adjConfidence, trust, price, equity, cash, heldNotional } = args;
  const thr = cfg.confidence_threshold;
  const strength = clamp((adjConfidence - thr) / Math.max(1 - thr, 0.01), 0, 1);
  let pct = cfg.position_min_pct + (cfg.position_max_pct - cfg.position_min_pct) * strength;
  pct *= clamp(trust, TRUST_MIN, 1); // low-trust sources shrink the position
  const capPct = effectiveCapPct(cfg);
  pct = Math.min(pct, capPct);

  let notional = (equity * pct) / 100;
  // Cap on the stock including what we already hold.
  const room = (equity * capPct) / 100 - heldNotional;
  if (room <= 0) return { qty: 0, notional: 0, pct: 0, reason: `position cap ${capPct}% already used` };
  notional = Math.min(notional, room);
  // Cash: never spend into the reserve.
  const spendable = cash - (equity * cfg.cash_reserve_pct) / 100;
  if (spendable <= 0) return { qty: 0, notional: 0, pct: 0, reason: "not enough free cash after the cash reserve" };
  notional = Math.min(notional, spendable);

  const qty = Math.floor(notional / price);
  if (qty < 1) return { qty: 0, notional: 0, pct: 0, reason: "position would be less than one share" };
  const real = qty * price;
  return { qty, notional: real, pct: (real / equity) * 100 };
}

// ---------- candidate evaluation ----------

export interface EvalInput {
  cfg: Config;
  ticker: string;
  direction: string;
  confidence: number;
  materiality: number;
  alreadyPricedIn: boolean;
  sector: string | null;
  reason: string;
  eventType: string;
  newsUrl: string | null;
  source: string;
  isFiling: boolean;
  corroborations: number;
  trust: number;
  price: number | null;
  priceAtNews: number | null;
  avgVolume: number | null;
  asset: { tradable: boolean; cls: string; exchange: string; name: string; status: string } | null;
  account: { equity: number; cash: number; buyingPower: number; lastEquity: number };
  heldNotional: number;
  hasOpenTrade: boolean;
  entriesToday: number;
  window: EntryWindow;
}

export type EvalResult =
  | { ok: true; sized: Sized; adjConfidence: number }
  | { ok: false; code: string; reason: string; transient: boolean };

const rej = (code: string, reason: string, transient = false): EvalResult => ({ ok: false, code, reason, transient });

const OK_EXCHANGES = new Set(["NYSE", "NASDAQ", "ARCA", "AMEX", "BATS"]);
const BAD_NAME = /\b(warrant|rights?|units?|preferred|pfd|notes?|debenture|etn)\b/i;

export function evaluateCandidate(i: EvalInput): EvalResult {
  const { cfg } = i;
  if (cfg.trading_paused) return rej("paused", "trading is paused by configuration", true);
  if (!isValidTicker(i.ticker)) return rej("bad_ticker", "ticker is not valid");
  if (!isHttpUrl(i.newsUrl)) return rej("no_url", "no valid news URL");
  if (i.direction !== "bullish") return rej("not_long", `direction is ${i.direction}; the system is long-only`);
  if (!i.reason || i.reason.trim().length < 40 || !i.eventType) return rej("weak_reason", "no sufficiently specific written reason");
  if (cfg.excluded_tickers.includes(i.ticker)) return rej("excluded", "ticker is excluded by configuration");
  if (cfg.allowed_tickers && !cfg.allowed_tickers.includes(i.ticker)) return rej("not_allowed", "ticker is not on the allowed list");
  if (i.sector) {
    const s = i.sector.toLowerCase();
    if (cfg.excluded_sectors.some((x) => x.toLowerCase() === s)) return rej("sector_excluded", `sector ${i.sector} is excluded`);
    if (cfg.allowed_sectors && !cfg.allowed_sectors.some((x) => x.toLowerCase() === s))
      return rej("sector_not_allowed", `sector ${i.sector} is not allowed`);
  } else if (cfg.allowed_sectors) {
    return rej("sector_unknown", "sector is unknown while a sector allow-list is set");
  }
  if (i.alreadyPricedIn) return rej("priced_in", "the model judged the news as already priced in");
  if (i.trust < cfg.min_trust) return rej("low_trust", `source trust ${i.trust.toFixed(2)} is below ${cfg.min_trust}`);

  const adj = Math.min(1, i.confidence * i.trust);
  if (adj < cfg.confidence_threshold)
    return rej("low_confidence", `trust-weighted confidence ${adj.toFixed(2)} is below ${cfg.confidence_threshold}`);

  if (cfg.require_corroboration && !i.isFiling && i.corroborations < 1)
    return rej("no_corroboration", "non-filing news without a second confirming source");

  if (!i.asset) return rej("no_asset", "asset lookup failed");
  if (i.asset.status !== "active" || !i.asset.tradable) return rej("not_tradable", "asset is not tradable");
  if (i.asset.cls !== "us_equity" || !OK_EXCHANGES.has(i.asset.exchange)) return rej("not_listed", `not a US-listed stock/ETF (${i.asset.exchange})`);
  if (BAD_NAME.test(i.asset.name)) return rej("not_common", "not common stock or an ETF (warrant/right/preferred/note)");

  if (i.price == null) return rej("no_price", "no current price available", true);
  if (i.price <= cfg.min_price) return rej("penny", `price $${i.price.toFixed(2)} is not above $${cfg.min_price}`);
  if (i.avgVolume == null || i.avgVolume < cfg.min_avg_volume)
    return rej("illiquid", `average volume ${i.avgVolume ?? "unknown"} is below ${cfg.min_avg_volume}`);

  if (i.priceAtNews == null) return rej("no_news_price", "cannot verify the price move since the news");
  const movedPct = ((i.price - i.priceAtNews) / i.priceAtNews) * 100;
  if (Math.abs(movedPct) > cfg.max_move_since_news_pct)
    return rej("moved", `already moved ${movedPct.toFixed(1)}% since the news (limit ${cfg.max_move_since_news_pct}%)`);

  if (i.hasOpenTrade) return rej("already_held", "already holding or recently traded this ticker");
  if (brakeTripped(i.account.equity, i.account.lastEquity, cfg.daily_loss_brake_pct))
    return rej("brake", `daily loss brake: portfolio is down ${cfg.daily_loss_brake_pct}% or more today`, true);
  if (i.entriesToday >= cfg.max_entries_per_day) return rej("max_entries", "daily entry limit reached", true);
  if (!i.window.ok) return rej("window", i.window.reason ?? "outside entry window", true);

  const cash = Math.min(i.account.cash, i.account.buyingPower);
  const sized = sizePosition({
    cfg,
    adjConfidence: adj,
    trust: i.trust,
    price: i.price,
    equity: i.account.equity,
    cash,
    heldNotional: i.heldNotional,
  });
  if (sized.qty < 1) return rej("size", sized.reason ?? "cannot size position");
  return { ok: true, sized, adjConfidence: adj };
}

// ---------- verified sender (Phase 2 mail flow reuses this) ----------

/** Karthik only if From equals the configured address AND Authentication-Results shows dkim=pass or spf=pass. */
export function isVerifiedSender(from: string | undefined, authResults: string | undefined, expected: string): boolean {
  if (!from || !authResults || !expected) return false;
  const m = from.match(/<([^>]+)>/);
  const addr = (m ? m[1] : from).trim().toLowerCase();
  if (addr !== expected.trim().toLowerCase()) return false;
  return /\b(dkim|spf)=pass\b/i.test(authResults);
}

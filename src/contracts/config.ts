/** Every tunable default lives here. [REQ] = fixed by the brief, [DEFAULT] = proposed. */
export const PAPER_BASE_URL = "https://paper-api.alpaca.markets"; // [REQ] the only allowed broker host
export const DATA_BASE_URL = "https://data.alpaca.markets";
export const NY_TZ = "America/New_York";
export const STARTING_CAPITAL = "100000";

export interface Rules {
  maxStockPct: number; // [REQ] <= 0.10
  cashFloorPct: number; // [REQ] >= 0.10
  scoreThreshold: number; // [REQ] >= 0.65
  dailyLossPct: number; // [REQ] <= 0.02
  stopPct: number; // [REQ] <= 0.03
  targetPct: number; // [REQ] <= 0.06
  buyingPaused: boolean; // STOP_BUYING / RESUME_BUYING
}

export const DEFAULT_RULES: Rules = {
  maxStockPct: 0.1,
  cashFloorPct: 0.1,
  scoreThreshold: 0.65,
  dailyLossPct: 0.02,
  stopPct: 0.03,
  targetPct: 0.06,
  buyingPaused: false,
};

/** Hard bounds for emailed changes: only as strict as the safety invariants, or stricter. */
export const RULE_BOUNDS: Record<Exclude<keyof Rules, "buyingPaused">, { min: number; max: number }> = {
  maxStockPct: { min: 0.01, max: 0.1 },
  cashFloorPct: { min: 0.1, max: 0.5 },
  scoreThreshold: { min: 0.65, max: 0.95 },
  dailyLossPct: { min: 0.005, max: 0.02 },
  stopPct: { min: 0.01, max: 0.03 },
  targetPct: { min: 0.02, max: 0.06 },
};

export const TIMING = {
  buyWindowStart: "09:35", // [REQ]
  buyWindowEnd: "15:00", // [REQ]
  sellByTime: "15:45", // [DEFAULT]
  sellByTradingDays: 3, // [REQ] buy day counts as day 1
  earlyCloseBufferMin: 15, // on early-close days sell this long before close
};

export const SCORING = {
  wStrength: 0.6, // was 0.5 / 0.2 / 0.3: with 0.5 the news alone could never reach 0.65 (max 0.60)
  wTrust: 0.2,
  wConfirm: 0.2,
  minSizePct: 0.05,
  maxSizePct: 0.1,
  maxGapUpPct: 0.05, // skip if already >5% above previous close
  confirmFullAtPct: 0.02,
};

export const MARKET_DATA = { maxTradeAgeSec: 300, minPrice: "5" };

export const NEWS = { maxAgeMin: 60, dedupeHours: 24, eightKItems: ["1.01", "2.01", "2.02", "7.01", "8.01"] };

export const AI = { dailyCap: 280, perMinuteCap: 10, maxArticleChars: 4000 };

export const TRUST = { start: 0.5, step: 0.05, min: 0.1, max: 0.9 };

export const TICK = { lockSeconds: 90, maxDurationSec: 60 };

export const DEFAULT_PILOT = { start: "2026-12-14", end: "2026-12-18" };

/** Pricing in USD per 1M tokens, or null when unknown (stored as null, never guessed). */
export const AI_PRICING: { inputPerM: number | null; outputPerM: number | null } = { inputPerM: 0.3, outputPerM: 2.5 };
// Source: published list price for Gemini 3.5 Flash-Lite (paid tier), as reported by several price trackers.
// Check ai.google.dev/pricing. Costs shown on the dashboard are ESTIMATES at list price; free-tier use may bill $0.

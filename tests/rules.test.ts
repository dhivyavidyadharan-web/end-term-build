import { describe, it, expect } from "vitest";
import {
  DEFAULT_CONFIG,
  computeExitBy,
  isExitDue,
  entryWindow,
  etToDate,
  evaluateCandidate,
  sizePosition,
  brakeTripped,
  effectiveCapPct,
  isVerifiedSender,
  updateTrust,
  headlineSimilarity,
  normalizeUrl,
  type EvalInput,
  type CalendarDay,
} from "@/lib/rules";

const cfg = DEFAULT_CONFIG;

const base: EvalInput = {
  cfg,
  ticker: "ACME",
  direction: "bullish",
  confidence: 0.85,
  materiality: 0.8,
  alreadyPricedIn: false,
  sector: "Technology",
  reason: "ACME raised full-year guidance well above consensus after a record quarter, which is not yet in the price.",
  eventType: "guidance_raise",
  newsUrl: "https://example.com/acme-guidance",
  source: "benzinga",
  isFiling: false,
  corroborations: 1,
  trust: 1,
  price: 50,
  priceAtNews: 49.5,
  avgVolume: 2_000_000,
  asset: { tradable: true, cls: "us_equity", exchange: "NASDAQ", name: "Acme Corp Common Stock", status: "active" },
  account: { equity: 100_000, cash: 100_000, buyingPower: 100_000, lastEquity: 100_000 },
  heldNotional: 0,
  hasOpenTrade: false,
  entriesToday: 0,
  window: { ok: true },
};

describe("position cap and sizing", () => {
  it("never exceeds the cap, even if config asks for more than 10%", () => {
    expect(effectiveCapPct({ ...cfg, position_cap_pct: 25 })).toBe(10);
    const s = sizePosition({
      cfg: { ...cfg, position_cap_pct: 25, position_min_pct: 30, position_max_pct: 40 },
      adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 0,
    });
    expect(s.pct).toBeLessThanOrEqual(10);
  });
  it("sizes 3-5% by confidence under the default 6% cap", () => {
    const lo = sizePosition({ cfg, adjConfidence: 0.7, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 0 });
    const hi = sizePosition({ cfg, adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 0 });
    expect(lo.pct).toBeGreaterThanOrEqual(2.99);
    expect(hi.pct).toBeLessThanOrEqual(5.01);
    expect(hi.pct).toBeGreaterThan(lo.pct);
  });
  it("counts existing holdings against the cap", () => {
    const s = sizePosition({ cfg, adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 5_000 });
    expect(s.notional).toBeLessThanOrEqual(1_000);
    const full = sizePosition({ cfg, adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 6_000 });
    expect(full.qty).toBe(0);
  });
  it("low-trust sources shrink the position", () => {
    const a = sizePosition({ cfg, adjConfidence: 0.9, trust: 1, price: 10, equity: 100_000, cash: 100_000, heldNotional: 0 });
    const b = sizePosition({ cfg, adjConfidence: 0.9, trust: 0.5, price: 10, equity: 100_000, cash: 100_000, heldNotional: 0 });
    expect(b.notional).toBeLessThan(a.notional);
  });
});

describe("cash", () => {
  it("never spends into the cash reserve", () => {
    const s = sizePosition({ cfg, adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 12_000, heldNotional: 0 });
    expect(s.notional).toBeLessThanOrEqual(2_000);
  });
  it("buys nothing when cash is at or below the reserve", () => {
    const s = sizePosition({ cfg, adjConfidence: 1, trust: 1, price: 10, equity: 100_000, cash: 10_000, heldNotional: 0 });
    expect(s.qty).toBe(0);
  });
  it("rejects a candidate when buying power is exhausted", () => {
    const r = evaluateCandidate({ ...base, account: { ...base.account, cash: 9_000, buyingPower: 9_000 } });
    expect(r.ok).toBe(false);
  });
});

describe("3-trading-day exit", () => {
  // Fri 18 Dec 2026 entry; Mon 21, Tue 22 follow. Dec = EST (UTC-5).
  const days: CalendarDay[] = [
    { date: "2026-12-17", open: "09:30", close: "16:00" },
    { date: "2026-12-18", open: "09:30", close: "16:00" },
    { date: "2026-12-21", open: "09:30", close: "16:00" },
    { date: "2026-12-22", open: "09:30", close: "16:00" },
  ];
  it("converts ET to UTC", () => {
    expect(etToDate("2026-12-18", "16:00").toISOString()).toBe("2026-12-18T21:00:00.000Z");
    expect(etToDate("2026-07-01", "16:00").toISOString()).toBe("2026-07-01T20:00:00.000Z");
  });
  it("counts the entry day as day 1 and skips the weekend", () => {
    const by = computeExitBy("2026-12-18", days, 3);
    expect(by.toISOString()).toBe("2026-12-22T20:45:00.000Z"); // 15 min before the 3rd session's close
  });
  it("never allows more than 3 trading days", () => {
    const by = computeExitBy("2026-12-17", days, 9);
    expect(by.toISOString()).toBe("2026-12-21T20:45:00.000Z");
  });
  it("uses early-close days", () => {
    const early: CalendarDay[] = [{ date: "2026-12-24", open: "09:30", close: "13:00" }];
    expect(computeExitBy("2026-12-24", early, 1).toISOString()).toBe("2026-12-24T17:45:00.000Z");
  });
  it("triggers the forced exit shortly before the deadline", () => {
    const by = new Date("2026-12-22T20:45:00Z");
    expect(isExitDue(by, new Date("2026-12-22T20:00:00Z"))).toBe(false);
    expect(isExitDue(by, new Date("2026-12-22T20:20:00Z"))).toBe(true);
    expect(isExitDue(by, new Date("2026-12-23T14:30:00Z"))).toBe(true); // missed: exit immediately
  });
  it("throws if the calendar is too short", () => {
    expect(() => computeExitBy("2026-12-22", days, 3)).toThrow();
  });
});

describe("entry window and brake", () => {
  const open = new Date("2026-12-14T14:30:00Z");
  const close = new Date("2026-12-14T21:00:00Z");
  it("blocks the first 10 minutes", () => {
    expect(entryWindow(new Date("2026-12-14T14:39:00Z"), open, close).ok).toBe(false);
    expect(entryWindow(new Date("2026-12-14T14:41:00Z"), open, close).ok).toBe(true);
  });
  it("blocks when closed and near the close", () => {
    expect(entryWindow(new Date("2026-12-14T13:00:00Z"), open, close).ok).toBe(false);
    expect(entryWindow(new Date("2026-12-14T20:30:00Z"), open, close).ok).toBe(false);
  });
  it("trips the brake at -2% on the day", () => {
    expect(brakeTripped(98_000, 100_000, 2)).toBe(true);
    expect(brakeTripped(98_500, 100_000, 2)).toBe(false);
  });
  it("rejects new buys while braked", () => {
    const r = evaluateCandidate({ ...base, account: { ...base.account, equity: 97_000, lastEquity: 100_000 } });
    expect(r.ok === false && r.code).toBe("brake");
  });
});

describe("candidate rules", () => {
  it("accepts a clean candidate and sizes it", () => {
    const r = evaluateCandidate(base);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sized.pct).toBeLessThanOrEqual(6);
  });
  const cases: [string, Partial<EvalInput>, string][] = [
    ["bearish (long-only)", { direction: "bearish" }, "not_long"],
    ["no URL", { newsUrl: null }, "no_url"],
    ["bad ticker", { ticker: "bad!" }, "bad_ticker"],
    ["low confidence", { confidence: 0.6 }, "low_confidence"],
    ["priced in", { alreadyPricedIn: true }, "priced_in"],
    ["penny price", { price: 4.5, priceAtNews: 4.5 }, "penny"],
    ["price exactly $5", { price: 5, priceAtNews: 5 }, "penny"],
    ["illiquid", { avgVolume: 10_000 }, "illiquid"],
    ["moved >4%", { price: 53, priceAtNews: 50 }, "moved"],
    ["no corroboration", { corroborations: 0 }, "no_corroboration"],
    ["already held", { hasOpenTrade: true }, "already_held"],
    ["max entries", { entriesToday: 5 }, "max_entries"],
    ["weak reason", { reason: "good stock" }, "weak_reason"],
    ["not listed (OTC)", { asset: { ...base.asset!, exchange: "OTC" } }, "not_listed"],
    ["warrant", { asset: { ...base.asset!, name: "Acme Corp Warrant" } }, "not_common"],
    ["excluded ticker", { cfg: { ...cfg, excluded_tickers: ["ACME"] } }, "excluded"],
    ["paused", { cfg: { ...cfg, trading_paused: true } }, "paused"],
    ["low trust source", { trust: 0.3 }, "low_trust"],
    ["outside window", { window: { ok: false, reason: "market closed" } }, "window"],
  ];
  for (const [name, patch, code] of cases) {
    it(`rejects: ${name}`, () => {
      const r = evaluateCandidate({ ...base, ...patch });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe(code);
    });
  }
  it("filings do not need a second source", () => {
    expect(evaluateCandidate({ ...base, isFiling: true, corroborations: 0 }).ok).toBe(true);
  });
});

describe("sender verification", () => {
  const K = "squad_1@pg27.mesaschool.co";
  it("accepts matching From with dkim=pass", () => {
    expect(isVerifiedSender(`Karthik <${K}>`, "mx.google.com; dkim=pass header.i=@x", K)).toBe(true);
  });
  it("accepts spf=pass", () => {
    expect(isVerifiedSender(K, "mx.google.com; spf=pass smtp.mailfrom=x", K)).toBe(true);
  });
  it("rejects a spoofed From with failing auth", () => {
    expect(isVerifiedSender(K, "mx.google.com; dkim=fail; spf=fail", K)).toBe(false);
  });
  it("rejects a different address even with passing auth", () => {
    expect(isVerifiedSender("evil@x.com", "dkim=pass", K)).toBe(false);
  });
  it("rejects look-alike addresses and missing headers", () => {
    expect(isVerifiedSender("squad_1@pg27.mesaschool.co.evil.com", "dkim=pass", K)).toBe(false);
    expect(isVerifiedSender(K, undefined, K)).toBe(false);
  });
});

describe("helpers", () => {
  it("trust moves with excess return and stays within 0.2-1.5", () => {
    expect(updateTrust(1, 5)).toBeGreaterThan(1);
    expect(updateTrust(1, -5)).toBeLessThan(1);
    let t = 1;
    for (let k = 0; k < 100; k++) t = updateTrust(t, -50);
    expect(t).toBeGreaterThanOrEqual(0.2);
    for (let k = 0; k < 100; k++) t = updateTrust(t, 50);
    expect(t).toBeLessThanOrEqual(1.5);
  });
  it("headline similarity and URL normalisation", () => {
    expect(headlineSimilarity("Acme raises full-year guidance", "Acme raises full year guidance")).toBeGreaterThan(0.7);
    expect(headlineSimilarity("Acme raises guidance", "Beta wins contract")).toBeLessThan(0.2);
    expect(normalizeUrl("https://a.com/x/?utm_source=t&id=1#f")).toBe("https://a.com/x?id=1");
  });
});

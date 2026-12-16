import { describe, expect, it } from "vitest";
import { DEFAULT_RULES } from "../src/contracts/config";
import { D } from "../src/contracts/money";
import { inBuyWindow, sellByInstant } from "../src/contracts/time";
import { exitSignal } from "../src/execution/exits";
import { nextTrust } from "../src/learning/trust";
import { parsePolicy, verifySender } from "../src/policy/policy";
import { evaluate, type GateCandidate, type GateContext, type GatePortfolio } from "../src/risk/gate";
import { confirmation, score, sizeShares, targetPct, tooExtended } from "../src/strategy/scoring";
import { CAL } from "./fakes";

const cand = (o: Partial<GateCandidate> = {}): GateCandidate => ({ symbol: "ABCD", qty: 100, price: D(50), score: 0.8, priceAgeSec: 10, ...o });
const port = (o: Partial<GatePortfolio> = {}): GatePortfolio => ({ equity: D(100000), lastEquity: D(100000), cash: D(100000), exposure: new Map(), held: new Set(), ...o });
const ctx = (o: Partial<GateContext> = {}): GateContext => ({ marketOpen: true, inWindow: true, inPilot: true, killSwitch: false, halted: false, ...o });
const failed = (r: ReturnType<typeof evaluate>) => r.checks.filter((c) => !c.pass).map((c) => c.name);

describe("risk gate boundaries", () => {
  it("passes a clean candidate and reports every check", () => {
    const r = evaluate(cand(), port(), DEFAULT_RULES, ctx());
    expect(r.pass).toBe(true);
    expect(r.checks.length).toBeGreaterThanOrEqual(10);
  });
  it("stock cap: exactly 10% passes, one cent over fails", () => {
    expect(evaluate(cand({ qty: 200, price: D(50) }), port(), DEFAULT_RULES, ctx()).pass).toBe(true); // $10,000 = 10%
    expect(failed(evaluate(cand({ qty: 200, price: D("50.01") }), port(), DEFAULT_RULES, ctx()))).toContain("stock_cap");
  });
  it("stock cap counts existing exposure and pending orders", () => {
    const p = port({ exposure: new Map([["ABCD", D(6000)]]) });
    expect(failed(evaluate(cand({ qty: 100 }), p, DEFAULT_RULES, ctx()))).toContain("stock_cap"); // 6000 + 5000 > 10000
  });
  it("cash floor: cash must stay >= 10%", () => {
    const p = port({ cash: D(14999) });
    expect(failed(evaluate(cand({ qty: 100 }), p, DEFAULT_RULES, ctx()))).toContain("cash_floor"); // 14999-5000 < 10000
    expect(evaluate(cand({ qty: 100 }), port({ cash: D(15000) }), DEFAULT_RULES, ctx()).pass).toBe(true);
  });
  it("score threshold: 0.65 passes, 0.649 fails", () => {
    expect(evaluate(cand({ score: 0.65 }), port(), DEFAULT_RULES, ctx()).pass).toBe(true);
    expect(failed(evaluate(cand({ score: 0.649 }), port(), DEFAULT_RULES, ctx()))).toContain("score_threshold");
  });
  it("daily loss: -2% stops buying, -1.99% does not", () => {
    expect(failed(evaluate(cand(), port({ equity: D(98000) }), DEFAULT_RULES, ctx()))).toContain("daily_loss");
    expect(evaluate(cand(), port({ equity: D(98010) }), DEFAULT_RULES, ctx()).pass).toBe(true);
  });
  it("fails closed on unknowns", () => {
    expect(failed(evaluate(cand(), port(), DEFAULT_RULES, ctx({ halted: null })))).toContain("not_halted");
    expect(failed(evaluate(cand({ priceAgeSec: null }), port(), DEFAULT_RULES, ctx()))).toContain("price_fresh");
    expect(failed(evaluate(cand({ priceAgeSec: 301 }), port(), DEFAULT_RULES, ctx()))).toContain("price_fresh");
    expect(evaluate(cand(), port({ equity: null }), DEFAULT_RULES, ctx()).pass).toBe(false);
  });
  it("halted, held, kill switch, paused, pilot dates all block", () => {
    expect(failed(evaluate(cand(), port(), DEFAULT_RULES, ctx({ halted: true })))).toContain("not_halted");
    expect(failed(evaluate(cand(), port({ held: new Set(["ABCD"]) }), DEFAULT_RULES, ctx()))).toContain("not_held_or_pending");
    expect(failed(evaluate(cand(), port(), DEFAULT_RULES, ctx({ killSwitch: true })))).toContain("kill_switch_off");
    expect(failed(evaluate(cand(), port(), { ...DEFAULT_RULES, buyingPaused: true }, ctx()))).toContain("kill_switch_off");
    expect(failed(evaluate(cand(), port(), DEFAULT_RULES, ctx({ inPilot: false })))).toContain("pilot_dates");
  });
  it("runs all checks even after the first failure", () => {
    const r = evaluate(cand({ score: 0.1, qty: 0 }), port({ held: new Set(["ABCD"]) }), DEFAULT_RULES, ctx({ halted: true, killSwitch: true }));
    expect(failed(r).length).toBeGreaterThanOrEqual(4);
    expect(r.checks.length).toBeGreaterThanOrEqual(10);
  });
});

describe("buy window (New York)", () => {
  const at = (iso: string) => new Date(iso);
  it("09:35 in, 09:34 out, 14:59 in, 15:00 out", () => {
    expect(inBuyWindow(at("2026-12-15T14:35:00Z"), CAL)).toBe(true); // 09:35 EST
    expect(inBuyWindow(at("2026-12-15T14:34:00Z"), CAL)).toBe(false);
    expect(inBuyWindow(at("2026-12-15T19:59:00Z"), CAL)).toBe(true); // 14:59
    expect(inBuyWindow(at("2026-12-15T20:00:00Z"), CAL)).toBe(false); // 15:00
  });
  it("closed on a non-market day", () => {
    expect(inBuyWindow(at("2026-12-19T16:00:00Z"), CAL)).toBe(false);
  });
  it("early close shortens the window", () => {
    const early = [{ date: "2026-12-24", open: "09:30", close: "13:00" }];
    expect(inBuyWindow(at("2026-12-24T17:30:00Z"), early)).toBe(false); // 12:30 > 13:00-60min
    expect(inBuyWindow(at("2026-12-24T16:30:00Z"), early)).toBe(true); // 11:30
  });
});

describe("sell-by deadline", () => {
  it("buy day is day 1; sell 15:45 NY on trading day 3", () => {
    const t = sellByInstant("2026-12-14", CAL, "2026-12-31"); // Mon -> Wed
    expect(t.toISOString()).toBe("2026-12-16T20:45:00.000Z");
  });
  it("skips weekends", () => {
    const t = sellByInstant("2026-12-17", CAL.concat([{ date: "2026-12-23", open: "09:30", close: "16:00" }]), "2026-12-31"); // Thu, Fri, Mon
    expect(t.toISOString()).toBe("2026-12-21T20:45:00.000Z");
  });
  it("pilot end wins when sooner", () => {
    expect(sellByInstant("2026-12-17", CAL, "2026-12-18").toISOString()).toBe("2026-12-18T20:45:00.000Z");
  });
  it("early close sells close minus 15 min", () => {
    const cal = [{ date: "2026-12-23", open: "09:30", close: "16:00" }, { date: "2026-12-24", open: "09:30", close: "13:00" }, { date: "2026-12-28", open: "09:30", close: "16:00" }];
    expect(sellByInstant("2026-12-23", cal, "2027-01-30").toISOString()).toBe("2026-12-28T20:45:00.000Z");
    const cal2 = [{ date: "2026-12-22", open: "09:30", close: "16:00" }, { date: "2026-12-23", open: "09:30", close: "16:00" }, { date: "2026-12-24", open: "09:30", close: "13:00" }];
    expect(sellByInstant("2026-12-22", cal2, "2027-01-30").toISOString()).toBe("2026-12-24T17:45:00.000Z"); // 12:45 EST
  });
});

describe("exit signals", () => {
  const view = (price: string, o = {}) => ({ symbol: "A", qty: 10, avgEntry: D(100), price: D(price), sellBy: new Date("2026-12-16T20:45:00Z"), hasNegativeNews: false, ...o });
  const now = new Date("2026-12-15T16:00:00Z");
  const far = new Date("2027-01-01T00:00:00Z");
  it("-3% stop and +6% target are inclusive", () => {
    expect(exitSignal(view("97"), DEFAULT_RULES, now, far)).toBe("stop_breach");
    expect(exitSignal(view("97.01"), DEFAULT_RULES, now, far)).toBeNull();
    expect(exitSignal(view("106"), DEFAULT_RULES, now, far)).toBe("target");
    expect(exitSignal(view("105.99"), DEFAULT_RULES, now, far)).toBeNull();
  });
  it("sell-by, pilot end and negative news", () => {
    expect(exitSignal(view("100"), DEFAULT_RULES, new Date("2026-12-16T20:45:00Z"), far)).toBe("sell_by");
    expect(exitSignal(view("100"), DEFAULT_RULES, now, now)).toBe("pilot_end");
    expect(exitSignal(view("100", { hasNegativeNews: true }), DEFAULT_RULES, now, far)).toBe("negative_news");
  });
});

describe("scoring and sizing", () => {
  it("confirmation curve", () => {
    expect(confirmation(-0.01)).toBe(0);
    expect(confirmation(0)).toBe(0.5);
    expect(confirmation(0.01)).toBeCloseTo(0.75);
    expect(confirmation(0.02)).toBe(1);
    expect(confirmation(0.05)).toBe(1);
  });
  it("score formula and exact 0.65 boundary", () => {
    expect(score(1, 0.5, 0.02)).toBeCloseTo(0.6 + 0.1 + 0.2);
    expect(score(0.6, 0.5, 0.0)).toBeCloseTo(0.36 + 0.1 + 0.1); // 0.56
    // exact boundary: strength 0.75, default trust, flat price = 0.65 passes; 0.74 does not
    expect(score(0.75, 0.5, 0)).toBe(0.65);
    expect(score(0.74, 0.5, 0)).toBeLessThan(0.65);
  });
  it("size is 5% at threshold, 10% at 1.0", () => {
    expect(targetPct(0.65)).toBeCloseTo(0.05);
    expect(targetPct(1)).toBeCloseTo(0.1);
  });
  it("whole shares, limited by cap, cash floor, and zero qty means skip", () => {
    const base = { score: 1, price: D(50), equity: D(100000), cash: D(100000), existing: D(0), rules: DEFAULT_RULES };
    expect(sizeShares(base)).toBe(200);
    expect(sizeShares({ ...base, existing: D(9000) })).toBe(20); // room $1000
    expect(sizeShares({ ...base, cash: D(10100) })).toBe(2); // $100 above floor
    expect(sizeShares({ ...base, cash: D(10000) })).toBe(0);
    expect(sizeShares({ ...base, price: D(1e7) })).toBe(0);
  });
  it("gap-up guard", () => {
    expect(tooExtended(D("105.01"), D(100))).toBe(true);
    expect(tooExtended(D("105"), D(100))).toBe(false);
  });
});

describe("learning", () => {
  it("+/-0.05, clamped 0.10..0.90", () => {
    expect(nextTrust(0.5, true)).toBeCloseTo(0.55);
    expect(nextTrust(0.5, false)).toBeCloseTo(0.45);
    expect(nextTrust(0.9, true)).toBe(0.9);
    expect(nextTrust(0.1, false)).toBe(0.1);
  });
});

describe("policy emails", () => {
  const mail = (o = {}) => ({ messageId: "m1", from: "Boss <boss@x.co>", subject: "rules", text: "SET maxStockPct=0.08", receivedAt: new Date(), dkim: { pass: true, domain: "x.co" }, ...o });
  it("accepts only the exact sender with aligned DKIM", () => {
    expect(verifySender(mail(), "boss@x.co").ok).toBe(true);
    expect(verifySender(mail({ from: "boss@x.co.evil.com" }), "boss@x.co").ok).toBe(false);
    expect(verifySender(mail({ dkim: { pass: false, domain: "x.co" } }), "boss@x.co").ok).toBe(false);
    expect(verifySender(mail({ dkim: { pass: true, domain: "evil.com" } }), "boss@x.co").ok).toBe(false);
    expect(verifySender(mail({ dkim: { pass: true, domain: null } }), "boss@x.co").ok).toBe(false);
    expect(verifySender(mail(), "").ok).toBe(false);
  });
  it("fixed-code parser enforces bounds that are only as strict or stricter", () => {
    expect(parsePolicy("SET maxStockPct=0.08\nSTOP_BUYING")).toMatchObject({ ok: true, changes: { maxStockPct: 0.08, buyingPaused: true } });
    expect(parsePolicy("SET maxStockPct=0.2").ok).toBe(false); // looser than 10%
    expect(parsePolicy("SET cashFloorPct=0.05").ok).toBe(false);
    expect(parsePolicy("SET scoreThreshold=0.5").ok).toBe(false);
    expect(parsePolicy("SET stopPct=0.1").ok).toBe(false);
    expect(parsePolicy("SET liveTrading=1").ok).toBe(false);
    expect(parsePolicy("please buy TSLA now").ok).toBe(false);
    expect(parsePolicy("SET maxStockPct=0.05\nSET stopPct=0.5").ok).toBe(false); // all or nothing
  });
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AlpacaBroker } from "../src/broker/alpaca";
import { assertPaperUrl } from "../src/broker/guards";
import { D } from "../src/contracts/money";
import { runTick } from "../src/jobs/tick";
import { makeDeps, makeNews } from "./fakes";
import type { NewsSource } from "../src/contracts/types";

const src = (items = [makeNews()]): NewsSource => ({ name: "alpaca_news", fetch: async () => items });
const phaseOk = (s: Awaited<ReturnType<typeof runTick>>, p: string) => s.phases[p]?.ok;

describe("full tick with fakes", () => {
  it("news -> AI -> score -> gate -> buy -> stop placed -> position tracked", async () => {
    const t = makeDeps({ sources: [src()] });
    await runTick(t.deps);
    expect(t.broker.submitted.filter((o) => o.side === "buy")).toHaveLength(1);
    expect(t.store.decisions[0]).toMatchObject({ action: "buy", ticker: "ABCD" });
    expect(t.store.decisions[0].checks.length).toBeGreaterThanOrEqual(10);
    // next tick reconciles the fill, places the -3% stop and opens a trade
    await runTick(t.deps);
    const stop = t.broker.submitted.find((o) => o.type === "stop");
    expect(stop).toBeDefined();
    expect(stop!.stopPrice!.toString()).toBe("48.5"); // 50 * 0.97
    expect(t.store.trades).toHaveLength(1);
    expect(t.store.positionsRows.get("ABCD")!.sellBy.toISOString()).toBe("2026-12-17T20:45:00.000Z");
  });

  it("is idempotent: the same news never buys twice", async () => {
    const t = makeDeps({ sources: [src()] });
    await runTick(t.deps);
    await runTick(t.deps);
    await runTick(t.deps);
    expect(t.broker.submitted.filter((o) => o.side === "buy")).toHaveLength(1);
  });

  it("dry run logs the decision and places no orders", async () => {
    const t = makeDeps({ sources: [src()], env: { dryRun: true } });
    await runTick(t.deps);
    expect(t.store.decisions[0].action).toBe("buy");
    expect(t.broker.submitted).toHaveLength(0);
  });

  it("never buys outside the window", async () => {
    const t = makeDeps({ sources: [src()], now: new Date("2026-12-15T20:05:00Z") }); // 15:05 NY
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });

  it("skips when the stock already gapped more than 5%", async () => {
    const t = makeDeps({ sources: [src()] });
    t.broker.prevClose.set("ABCD", D(46));
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
    expect(t.store.decisions[0].skipReason).toMatch(/5%/);
  });

  it("forced exit on sell-by day 3 at 15:45 (no AI involved), stop cancelled first", async () => {
    const t = makeDeps({ sources: [src()] });
    await runTick(t.deps);
    await runTick(t.deps); // stop in place
    t.setNow(new Date("2026-12-17T20:45:00Z")); // day 3, 15:45 NY
    t.ai.broken = true;
    const s = await runTick(t.deps);
    expect(phaseOk(s, "reconcile_exits")).toBe(true);
    const sell = t.broker.submitted.find((o) => o.side === "sell" && o.type === "market");
    expect(sell).toBeDefined();
    expect(sell!.clientOrderId).toContain("sell_by");
    expect(t.broker.orders.find((o) => o.type === "stop")!.status).toBe("canceled");
  });

  it("on the last pilot day, everything is sold from 15:45", async () => {
    const t = makeDeps({ sources: [src()], now: new Date("2026-12-18T15:10:00Z"), env: { pilotEnd: "2026-12-18" } });
    await runTick(t.deps);
    await runTick(t.deps);
    t.setNow(new Date("2026-12-18T20:45:00Z"));
    await runTick(t.deps);
    expect(t.broker.positions).toHaveLength(0);
  });
});

describe("failure drills: all end safely with no new orders", () => {
  it("1. live broker URL", () => {
    expect(() => assertPaperUrl("https://api.alpaca.markets")).toThrow(/paper/);
    expect(() => new AlpacaBroker({ keyId: "k", secret: "s", baseUrl: "https://api.alpaca.markets" })).toThrow();
    expect(() => assertPaperUrl("https://paper-api.alpaca.markets/")).not.toThrow();
    expect(() => assertPaperUrl(undefined)).toThrow();
  });
  it("1b. a tick with a live URL does nothing with the broker", async () => {
    const t = makeDeps({ sources: [src()], env: { paperUrl: "https://api.alpaca.markets" } });
    const s = await runTick(t.deps);
    expect(phaseOk(s, "startup")).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("2. keys for the wrong account", async () => {
    const t = makeDeps({ sources: [src()], env: { expectedAccount: "OTHER" } });
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("2b. missing expected account refuses too", async () => {
    const t = makeDeps({ sources: [src()], env: { expectedAccount: null } });
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("3. database down", async () => {
    const t = makeDeps({ sources: [src()] });
    t.store.down = true;
    const s = await runTick(t.deps);
    expect(s.ran).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("4. broker rejects keys", async () => {
    const t = makeDeps({ sources: [src()] });
    t.broker.failKeys = true;
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("5. two ticks at once", async () => {
    const t = makeDeps({ sources: [src()] });
    const [a, b] = await Promise.all([runTick(t.deps), runTick(t.deps)]);
    expect([a.ran, b.ran].filter(Boolean)).toHaveLength(1);
    expect(t.broker.submitted.filter((o) => o.side === "buy")).toHaveLength(1);
  });
  it("6. unauthorised rule-change email changes nothing and is logged", async () => {
    const t = makeDeps();
    t.mail.inbox = [{ messageId: "x1", from: "attacker@evil.com", subject: "rules", text: "SET maxStockPct=0.01\nSTOP_BUYING", receivedAt: new Date(), dkim: { pass: true, domain: "evil.com" } }];
    await runTick(t.deps);
    expect(t.store.rules.buyingPaused).toBe(false);
    expect(t.store.rules.maxStockPct).toBe(0.1);
    expect(t.store.emails[0]).toMatchObject({ accepted: false });
    expect(t.mail.sent.filter((m) => m.to === "boss@x.co")).toHaveLength(0); // no reply to unauthorised senders
  });
  it("6b. spoofed From without DKIM is ignored", async () => {
    const t = makeDeps();
    t.mail.inbox = [{ messageId: "x2", from: "boss@x.co", subject: "rules", text: "STOP_BUYING", receivedAt: new Date(), dkim: { pass: false, domain: null } }];
    await runTick(t.deps);
    expect(t.store.rules.buyingPaused).toBe(false);
  });
  it("6c. the verified sender can change rules, once per Message-ID", async () => {
    const t = makeDeps({ sources: [src()] });
    t.mail.inbox = [{ messageId: "ok1", from: "boss@x.co", subject: "rules", text: "STOP_BUYING", receivedAt: new Date(), dkim: { pass: true, domain: "x.co" } }];
    await runTick(t.deps);
    await runTick(t.deps);
    expect(t.store.rules.buyingPaused).toBe(true);
    expect(t.store.emails.filter((e) => e.messageId === "ok1")).toHaveLength(1);
    expect(t.broker.submitted.filter((o) => o.side === "buy")).toHaveLength(0);
  });
  it("6d. plain-English email from the verified sender is applied after fixed-code validation", async () => {
    const t = makeDeps();
    t.ai.proposal = { maxStockPct: 0.05, stopPct: 0.02 };
    t.mail.inbox = [{ messageId: "pe1", from: "boss@x.co", subject: "Change", text: "Please keep each stock under five percent and tighten stops to 2%.", receivedAt: new Date(), dkim: { pass: true, domain: "x.co" } }];
    await runTick(t.deps);
    expect(t.store.rules.maxStockPct).toBe(0.05);
    expect(t.store.rules.stopPct).toBe(0.02);
    expect(t.store.emails[0]).toMatchObject({ accepted: true });
  });
  it("6e. plain-English change outside the committee limits is refused and explained", async () => {
    const t = makeDeps();
    t.ai.proposal = { maxStockPct: 0.25 };
    t.mail.inbox = [{ messageId: "pe2", from: "boss@x.co", subject: "More", text: "Let us put 25% in one stock.", receivedAt: new Date(), dkim: { pass: true, domain: "x.co" } }];
    await runTick(t.deps);
    expect(t.store.rules.maxStockPct).toBe(0.1);
    expect(t.store.emails[0]).toMatchObject({ accepted: false });
    expect(t.mail.sent.some((m) => m.to === "boss@x.co" && /outside the allowed range/.test(m.text))).toBe(true);
  });
  it("6f. plain-English email from an unauthorised sender never reaches the AI or changes anything", async () => {
    const t = makeDeps();
    t.ai.proposal = { buyingPaused: true };
    t.mail.inbox = [{ messageId: "pe3", from: "evil@evil.com", subject: "Stop", text: "Stop all buying now.", receivedAt: new Date(), dkim: { pass: true, domain: "evil.com" } }];
    await runTick(t.deps);
    expect(t.store.rules.buyingPaused).toBe(false);
  });
  it("6g. an AI proposal with a key outside the allowed list is rejected", async () => {
    const t = makeDeps();
    t.ai.proposal = { killSwitch: false, maxStockPct: 0.08 };
    t.mail.inbox = [{ messageId: "pe4", from: "boss@x.co", subject: "x", text: "Do something odd.", receivedAt: new Date(), dkim: { pass: true, domain: "x.co" } }];
    await runTick(t.deps);
    expect(t.store.rules.maxStockPct).toBe(0.1);
    expect(t.store.emails[0]).toMatchObject({ accepted: false });
  });
  it("7. kill switch: no buys, but exits still work", async () => {
    const t = makeDeps({ sources: [src()] });
    await runTick(t.deps);
    await runTick(t.deps);
    t.deps.env.killSwitch = true;
    t.broker.prices.set("ABCD", D(47)); // below the stop
    t.broker.positions[0].currentPrice = D(47);
    t.setNow(new Date("2026-12-15T16:10:00Z"));
    await runTick(t.deps);
    expect(t.broker.submitted.filter((o) => o.side === "buy")).toHaveLength(1); // only the original
    expect(t.broker.submitted.some((o) => o.side === "sell" && o.type === "market")).toBe(true);
  });
  it("8. broken AI key: no buys, exits still run", async () => {
    const t = makeDeps({ sources: [src()] });
    t.ai.broken = true;
    const s = await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
    expect(phaseOk(s, "reconcile_exits")).toBe(true);
    expect(t.store.news[0].skipReason).toMatch(/AI unusable/);
  });
  it("9. halt feed unavailable: no buys", async () => {
    const t = makeDeps({ sources: [src()], halts: { getHalted: async () => { throw new Error("feed down"); } } });
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
    expect(t.store.decisions[0].skipReason).toMatch(/not_halted/);
  });
  it("9b. a halted stock is not bought", async () => {
    const t = makeDeps({ sources: [src()], halts: { getHalted: async () => new Set(["ABCD"]) } });
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("failures in news never stop exits", async () => {
    const bad: NewsSource = { name: "bad", fetch: async () => { throw new Error("boom"); } };
    const t = makeDeps({ sources: [bad] });
    const s = await runTick(t.deps);
    expect(phaseOk(s, "reconcile_exits")).toBe(true);
  });
});

describe("AI caps and prompt-injection handling", () => {
  it("daily cap is counted in the database before each call", async () => {
    const items = Array.from({ length: 8 }, (_, i) => makeNews({ externalId: "c" + i, ticker: "T" + i, headline: "different headline number " + i }));
    const t = makeDeps({ sources: [src(items)], env: { killSwitch: true } });
    const today = "2026-12-15"; // the fake clock's day, not the real one
    for (let i = 0; i < 280; i++) t.store.aiCalls.push({ day: today, at: 0 });
    await runTick(t.deps);
    expect(t.ai.calls).toBe(0);
  });
  it("rejects an AI verdict whose ticker differs from the source ticker", async () => {
    const t = makeDeps({ sources: [src()] });
    t.ai.verdictFor = () => ({ isNews: true, ticker: "EVIL", sentiment: "positive", strength: 1, reason: "x" });
    await runTick(t.deps);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("caches by content hash", async () => {
    const t = makeDeps({ sources: [src([makeNews(), makeNews({ externalId: "n2", ticker: "ABCD", headline: "ABCD wins big contract again", contentHash: "hn1" })])], env: { killSwitch: true } });
    await runTick(t.deps);
    expect(t.ai.calls).toBe(1);
  });
});

describe("architecture: AI proposes, fixed code decides", () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
  it("src/intel never imports the broker or execution modules", () => {
    for (const f of files("src/intel")) {
      const code = readFileSync(f, "utf8");
      expect(code, f).not.toMatch(/from\s+["'][^"']*\/(broker|execution|risk|strategy)\//);
    }
  });
  it("no floating-point money: money modules use decimal.js", () => {
    for (const f of ["src/risk/gate.ts", "src/strategy/scoring.ts", "src/execution/exits.ts", "src/execution/buy.ts"]) expect(readFileSync(f, "utf8")).toContain("decimal.js");
  });
});

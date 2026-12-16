import { describe, expect, it } from "vitest";
import { D } from "../src/contracts/money";
import { runSelfTest } from "../src/jobs/selftest";
import { makeDeps } from "./fakes";

const instant = async () => undefined;

describe("self-test", () => {
  it("safe mode: a far-below-market limit order is accepted then cancelled, and nothing is left behind", async () => {
    const t = makeDeps();
    t.broker.prices.set("SPY", D(600));
    const r = await runSelfTest(t.deps, "safe", "SPY", instant);
    expect(r.ok).toBe(true);
    const o = t.broker.submitted[0];
    expect(o).toMatchObject({ side: "buy", type: "limit", qty: 1, symbol: "SPY" });
    expect(o.limitPrice!.toNumber()).toBe(300); // half of the market price: it can never fill
    expect(t.broker.orders[0].status).toBe("canceled");
    expect(t.broker.positions).toHaveLength(0);
    expect(t.store.lock).toBeNull(); // lock released
    expect(t.store.runs.some((x) => x.phase === "selftest" && x.ok)).toBe(true);
  });
  it("full mode refuses when the market is closed and places no order", async () => {
    const t = makeDeps();
    t.broker.prices.set("SPY", D(600));
    t.broker.isOpen = false;
    const r = await runSelfTest(t.deps, "full", "SPY", instant);
    expect(r.ok).toBe(false);
    expect(r.steps.find((s) => s.step === "market_open")?.ok).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("full mode: buy, attach a -3% stop, cancel it, sell, and end flat", async () => {
    const t = makeDeps();
    t.broker.prices.set("SPY", D(600));
    const r = await runSelfTest(t.deps, "full", "SPY", instant);
    expect(r.ok).toBe(true);
    expect(t.broker.submitted.map((o) => `${o.side}:${o.type}`)).toEqual(["buy:market", "sell:stop", "sell:market"]);
    expect(t.broker.submitted[1].stopPrice!.toNumber()).toBeCloseTo(582, 1);
    expect(t.broker.positions).toHaveLength(0);
  });
  it("refuses to touch a symbol that is already held, so a real position is never sold", async () => {
    const t = makeDeps();
    t.broker.prices.set("SPY", D(600));
    t.broker.positions.push({ symbol: "SPY", qty: 5, avgEntry: D(600), marketValue: D(3000), currentPrice: D(600) });
    const r = await runSelfTest(t.deps, "full", "SPY", instant);
    expect(r.ok).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
    expect(t.broker.positions).toHaveLength(1);
  });
  it("does not run while a tick holds the lock", async () => {
    const t = makeDeps();
    t.broker.prices.set("SPY", D(600));
    await t.store.acquireLock("tick", 90);
    const r = await runSelfTest(t.deps, "safe", "SPY", instant);
    expect(r.ok).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
  });
  it("refuses a non-paper URL before any order", async () => {
    const t = makeDeps({ env: { paperUrl: "https://api.alpaca.markets" } });
    t.broker.prices.set("SPY", D(600));
    const r = await runSelfTest(t.deps, "safe", "SPY", instant);
    expect(r.ok).toBe(false);
    expect(t.broker.submitted).toHaveLength(0);
  });
});

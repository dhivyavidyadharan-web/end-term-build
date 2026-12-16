import { randomUUID } from "node:crypto";
import Decimal from "decimal.js";
import { assertExpectedAccount, assertPaperUrl } from "../broker/guards";
import type { BrokerOrder, Deps } from "../contracts/types";

export type SelfTestMode = "safe" | "full";
export interface SelfTestResult {
  mode: SelfTestMode;
  ok: boolean;
  steps: { step: string; ok: boolean; detail: string }[];
}

const REST = ["new", "accepted", "pending_new", "accepted_for_bidding", "held", "partially_filled"];
const DONE = ["canceled", "expired", "rejected"];

/**
 * Proves the broker connection can place and manage orders, without going through news or scoring.
 *  - "safe": a 1-share limit BUY far below the market is submitted, seen as accepted, then cancelled. It can never fill,
 *    so no position and no trade are created. Works any time.
 *  - "full": market hours only. Buy 1 share, attach a -3% stop, cancel the stop, sell the share, confirm flat.
 *    This leaves a filled buy and sell in the Alpaca history, so it must be asked for explicitly.
 * Runs under the same lock as a tick so the two never overlap. Paper only (guards run first).
 */
export async function runSelfTest(
  deps: Deps,
  mode: SelfTestMode,
  symbol = "SPY",
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<SelfTestResult> {
  const out: SelfTestResult = { mode, ok: false, steps: [] };
  const step = (name: string, ok: boolean, detail: string) => {
    out.steps.push({ step: name, ok, detail });
    return ok;
  };
  const owner = `selftest-${randomUUID()}`;
  const t0 = Date.now();
  let locked = false;
  const tag = `selftest-${mode}-${Date.now()}`;
  const opened: BrokerOrder[] = [];

  const waitFor = async (id: string, want: string[], tries = 15): Promise<BrokerOrder> => {
    let o = await deps.broker.getOrder(id);
    for (let i = 0; i < tries && !want.includes(o.status); i++) {
      await sleep(1000);
      o = await deps.broker.getOrder(id);
    }
    return o;
  };

  try {
    locked = await deps.store.acquireLock(owner, 90);
    if (!step("lock", locked, locked ? "no tick running" : "a tick is running; try again in a minute")) return out;

    assertPaperUrl(deps.env.paperUrl);
    await assertExpectedAccount(deps.broker, deps.env.expectedAccount);
    step("paper_account", true, "paper URL and expected account confirmed");

    const acct = await deps.broker.getAccount();
    step("account", true, `equity ${acct.equity.toFixed(2)} cash ${acct.cash.toFixed(2)}`);
    const clock = await deps.broker.getClock();
    step("market_clock", true, `open=${clock.isOpen}`);
    const last = await deps.broker.getLatestTrade(symbol);
    if (!step("price", !!last, last ? `${symbol} last ${last.price.toFixed(2)}` : `no price for ${symbol}`) || !last) return out;

    const positions = await deps.broker.getPositions();
    const openOrders = await deps.broker.getOrders("open");
    if (!step("clean_slate", !positions.some((p) => p.symbol === symbol) && !openOrders.some((o) => o.symbol === symbol), `no ${symbol} position or open order`)) return out;

    if (mode === "safe") {
      const px = last.price.mul(0.5).toDecimalPlaces(2, Decimal.ROUND_DOWN);
      const o = await deps.broker.submitOrder({ symbol, qty: 1, side: "buy", type: "limit", limitPrice: px, timeInForce: "day", clientOrderId: tag });
      opened.push(o);
      step("order_accepted", REST.includes(o.status), `limit buy 1 ${symbol} @ ${px.toFixed(2)} status=${o.status}`);
      await deps.broker.cancelOrder(o.id);
      const c = await waitFor(o.id, DONE);
      step("order_cancelled", c.status === "canceled", `status=${c.status}, filledQty=${c.filledQty}`);
      out.ok = out.steps.every((s) => s.ok) && c.filledQty === 0;
      return out;
    }

    // ---- full round trip ----
    if (!step("market_open", clock.isOpen === true, clock.isOpen ? "market is open" : "market is closed: a market order could not fill; run this during market hours")) return out;
    const buy = await deps.broker.submitOrder({ symbol, qty: 1, side: "buy", type: "market", timeInForce: "day", clientOrderId: `${tag}-buy` });
    opened.push(buy);
    const bf = await waitFor(buy.id, ["filled"]);
    if (!step("buy_filled", bf.status === "filled" && !!bf.filledAvgPrice, `status=${bf.status} price=${bf.filledAvgPrice?.toFixed(2) ?? "unknown"}`) || !bf.filledAvgPrice) return await cleanup();
    const stopPx = bf.filledAvgPrice.mul(0.97);
    const stop = await deps.broker.submitOrder({ symbol, qty: 1, side: "sell", type: "stop", stopPrice: stopPx, timeInForce: "gtc", clientOrderId: `${tag}-stop` });
    opened.push(stop);
    step("stop_attached", REST.includes(stop.status), `stop sell 1 @ ${stopPx.toFixed(2)} status=${stop.status}`);
    await deps.broker.cancelOrder(stop.id);
    const sc = await waitFor(stop.id, DONE);
    step("stop_cancelled", sc.status === "canceled", `status=${sc.status}`);
    const sell = await deps.broker.submitOrder({ symbol, qty: 1, side: "sell", type: "market", timeInForce: "day", clientOrderId: `${tag}-sell` });
    opened.push(sell);
    const sf = await waitFor(sell.id, ["filled"]);
    step("sell_filled", sf.status === "filled", `status=${sf.status} price=${sf.filledAvgPrice?.toFixed(2) ?? "unknown"}`);
    const after = await deps.broker.getPositions();
    step("flat_again", !after.some((p) => p.symbol === symbol), `no ${symbol} position left`);
    out.ok = out.steps.every((s) => s.ok);
    return out;
  } catch (e) {
    step("error", false, (e as Error).message.slice(0, 160));
    return await cleanup();
  } finally {
    if (locked) await deps.store.releaseLock(owner).catch(() => undefined);
    await deps.store.recordRun("selftest", out.ok, JSON.stringify({ mode, ok: out.ok, failed: out.steps.filter((s) => !s.ok).map((s) => s.step) }).slice(0, 300), Date.now() - t0).catch(() => undefined);
  }

  /** If anything went wrong after the buy filled, cancel our open orders and sell the share so nothing is left behind. */
  async function cleanup(): Promise<SelfTestResult> {
    try {
      for (const o of await deps.broker.getOrders("open")) if (o.clientOrderId.startsWith(tag)) await deps.broker.cancelOrder(o.id).catch(() => undefined);
      const held = (await deps.broker.getPositions()).find((p) => p.symbol === symbol);
      if (held && held.qty >= 1) {
        await deps.broker.submitOrder({ symbol, qty: 1, side: "sell", type: "market", timeInForce: "day", clientOrderId: `${tag}-cleanup` });
        step("cleanup", true, `sold the test share of ${symbol}`);
      }
    } catch (e) {
      step("cleanup", false, `could not clean up: ${(e as Error).message.slice(0, 100)}. Check ${symbol} in Alpaca.`);
    }
    out.ok = false;
    return out;
  }
}

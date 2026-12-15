import Decimal from "decimal.js";
import type { Rules } from "../contracts/config";
import { D } from "../contracts/money";
import { nyParts, sellByInstant } from "../contracts/time";
import type { BrokerOrder, BrokerPosition, CalendarDay, Deps, PositionRow } from "../contracts/types";

export type ExitReason = "stop_breach" | "target" | "sell_by" | "pilot_end" | "negative_news";

export interface PositionView {
  symbol: string;
  qty: number;
  avgEntry: Decimal;
  price: Decimal;
  sellBy: Date;
  hasNegativeNews: boolean;
}

/** Pure exit decision. Priority: pilot end, sell-by, stop breach, target, negative news. */
export function exitSignal(p: PositionView, rules: Rules, now: Date, pilotEndSellAt: Date): ExitReason | null {
  if (now >= pilotEndSellAt) return "pilot_end";
  if (now >= p.sellBy) return "sell_by";
  if (p.price.lte(p.avgEntry.mul(1 - rules.stopPct))) return "stop_breach";
  if (p.price.gte(p.avgEntry.mul(1 + rules.targetPct))) return "target";
  if (p.hasNegativeNews) return "negative_news";
  return null;
}

export interface ReconcileResult {
  mismatches: string[];
  exits: string[];
  stopsPlaced: number;
}

function calendarFor(deps: Deps, from: string): Promise<CalendarDay[]> {
  const end = new Date(new Date(from + "T00:00:00Z").getTime() + 16 * 86400_000).toISOString().slice(0, 10);
  return deps.broker.getCalendar(from, end);
}

/** Build a DB row for a broker position we do not know about, using the buy order that created it. */
async function adopt(deps: Deps, bp: BrokerPosition, closedOrders: BrokerOrder[], now: Date, out: ReconcileResult): Promise<PositionRow> {
  const buy = closedOrders.find((o) => o.symbol === bp.symbol && o.side === "buy" && o.clientOrderId.startsWith("buy-") && o.filledQty > 0);
  const newsId = buy ? Number(buy.clientOrderId.split("-")[1]) || null : null;
  const news = newsId ? await deps.store.getNews(newsId) : null;
  if (!buy) out.mismatches.push(`untracked position ${bp.symbol} (no matching buy order)`);
  const openedAt = buy?.filledAt ?? now;
  const cal = await calendarFor(deps, nyParts(openedAt).date);
  const row: PositionRow = {
    symbol: bp.symbol,
    qty: bp.qty,
    avgEntry: bp.avgEntry.toString(),
    openedAt,
    sellBy: sellByInstant(nyParts(openedAt).date, cal, deps.env.pilotEnd),
    stopOrderId: null,
    newsId,
    tradeId: null,
    source: news?.source ?? null,
  };
  row.tradeId = await deps.store.openTrade({ symbol: bp.symbol, source: row.source, newsId, entryPrice: row.avgEntry, qty: bp.qty, openedAt });
  if (buy) await deps.store.recordFill(buy);
  await deps.store.upsertPosition(row);
  return row;
}

async function confirmCancelled(deps: Deps, ids: string[]): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const states = await Promise.all(ids.map((id) => deps.broker.getOrder(id)));
    if (states.every((o) => ["canceled", "expired", "filled", "rejected"].includes(o.status))) return true;
    await new Promise((r) => setTimeout(r, 600));
  }
  return false;
}

/**
 * Phase 2: reconcile (broker is the truth), ensure every position has a stop, run exits.
 * Never touches news/AI/email. Safe to run with the kill switch on.
 */
export async function reconcileStopsExits(deps: Deps, rules: Rules): Promise<ReconcileResult> {
  const out: ReconcileResult = { mismatches: [], exits: [], stopsPlaced: 0 };
  const now = deps.now();
  const clock = await deps.broker.getClock();
  const [positions, openOrders] = await Promise.all([deps.broker.getPositions(), deps.broker.getOrders("open")]);
  const closedOrders = await deps.broker.getOrders("closed", new Date(now.getTime() - 10 * 86400_000).toISOString());
  const dbRows = new Map((await deps.store.listPositions()).map((r) => [r.symbol, r]));
  const brokerSyms = new Set(positions.map((p) => p.symbol));

  // positions that vanished at the broker: close their trade
  for (const row of dbRows.values()) {
    if (brokerSyms.has(row.symbol)) continue;
    const sell = closedOrders.find((o) => o.symbol === row.symbol && o.side === "sell" && o.filledQty > 0 && (o.filledAt ?? now) >= row.openedAt);
    if (sell && row.tradeId) {
      const reason = sell.type === "stop" ? "stop_loss" : (sell.clientOrderId.split("-")[3] ?? "exit");
      const exit = sell.filledAvgPrice ?? D(row.avgEntry);
      const pnl = exit.minus(row.avgEntry).mul(row.qty);
      await deps.store.closeTrade(row.tradeId, exit.toString(), reason, pnl.toString(), sell.filledAt ?? now);
      await deps.store.recordFill(sell);
    } else {
      out.mismatches.push(`position ${row.symbol} vanished at broker without a known sell`);
      if (row.tradeId) await deps.store.closeTrade(row.tradeId, row.avgEntry, "unknown_exit", "0", now);
    }
    await deps.store.removePosition(row.symbol);
  }

  const calToday = await calendarFor(deps, nyParts(now).date);
  const pilotDay = calToday.find((c) => c.date === deps.env.pilotEnd);
  const pilotEndSellAt = pilotDay ? sellByInstant(deps.env.pilotEnd, calToday, deps.env.pilotEnd) : new Date(8.64e15);

  for (const bp of positions) {
    let row = dbRows.get(bp.symbol);
    if (!row) row = await adopt(deps, bp, closedOrders, now, out);
    if (row.qty !== bp.qty) {
      out.mismatches.push(`qty mismatch ${bp.symbol}: db ${row.qty} broker ${bp.qty}`);
      row = { ...row, qty: bp.qty, avgEntry: bp.avgEntry.toString() };
      await deps.store.upsertPosition(row);
    }
    const symOrders = openOrders.filter((o) => o.symbol === bp.symbol && o.side === "sell");
    const stops = symOrders.filter((o) => o.type === "stop");
    const stopPrice = bp.avgEntry.mul(1 - rules.stopPct);

    // ensure exactly one stop with the full quantity
    const goodStop = stops.find((s) => s.qty === bp.qty);
    if (!goodStop && symOrders.length === stops.length) {
      try {
        if (stops.length) {
          for (const s of stops) await deps.broker.cancelOrder(s.id);
          await confirmCancelled(deps, stops.map((s) => s.id));
        }
        const placed = await deps.broker.submitOrder({
          symbol: bp.symbol,
          qty: bp.qty,
          side: "sell",
          type: "stop",
          timeInForce: "gtc",
          clientOrderId: `stop-${bp.symbol}-${row.tradeId ?? 0}-${bp.qty}-${Math.floor(now.getTime() / 60000)}`,
          stopPrice,
        });
        await deps.store.recordOrderIntent({ clientOrderId: placed.clientOrderId, symbol: bp.symbol, side: "sell", qty: bp.qty, newsId: row.newsId, purpose: "stop" });
        await deps.store.updateOrder(placed.clientOrderId, placed);
        row = { ...row, stopOrderId: placed.id };
        await deps.store.upsertPosition(row);
        out.stopsPlaced++;
      } catch (e) {
        out.mismatches.push(`could not place stop for ${bp.symbol}: ${(e as Error).message}`);
      }
    } else if (goodStop && row.stopOrderId !== goodStop.id) {
      row = { ...row, stopOrderId: goodStop.id };
      await deps.store.upsertPosition(row);
    }

    // exits (only while the market is open; a market order outside hours would just queue)
    const hasNeg = await deps.store.negativeNewsSince(bp.symbol, row.openedAt);
    const reason = exitSignal(
      { symbol: bp.symbol, qty: bp.qty, avgEntry: bp.avgEntry, price: bp.currentPrice, sellBy: row.sellBy, hasNegativeNews: hasNeg },
      rules,
      now,
      pilotEndSellAt,
    );
    if (!reason || !clock.isOpen) continue;
    if (symOrders.some((o) => o.type !== "stop")) continue; // an exit order is already working
    await sellPosition(deps, row, bp.qty, reason, stops, now, out);
  }

  // pilot end: cancel remaining buy orders so nothing opens after the last day
  if (now >= pilotEndSellAt) {
    for (const o of openOrders.filter((x) => x.side === "buy")) await deps.broker.cancelOrder(o.id).catch(() => undefined);
    const left = (await deps.broker.getPositions()).length;
    if (left > 0) out.mismatches.push(`pilot end: ${left} positions still open after exit orders`);
  }
  return out;
}

async function sellPosition(deps: Deps, row: PositionRow, qty: number, reason: ExitReason, stops: BrokerOrder[], now: Date, out: ReconcileResult) {
  try {
    if (stops.length) {
      for (const s of stops) await deps.broker.cancelOrder(s.id);
      const ok = await confirmCancelled(deps, stops.map((s) => s.id));
      if (!ok) throw new Error("stop cancel not confirmed");
    }
    try {
      const o = await deps.broker.submitOrder({
        symbol: row.symbol,
        qty,
        side: "sell",
        type: "market",
        timeInForce: "day",
        clientOrderId: `exit-${row.symbol}-${row.tradeId ?? 0}-${reason}-${Math.floor(now.getTime() / 60000)}`,
      });
      await deps.store.recordOrderIntent({ clientOrderId: o.clientOrderId, symbol: row.symbol, side: "sell", qty, newsId: row.newsId, purpose: reason });
      await deps.store.updateOrder(o.clientOrderId, o);
      out.exits.push(`${row.symbol}:${reason}`);
    } catch (e) {
      // sell failed: restore the stop (the next tick would also do this)
      out.mismatches.push(`sell failed for ${row.symbol}: ${(e as Error).message}`);
      if (stops.length) {
        await deps.broker
          .submitOrder({
            symbol: row.symbol,
            qty,
            side: "sell",
            type: "stop",
            timeInForce: "gtc",
            clientOrderId: `stop-${row.symbol}-${row.tradeId ?? 0}-${qty}-r${Math.floor(now.getTime() / 60000)}`,
            stopPrice: D(row.avgEntry).mul(0.97),
          })
          .catch(() => undefined);
      }
    }
  } catch (e) {
    out.mismatches.push(`exit aborted for ${row.symbol}: ${(e as Error).message}`);
  }
}

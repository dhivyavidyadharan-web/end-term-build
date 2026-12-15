import Decimal from "decimal.js";
import { NEWS, type Rules } from "../contracts/config";
import { D } from "../contracts/money";
import { inBuyWindow, nyParts, nyToUtc, hhmmToMinutes, sellByInstant } from "../contracts/time";
import type { Deps, NewsRow } from "../contracts/types";
import { evaluate, type Check } from "../risk/gate";
import { score, sizeShares, tooExtended } from "../strategy/scoring";

export interface BuyResult {
  considered: number;
  bought: string[];
  skipped: number;
  dryRun: boolean;
}

/** Start of the freshness clock: overnight news is allowed to "age" only from the open. */
function freshnessRef(published: Date, now: Date, openUtc: Date | null): Date {
  return openUtc && openUtc <= now && published < openUtc ? openUtc : published;
}

export async function decideAndOrder(deps: Deps, rules: Rules, deadline: number): Promise<BuyResult> {
  const res: BuyResult = { considered: 0, bought: [], skipped: 0, dryRun: deps.env.dryRun };
  const now = deps.now();
  const today = nyParts(now).date;
  const cal = await deps.broker.getCalendar(today, new Date(Date.parse(today + "T00:00:00Z") + 16 * 86400_000).toISOString().slice(0, 10));
  const day = cal.find((c) => c.date === today);
  const clock = await deps.broker.getClock();
  const inWindow = inBuyWindow(now, cal);
  const inPilot = today >= deps.env.pilotStart && today <= deps.env.pilotEnd;
  const openUtc = day ? nyToUtc(today, day.open) : null;

  // portfolio snapshot (fail closed if unreadable: throws -> phase fails -> no buys)
  const [acct, positions, openOrders] = await Promise.all([deps.broker.getAccount(), deps.broker.getPositions(), deps.broker.getOrders("open")]);
  const exposure = new Map<string, Decimal>();
  const held = new Set<string>();
  for (const p of positions) {
    exposure.set(p.symbol, (exposure.get(p.symbol) ?? D(0)).plus(p.marketValue));
    held.add(p.symbol);
  }
  let pendingCash = D(0);
  for (const o of openOrders.filter((x) => x.side === "buy")) {
    held.add(o.symbol);
    const px = (await deps.broker.getLatestTrade(o.symbol))?.price ?? D(0);
    const n = px.mul(o.qty - o.filledQty);
    exposure.set(o.symbol, (exposure.get(o.symbol) ?? D(0)).plus(n));
    pendingCash = pendingCash.plus(n);
  }
  for (const s of await deps.store.listPositions()) held.add(s.symbol);
  let cash = acct.cash.minus(pendingCash);

  let halted: Set<string> | null = null;
  try {
    halted = await deps.halts.getHalted();
  } catch {
    halted = null; // fail closed
  }

  const items = await deps.store.newsByStatus("judged", 25);
  for (const item of items) {
    if (Date.now() > deadline) break;
    res.considered++;
    const verdict = await deps.store.latestVerdict(item.id);
    if (!verdict || !verdict.isNews || verdict.sentiment !== "positive" || !item.ticker || verdict.ticker !== item.ticker) {
      await deps.store.markNews(item.id, verdict?.sentiment === "negative" ? "negative" : "neutral", "not a positive, matching verdict");
      continue;
    }
    // stale? clock starts at the open for overnight news
    const ageMin = (now.getTime() - freshnessRef(item.publishedAt, now, openUtc).getTime()) / 60000;
    if (ageMin > NEWS.maxAgeMin) {
      await deps.store.markNews(item.id, "skipped", `stale (${Math.round(ageMin)} min)`);
      continue;
    }
    // outside the window: leave for a later tick (it may still be fresh)
    if (!clock.isOpen || !inWindow) continue;
    if (await deps.store.hasDecision(item.id)) continue;

    const outcome = await evaluateOne(deps, rules, item, verdict.strength, { acctEquity: acct.equity, lastEquity: acct.lastEquity, cash, exposure, held, halted, inWindow, inPilot, clockOpen: clock.isOpen });
    if (outcome.action === "skip") {
      res.skipped++;
      await deps.store.recordDecision({ newsId: item.id, ticker: item.ticker, score: outcome.score, action: "skip", skipReason: outcome.reason, inputs: outcome.inputs, checks: outcome.checks, orderClientId: null });
      await deps.store.markNews(item.id, "skipped", outcome.reason);
      continue;
    }
    const clientOrderId = `buy-${item.id}-${item.ticker}`;
    await deps.store.recordDecision({ newsId: item.id, ticker: item.ticker, score: outcome.score, action: "buy", skipReason: null, inputs: outcome.inputs, checks: outcome.checks, orderClientId: clientOrderId });
    if (deps.env.dryRun) {
      await deps.store.markNews(item.id, "dry_run", `DRY_RUN: would buy ${outcome.qty}`);
      continue;
    }
    // intent first, then the broker
    const fresh = await deps.store.recordOrderIntent({ clientOrderId, symbol: item.ticker, side: "buy", qty: outcome.qty, newsId: item.id, purpose: "entry" });
    if (!fresh) continue; // already attempted: idempotent
    try {
      const existing = await deps.broker.getOrderByClientId(clientOrderId);
      const o = existing ?? (await deps.broker.submitOrder({ symbol: item.ticker, qty: outcome.qty, side: "buy", type: "market", timeInForce: "day", clientOrderId }));
      await deps.store.updateOrder(clientOrderId, o);
      await deps.store.markNews(item.id, "traded", null);
      held.add(item.ticker);
      cash = cash.minus(outcome.price.mul(outcome.qty));
      exposure.set(item.ticker, (exposure.get(item.ticker) ?? D(0)).plus(outcome.price.mul(outcome.qty)));
      res.bought.push(`${item.ticker}x${outcome.qty}`);
    } catch (e) {
      await deps.store.markNews(item.id, "skipped", `order failed: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  return res;
}

type One =
  | { action: "buy"; qty: number; price: Decimal; score: number; inputs: Record<string, unknown>; checks: Check[] }
  | { action: "skip"; reason: string; score: number | null; inputs: Record<string, unknown>; checks: Check[] };

async function evaluateOne(
  deps: Deps,
  rules: Rules,
  item: NewsRow,
  strength: number,
  s: { acctEquity: Decimal; lastEquity: Decimal; cash: Decimal; exposure: Map<string, Decimal>; held: Set<string>; halted: Set<string> | null; inWindow: boolean; inPilot: boolean; clockOpen: boolean },
): Promise<One> {
  const sym = item.ticker!;
  const inputs: Record<string, unknown> = { strength, source: item.source };
  const skip = (reason: string, sc: number | null = null, checks: Check[] = []): One => ({ action: "skip", reason, score: sc, inputs, checks });
  const trade = await deps.broker.getLatestTrade(sym);
  if (!trade) return skip("no live price");
  inputs.price = trade.price.toString();
  const ageSec = (deps.now().getTime() - trade.time.getTime()) / 1000;
  inputs.priceAgeSec = Math.round(ageSec);
  if (trade.price.lt(5)) return skip("price under $5");
  const prev = await deps.broker.getPrevClose(sym);
  inputs.prevClose = prev?.toString() ?? null;
  if (prev && tooExtended(trade.price, prev)) return skip("already >5% above previous close");
  const atNews = await deps.broker.getPriceAt(sym, item.publishedAt);
  const move = atNews && atNews.gt(0) ? trade.price.div(atNews).minus(1).toNumber() : null;
  inputs.movePctSinceNews = move;
  const trust = await deps.store.getTrust(item.source);
  inputs.sourceTrust = trust;
  const sc = score(strength, trust, move ?? 0); // unknown move counts as no confirmation, never guessed upward
  const qty = sizeShares({ score: sc, price: trade.price, equity: s.acctEquity, cash: s.cash, existing: s.exposure.get(sym) ?? D(0), rules });
  inputs.qty = qty;
  const gate = evaluate(
    { symbol: sym, qty, price: trade.price, score: sc, priceAgeSec: ageSec },
    { equity: s.acctEquity, lastEquity: s.lastEquity, cash: s.cash, exposure: s.exposure, held: s.held },
    rules,
    { marketOpen: s.clockOpen, inWindow: s.inWindow, inPilot: s.inPilot, killSwitch: deps.env.killSwitch, halted: s.halted === null ? null : s.halted.has(sym) },
  );
  if (!gate.pass) {
    const failed = gate.checks.filter((c) => !c.pass).map((c) => c.name);
    return skip(`risk gate: ${failed.join(", ")}`, sc, gate.checks);
  }
  return { action: "buy", qty, price: trade.price, score: sc, inputs, checks: gate.checks };
}

export { hhmmToMinutes, sellByInstant };

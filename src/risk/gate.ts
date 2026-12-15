import Decimal from "decimal.js";
import { MARKET_DATA, type Rules } from "../contracts/config";

export interface GateCandidate {
  symbol: string;
  qty: number;
  price: Decimal;
  score: number;
  priceAgeSec: number | null; // null = unknown
}
export interface GatePortfolio {
  equity: Decimal | null;
  lastEquity: Decimal | null; // previous close equity
  cash: Decimal | null;
  exposure: Map<string, Decimal>; // symbol -> $ in positions + pending buys
  held: Set<string>; // held or with open orders
}
export interface GateContext {
  marketOpen: boolean | null;
  inWindow: boolean;
  inPilot: boolean;
  killSwitch: boolean;
  halted: boolean | null; // null = halt feed unreadable -> fail closed
}
export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

/**
 * Pure function: runs ALL checks (even after a failure) and returns each result.
 * Fails closed on anything unknown.
 */
export function evaluate(c: GateCandidate, p: GatePortfolio, rules: Rules, ctx: GateContext): { pass: boolean; checks: Check[] } {
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });
  const notional = c.price.mul(c.qty);

  add("market_open_window", ctx.marketOpen === true && ctx.inWindow, `open=${ctx.marketOpen} window=${ctx.inWindow}`);
  add("pilot_dates", ctx.inPilot, `inPilot=${ctx.inPilot}`);
  add("kill_switch_off", !ctx.killSwitch && !rules.buyingPaused, `killSwitch=${ctx.killSwitch} paused=${rules.buyingPaused}`);

  if (!p.equity || !p.lastEquity || !p.cash || p.equity.lte(0) || p.lastEquity.lte(0)) {
    add("daily_loss", false, "account values unknown");
    add("stock_cap", false, "account values unknown");
    add("cash_floor", false, "account values unknown");
  } else {
    const dayChange = p.equity.minus(p.lastEquity).div(p.lastEquity);
    add("daily_loss", dayChange.gt(new Decimal(rules.dailyLossPct).neg()), `dayChange=${dayChange.toFixed(4)} limit=-${rules.dailyLossPct}`);
    const after = (p.exposure.get(c.symbol) ?? new Decimal(0)).plus(notional);
    const cap = p.equity.mul(rules.maxStockPct);
    add("stock_cap", after.lte(cap), `after=${after.toFixed(2)} cap=${cap.toFixed(2)}`);
    const cashAfter = p.cash.minus(notional);
    const floor = p.equity.mul(rules.cashFloorPct);
    add("cash_floor", cashAfter.gte(floor), `cashAfter=${cashAfter.toFixed(2)} floor=${floor.toFixed(2)}`);
  }

  add("not_halted", ctx.halted === false, `halted=${ctx.halted}`);
  add("not_held_or_pending", !p.held.has(c.symbol), `held=${p.held.has(c.symbol)}`);
  add("score_threshold", c.score >= rules.scoreThreshold, `score=${c.score} threshold=${rules.scoreThreshold}`);
  add("price_fresh", c.priceAgeSec !== null && c.priceAgeSec <= MARKET_DATA.maxTradeAgeSec, `ageSec=${c.priceAgeSec}`);
  add("qty_positive", c.qty > 0, `qty=${c.qty}`);

  return { pass: checks.every((x) => x.pass), checks };
}

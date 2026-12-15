import Decimal from "decimal.js";
import { SCORING, type Rules } from "../contracts/config";
import { D } from "../contracts/money";

/** confirmation from the price move (fraction, e.g. 0.01 = +1%) since the news was published. */
export function confirmation(movePct: number): number {
  if (movePct < 0) return 0;
  if (movePct >= SCORING.confirmFullAtPct) return 1;
  return 0.5 + 0.5 * (movePct / SCORING.confirmFullAtPct);
}

export function score(strength: number, sourceTrust: number, movePct: number): number {
  const s = SCORING.wStrength * strength + SCORING.wTrust * sourceTrust + SCORING.wConfirm * confirmation(movePct);
  return Math.round(s * 1e9) / 1e9; // kill float noise so the 0.65 boundary is exact
}

/** True when the stock is already more than 5% above the previous close. */
export function tooExtended(price: Decimal, prevClose: Decimal): boolean {
  return price.div(prevClose).minus(1).gt(SCORING.maxGapUpPct);
}

/** Target fraction of portfolio: 5% at the threshold up to 10% at score 1.0. */
export function targetPct(sc: number, threshold = 0.65): number {
  const t = SCORING.minSizePct + (SCORING.maxSizePct - SCORING.minSizePct) * ((sc - threshold) / (1 - threshold));
  return Math.min(SCORING.maxSizePct, Math.max(SCORING.minSizePct, t));
}

/**
 * Whole shares only. Limited by the remaining room under the stock cap and by cash above the floor.
 * `existing` is current exposure (positions + pending buys) to this symbol in dollars.
 */
export function sizeShares(a: {
  score: number;
  price: Decimal;
  equity: Decimal;
  cash: Decimal;
  existing: Decimal;
  rules: Rules;
}): number {
  const want = a.equity.mul(targetPct(a.score, a.rules.scoreThreshold));
  const room = a.equity.mul(a.rules.maxStockPct).minus(a.existing);
  const cashAvail = a.cash.minus(a.equity.mul(a.rules.cashFloorPct));
  const dollars = Decimal.min(want, room, cashAvail);
  if (dollars.lte(0) || a.price.lte(0)) return 0;
  return dollars.div(a.price).floor().toNumber();
}

export { D };

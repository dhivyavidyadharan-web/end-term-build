import { TRUST } from "../contracts/config";
import { D } from "../contracts/money";
import type { Store } from "../contracts/types";

export function nextTrust(before: number, win: boolean): number {
  const v = before + (win ? TRUST.step : -TRUST.step);
  return Math.round(Math.min(TRUST.max, Math.max(TRUST.min, v)) * 1e6) / 1e6;
}

/** Phase 7: apply +/-0.05 once per closed trade (idempotent via trust_history unique trade_id). */
export async function applyLearning(store: Store): Promise<number> {
  let n = 0;
  for (const t of await store.tradesWithoutTrust()) {
    if (t.source && t.pnl !== null && t.exitReason !== "unknown_exit") {
      const before = await store.getTrust(t.source);
      const win = D(t.pnl).gt(0);
      await store.setTrust(t.source, before, nextTrust(before, win), t.id, win);
      n++;
    }
    await store.markTrustApplied(t.id);
  }
  return n;
}

import { STARTING_CAPITAL } from "../contracts/config";
import { D } from "../contracts/money";
import { nyParts } from "../contracts/time";
import type { Deps } from "../contracts/types";

/** Phase 8: daily report at 13:30 UTC, once per date. A failure here never affects trading. */
export async function maybeSendReport(deps: Deps): Promise<boolean> {
  const now = deps.now();
  if (now.getUTCHours() * 60 + now.getUTCMinutes() < 13 * 60 + 30) return false;
  const day = now.toISOString().slice(0, 10);
  if (await deps.store.reportSent(day)) return false;
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const [acct, data] = await Promise.all([deps.broker.getAccount().catch(() => null), deps.store.reportData(since)]);
  const lines: string[] = [`Anchorline daily report ${day} (paper trading, not investment advice)`];
  if (acct) {
    const chg = acct.equity.minus(acct.lastEquity).div(acct.lastEquity).mul(100);
    lines.push(`Portfolio: $${acct.equity.toFixed(2)} (${acct.equity.minus(STARTING_CAPITAL).toFixed(2)} vs $100,000). Last session: ${chg.toFixed(2)}%.`);
  } else lines.push("Portfolio value: unknown (broker unreachable).");
  const closed = data.trades.filter((t) => t.closedAt);
  const opened = data.trades.filter((t) => t.openedAt.getTime() >= Date.parse(since));
  lines.push(`Trades opened: ${opened.length}. Trades closed: ${closed.length}. Ideas skipped by rules: ${data.skips}. AI calls used: ${data.aiCalls}. Errors: ${data.errors}.`);
  for (const t of data.trades) lines.push(`- ${t.symbol} x${t.qty} @ ${t.entryPrice}${t.exitPrice ? ` -> ${t.exitPrice} (${t.exitReason}, pnl ${D(t.pnl ?? 0).toFixed(2)})` : " (open)"}`);
  if (data.trades.length === 0) lines.push("No trades: nothing met every rule.");
  const body = lines.join("\n");
  // Save first so the public dashboard can show it even when email is down or not set up.
  await deps.store.saveReport(day, body);
  await deps.mail.send(deps.env.reportTo, `Anchorline report ${day}`, body);
  void nyParts;
  return true;
}

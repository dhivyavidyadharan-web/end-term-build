import { authorized } from "@/lib/auth";
import * as A from "@/lib/alpaca";
import { getConfig } from "@/lib/config";
import { executeBuy, withRun } from "@/lib/pipeline";
import { ensureSchema } from "@/lib/db";

export const maxDuration = 60;

/**
 * One-off smoke test: buys 1 share of SPY on the PAPER account to prove the plumbing works.
 * Flagged is_test (excluded from stats and trust learning) and scheduled for exit on the next trade tick.
 * Requires ?confirm=yes so it can never fire by accident.
 */
export async function GET(req: Request) {
  if (!authorized(req)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  if (new URL(req.url).searchParams.get("confirm") !== "yes") return Response.json({ ok: false, error: "add ?confirm=yes" }, { status: 400 });
  await ensureSchema();
  const r = await withRun("test-trade", async () => {
    A.assertPaper();
    await A.enforceAccountSafety();
    const clock = await A.getClock();
    if (!clock.is_open) throw new Error("market is closed; try during US market hours");
    const price = await A.latestPrice("SPY");
    if (!price) throw new Error("no SPY price");
    const cfg = await getConfig();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
    const res = await executeBuy({
      analysisId: null, ticker: "SPY", qty: 1, price, cfg,
      reason: "Pipeline smoke test (not a news trade): proves order placement, bracket exits and reconciliation work on the paper account.",
      newsUrl: null, source: "test", confidence: 1, today, cal: [], isTest: true, exitNow: true,
    });
    if (!res.ok) throw new Error(res.error ?? "order failed");
    return { bought: "1 SPY (paper)", note: "will be closed by the next /api/cron/trade tick" };
  });
  return Response.json(r, { status: r.ok ? 200 : 500 });
}

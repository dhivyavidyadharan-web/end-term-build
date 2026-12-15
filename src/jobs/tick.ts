import { randomUUID } from "node:crypto";
import { DEFAULT_RULES, TICK, type Rules } from "../contracts/config";
import type { Deps } from "../contracts/types";
import { assertExpectedAccount, assertPaperUrl } from "../broker/guards";
import { decideAndOrder } from "../execution/buy";
import { reconcileStopsExits } from "../execution/exits";
import { analyseNews } from "../intel/analyse";
import { applyLearning } from "../learning/trust";
import { maybeSendReport } from "../mail/report";
import { ingestNews } from "../news/ingest";
import { processPolicyEmails } from "../policy/policy";

export interface TickSummary {
  ran: boolean;
  reason?: string;
  phases: Record<string, { ok: boolean; detail: string }>;
}

/** One minute tick. Each phase has its own try/catch; failures in news/AI/mail/report never stop stops and exits. */
export async function runTick(deps: Deps, model = "unknown"): Promise<TickSummary> {
  const owner = randomUUID();
  const summary: TickSummary = { ran: false, phases: {} };
  let locked = false;
  try {
    locked = await deps.store.acquireLock(owner, TICK.lockSeconds);
  } catch (e) {
    return { ran: false, reason: `database unavailable: ${(e as Error).message.slice(0, 80)}`, phases: {} };
  }
  if (!locked) return { ran: false, reason: "another tick is running", phases: {} };
  summary.ran = true;
  const deadline = Date.now() + (TICK.maxDurationSec - 8) * 1000;

  const phase = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    const t0 = Date.now();
    try {
      const r = await fn();
      const detail = JSON.stringify(r ?? {}).slice(0, 300);
      summary.phases[name] = { ok: true, detail };
      await deps.store.recordRun(name, true, detail, Date.now() - t0).catch(() => undefined);
      return r;
    } catch (e) {
      const detail = (e as Error).message.slice(0, 300);
      summary.phases[name] = { ok: false, detail };
      await deps.store.recordRun(name, false, detail, Date.now() - t0).catch(() => undefined);
      return undefined;
    }
  };

  try {
    // (1) startup checks: if either fails, do nothing with the broker
    const startupOk = await phase("startup", async () => {
      assertPaperUrl(deps.env.paperUrl);
      await assertExpectedAccount(deps.broker, deps.env.expectedAccount);
      return { paper: true, account: "matches" };
    });
    let rules: Rules = DEFAULT_RULES;
    try {
      rules = { ...DEFAULT_RULES, ...(await deps.store.getRules()) };
    } catch {
      /* keep strict defaults */
    }

    if (startupOk) {
      // (2) reconcile, stops, exits: always runs, even with the kill switch on
      await phase("reconcile_exits", () => reconcileStopsExits(deps, rules));
    }
    // (3) policy emails (independent of broker)
    await phase("policy", () => processPolicyEmails(deps));
    try {
      rules = { ...DEFAULT_RULES, ...(await deps.store.getRules()) }; // changes apply immediately, same tick
    } catch {
      /* keep what we had */
    }
    // (4) news
    if (Date.now() < deadline && startupOk) await phase("news", () => ingestNews(deps, Math.min(deadline, Date.now() + 28_000)));
    // (5) AI
    if (Date.now() < deadline) {
      await phase("ai", () => analyseNews({ ai: deps.ai, store: deps.store, now: deps.now, model }, (s) => deps.store.getTrust(s), deadline));
    }
    // (6) decide and order: no new buys unless startup passed (kill switch handled inside the risk gate)
    if (startupOk && Date.now() < deadline) await phase("decide", () => decideAndOrder(deps, rules, deadline));
    // (7) learning
    await phase("learning", () => applyLearning(deps.store));
    // equity snapshot for the dashboard
    if (startupOk) {
      await phase("equity", async () => {
        const a = await deps.broker.getAccount();
        await deps.store.saveEquity(a.equity.toString(), a.cash.toString());
        return { equity: a.equity.toString() };
      });
    }
    // (8) report if due
    await phase("report", () => maybeSendReport(deps));
  } finally {
    await deps.store.releaseLock(owner).catch(() => undefined);
  }
  return summary;
}

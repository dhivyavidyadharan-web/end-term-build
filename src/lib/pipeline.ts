import { q, ensureSchema, acquireLock, releaseLock } from "./db";
import { getConfig } from "./config";
import * as A from "./alpaca";
import { analyseEvents, type EventIn } from "./llm";
import { countCorroboration, fetchCorroboration, ingestAlpacaNews, ingestEdgar } from "./ingest";
import {
  type Config, type EvalInput, type CalendarDay,
  computeExitBy, effectiveHoldDays, entryWindow, etToDate, evaluateCandidate, isExitDue, updateTrust,
} from "./rules";

const num = (x: unknown) => Number(x);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Remove secrets from any text before it is stored or returned. */
export function redact(s: string): string {
  let out = s;
  for (const k of ["ALPACA_KEY", "ALPACA_SECRET", "DATABASE_URL", "ANTHROPIC_API_KEY", "GMAIL_APP_PASSWORD", "CRON_SECRET"]) {
    const v = process.env[k];
    if (v && v.length > 6) out = out.split(v).join("***");
  }
  return out;
}

export async function withRun(kind: string, fn: () => Promise<Record<string, unknown>>): Promise<{ ok: boolean; summary?: Record<string, unknown>; error?: string }> {
  await ensureSchema();
  const [row] = await q<{ id: number }>(`INSERT INTO runs (kind) VALUES ($1) RETURNING id`, [kind]);
  try {
    const summary = await fn();
    await q(`UPDATE runs SET finished_at = now(), ok = true, summary = $2::jsonb WHERE id = $1`, [row.id, JSON.stringify(summary)]);
    return { ok: true, summary };
  } catch (e) {
    const error = redact(e instanceof Error ? e.message : String(e)).slice(0, 600);
    await q(`UPDATE runs SET finished_at = now(), ok = false, error = $2 WHERE id = $1`, [row.id, error]);
    return { ok: false, error };
  }
}

// ---------------------------------------------------------------- ingest + analyse

export async function runIngest(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of [["alpaca_news", ingestAlpacaNews], ["edgar", () => ingestEdgar()]] as const) {
    try {
      out[name] = await fn();
    } catch (e) {
      out[name] = { error: redact(e instanceof Error ? e.message : String(e)).slice(0, 200) };
    }
  }
  out.analysis = await runAnalyse();
  return out;
}

export async function runAnalyse(): Promise<Record<string, unknown>> {
  const cfg = await getConfig();
  const events = await q<EventIn>(
    `SELECT id, source, headline, summary, tickers, url, published_at FROM news_events
     WHERE analysed = false AND source <> 'google-news' AND cardinality(tickers) > 0 AND published_at > now() - interval '36 hours'
     ORDER BY published_at DESC LIMIT 12`,
  );
  if (!events.length) return { analysed: 0 };
  const results = await analyseEvents(events);
  let stored = 0;
  let corroborationFetches = 0;
  for (const r of results) {
    const [a] = await q<{ id: number }>(
      `INSERT INTO analyses (event_id, ticker, event_type, direction, materiality, confidence, reason, priced_in, sector, model)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [r.event_id, r.ticker, r.event_type, r.direction, r.materiality, r.confidence, r.reason, r.already_priced_in, r.sector, process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5-5"],
    );
    if (a) stored++;
    const ev = events.find((e) => e.id === r.event_id)!;
    // Only spend a Google request on promising long candidates.
    if (r.direction === "bullish" && r.confidence >= cfg.confidence_threshold * 0.85 && ev.source !== "sec-edgar" && corroborationFetches < 4) {
      corroborationFetches++;
      try {
        await fetchCorroboration(r.ticker, ev.headline);
      } catch {
        /* secondary source: never fatal */
      }
    }
  }
  // Mark everything we sent as analysed (events the model skipped are not retried forever).
  await q(`UPDATE news_events SET analysed = true WHERE id = ANY($1::bigint[])`, [events.map((e) => e.id)]);
  return { analysed: events.length, stored, corroborationFetches };
}

// ---------------------------------------------------------------- trading

interface TradeRow {
  id: number; client_order_id: string; ticker: string; qty: number; status: string; alpaca_order_id: string | null;
  entry_price: string | null; exit_order_id: string | null; exit_reason: string | null; source: string | null;
  is_test: boolean; spy_entry_price: string | null; exit_by: string | null; stop_price: string | null; take_profit_price: string | null;
}

async function etDate(now: Date): Promise<string> {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return p; // YYYY-MM-DD
}

async function calendarFrom(date: string): Promise<CalendarDay[]> {
  const end = new Date(etToDate(date, "12:00").getTime() + 12 * 86_400_000).toISOString().slice(0, 10);
  return (await A.getCalendar(date, end)).map((d) => ({ date: d.date, open: d.open, close: d.close }));
}

async function closeTrade(t: TradeRow, exitPrice: number, reason: string): Promise<void> {
  const entry = num(t.entry_price);
  const ret = entry > 0 ? ((exitPrice - entry) / entry) * 100 : 0;
  const spyNow = await A.latestPrice("SPY");
  const spyEntry = t.spy_entry_price ? num(t.spy_entry_price) : null;
  const spyRet = spyNow && spyEntry ? ((spyNow - spyEntry) / spyEntry) * 100 : null;
  const excess = spyRet == null ? null : ret - spyRet;
  const done = await q(
    `UPDATE trades SET status='closed', closed_at=now(), exit_price=$2, exit_reason=COALESCE(exit_reason,$3),
       return_pct=$4, spy_return_pct=$5, excess_return_pct=$6 WHERE id=$1 AND status <> 'closed' RETURNING id`,
    [t.id, exitPrice, reason, ret, spyRet, excess],
  );
  if (done.length && !t.is_test && t.source && excess != null) {
    // LEARN: update this source's trust score from the excess return vs SPY.
    const [cur] = await q<{ score: number; n: number }>(`SELECT score, n FROM source_trust WHERE source=$1`, [t.source]);
    const old = cur?.score ?? 1;
    await q(
      `INSERT INTO source_trust (source, score, n) VALUES ($1,$2,1)
       ON CONFLICT (source) DO UPDATE SET score=EXCLUDED.score, n=source_trust.n+1, updated_at=now()`,
      [t.source, updateTrust(old, excess)],
    );
  }
}

/** Sync our trade rows with what Alpaca says happened. */
async function reconcile(positions: A.Position[]): Promise<number> {
  const open = await q<TradeRow>(`SELECT * FROM trades WHERE status IN ('submitted','open','closing')`);
  let changes = 0;
  // A crash between inserting the row and sending the order leaves a 'pending' row that never reached Alpaca.
  await q(`UPDATE trades SET status='failed', error='stuck before order was sent' WHERE status='pending' AND alpaca_order_id IS NULL AND created_at < now() - interval '10 minutes'`);
  const held = new Set(positions.map((p) => p.symbol));
  for (const t of open) {
    try {
      if (t.status === "submitted" && t.alpaca_order_id) {
        const o = await A.getOrder(t.alpaca_order_id);
        if (o.status === "filled" && o.filled_avg_price) {
          await q(`UPDATE trades SET status='open', entry_price=$2, filled_qty=$3, opened_at=COALESCE($4::timestamptz, now()) WHERE id=$1`, [t.id, o.filled_avg_price, o.filled_qty, o.filled_at]);
          changes++;
        } else if (["canceled", "expired", "rejected"].includes(o.status)) {
          await q(`UPDATE trades SET status='failed', error=$2 WHERE id=$1`, [t.id, `order ${o.status}`]);
          changes++;
        }
      } else if (t.status === "open" && t.alpaca_order_id && !held.has(t.ticker)) {
        // Position gone without us exiting: a bracket leg (stop-loss / take-profit) filled.
        const o = await A.getOrder(t.alpaca_order_id);
        const leg = (o.legs ?? []).find((l) => l.status === "filled" && l.filled_avg_price);
        if (leg) await closeTrade(t, num(leg.filled_avg_price), leg.type === "limit" ? "take_profit" : "stop_loss");
        else await closeTrade(t, (await A.latestPrice(t.ticker)) ?? num(t.entry_price), "closed_externally");
        changes++;
      } else if (t.status === "closing" && t.exit_order_id) {
        const o = await A.getOrder(t.exit_order_id);
        if (o.status === "filled" && o.filled_avg_price) {
          await closeTrade(t, num(o.filled_avg_price), t.exit_reason ?? "forced_exit");
          changes++;
        } else if (!held.has(t.ticker)) {
          await closeTrade(t, (await A.latestPrice(t.ticker)) ?? num(t.entry_price), t.exit_reason ?? "forced_exit");
          changes++;
        }
      }
    } catch {
      /* keep going; next tick retries */
    }
  }
  return changes;
}

/** Forced time exit: code only, no LLM. Cancels the bracket legs, then closes the position at market. */
async function forceExits(now: Date, marketOpen: boolean): Promise<number> {
  if (!marketOpen) return 0;
  const due = await q<TradeRow>(`SELECT * FROM trades WHERE status='open' AND exit_by IS NOT NULL`);
  let n = 0;
  for (const t of due) {
    if (!isExitDue(new Date(t.exit_by!), now)) continue;
    const claim = await q(`UPDATE trades SET status='closing', exit_reason='time_exit' WHERE id=$1 AND status='open' RETURNING id`, [t.id]);
    if (!claim.length) continue; // another run took it
    try {
      for (const o of await A.getOpenOrders(t.ticker)) {
        try { await A.cancelOrder(o.id); } catch { /* may already be gone */ }
      }
      await sleep(1200);
      const order = await A.closePosition(t.ticker);
      await q(`UPDATE trades SET exit_order_id=$2 WHERE id=$1`, [t.id, order.id]);
      n++;
    } catch (e) {
      // Put it back so the next tick retries; the deadline has passed so it will fire again.
      await q(`UPDATE trades SET status='open', exit_reason=NULL, error=$2 WHERE id=$1 AND status='closing' AND exit_order_id IS NULL`, [t.id, redact(String(e)).slice(0, 300)]);
    }
  }
  return n;
}

const PRE_CODES = new Set(["paused", "bad_ticker", "no_url", "not_long", "weak_reason", "excluded", "not_allowed", "sector_excluded", "sector_not_allowed", "sector_unknown", "priced_in", "low_trust", "low_confidence", "no_corroboration", "already_held", "max_entries", "brake"]);

interface Pending {
  id: number; ticker: string; direction: string; confidence: number; materiality: number; priced_in: boolean; sector: string | null;
  reason: string; event_type: string; created_at: string; url: string; source: string; headline: string; published_at: string; event_id: number;
}

async function logDecision(a: Pending, outcome: "accepted" | "rejected", code: string | null, reason: string): Promise<void> {
  await q(
    `INSERT INTO decisions (analysis_id, ticker, outcome, code, reason, news_url, source, confidence) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [a.id, a.ticker, outcome, code, reason, a.url, a.source, a.confidence],
  );
  await q(`UPDATE analyses SET state=$2 WHERE id=$1`, [a.id, outcome]);
}

async function decideAndExecute(cfg: Config, now: Date, clock: A.Clock): Promise<Record<string, unknown>> {
  const stats = { considered: 0, bought: 0, rejected: 0, deferred: 0 } as Record<string, number>;
  const reasons: Record<string, number> = {};
  const note = (c: string) => (reasons[c] = (reasons[c] ?? 0) + 1);

  // Expire stale candidates (news older than 6h is no longer a good reason to buy).
  const stale = await q<Pending>(
    `SELECT a.*, e.url, e.source, e.headline, e.published_at FROM analyses a JOIN news_events e ON e.id=a.event_id
     WHERE a.state='pending' AND a.created_at < now() - interval '6 hours'`,
  );
  for (const a of stale) {
    await logDecision(a, "rejected", "stale", "no trade was possible within 6 hours of the news (window, brake or limits)");
    stats.rejected++;
    note("stale");
  }

  const pending = await q<Pending>(
    `SELECT a.id, a.event_id, a.ticker, a.direction, a.confidence, a.materiality, a.priced_in, a.sector, a.reason, a.event_type, a.created_at,
            e.url, e.source, e.headline, e.published_at
     FROM analyses a JOIN news_events e ON e.id=a.event_id WHERE a.state='pending' ORDER BY a.confidence DESC, a.id LIMIT 25`,
  );
  if (!pending.length) return { ...stats, reasons };

  const account = await A.getAccount();
  const positions = await A.getPositions();
  const acct = { equity: num(account.equity), cash: num(account.cash), buyingPower: num(account.buying_power), lastEquity: num(account.last_equity) };
  const today = await etDate(now);
  const cal = await calendarFrom(today);
  const day = cal.find((d) => d.date === today);
  const window = day ? entryWindow(now, etToDate(day.date, day.open), etToDate(day.date, day.close)) : { ok: false, reason: "not a trading day" };
  if (!window.ok) return { ...stats, deferred: pending.length, reasons, note: window.reason };

  const [{ c: entriesTodayRaw }] = await q<{ c: string }>(
    `SELECT count(*) c FROM trades WHERE is_test=false AND status <> 'failed' AND created_at >= $1`,
    [etToDate(today, "00:00").toISOString()],
  );
  let entriesToday = Number(entriesTodayRaw);
  const busy = await q<{ ticker: string }>(
    `SELECT DISTINCT ticker FROM trades WHERE is_test=false AND (status IN ('pending','submitted','open','closing') OR closed_at > now() - interval '2 days')`,
  );
  const busySet = new Set(busy.map((b) => b.ticker));
  const heldBy = new Map(positions.map((p) => [p.symbol, num(p.market_value)]));
  const trustRows = await q<{ source: string; score: number }>(`SELECT source, score FROM source_trust`);
  const trustOf = (s: string) => trustRows.find((r) => r.source === s)?.score ?? 1;

  for (const a of pending) {
    stats.considered++;
    const isFiling = a.source === "sec-edgar";
    const corro = isFiling ? 0 : await countCorroboration(a.ticker, a.headline, a.source, a.event_id);
    const common = {
      cfg, ticker: a.ticker, direction: a.direction, confidence: a.confidence, materiality: a.materiality, alreadyPricedIn: a.priced_in,
      sector: a.sector, reason: a.reason, eventType: a.event_type, newsUrl: a.url, source: a.source, isFiling, corroborations: corro,
      trust: trustOf(a.source), account: acct, heldNotional: heldBy.get(a.ticker) ?? 0, hasOpenTrade: busySet.has(a.ticker), entriesToday, window,
    };
    // Cheap pre-screen with optimistic market data so we don't hit the data API for obvious rejections.
    const stub: EvalInput = {
      ...common, price: 100, priceAtNews: 100, avgVolume: 1e9,
      asset: { tradable: true, cls: "us_equity", exchange: "NASDAQ", name: "stub", status: "active" }, window: { ok: true },
    };
    const pre = evaluateCandidate(stub);
    if (!pre.ok && PRE_CODES.has(pre.code)) {
      if (pre.transient) { stats.deferred++; continue; }
      await logDecision(a, "rejected", pre.code, pre.reason); stats.rejected++; note(pre.code); continue;
    }

    let asset: A.Asset | null = null;
    try { asset = await A.getAsset(a.ticker); } catch { /* handled as no_asset */ }
    const [price, atNews, vol] = await Promise.all([
      A.latestPrice(a.ticker), A.priceAtNews(a.ticker, new Date(a.published_at)), A.avgDailyVolume(a.ticker),
    ]);
    const res = evaluateCandidate({
      ...common, price, priceAtNews: atNews, avgVolume: vol,
      asset: asset && { tradable: asset.tradable, cls: asset.class, exchange: asset.exchange, name: asset.name, status: asset.status },
    });
    if (!res.ok) {
      if (res.transient) { stats.deferred++; continue; }
      await logDecision(a, "rejected", res.code, res.reason); stats.rejected++; note(res.code); continue;
    }

    // ---- EXECUTE ----
    const ok = await executeBuy({
      analysisId: a.id, ticker: a.ticker, qty: res.sized.qty, price: price!, cfg, reason: a.reason, newsUrl: a.url, source: a.source,
      confidence: res.adjConfidence, today, cal, isTest: false,
    });
    if (ok.ok) {
      await logDecision(a, "accepted", null, `bought ${res.sized.qty} (${res.sized.pct.toFixed(1)}% of portfolio): ${a.event_type}`);
      stats.bought++; entriesToday++; busySet.add(a.ticker);
      acct.cash -= res.sized.notional; acct.buyingPower -= res.sized.notional;
      heldBy.set(a.ticker, (heldBy.get(a.ticker) ?? 0) + res.sized.notional);
    } else {
      await logDecision(a, "rejected", "order_failed", ok.error ?? "order failed"); stats.rejected++; note("order_failed");
    }
  }
  void clock;
  return { ...stats, reasons };
}

export async function executeBuy(p: {
  analysisId: number | null; ticker: string; qty: number; price: number; cfg: Config; reason: string; newsUrl: string | null;
  source: string | null; confidence: number; today: string; cal: CalendarDay[]; isTest: boolean; exitNow?: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  A.assertPaper();
  const clientId = p.isTest ? `ap-test-${Date.now()}` : `ap-a${p.analysisId}`;
  const holdDays = effectiveHoldDays(p.cfg);
  const exitBy = p.exitNow ? new Date() : computeExitBy(p.today, p.cal, holdDays);
  const stop = p.price * (1 - p.cfg.stop_loss_pct / 100);
  const tp = p.price * (1 + p.cfg.take_profit_pct / 100);
  const spy = await A.latestPrice("SPY");

  const ins = await q<{ id: number }>(
    `INSERT INTO trades (client_order_id, analysis_id, is_test, ticker, side, qty, status, reason, news_url, source, confidence,
        expected_hold_days, stop_price, take_profit_price, spy_entry_price, exit_by)
     VALUES ($1,$2,$3,$4,'buy',$5,'pending',$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (client_order_id) DO NOTHING RETURNING id`,
    [clientId, p.analysisId, p.isTest, p.ticker, p.qty, p.reason, p.newsUrl, p.source, p.confidence, holdDays, stop, tp, spy, exitBy.toISOString()],
  );
  if (!ins.length) return { ok: false, error: "duplicate decision (idempotency key already used)" };
  const id = ins[0].id;
  try {
    // Last-moment re-check of cash right before the order.
    const acct = await A.getAccount();
    const cost = p.qty * p.price;
    if (Math.min(num(acct.cash), num(acct.buying_power)) < cost * 1.01) throw new Error("insufficient cash at order time");
    const order = await A.submitBracketBuy({ symbol: p.ticker, qty: p.qty, clientOrderId: clientId, stopPrice: stop, takeProfitPrice: tp });
    await q(`UPDATE trades SET status='submitted', alpaca_order_id=$2 WHERE id=$1`, [id, order.id]);
    for (let i = 0; i < 4; i++) {
      await sleep(1500);
      const o = await A.getOrder(order.id);
      if (o.status === "filled" && o.filled_avg_price) {
        await q(`UPDATE trades SET status='open', entry_price=$2, filled_qty=$3, opened_at=COALESCE($4::timestamptz, now()) WHERE id=$1`, [id, o.filled_avg_price, o.filled_qty, o.filled_at]);
        break;
      }
      if (["canceled", "expired", "rejected"].includes(o.status)) throw new Error(`order ${o.status}`);
    }
    return { ok: true };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e)).slice(0, 300);
    await q(`UPDATE trades SET status='failed', error=$2 WHERE id=$1 AND status IN ('pending')`, [id, msg]);
    return { ok: false, error: msg };
  }
}

export async function runTrade(): Promise<Record<string, unknown>> {
  A.assertPaper();
  if (!(await acquireLock("trade", 240))) return { skipped: "another trade run is in progress" };
  try {
    await A.enforceAccountSafety();
    const now = new Date();
    const clock = await A.getClock();
    const positions = await A.getPositions();
    const reconciled = await reconcile(positions);
    const exits = await forceExits(now, clock.is_open);
    const cfg = await getConfig();
    const decide = clock.is_open ? await decideAndExecute(cfg, now, clock) : { note: "market closed: no entries" };
    return { market_open: clock.is_open, reconciled, forced_exits: exits, ...decide };
  } finally {
    await releaseLock("trade");
  }
}

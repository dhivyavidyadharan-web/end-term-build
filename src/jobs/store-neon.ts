import { neon } from "@neondatabase/serverless";
import { DEFAULT_RULES, TRUST, type Rules } from "../contracts/config";
import type { AiUsage, AiVerdict, BrokerOrder, DecisionRecord, NewsItem, NewsRow, PositionRow, Store, TradeRow } from "../contracts/types";

/* eslint-disable @typescript-eslint/no-explicit-any */
export const headlineKey = (h: string) => h.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);

const newsRow = (r: any): NewsRow => ({
  id: Number(r.id),
  source: r.source,
  externalId: r.external_id,
  ticker: r.ticker,
  headline: r.headline,
  summary: r.summary,
  url: r.url,
  publishedAt: new Date(r.published_at),
  contentHash: r.content_hash,
  meta: r.meta ?? undefined,
  status: r.status,
  skipReason: r.skip_reason,
});
const tradeRow = (r: any): TradeRow => ({
  id: Number(r.id),
  symbol: r.symbol,
  source: r.source,
  newsId: r.news_id === null ? null : Number(r.news_id),
  entryPrice: String(r.entry_price),
  qty: r.qty,
  openedAt: new Date(r.opened_at),
  exitPrice: r.exit_price === null ? null : String(r.exit_price),
  closedAt: r.closed_at ? new Date(r.closed_at) : null,
  exitReason: r.exit_reason,
  pnl: r.pnl === null ? null : String(r.pnl),
  trustApplied: r.trust_applied,
});

export class NeonStore implements Store {
  private sql;
  constructor(url: string) {
    this.sql = neon(url);
  }
  private q = (s: TemplateStringsArray, ...v: unknown[]) => (this.sql as any)(s, ...v) as Promise<any[]>;

  async acquireLock(owner: string, seconds: number) {
    const r = await this.q`INSERT INTO job_lock (id, owner, expires_at) VALUES (1, ${owner}, now() + make_interval(secs => ${seconds}))
      ON CONFLICT (id) DO UPDATE SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at WHERE job_lock.expires_at < now() RETURNING owner`;
    return r.length === 1 && r[0].owner === owner;
  }
  async releaseLock(owner: string) {
    await this.q`UPDATE job_lock SET expires_at = now() - interval '1 second' WHERE id = 1 AND owner = ${owner}`;
  }
  async recordRun(phase: string, ok: boolean, detail: string, ms: number) {
    await this.q`INSERT INTO job_runs (phase, ok, detail, ms) VALUES (${phase}, ${ok}, ${detail}, ${ms})`;
  }
  async getRules(): Promise<Rules> {
    const r = await this.q`SELECT body FROM rules WHERE id = 1`;
    return { ...DEFAULT_RULES, ...(r[0]?.body ?? {}) };
  }
  async setRules(rules: Rules, source: string) {
    await this.q`INSERT INTO rules (id, body, source) VALUES (1, ${JSON.stringify(rules)}::jsonb, ${source})
      ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, source = EXCLUDED.source, updated_at = now()`;
  }
  async insertNews(it: NewsItem) {
    const key = headlineKey(it.headline);
    if (it.ticker) {
      const dup = await this.q`SELECT 1 FROM news_items WHERE ticker = ${it.ticker} AND headline_key = ${key} AND published_at > ${it.publishedAt.toISOString()}::timestamptz - interval '24 hours' LIMIT 1`;
      if (dup.length) return { id: 0, inserted: false };
    }
    const r = await this.q`INSERT INTO news_items (source, external_id, ticker, headline, summary, url, published_at, content_hash, headline_key, meta)
      VALUES (${it.source}, ${it.externalId}, ${it.ticker}, ${it.headline}, ${it.summary}, ${it.url}, ${it.publishedAt.toISOString()}, ${it.contentHash}, ${key}, ${it.meta ? JSON.stringify(it.meta) : null}::jsonb)
      ON CONFLICT (source, external_id) DO NOTHING RETURNING id`;
    return r.length ? { id: Number(r[0].id), inserted: true } : { id: 0, inserted: false };
  }
  async markNews(id: number, status: string, reason: string | null) {
    await this.q`UPDATE news_items SET status = ${status}, skip_reason = ${reason} WHERE id = ${id}`;
  }
  async newsByStatus(status: string, limit: number) {
    return (await this.q`SELECT * FROM news_items WHERE status = ${status} ORDER BY published_at DESC LIMIT ${limit}`).map(newsRow);
  }
  async getNews(id: number) {
    const r = await this.q`SELECT * FROM news_items WHERE id = ${id}`;
    return r[0] ? newsRow(r[0]) : null;
  }
  async negativeNewsSince(symbol: string, since: Date) {
    const r = await this.q`SELECT 1 FROM news_items WHERE ticker = ${symbol} AND status = 'negative' AND published_at >= ${since.toISOString()} LIMIT 1`;
    return r.length > 0;
  }
  async aiCallsToday(day: string) {
    return Number((await this.q`SELECT count(*)::int AS n FROM ai_calls WHERE day = ${day}::date`)[0].n);
  }
  async aiCallsLastMinute() {
    return Number((await this.q`SELECT count(*)::int AS n FROM ai_calls WHERE created_at > now() - interval '1 minute'`)[0].n);
  }
  async reserveAiCall(newsId: number, model: string) {
    return Number((await this.q`INSERT INTO ai_calls (news_id, model, day) VALUES (${newsId}, ${model}, (now() at time zone 'utc')::date) RETURNING id`)[0].id);
  }
  async finishAiCall(callId: number, u: AiUsage, v: AiVerdict | null, error: string | null) {
    await this.q`UPDATE ai_calls SET input_tokens = ${u.inputTokens}, output_tokens = ${u.outputTokens}, latency_ms = ${u.latencyMs}, cost_usd = ${u.costUsd},
      verdict = ${v ? JSON.stringify(v) : null}::jsonb, error = ${error} WHERE id = ${callId}`;
  }
  async cachedVerdict(hash: string) {
    const r = await this.q`SELECT a.verdict FROM ai_calls a JOIN news_items n ON n.id = a.news_id WHERE n.content_hash = ${hash} AND a.verdict IS NOT NULL ORDER BY a.id DESC LIMIT 1`;
    return (r[0]?.verdict as AiVerdict) ?? null;
  }
  async latestVerdict(newsId: number) {
    const r = await this.q`SELECT a.verdict FROM ai_calls a JOIN news_items n ON n.id = a.news_id
      WHERE n.content_hash = (SELECT content_hash FROM news_items WHERE id = ${newsId}) AND a.verdict IS NOT NULL ORDER BY a.id DESC LIMIT 1`;
    return (r[0]?.verdict as AiVerdict) ?? null;
  }
  async recordDecision(d: DecisionRecord) {
    await this.q`INSERT INTO decisions (news_id, ticker, score, action, skip_reason, inputs, checks, order_client_id)
      VALUES (${d.newsId}, ${d.ticker}, ${d.score}, ${d.action}, ${d.skipReason}, ${JSON.stringify(d.inputs)}::jsonb, ${JSON.stringify(d.checks)}::jsonb, ${d.orderClientId})
      ON CONFLICT (news_id) DO NOTHING`;
  }
  async hasDecision(newsId: number) {
    return (await this.q`SELECT 1 FROM decisions WHERE news_id = ${newsId}`).length > 0;
  }
  async recordOrderIntent(o: { clientOrderId: string; symbol: string; side: string; qty: number; newsId: number | null; purpose: string }) {
    const r = await this.q`INSERT INTO orders (client_order_id, symbol, side, qty, purpose, news_id) VALUES (${o.clientOrderId}, ${o.symbol}, ${o.side}, ${o.qty}, ${o.purpose}, ${o.newsId})
      ON CONFLICT (client_order_id) DO NOTHING RETURNING id`;
    return r.length === 1;
  }
  async updateOrder(clientOrderId: string, o: BrokerOrder) {
    await this.q`UPDATE orders SET broker_order_id = ${o.id}, status = ${o.status}, filled_qty = ${o.filledQty}, filled_avg_price = ${o.filledAvgPrice?.toString() ?? null}, updated_at = now() WHERE client_order_id = ${clientOrderId}`;
  }
  async recordFill(o: BrokerOrder) {
    if (!o.filledAvgPrice || o.filledQty <= 0) return;
    await this.q`INSERT INTO fills (broker_order_id, client_order_id, symbol, side, qty, price, filled_at)
      VALUES (${o.id}, ${o.clientOrderId}, ${o.symbol}, ${o.side}, ${o.filledQty}, ${o.filledAvgPrice.toString()}, ${o.filledAt?.toISOString() ?? null}) ON CONFLICT (broker_order_id) DO NOTHING`;
  }
  async listPositions(): Promise<PositionRow[]> {
    return (await this.q`SELECT * FROM positions`).map((r) => ({
      symbol: r.symbol, qty: r.qty, avgEntry: String(r.avg_entry), openedAt: new Date(r.opened_at), sellBy: new Date(r.sell_by),
      stopOrderId: r.stop_order_id, newsId: r.news_id === null ? null : Number(r.news_id), tradeId: r.trade_id === null ? null : Number(r.trade_id), source: r.source,
    }));
  }
  async upsertPosition(p: PositionRow) {
    await this.q`INSERT INTO positions (symbol, qty, avg_entry, opened_at, sell_by, stop_order_id, news_id, trade_id, source)
      VALUES (${p.symbol}, ${p.qty}, ${p.avgEntry}, ${p.openedAt.toISOString()}, ${p.sellBy.toISOString()}, ${p.stopOrderId}, ${p.newsId}, ${p.tradeId}, ${p.source})
      ON CONFLICT (symbol) DO UPDATE SET qty = EXCLUDED.qty, avg_entry = EXCLUDED.avg_entry, stop_order_id = EXCLUDED.stop_order_id, sell_by = EXCLUDED.sell_by`;
  }
  async removePosition(symbol: string) {
    await this.q`DELETE FROM positions WHERE symbol = ${symbol}`;
  }
  async openTrade(t: { symbol: string; source: string | null; newsId: number | null; entryPrice: string; qty: number; openedAt: Date }) {
    return Number((await this.q`INSERT INTO trades (symbol, source, news_id, entry_price, qty, opened_at) VALUES (${t.symbol}, ${t.source}, ${t.newsId}, ${t.entryPrice}, ${t.qty}, ${t.openedAt.toISOString()}) RETURNING id`)[0].id);
  }
  async closeTrade(id: number, exitPrice: string, reason: string, pnl: string, at: Date) {
    await this.q`UPDATE trades SET exit_price = ${exitPrice}, exit_reason = ${reason}, pnl = ${pnl}, closed_at = ${at.toISOString()} WHERE id = ${id}`;
  }
  async tradesWithoutTrust() {
    return (await this.q`SELECT * FROM trades WHERE closed_at IS NOT NULL AND trust_applied = false`).map(tradeRow);
  }
  async markTrustApplied(id: number) {
    await this.q`UPDATE trades SET trust_applied = true WHERE id = ${id}`;
  }
  async getTrust(source: string) {
    const r = await this.q`SELECT trust FROM source_trust WHERE source = ${source}`;
    return r[0] ? Number(r[0].trust) : TRUST.start;
  }
  async setTrust(source: string, before: number, after: number, tradeId: number, win: boolean) {
    const h = await this.q`INSERT INTO trust_history (source, trade_id, before, after, win) VALUES (${source}, ${tradeId}, ${before}, ${after}, ${win}) ON CONFLICT (trade_id) DO NOTHING RETURNING id`;
    if (!h.length) return; // already applied once
    await this.q`INSERT INTO source_trust (source, trust) VALUES (${source}, ${after}) ON CONFLICT (source) DO UPDATE SET trust = EXCLUDED.trust, updated_at = now()`;
  }
  async saveEquity(equity: string, cash: string) {
    await this.q`INSERT INTO equity_snapshots (equity, cash) VALUES (${equity}, ${cash})`;
  }
  async reportSent(day: string) {
    return (await this.q`SELECT 1 FROM reports WHERE day = ${day}::date`).length > 0;
  }
  async saveReport(day: string, body: string) {
    await this.q`INSERT INTO reports (day, body) VALUES (${day}::date, ${body}) ON CONFLICT (day) DO NOTHING`;
  }
  async policyEmailSeen(id: string) {
    return (await this.q`SELECT 1 FROM policy_emails WHERE message_id = ${id}`).length > 0;
  }
  async savePolicyEmail(e: { messageId: string; from: string; subject: string; body: string; accepted: boolean; reason: string; changes: string | null }) {
    await this.q`INSERT INTO policy_emails (message_id, from_addr, subject, body, accepted, reason, changes) VALUES (${e.messageId}, ${e.from}, ${e.subject}, ${e.body}, ${e.accepted}, ${e.reason}, ${e.changes}) ON CONFLICT (message_id) DO NOTHING`;
  }
  async reportData(sinceIso: string) {
    const trades = (await this.q`SELECT * FROM trades WHERE opened_at >= ${sinceIso} OR closed_at >= ${sinceIso} ORDER BY opened_at`).map(tradeRow);
    const skips = Number((await this.q`SELECT count(*)::int n FROM decisions WHERE action = 'skip' AND created_at >= ${sinceIso}`)[0].n);
    const aiCalls = Number((await this.q`SELECT count(*)::int n FROM ai_calls WHERE created_at >= ${sinceIso}`)[0].n);
    const errors = Number((await this.q`SELECT count(*)::int n FROM job_runs WHERE ok = false AND at >= ${sinceIso}`)[0].n);
    const skipReasons = (await this.q`SELECT coalesce(skip_reason, 'unknown') AS reason, count(*)::int AS n FROM news_items WHERE created_at >= ${sinceIso} AND status IN ('skipped','neutral','negative') GROUP BY 1 ORDER BY n DESC LIMIT 8`).map((r: { reason: string; n: number }) => ({ reason: String(r.reason), n: Number(r.n) }));
    const ids = trades.map((t) => t.newsId).filter((x): x is number => x !== null);
    const headlines: Record<number, string> = {};
    if (ids.length) for (const r of await this.q`SELECT id, headline FROM news_items WHERE id = ANY(${ids})`) headlines[Number(r.id)] = String(r.headline);
    const nearMisses = (await this.q`SELECT d.ticker, d.score, n.headline FROM decisions d JOIN news_items n ON n.id = d.news_id WHERE d.action = 'skip' AND d.score IS NOT NULL AND d.created_at >= ${sinceIso} ORDER BY d.score DESC LIMIT 3`).map((r: { ticker: string; score: string; headline: string }) => ({ ticker: String(r.ticker), score: Number(r.score), headline: String(r.headline) }));
    return { trades, skips, aiCalls, errors, skipReasons, headlines, nearMisses };
  }
  async isHealthy() {
    await this.q`SELECT 1`;
    return true;
  }
  async lastTickAt() {
    const r = await this.q`SELECT max(at) AS at FROM job_runs`;
    return r[0]?.at ? new Date(r[0].at) : null;
  }
}

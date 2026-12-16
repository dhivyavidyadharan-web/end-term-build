import { neon } from "@neondatabase/serverless";
import { AlpacaBroker } from "../broker/alpaca";
import { DEFAULT_RULES, STARTING_CAPITAL } from "../contracts/config";

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface Live {
  equity: number | null;
  cash: number | null;
  lastEquity: number | null;
  positions: { symbol: string; qty: number; avgEntry: number; price: number; marketValue: number }[] | null;
}

const num = (v: any): number | null => (v === null || v === undefined ? null : Number(v));

/** Read-only. Every query is wrapped so a failure shows "unknown" instead of breaking the page. */
async function safe<T = any[]>(p: Promise<any>, fallback: T): Promise<{ data: T; ok: boolean }> {
  try {
    return { data: await p, ok: true };
  } catch {
    return { data: fallback, ok: false };
  }
}

export async function loadLive(): Promise<Live | null> {
  const keyId = process.env.ALPACA_KEY_ID;
  const secret = process.env.ALPACA_SECRET_KEY;
  if (!keyId || !secret) return null;
  try {
    const b = new AlpacaBroker({ keyId, secret, baseUrl: process.env.ALPACA_BASE_URL ?? "https://paper-api.alpaca.markets" });
    const [a, p] = await Promise.all([b.getAccount(), b.getPositions()]);
    return {
      equity: a.equity.toNumber(),
      cash: a.cash.toNumber(),
      lastEquity: a.lastEquity.toNumber(),
      positions: p.map((x) => ({ symbol: x.symbol, qty: x.qty, avgEntry: x.avgEntry.toNumber(), price: x.currentPrice.toNumber(), marketValue: x.marketValue.toNumber() })),
    };
  } catch {
    return { equity: null, cash: null, lastEquity: null, positions: null };
  }
}

export async function loadDashboard() {
  const url = process.env.DATABASE_URL;
  const live = await loadLive();
    const sql = (url ? neon(url) : (async () => { throw new Error("no database"); })) as any;
  const [equity, trades, decisions, positions, funnel, trust, rules, aiDaily, runs, reports, emails, closed, tape] = await Promise.all([
    safe(sql`SELECT at, equity FROM equity_snapshots ORDER BY at`, []),
    safe(sql`SELECT t.id, t.symbol, t.source, t.entry_price, t.qty, t.opened_at, t.exit_price, t.closed_at, t.exit_reason, t.pnl, n.headline, n.url
             FROM trades t LEFT JOIN news_items n ON n.id = t.news_id ORDER BY t.opened_at DESC LIMIT 200`, []),
    safe(sql`SELECT d.news_id, d.ticker, d.score, d.action, d.skip_reason, d.created_at, n.headline, n.url, n.source
             FROM decisions d JOIN news_items n ON n.id = d.news_id WHERE d.action = 'skip' ORDER BY d.created_at DESC LIMIT 100`, []),
    safe(sql`SELECT symbol, qty, avg_entry, opened_at, sell_by FROM positions ORDER BY opened_at`, []),
    safe(sql`SELECT status, count(*)::int AS n FROM news_items GROUP BY status`, []),
    safe(sql`SELECT source, trust, updated_at FROM source_trust ORDER BY source`, []),
    safe(sql`SELECT body, source, updated_at FROM rules WHERE id = 1`, []),
    safe(sql`SELECT day::text AS day, count(*)::int AS calls, sum(cost_usd) AS cost, count(cost_usd)::int AS priced FROM ai_calls GROUP BY day ORDER BY day DESC LIMIT 10`, []),
    safe(sql`SELECT phase, ok, detail, at FROM job_runs ORDER BY at DESC LIMIT 20`, []),
    safe(sql`SELECT day::text AS day, body, sent_at FROM reports ORDER BY day DESC LIMIT 7`, []),
    safe(sql`SELECT subject, accepted, reason, changes, received_at FROM policy_emails ORDER BY received_at DESC LIMIT 10`, []),
    safe(sql`SELECT count(*)::int AS n, count(*) FILTER (WHERE pnl > 0)::int AS wins, coalesce(sum(pnl),0) AS pnl FROM trades WHERE closed_at IS NOT NULL`, [{ n: 0, wins: 0, pnl: 0 }]),
    safe(sql`SELECT ticker, headline FROM news_items WHERE ticker IS NOT NULL ORDER BY published_at DESC LIMIT 14`, []),
  ]);
  return {
    dbOk: !!url && [equity, trades].every((x) => x.ok),
    live,
    startingCapital: Number(STARTING_CAPITAL),
    equity: equity.data.map((r: any) => ({ at: new Date(r.at).toISOString(), equity: Number(r.equity) })),
    trades: trades.data.map((r: any) => ({ ...r, entry_price: num(r.entry_price), exit_price: num(r.exit_price), pnl: num(r.pnl) })),
    skips: decisions.data,
    positions: positions.data.map((r: any) => ({ ...r, avg_entry: num(r.avg_entry) })),
    funnel: Object.fromEntries(funnel.data.map((r: any) => [r.status, r.n])) as Record<string, number>,
    trust: trust.data.map((r: any) => ({ source: r.source, trust: Number(r.trust) })),
    rules: { ...DEFAULT_RULES, ...((rules.data as any[])[0]?.body ?? {}) },
    rulesSource: ((rules.data as any[])[0]?.source as string) ?? "default",
    aiDaily: aiDaily.data.map((r: any) => ({ day: r.day, calls: r.calls, cost: r.priced > 0 ? Number(r.cost) : null })),
    runs: runs.data.map((r: any) => ({ phase: r.phase, ok: r.ok, detail: String(r.detail ?? "").slice(0, 140), at: new Date(r.at).toISOString() })),
    reports: reports.data.map((r: any) => ({ day: r.day as string, body: String(r.body ?? "") })),
    emails: emails.data.map((r: any) => ({ subject: r.subject, accepted: r.accepted, reason: r.reason, changes: r.changes })),
    tape: tape.data.map((r: any) => ({ ticker: (r.ticker as string) ?? null, headline: String(r.headline ?? "") })),
    closed: { n: Number(closed.data[0].n), wins: Number(closed.data[0].wins), pnl: Number(closed.data[0].pnl) },
  };
}

export async function loadTrade(id: number) {
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const sql = neon(url) as any;
  const t = (await sql`SELECT t.*, n.headline, n.summary, n.url, n.published_at FROM trades t LEFT JOIN news_items n ON n.id = t.news_id WHERE t.id = ${id}`)[0];
  if (!t) return null;
  const d = t.news_id ? (await sql`SELECT score, inputs, checks, order_client_id FROM decisions WHERE news_id = ${t.news_id}`)[0] : null;
  const ai = t.news_id ? (await sql`SELECT a.verdict, a.model FROM ai_calls a JOIN news_items n ON n.id = a.news_id WHERE n.content_hash = (SELECT content_hash FROM news_items WHERE id = ${t.news_id}) AND a.verdict IS NOT NULL ORDER BY a.id DESC LIMIT 1`)[0] : null;
  const fills = await sql`SELECT side, qty, price, filled_at FROM fills WHERE symbol = ${t.symbol} AND filled_at >= ${t.opened_at}::timestamptz - interval '1 day' ORDER BY filled_at LIMIT 10`;
  return { t, d, ai, fills };
}

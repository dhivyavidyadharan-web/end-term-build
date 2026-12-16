import EquityChart from "@/components/dash/EquityChart";
import Hero from "@/components/dash/Hero";
import NewsTape from "@/components/dash/NewsTape";
import { loadDashboard } from "@/queries/dashboard";

export const dynamic = "force-dynamic";

const money = (n: number | null | undefined) => (n === null || n === undefined ? "unknown" : n.toLocaleString("en-US", { style: "currency", currency: "USD" }));
const pct = (n: number | null) => (n === null ? "unknown" : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`);
const cls = (n: number | null) => (n === null ? "muted" : n >= 0 ? "up" : "down");
const when = (d: string | Date | null) => (d ? new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/New_York" }) + " ET" : "unknown");

function Stat({ label, value, sub, c }: { label: string; value: string; sub?: string; c?: string }) {
  return (
    <div className="card fade">
      <div className="muted text-xs uppercase tracking-wide">{label}</div>
      <div className={`num stat-value font-semibold mt-1 ${c ?? ""}`}>{value}</div>
      {sub && <div className="muted text-xs mt-1">{sub}</div>}
    </div>
  );
}
function Section({ id, title, aud, children }: { id: string; title: string; aud: string; children: React.ReactNode }) {
  return (
    <section id={id} className="py-8 scroll-mt-14">
      <h2 className="section-title text-xl font-semibold">{title} <span className="muted text-xs font-normal ml-2">{aud}</span></h2>
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}
const Th = ({ children }: { children: React.ReactNode }) => <th className="text-left muted text-xs font-normal pb-2 pr-4 whitespace-nowrap">{children}</th>;
const Td = ({ children, c }: { children: React.ReactNode; c?: string }) => <td className={`py-1.5 pr-4 text-sm num ${c ?? ""}`}>{children}</td>;
const Empty = ({ what }: { what: string }) => <p className="muted text-sm">{what}</p>;
const safeUrl = (u: string | null) => (u && /^https?:\/\//.test(u) ? u : null);

export default async function Page() {
  const d = await loadDashboard();
  const live = d.live;
  const equity = live?.equity ?? null;
  const base = d.startingCapital;
  const change = equity === null ? null : equity - base;
  const changePct = change === null ? null : (change / base) * 100;
  const dayPct = live?.equity != null && live.lastEquity ? ((live.equity - live.lastEquity) / live.lastEquity) * 100 : null;
  const full = true;
  const closed = full ? d.closed : { n: 0, wins: 0, pnl: 0 };
  const win = closed.n ? (closed.wins / closed.n) * 100 : null;
  const cost = full ? d.aiDaily.reduce((a, r) => (r.cost === null ? a : a + r.cost), 0) : 0;
  const costKnown = full && d.aiDaily.some((r) => r.cost !== null);
  const holdings = live?.positions ?? null;
  const nav = ["overview", "trades", "holdings", "news", "rules", "costs", "family"];

  return (
    <>
      <nav className="sticky top-0 z-10 bg-[#07090c]/85 backdrop-blur border-b border-white/10">
        <div className="max-w-6xl mx-auto px-4 h-12 flex items-center gap-4 overflow-x-auto text-sm">
          <b className="up whitespace-nowrap">Anchorline</b>
          {nav.map((n) => <a key={n} href={`#${n}`} className="muted hover:text-white capitalize whitespace-nowrap">{n === "news" ? "News & AI" : n}</a>)}
        </div>
      </nav>
      <main className="max-w-6xl mx-auto px-4">
        <Hero value={money(equity)} change={change === null ? "unknown" : money(change)} pct={pct(changePct)} up={(change ?? 0) >= 0} />
        <NewsTape items={d.tape} />
        <p className="mt-4 text-xs rounded-lg border border-amber-400/30 bg-amber-400/10 text-amber-200 px-3 py-2">Paper trading, not investment advice. Pretend money on an Alpaca paper account with real market prices.</p>
        {!d.dbOk && <p className="mt-3 text-sm down">Some data could not be loaded and is shown as unknown.</p>}

        <Section id="overview" title="Overview" aud="Owner">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat label="Portfolio value" value={money(equity)} sub={live ? "from the broker, live" : "broker not connected"} />
            <Stat label="Change from $100,000" value={change === null ? "unknown" : money(change)} sub={pct(changePct)} c={cls(change)} />
            <Stat label="Today" value={pct(dayPct)} c={cls(dayPct)} />
            <Stat label="Cash" value={money(live?.cash)} />
            <Stat label="Closed trades" value={String(closed.n)} sub={`realised P&L ${money(closed.pnl)}`} />
            <Stat label="Win rate" value={win === null ? "no closed trades" : `${win.toFixed(0)}%`} />
            <Stat label="Open positions" value={holdings ? String(holdings.length) : "unknown"} />
            <Stat label="AI cost" value={costKnown ? `$${cost.toFixed(4)}` : "unknown"} sub={costKnown ? undefined : "price per token not configured"} />
          </div>
          <div className="card"><div className="muted text-xs mb-2">Portfolio value over time</div>{full ? <EquityChart data={d.equity} base={base} /> : <Empty what="Database not connected." />}</div>
        </Section>

        <Section id="trades" title="Trades" aud="Investment head">
          <div className="card overflow-x-auto">
            {full && d.trades.length ? (
              <table className="w-full"><thead><tr><Th>Opened</Th><Th>Symbol</Th><Th>Qty</Th><Th>Entry</Th><Th>Exit</Th><Th>Why</Th><Th>Result</Th><Th>News</Th></tr></thead><tbody>
                {d.trades.map((t: any) => ( // eslint-disable-line @typescript-eslint/no-explicit-any
                  <tr key={t.id} className="border-t border-white/5">
                    <Td>{when(t.opened_at)}</Td><Td><a className="underline" href={`/trades/${t.id}`}>{t.symbol}</a></Td><Td>{t.qty}</Td><Td>{money(t.entry_price)}</Td>
                    <Td>{t.exit_price === null ? "open" : money(t.exit_price)}</Td><Td>{t.exit_reason ?? "unknown"}</Td>
                    <Td c={cls(t.pnl)}>{t.pnl === null ? "open" : money(t.pnl)}</Td>
                    <Td>{safeUrl(t.url) ? <a className="underline" href={safeUrl(t.url)!} target="_blank" rel="noreferrer noopener">{String(t.headline ?? "link").slice(0, 60)}</a> : "unknown"}</Td>
                  </tr>))}
              </tbody></table>
            ) : <Empty what="No trades yet. The system trades only when a news item passes every rule." />}
          </div>
          <div className="card overflow-x-auto">
            <div className="muted text-xs mb-2">Ideas skipped, with the reason</div>
            {full && d.skips.length ? (
              <table className="w-full"><thead><tr><Th>When</Th><Th>Ticker</Th><Th>Score</Th><Th>Reason</Th><Th>News</Th></tr></thead><tbody>
                {d.skips.map((s: any) => ( // eslint-disable-line @typescript-eslint/no-explicit-any
                  <tr key={s.news_id} className="border-t border-white/5"><Td>{when(s.created_at)}</Td><Td>{s.ticker}</Td><Td>{s.score === null ? "unknown" : Number(s.score).toFixed(2)}</Td><Td>{s.skip_reason}</Td>
                    <Td>{safeUrl(s.url) ? <a className="underline" href={safeUrl(s.url)!} target="_blank" rel="noreferrer noopener">{String(s.headline).slice(0, 60)}</a> : "unknown"}</Td></tr>))}
              </tbody></table>
            ) : <Empty what="Nothing skipped yet." />}
          </div>
        </Section>

        <Section id="holdings" title="Holdings" aud="Everyone">
          <div className="card overflow-x-auto">
            {holdings === null ? <Empty what="Broker positions unknown (broker not connected or unreachable)." /> : holdings.length === 0 ? <Empty what="No open positions. The portfolio is in cash." /> : (
              <table className="w-full"><thead><tr><Th>Symbol</Th><Th>Qty</Th><Th>Avg entry</Th><Th>Price</Th><Th>Value</Th><Th>Weight</Th><Th>Stop (-3%)</Th><Th>Target (+6%)</Th><Th>Sell by</Th></tr></thead><tbody>
                {holdings.map((h) => {
                  const row = full ? d.positions.find((p: any) => p.symbol === h.symbol) : null; // eslint-disable-line @typescript-eslint/no-explicit-any
                  return (<tr key={h.symbol} className="border-t border-white/5"><Td>{h.symbol}</Td><Td>{h.qty}</Td><Td>{money(h.avgEntry)}</Td><Td>{money(h.price)}</Td><Td>{money(h.marketValue)}</Td>
                    <Td>{equity ? ((h.marketValue / equity) * 100).toFixed(1) + "%" : "unknown"}</Td><Td>{money(h.avgEntry * 0.97)}</Td><Td>{money(h.avgEntry * 1.06)}</Td><Td>{row ? when(row.sell_by) : "unknown"}</Td></tr>);
                })}
              </tbody></table>)}
          </div>
        </Section>

        <Section id="news" title="News & AI" aud="Curious readers">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {full && ["new", "ready", "judged", "traded", "skipped"].map((k) => <Stat key={k} label={k === "ready" ? "passed prefilter" : k === "judged" ? "judged positive" : k} value={String(d.funnel[k] ?? 0)} />)}
          </div>
          <div className="card">
            <div className="muted text-xs mb-2">Source trust (starts at 0.50; +0.05 per winning trade, -0.05 per loss; range 0.10 to 0.90)</div>
            {full && d.trust.length ? d.trust.map((t) => <div key={t.source} className="flex justify-between text-sm py-1"><span>{t.source}</span><span className="num">{t.trust.toFixed(2)}</span></div>) : <Empty what="No source has closed a trade yet, so every source is at the starting 0.50." />}
          </div>
        </Section>

        <Section id="rules" title="Rules" aud="Everyone">
          <div className="grid md:grid-cols-2 gap-3">
            {full && [
              ["Max per stock", `${(d.rules.maxStockPct * 100).toFixed(0)}% of portfolio`],
              ["Cash floor", `${(d.rules.cashFloorPct * 100).toFixed(0)}% stays in cash`],
              ["Score to trade", d.rules.scoreThreshold.toFixed(2)],
              ["Daily loss brake", `no new buys after -${(d.rules.dailyLossPct * 100).toFixed(1)}%`],
              ["Stop loss / target", `-${(d.rules.stopPct * 100).toFixed(0)}% / +${(d.rules.targetPct * 100).toFixed(0)}%`],
              ["Buying", d.rules.buyingPaused ? "PAUSED by email" : "active"],
              ["Buy window", "09:35 to 15:00 New York, market days"],
              ["Holding limit", "sell by 15:45 on trading day 3; all cash on the last pilot day"],
            ].map(([a, b]) => <div key={a} className="card flex justify-between text-sm"><span className="muted">{a}</span><span>{b}</span></div>)}
          </div>
          <div className="card"><div className="muted text-xs mb-2">Rule-change emails (accepted and rejected)</div>
            {full && d.emails.length ? d.emails.map((e: any, i: number) => <div key={i} className="text-sm py-1">{e.accepted ? <span className="up">applied</span> : <span className="down">ignored</span>} · {e.accepted ? e.changes : e.reason}</div>) : <Empty what="No emails received." />}
          </div>
        </Section>

        <Section id="costs" title="Costs & health" aud="Investment head">
          <div className="card overflow-x-auto"><div className="muted text-xs mb-2">AI calls per day (cap 280)</div>
            {full && d.aiDaily.length ? <table className="w-full"><thead><tr><Th>Day</Th><Th>Calls</Th><Th>Cost</Th></tr></thead><tbody>{d.aiDaily.map((r) => <tr key={r.day} className="border-t border-white/5"><Td>{r.day}</Td><Td>{r.calls}</Td><Td>{r.cost === null ? "unknown" : `$${r.cost.toFixed(4)}`}</Td></tr>)}</tbody></table> : <Empty what="No AI calls yet." />}
          </div>
          <div className="card overflow-x-auto"><div className="muted text-xs mb-2">Recent job runs</div>
            {full && d.runs.length ? <table className="w-full"><tbody>{d.runs.map((r, i) => <tr key={i} className="border-t border-white/5"><Td>{when(r.at)}</Td><Td>{r.phase}</Td><Td c={r.ok ? "up" : "down"}>{r.ok ? "ok" : "failed"}</Td><Td><span className="muted">{r.detail}</span></Td></tr>)}</tbody></table> : <Empty what="No ticks have run yet." />}
          </div>
          <div className="card text-sm">
            <div className="muted text-xs mb-2">Daily reports (also emailed when email is set up)</div>
            {full && d.reports.length ? d.reports.map((r) => (
              <details key={r.day} className="py-1" open={r === d.reports[0]}>
                <summary className="cursor-pointer">{r.day}</summary>
                <pre className="whitespace-pre-wrap text-xs muted mt-1">{r.body}</pre>
              </details>
            )) : "none yet"}
          </div>
        </Section>

        <Section id="family" title="Family" aud="Client families">
          <p className="muted text-sm">Illustrative equal split across 14 families. This is a simulation, not real ownership.</p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {Array.from({ length: 14 }, (_, i) => (
              <div key={i} className="card"><div className="muted text-xs">Family {i + 1}</div><div className="num font-semibold">{equity === null ? "unknown" : money(equity / 14)}</div><div className={`num text-xs ${cls(changePct)}`}>{pct(changePct)}</div></div>
            ))}
          </div>
        </Section>
        <footer className="py-8 muted text-xs">Paper trading, not investment advice.</footer>
      </main>
    </>
  );
}

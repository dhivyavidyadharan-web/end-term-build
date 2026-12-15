import { notFound } from "next/navigation";
import { loadTrade } from "@/queries/dashboard";

export const dynamic = "force-dynamic";
const safeUrl = (u: string | null) => (u && /^https?:\/\//.test(u) ? u : null);

export default async function TradePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const n = Number(id);
  if (!Number.isInteger(n)) notFound();
  const r = await loadTrade(n);
  if (!r) notFound();
  const { t, d, ai, fills } = r;
  return (
    <main className="max-w-3xl mx-auto px-4 py-8 space-y-4">
      <a href="/#trades" className="muted text-sm underline">Back to dashboard</a>
      <h1 className="text-2xl font-semibold">{t.symbol} trade #{t.id}</h1>
      <p className="text-xs text-amber-200">Paper trading, not investment advice.</p>
      <div className="card text-sm space-y-1">
        <div>Entry {String(t.entry_price)} × {t.qty} · opened {new Date(t.opened_at).toLocaleString()}</div>
        <div>Exit {t.exit_price === null ? "open" : `${String(t.exit_price)} (${t.exit_reason})`} · P&L {t.pnl === null ? "open" : String(t.pnl)}</div>
      </div>
      <div className="card text-sm"><b>News</b><p className="mt-1">{t.headline ?? "unknown"}</p><p className="muted mt-1">{t.summary}</p>
        {safeUrl(t.url) && <a className="underline" href={safeUrl(t.url)!} target="_blank" rel="noreferrer noopener">Open source</a>}</div>
      <div className="card text-sm"><b>AI opinion</b>{ai ? <pre className="mt-1 whitespace-pre-wrap muted">{JSON.stringify(ai.verdict, null, 2)}</pre> : <p className="muted">unknown</p>}</div>
      <div className="card text-sm"><b>Score and checks</b>{d ? (<>
        <p className="mt-1">Score {d.score === null ? "unknown" : Number(d.score).toFixed(3)}</p>
        {(d.checks as { name: string; pass: boolean; detail: string }[]).map((c) => <div key={c.name} className="flex justify-between py-0.5"><span>{c.name}</span><span className={c.pass ? "up" : "down"}>{c.pass ? "pass" : "fail"} <span className="muted">{c.detail}</span></span></div>)}
      </>) : <p className="muted">unknown</p>}</div>
      <div className="card text-sm"><b>Broker fills</b>{fills.length ? fills.map((f: { side: string; qty: number; price: string; filled_at: string }, i: number) => <div key={i}>{f.side} {f.qty} @ {String(f.price)}</div>) : <p className="muted">none recorded</p>}</div>
    </main>
  );
}

/** Scrolling tape of the most recent real headlines the system has read. */
export default function NewsTape({ items }: { items: { ticker: string | null; headline: string }[] }) {
  if (!items.length) return null;
  const row = items.map((it, i) => (
    <span key={i} className="inline-flex items-center gap-2 px-5 whitespace-nowrap text-sm">
      {it.ticker && <b className="up num">{it.ticker}</b>}
      <span className="muted">{it.headline.slice(0, 90)}</span>
      <span className="text-white/20">◆</span>
    </span>
  ));
  return (
    <div className="tape mt-3 overflow-hidden rounded-xl border border-white/10 bg-black/30 py-2" aria-label="Latest headlines read by the system">
      <div className="tape-track">
        <div className="flex">{row}</div>
        <div className="flex" aria-hidden="true">{row}</div>
      </div>
    </div>
  );
}

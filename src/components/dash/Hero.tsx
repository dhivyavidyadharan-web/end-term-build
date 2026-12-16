/** Decorative candlestick art. The candles are generated, not market data. */
function makeCandles(n: number, seed: number) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let price = 100;
  const out: { o: number; c: number; h: number; l: number }[] = [];
  for (let i = 0; i < n; i++) {
    const o = price;
    const c = o + (rnd() - 0.46) * 9;
    const h = Math.max(o, c) + rnd() * 4;
    const l = Math.min(o, c) - rnd() * 4;
    out.push({ o, c, h, l });
    price = c;
  }
  return out;
}

const W = 14; // candle pitch
const N = 60;

function Candles({ offset }: { offset: number }) {
  const cs = makeCandles(N, 7);
  const min = Math.min(...cs.map((c) => c.l));
  const max = Math.max(...cs.map((c) => c.h));
  const y = (v: number) => 170 - ((v - min) / (max - min)) * 150;
  return (
    <g transform={`translate(${offset},0)`}>
      {cs.map((c, i) => {
        const up = c.c >= c.o;
        const col = up ? "#3ddc84" : "#ff6b6b";
        const x = i * W + 5;
        const top = y(Math.max(c.o, c.c));
        const bot = y(Math.min(c.o, c.c));
        return (
          <g key={i} className="candle" style={{ animationDelay: `${(i % 9) * 0.35}s` }}>
            <line x1={x + 3} x2={x + 3} y1={y(c.h)} y2={y(c.l)} stroke={col} strokeWidth="1.2" />
            <rect x={x} y={top} width="6" height={Math.max(2, bot - top)} rx="1" fill={col} />
          </g>
        );
      })}
    </g>
  );
}

export default function Hero({ value, change, pct, up, label = "Portfolio value", tag }: { value: string; change: string; pct: string; up: boolean; label?: string; tag?: string }) {
  const loopW = N * W;
  return (
    <header className="hero relative overflow-hidden rounded-2xl border border-white/10 mt-4">
      <svg className="absolute inset-0 w-full h-full opacity-40" viewBox={`0 0 ${loopW} 190`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="fadeL" x1="0" x2="1"><stop offset="0" stopColor="#07090c" stopOpacity="0.9" /><stop offset="0.5" stopColor="#07090c" stopOpacity="0" /></linearGradient>
        </defs>
        <g className="scroll-x">
          <Candles offset={0} />
          <Candles offset={loopW} />
        </g>
        <rect width={loopW} height="190" fill="url(#fadeL)" />
      </svg>
      <div className="hero-glow" aria-hidden="true" />
      <div className="relative px-5 py-8 md:px-10 md:py-12">
        <div className="inline-flex items-center gap-2 text-xs rounded-full border border-emerald-400/30 bg-emerald-400/10 text-emerald-300 px-3 py-1">
          <span className="pulse-dot" /> LIVE · Alpaca paper account{tag ? ` · ${tag}` : ""}
        </div>
        <h1 className="mt-4 text-3xl md:text-5xl font-bold tracking-tight">
          Anchor<span className="up">line</span>
        </h1>
        <p className="muted mt-2 max-w-xl text-sm md:text-base">News-driven paper trading. The AI reads the news and proposes; fixed code makes every decision.</p>
        <div className="mt-6 flex flex-wrap items-end gap-x-8 gap-y-2">
          <div>
            <div className="muted text-xs uppercase tracking-wide">{label}</div>
            <div className="num font-bold text-4xl md:text-6xl">{value}</div>
          </div>
          <div className={`num text-lg md:text-2xl font-semibold pb-1 ${up ? "up" : "down"}`}>
            {up ? "▲" : "▼"} {change} <span className="text-sm md:text-base opacity-80">({pct})</span>
          </div>
        </div>
      </div>
    </header>
  );
}

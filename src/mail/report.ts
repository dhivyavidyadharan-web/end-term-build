import { DEFAULT_RULES, STARTING_CAPITAL } from "../contracts/config";
import { D } from "../contracts/money";
import type { Deps } from "../contracts/types";

const DASHBOARD_URL = "https://end-term-build.vercel.app";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const commas = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const usd = (v: { toFixed(n: number): string } | null) => {
  if (v === null) return "unknown";
  const t = v.toFixed(2);
  const neg = t.startsWith("-");
  const [i, f] = (neg ? t.slice(1) : t).split(".");
  return `${neg ? "-" : ""}$${commas(i!)}.${f}`;
};

interface Tile { label: string; value: string }

/** Plain-words version of the stored skip reasons. */
function plainReason(r: string): string {
  const map: [RegExp, string][] = [
    [/score_threshold/, "score below the 0.65 bar"],
    [/price_fresh/, "no recent price to trade on"],
    [/above previous close|5%/, "already up more than 5% (chasing)"],
    [/AI: neutral/, "AI judged it neutral"],
    [/AI: negative/, "AI judged it negative"],
    [/AI: not news/, "AI judged it not real news"],
    [/no ticker/, "no stock named"],
    [/not an active tradable/, "not tradable at Alpaca"],
    [/under \$5/, "price under $5"],
    [/common stock/, "not a NYSE/Nasdaq common stock"],
    [/8-K/, "SEC filing type not followed"],
    [/duplicate|dedupe/i, "duplicate story"],
    [/stale|old/i, "news too old"],
  ];
  for (const [re, text] of map) if (re.test(r)) return text;
  return r.slice(0, 50);
}

/** Phase 8: daily report at 13:30 UTC, once per date. A failure here never affects trading. */
export async function maybeSendReport(deps: Deps): Promise<boolean> {
  const now = deps.now();
  if (now.getUTCHours() * 60 + now.getUTCMinutes() < 13 * 60 + 30) return false;
  const day = now.toISOString().slice(0, 10);
  if (await deps.store.reportSent(day)) return false;
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const [acct, data] = await Promise.all([deps.broker.getAccount().catch(() => null), deps.store.reportData(since)]);

  const closed = data.trades.filter((t) => t.closedAt);
  const opened = data.trades.filter((t) => t.openedAt.getTime() >= Date.parse(since));
  const open = data.trades.filter((t) => !t.closedAt);

  // ---- plain text (also what the dashboard shows) ----
  const lines: string[] = [`Anchorline daily report ${day} (paper trading, not investment advice)`];
  let equityStr = "unknown";
  let changeStr = "unknown";
  let changePct: number | null = null;
  let sessionPct: number | null = null;
  if (acct) {
    equityStr = usd(acct.equity);
    const diff = acct.equity.minus(STARTING_CAPITAL);
    changeStr = usd(diff);
    changePct = Number(diff.div(STARTING_CAPITAL).mul(100).toFixed(2));
    sessionPct = Number(acct.equity.minus(acct.lastEquity).div(acct.lastEquity).mul(100).toFixed(2));
    lines.push(`Portfolio: ${equityStr} (${changeStr} vs $100,000). Last session: ${sessionPct.toFixed(2)}%.`);
  } else lines.push("Portfolio value: unknown (broker unreachable).");
  lines.push(`Trades opened: ${opened.length}. Trades closed: ${closed.length}. Open now: ${open.length}. Ideas skipped by rules: ${data.skips}. AI calls used: ${data.aiCalls}. Failed job runs: ${data.errors}.`);
  for (const t of data.trades) {
    const why = t.newsId !== null ? data.headlines[t.newsId] : undefined;
    lines.push(`- ${t.symbol} x${t.qty} @ ${t.entryPrice}${t.exitPrice ? ` -> ${t.exitPrice} (${t.exitReason}, pnl ${D(t.pnl ?? 0).toFixed(2)})` : " (open)"}${why ? ` | why: ${why.slice(0, 120)}` : ""}`);
  }
  if (data.trades.length === 0) lines.push("No trades: nothing met every rule, so the system stayed in cash.");
  if (data.skipReasons.length) lines.push("Why ideas were not traded: " + data.skipReasons.map((r) => `${plainReason(r.reason)} (${r.n})`).join("; ") + ".");
  for (const m of data.nearMisses) lines.push(`- closest idea: ${m.ticker} scored ${m.score.toFixed(2)} (needs 0.65): ${m.headline.slice(0, 100)}`);
  lines.push(`Dashboard: ${DASHBOARD_URL}`);
  const body = lines.join("\n");

  // ---- HTML (inline styles, table layout so mail apps render it) ----
  const good = "#1f9d55", bad = "#d64545", ink = "#e6edf3", mute = "#8b98a5", card = "#121a22";
  const colour = (n: number | null) => (n === null ? mute : n >= 0 ? good : bad);
  const tiles: Tile[] = [
    { label: "Trades opened", value: String(opened.length) },
    { label: "Trades closed", value: String(closed.length) },
    { label: "Open now", value: String(open.length) },
    { label: "Ideas skipped", value: String(data.skips) },
    { label: "AI calls", value: String(data.aiCalls) },
    { label: "Failed runs", value: String(data.errors) },
  ];
  const tileCell = (t: Tile) => `<td width="33%" style="padding:6px"><div style="background:${card};border:1px solid #243041;border-radius:10px;padding:12px 14px"><div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em">${esc(t.label)}</div><div style="color:${ink};font-size:22px;font-weight:700;margin-top:4px">${esc(t.value)}</div></div></td>`;
  const tileRows = [tiles.slice(0, 3), tiles.slice(3)].map((r) => `<tr>${r.map(tileCell).join("")}</tr>`).join("");

  const tradeRows = data.trades.length
    ? data.trades
        .map((t) => {
          const pnl = t.pnl === null || t.pnl === undefined ? null : Number(D(t.pnl).toFixed(2));
          const why = t.newsId !== null ? data.headlines[t.newsId] : undefined;
          return `<tr><td style="padding:8px 10px;color:${ink};font-weight:600">${esc(t.symbol)}${why ? `<div style="color:${mute};font-weight:400;font-size:11px;margin-top:2px;max-width:170px">${esc(why.slice(0, 90))}</div>` : ""}</td><td style="padding:8px 10px;color:${ink}">${esc(t.qty)}</td><td style="padding:8px 10px;color:${ink}">${esc(t.entryPrice)}</td><td style="padding:8px 10px;color:${ink}">${t.exitPrice ? esc(t.exitPrice) : "open"}</td><td style="padding:8px 10px;color:${mute}">${esc(t.exitReason ?? "-")}</td><td style="padding:8px 10px;font-weight:600;color:${colour(pnl)}">${pnl === null ? "open" : esc(usd(D(pnl)))}</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="6" style="padding:14px 10px;color:${mute}">No trades. Nothing met every rule, so the system stayed in cash.</td></tr>`;

  const reasonRows = data.skipReasons.map((x) => `<tr><td style="padding:3px 0;color:${ink};font-size:13px">${esc(plainReason(x.reason))}</td><td style="padding:3px 0;color:${mute};font-size:13px;text-align:right">${x.n}</td></tr>`).join("");
  const missRows = data.nearMisses.map((m) => `<div style="color:${mute};font-size:12px;margin-top:6px"><b style="color:${ink}">${esc(m.ticker)}</b> scored ${m.score.toFixed(2)} (needs 0.65): ${esc(m.headline.slice(0, 90))}</div>`).join("");
  const whyBlock = reasonRows
    ? `<tr><td style="padding:10px 6px 0"><div style="background:${card};border:1px solid #243041;border-radius:10px;padding:12px 14px"><div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Why ideas were not traded</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${reasonRows}</table>${missRows ? `<div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-top:10px">Closest ideas</div>${missRows}` : ""}</div></td></tr>`
    : "";

  const r = DEFAULT_RULES;
  const rules = [
    ["Max per stock", `${(r.maxStockPct * 100).toFixed(0)}% of portfolio`],
    ["Cash floor", `${(r.cashFloorPct * 100).toFixed(0)}%`],
    ["Score needed", r.scoreThreshold.toFixed(2)],
    ["Stop / target", `-${(r.stopPct * 100).toFixed(0)}% / +${(r.targetPct * 100).toFixed(0)}%`],
    ["Daily loss brake", `-${(r.dailyLossPct * 100).toFixed(0)}%`],
    ["Max hold", "3 trading days"],
  ]
    .map(([a, b]) => `<tr><td style="padding:4px 0;color:${mute};font-size:13px">${esc(a)}</td><td style="padding:4px 0;color:${ink};font-size:13px;text-align:right">${esc(b)}</td></tr>`)
    .join("");

  const html = `<!doctype html><html><body style="margin:0;background:#06080b;font-family:Segoe UI,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#06080b"><tr><td align="center" style="padding:20px 10px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%">
<tr><td style="background:linear-gradient(135deg,#0d1a14,#0b1218);border:1px solid #243041;border-radius:14px;padding:24px">
  <div style="color:${good};font-size:12px;letter-spacing:.12em;text-transform:uppercase">&#9679; Daily report &middot; ${esc(day)}</div>
  <div style="color:${ink};font-size:28px;font-weight:800;margin-top:6px">Anchor<span style="color:${good}">line</span></div>
  <div style="color:${mute};font-size:12px;margin-top:2px">Paper trading on an Alpaca paper account &middot; not investment advice</div>
  <div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-top:20px">Portfolio value</div>
  <div style="color:${ink};font-size:38px;font-weight:800">${esc(equityStr)}</div>
  <div style="font-size:15px;font-weight:600;color:${colour(changePct)}">${changePct === null ? "unknown" : `${changePct >= 0 ? "&#9650;" : "&#9660;"} ${esc(changeStr)} (${changePct >= 0 ? "+" : ""}${changePct.toFixed(2)}%) since the $100,000 start`}</div>
  <div style="font-size:13px;color:${colour(sessionPct)};margin-top:2px">Last session: ${sessionPct === null ? "unknown" : `${sessionPct >= 0 ? "+" : ""}${sessionPct.toFixed(2)}%`}</div>
</td></tr>
<tr><td style="padding-top:10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${tileRows}</table></td></tr>
<tr><td style="padding:10px 6px 0"><div style="background:${card};border:1px solid #243041;border-radius:10px;padding:6px 4px">
  <div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em;padding:8px 10px">Trades</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px"><tr style="color:${mute};font-size:11px;text-align:left"><th style="padding:4px 10px">Symbol</th><th style="padding:4px 10px">Qty</th><th style="padding:4px 10px">Entry</th><th style="padding:4px 10px">Exit</th><th style="padding:4px 10px">Why</th><th style="padding:4px 10px">P&amp;L</th></tr>${tradeRows}</table>
</div></td></tr>
${whyBlock}
<tr><td style="padding:10px 6px 0"><div style="background:${card};border:1px solid #243041;border-radius:10px;padding:12px 14px">
  <div style="color:${mute};font-size:11px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px">Rules in force</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rules}</table>
  <div style="color:${mute};font-size:12px;margin-top:8px">A buy needs a news reason, a score at or above the threshold and every risk check to pass. The AI only proposes; fixed code decides.</div>
</div></td></tr>
<tr><td align="center" style="padding:18px 0 6px"><a href="${DASHBOARD_URL}" style="background:${good};color:#06130b;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:10px;display:inline-block">Open the live dashboard</a></td></tr>
<tr><td align="center" style="color:${mute};font-size:11px;padding:6px 0 0">Generated automatically. Unknown values are shown as unknown, never guessed.</td></tr>
</table></td></tr></table></body></html>`;

  // Save first so the public dashboard can show it even when email is down or not set up.
  await deps.store.saveReport(day, body);
  await deps.mail.send(deps.env.reportTo, `Anchorline daily report ${day}: ${equityStr}`, body, html);
  return true;
}

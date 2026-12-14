import { env, envOpt } from "./env";

/** The ONLY trading host this code will ever talk to. */
export const PAPER_BASE = "https://paper-api.alpaca.markets";
const DATA_BASE = "https://data.alpaca.markets";

/** Refuse to do anything if the trading base URL is not the paper endpoint. */
export function assertPaper(): void {
  const configured = envOpt("ALPACA_BASE_URL");
  if (configured && configured.replace(/\/+$/, "") !== PAPER_BASE) {
    throw new Error("SAFETY: ALPACA_BASE_URL is not the Alpaca paper endpoint. Refusing to trade.");
  }
  if (!PAPER_BASE.startsWith("https://paper-api.alpaca.markets")) {
    throw new Error("SAFETY: trading base is not paper. Refusing to trade.");
  }
}

function headers(): Record<string, string> {
  return { "APCA-API-KEY-ID": env("ALPACA_KEY"), "APCA-API-SECRET-KEY": env("ALPACA_SECRET"), accept: "application/json" };
}

async function call<T>(base: string, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(base + path, {
    method: init?.method ?? "GET",
    headers: { ...headers(), ...(init?.body ? { "content-type": "application/json" } : {}) },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  const text = await res.text();
  if (!res.ok) throw new AlpacaError(res.status, `${init?.method ?? "GET"} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export class AlpacaError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

/** Every trading call goes through here and re-asserts paper first. */
function trading<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  assertPaper();
  return call<T>(PAPER_BASE, path, init);
}
const data = <T>(path: string) => call<T>(DATA_BASE, path);

export interface Account {
  account_number: string;
  status: string;
  equity: string;
  last_equity: string;
  cash: string;
  buying_power: string;
  multiplier: string;
  shorting_enabled?: boolean;
}
export interface Clock { timestamp: string; is_open: boolean; next_open: string; next_close: string }
export interface Position { symbol: string; qty: string; market_value: string; avg_entry_price: string; current_price: string; unrealized_pl: string }
export interface Order {
  id: string; client_order_id: string; symbol: string; status: string; qty: string; filled_qty: string;
  filled_avg_price: string | null; filled_at: string | null; side: string; legs?: Order[] | null; type: string;
}
export interface Asset { symbol: string; name: string; status: string; tradable: boolean; class: string; exchange: string }

export const getAccount = () => trading<Account>("/v2/account");
export const getClock = () => trading<Clock>("/v2/clock");
export const getPositions = () => trading<Position[]>("/v2/positions");
export const getAsset = (s: string) => trading<Asset>(`/v2/assets/${encodeURIComponent(s)}`);
export const getOrder = (id: string) => trading<Order>(`/v2/orders/${id}?nested=true`);
export const getOpenOrders = (symbol: string) =>
  trading<Order[]>(`/v2/orders?status=open&symbols=${encodeURIComponent(symbol)}&limit=50`);
export const cancelOrder = (id: string) => trading<unknown>(`/v2/orders/${id}`, { method: "DELETE" });
export const closePosition = (symbol: string) => trading<Order>(`/v2/positions/${encodeURIComponent(symbol)}`, { method: "DELETE" });
export const getCalendar = (start: string, end: string) =>
  trading<{ date: string; open: string; close: string }[]>(`/v2/calendar?start=${start}&end=${end}`);

/** No margin, no shorting. Applied at startup of every run (idempotent). */
export async function enforceAccountSafety(): Promise<void> {
  await trading("/v2/account/configurations", {
    method: "PATCH",
    body: { max_margin_multiplier: "1", no_shorting: true },
  });
}

export interface BracketBuy {
  symbol: string; qty: number; clientOrderId: string; stopPrice: number; takeProfitPrice: number;
}
/** Long-only market buy with an attached stop-loss and take-profit (bracket / OCO exit legs). */
export async function submitBracketBuy(o: BracketBuy): Promise<Order> {
  assertPaper();
  if (!(o.qty >= 1) || !(o.stopPrice > 0)) throw new Error("SAFETY: invalid order (qty or stop)");
  return trading<Order>("/v2/orders", {
    method: "POST",
    body: {
      symbol: o.symbol, qty: String(o.qty), side: "buy", type: "market", time_in_force: "gtc",
      order_class: "bracket", client_order_id: o.clientOrderId,
      take_profit: { limit_price: o.takeProfitPrice.toFixed(2) },
      stop_loss: { stop_price: o.stopPrice.toFixed(2) },
    },
  });
}

// ---------- market data ----------

export async function latestPrice(symbol: string): Promise<number | null> {
  try {
    const r = await data<{ trade: { p: number } }>(`/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=iex`);
    return r.trade?.p ?? null;
  } catch {
    return null;
  }
}

export interface Bar { t: string; o: number; c: number; v: number }
async function barsFeed(symbol: string, timeframe: string, start: string, end: string | null, limit: number): Promise<{ list: Bar[]; feed: string }> {
  for (const feed of ["sip", "iex"]) {
    try {
      const qs = `symbols=${encodeURIComponent(symbol)}&timeframe=${timeframe}&start=${encodeURIComponent(start)}${end ? `&end=${encodeURIComponent(end)}` : ""}&limit=${limit}&feed=${feed}&adjustment=raw`;
      const r = await data<{ bars: Record<string, Bar[]> | null }>(`/v2/stocks/bars?${qs}`);
      const b = r.bars?.[symbol];
      if (b?.length) return { list: b, feed };
    } catch {
      /* try next feed */
    }
  }
  return { list: [], feed: "none" };
}
async function bars(symbol: string, timeframe: string, start: string, end: string | null, limit: number): Promise<Bar[]> {
  return (await barsFeed(symbol, timeframe, start, end, limit)).list;
}

/** Average daily volume over the last ~10 sessions. IEX-only volume is a small share of the tape, so scale it. */
export async function avgDailyVolume(symbol: string): Promise<number | null> {
  const start = new Date(Date.now() - 20 * 86_400_000).toISOString();
  const { list: b, feed } = await barsFeed(symbol, "1Day", start, new Date(Date.now() - 16 * 60_000).toISOString(), 10);
  if (!b.length) return null;
  const avg = b.reduce((s, x) => s + x.v, 0) / b.length;
  return feed === "iex" ? avg * 30 : avg; // IEX is roughly 2-3% of consolidated volume
}

/** Price when the news broke: first 1-minute bar at/after publication, else the last daily close before it. */
export async function priceAtNews(symbol: string, publishedAt: Date): Promise<number | null> {
  const safeEnd = new Date(Date.now() - 16 * 60_000);
  if (publishedAt < safeEnd) {
    const m = await bars(symbol, "1Min", publishedAt.toISOString(), new Date(Math.min(safeEnd.getTime(), publishedAt.getTime() + 6 * 3600_000)).toISOString(), 1);
    if (m.length) return m[0].o;
  }
  const d = await bars(symbol, "1Day", new Date(publishedAt.getTime() - 10 * 86_400_000).toISOString(), publishedAt.toISOString(), 10);
  const before = d.filter((x) => new Date(x.t) < publishedAt);
  return before.length ? before[before.length - 1].c : null;
}

export interface AlpacaNews { id: number; headline: string; summary: string; created_at: string; url: string; symbols: string[]; source: string }
export async function getNews(sinceIso: string, limit = 50): Promise<AlpacaNews[]> {
  const r = await data<{ news: AlpacaNews[] }>(
    `/v1beta1/news?limit=${limit}&sort=desc&start=${encodeURIComponent(sinceIso)}&include_content=false`,
  );
  return r.news ?? [];
}

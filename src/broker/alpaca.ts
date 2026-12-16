import Decimal from "decimal.js";
import { DATA_BASE_URL, PAPER_BASE_URL } from "../contracts/config";
import { D, dOrNull } from "../contracts/money";
import type { AccountInfo, Broker, BrokerOrder, BrokerPosition, CalendarDay, ClockInfo, OrderRequest } from "../contracts/types";
import { assertPaperUrl } from "./guards";

export class BrokerError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}

type Fetch = typeof fetch;
/* eslint-disable @typescript-eslint/no-explicit-any */

export class AlpacaBroker implements Broker {
  constructor(
    private cfg: { keyId: string; secret: string; baseUrl: string },
    private f: Fetch = fetch,
  ) {
    assertPaperUrl(cfg.baseUrl); // fail at construction
  }

  private async req<T = any>(base: "trade" | "data", path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    assertPaperUrl(this.cfg.baseUrl); // and before every call
    const root = base === "trade" ? PAPER_BASE_URL : DATA_BASE_URL;
    const res = await this.f(root + path, {
      method: init?.method ?? "GET",
      headers: {
        "APCA-API-KEY-ID": this.cfg.keyId,
        "APCA-API-SECRET-KEY": this.cfg.secret,
        accept: "application/json",
        ...(init?.body ? { "content-type": "application/json" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) throw new BrokerError(res.status, `${init?.method ?? "GET"} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async getAccount(): Promise<AccountInfo> {
    const a = await this.req("trade", "/v2/account");
    return { accountNumber: String(a.account_number), equity: D(a.equity), lastEquity: D(a.last_equity), cash: D(a.cash) };
  }
  async getClock(): Promise<ClockInfo> {
    const c = await this.req("trade", "/v2/clock");
    return { now: new Date(c.timestamp), isOpen: !!c.is_open };
  }
  async getCalendar(start: string, end: string): Promise<CalendarDay[]> {
    const rows = await this.req<any[]>("trade", `/v2/calendar?start=${start}&end=${end}`);
    return rows.map((r) => ({ date: r.date, open: r.open, close: r.close }));
  }
  async getPositions(): Promise<BrokerPosition[]> {
    const rows = await this.req<any[]>("trade", "/v2/positions");
    return rows.map((p) => ({
      symbol: p.symbol,
      qty: Number(p.qty),
      avgEntry: D(p.avg_entry_price),
      marketValue: D(p.market_value),
      currentPrice: D(p.current_price),
    }));
  }
  private mapOrder(o: any): BrokerOrder {
    return {
      id: o.id,
      clientOrderId: o.client_order_id,
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      status: o.status,
      qty: Number(o.qty ?? 0),
      filledQty: Number(o.filled_qty ?? 0),
      filledAvgPrice: dOrNull(o.filled_avg_price),
      stopPrice: dOrNull(o.stop_price),
      filledAt: o.filled_at ? new Date(o.filled_at) : null,
      submittedAt: o.submitted_at ? new Date(o.submitted_at) : null,
    };
  }
  async getOrders(status: "open" | "closed" | "all", afterIso?: string): Promise<BrokerOrder[]> {
    const q = `status=${status}&limit=500&direction=desc${afterIso ? `&after=${encodeURIComponent(afterIso)}` : ""}`;
    return (await this.req<any[]>("trade", `/v2/orders?${q}`)).map((o) => this.mapOrder(o));
  }
  async getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null> {
    try {
      return this.mapOrder(await this.req("trade", `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`));
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }
  async getOrder(id: string): Promise<BrokerOrder> {
    return this.mapOrder(await this.req("trade", `/v2/orders/${id}`));
  }
  async submitOrder(r: OrderRequest): Promise<BrokerOrder> {
    if (r.qty <= 0 || !Number.isInteger(r.qty)) throw new BrokerError(0, "qty must be a positive whole number");
    const body: Record<string, unknown> = {
      symbol: r.symbol,
      qty: String(r.qty),
      side: r.side,
      type: r.type,
      time_in_force: r.timeInForce,
      client_order_id: r.clientOrderId,
    };
    if (r.type === "stop" && r.stopPrice) body.stop_price = r.stopPrice.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
    if (r.type === "limit") {
      if (!r.limitPrice) throw new BrokerError(0, "limit order needs a limit price");
      body.limit_price = r.limitPrice.toDecimalPlaces(2, Decimal.ROUND_DOWN).toFixed(2);
    }
    return this.mapOrder(await this.req("trade", "/v2/orders", { method: "POST", body }));
  }
  async cancelOrder(id: string): Promise<void> {
    await this.req("trade", `/v2/orders/${id}`, { method: "DELETE" });
  }
  async getLatestTrade(symbol: string) {
    try {
      const t = await this.req("data", `/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=iex`);
      const price = dOrNull(t.trade?.p);
      if (!price || !t.trade?.t) return null;
      return { price, time: new Date(t.trade.t) };
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }
  async getPrevClose(symbol: string): Promise<Decimal | null> {
    try {
      const s = await this.req("data", `/v2/stocks/${encodeURIComponent(symbol)}/snapshot?feed=iex`);
      return dOrNull(s.prevDailyBar?.c);
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }
  async getPriceAt(symbol: string, at: Date): Promise<Decimal | null> {
    try {
      const end = new Date(at.getTime() + 30 * 60_000).toISOString();
      const r = await this.req("data", `/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Min&start=${encodeURIComponent(at.toISOString())}&end=${encodeURIComponent(end)}&limit=1&feed=iex`);
      return dOrNull(r.bars?.[0]?.o);
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }
  async getAsset(symbol: string) {
    try {
      const a = await this.req("trade", `/v2/assets/${encodeURIComponent(symbol)}`);
      const name = String(a.name ?? "").toLowerCase();
      const common = a.class === "us_equity" && ["NYSE", "NASDAQ"].includes(a.exchange) && !/(warrant|rights?|units?|preferred|notes?|etf|trust)/.test(name);
      return { symbol: a.symbol, tradable: !!a.tradable, active: a.status === "active", exchange: String(a.exchange), isCommonStockLike: common };
    } catch (e) {
      if (e instanceof BrokerError && e.status === 404) return null;
      throw e;
    }
  }
}

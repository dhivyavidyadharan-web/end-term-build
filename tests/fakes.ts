import Decimal from "decimal.js";
import { DEFAULT_RULES, type Rules } from "../src/contracts/config";
import { D } from "../src/contracts/money";
import type {
  AccountInfo, AiReader, AiUsage, AiVerdict, Broker, BrokerOrder, BrokerPosition, CalendarDay, ClockInfo, Deps, HaltFeed,
  InboundMail, Mailer, NewsItem, NewsRow, NewsSource, OrderRequest, PositionRow, Store, TradeRow, DecisionRecord,
} from "../src/contracts/types";

export const CAL: CalendarDay[] = ["2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-21", "2026-12-22"].map((date) => ({ date, open: "09:30", close: "16:00" }));

export class FakeBroker implements Broker {
  account: AccountInfo = { accountNumber: "PA123", equity: D(100000), lastEquity: D(100000), cash: D(100000) };
  isOpen = true;
  nowRef: () => Date;
  positions: BrokerPosition[] = [];
  orders: BrokerOrder[] = [];
  prices = new Map<string, Decimal>();
  prevClose = new Map<string, Decimal>();
  priceAtNews = new Map<string, Decimal>();
  submitted: OrderRequest[] = [];
  failKeys = false;
  failSell = false;
  private n = 0;
  constructor(now: () => Date) {
    this.nowRef = now;
  }
  private guard() {
    if (this.failKeys) throw new Error("401 forbidden");
  }
  async getAccount() { this.guard(); return this.account; }
  async getClock(): Promise<ClockInfo> { this.guard(); return { now: this.nowRef(), isOpen: this.isOpen }; }
  async getCalendar(start: string, end: string) { return CAL.filter((c) => c.date >= start && c.date <= end); }
  async getPositions() { this.guard(); return this.positions; }
  async getOrders(status: "open" | "closed" | "all") {
    this.guard();
    const open = ["new", "accepted", "held", "partially_filled"];
    return this.orders.filter((o) => (status === "all" ? true : status === "open" ? open.includes(o.status) : !open.includes(o.status)));
  }
  async getOrderByClientId(id: string) { return this.orders.find((o) => o.clientOrderId === id) ?? null; }
  async getOrder(id: string) { return this.orders.find((o) => o.id === id)!; }
  async submitOrder(r: OrderRequest): Promise<BrokerOrder> {
    this.guard();
    if (r.side === "sell" && r.type === "market" && this.failSell) throw new Error("sell rejected");
    this.submitted.push(r);
    const o: BrokerOrder = {
      id: `o${++this.n}`, clientOrderId: r.clientOrderId, symbol: r.symbol, side: r.side, type: r.type, status: "new", qty: r.qty,
      filledQty: 0, filledAvgPrice: null, stopPrice: r.stopPrice ?? null, filledAt: null, submittedAt: this.nowRef(),
    };
    if (r.type === "market") {
      const px = this.prices.get(r.symbol) ?? D(50);
      o.status = "filled"; o.filledQty = r.qty; o.filledAvgPrice = px; o.filledAt = this.nowRef();
      if (r.side === "buy") {
        this.positions.push({ symbol: r.symbol, qty: r.qty, avgEntry: px, marketValue: px.mul(r.qty), currentPrice: px });
        this.account = { ...this.account, cash: this.account.cash.minus(px.mul(r.qty)) };
      } else {
        this.positions = this.positions.filter((p) => p.symbol !== r.symbol);
      }
    }
    this.orders.push(o);
    return o;
  }
  async cancelOrder(id: string) { const o = this.orders.find((x) => x.id === id); if (o) o.status = "canceled"; }
  async getLatestTrade(s: string) { const p = this.prices.get(s); return p ? { price: p, time: this.nowRef() } : null; }
  async getPrevClose(s: string) { return this.prevClose.get(s) ?? null; }
  async getPriceAt(s: string) { return this.priceAtNews.get(s) ?? null; }
  async getAsset(s: string) { return { symbol: s, tradable: true, active: true, exchange: "NASDAQ", isCommonStockLike: true }; }
}

export class MemStore implements Store {
  lock: { owner: string; expires: number } | null = null;
  runs: { phase: string; ok: boolean; detail: string }[] = [];
  rules: Rules = { ...DEFAULT_RULES };
  news: NewsRow[] = [];
  verdicts = new Map<string, AiVerdict>(); // by content hash
  aiCalls: { day: string; at: number }[] = [];
  decisions: DecisionRecord[] = [];
  orderIntents = new Map<string, { symbol: string; side: string; qty: number; purpose: string }>();
  positionsRows = new Map<string, PositionRow>();
  trades: TradeRow[] = [];
  trust = new Map<string, number>();
  trustApplied = new Set<number>();
  emails: { messageId: string; accepted: boolean; reason: string }[] = [];
  reports = new Set<string>();
  down = false;
  private g() { if (this.down) throw new Error("database down"); }
  async acquireLock(owner: string, seconds: number) {
    this.g();
    if (this.lock && this.lock.expires > Date.now()) return false;
    this.lock = { owner, expires: Date.now() + seconds * 1000 };
    return true;
  }
  async releaseLock(owner: string) { if (this.lock?.owner === owner) this.lock = null; }
  async recordRun(phase: string, ok: boolean, detail: string) { this.runs.push({ phase, ok, detail }); }
  async getRules() { this.g(); return this.rules; }
  async setRules(r: Rules) { this.rules = r; }
  async insertNews(it: NewsItem) {
    if (this.news.some((n) => n.source === it.source && n.externalId === it.externalId)) return { id: 0, inserted: false };
    const id = this.news.length + 1;
    this.news.push({ ...it, id, status: "new", skipReason: null });
    return { id, inserted: true };
  }
  async markNews(id: number, status: string, reason: string | null) { const n = this.news.find((x) => x.id === id)!; n.status = status; n.skipReason = reason; }
  async newsByStatus(status: string, limit: number) { return this.news.filter((n) => n.status === status).slice(0, limit); }
  async getNews(id: number) { return this.news.find((n) => n.id === id) ?? null; }
  async negativeNewsSince(symbol: string, since: Date) { return this.news.some((n) => n.ticker === symbol && n.status === "negative" && n.publishedAt >= since); }
  async aiCallsToday(day: string) { return this.aiCalls.filter((c) => c.day === day).length; }
  async aiCallsLastMinute() { return this.aiCalls.filter((c) => Date.now() - c.at < 60000).length; }
  async reserveAiCall(newsId: number) { this.aiCalls.push({ day: new Date().toISOString().slice(0, 10), at: Date.now() }); (this as { lastNews?: number }).lastNews = newsId; return this.aiCalls.length; }
  async finishAiCall(_id: number, _u: AiUsage, v: AiVerdict | null) { if (v) { const n = this.news.find((x) => x.id === (this as { lastNews?: number }).lastNews); if (n) this.verdicts.set(n.contentHash, v); } }
  async cachedVerdict(h: string) { return this.verdicts.get(h) ?? null; }
  async latestVerdict(id: number) { const n = this.news.find((x) => x.id === id); return n ? (this.verdicts.get(n.contentHash) ?? null) : null; }
  async recordDecision(d: DecisionRecord) { this.decisions.push(d); }
  async hasDecision(id: number) { return this.decisions.some((d) => d.newsId === id); }
  async recordOrderIntent(o: { clientOrderId: string; symbol: string; side: string; qty: number; purpose: string }) {
    if (this.orderIntents.has(o.clientOrderId)) return false;
    this.orderIntents.set(o.clientOrderId, o);
    return true;
  }
  async updateOrder() {}
  async recordFill() {}
  async listPositions() { return [...this.positionsRows.values()]; }
  async upsertPosition(p: PositionRow) { this.positionsRows.set(p.symbol, p); }
  async removePosition(s: string) { this.positionsRows.delete(s); }
  async openTrade(t: { symbol: string; source: string | null; newsId: number | null; entryPrice: string; qty: number; openedAt: Date }) {
    const id = this.trades.length + 1;
    this.trades.push({ ...t, id, exitPrice: null, closedAt: null, exitReason: null, pnl: null, trustApplied: false });
    return id;
  }
  async closeTrade(id: number, exitPrice: string, reason: string, pnl: string, at: Date) { Object.assign(this.trades.find((t) => t.id === id)!, { exitPrice, exitReason: reason, pnl, closedAt: at }); }
  async tradesWithoutTrust() { return this.trades.filter((t) => t.closedAt && !this.trustApplied.has(t.id)); }
  async markTrustApplied(id: number) { this.trustApplied.add(id); }
  async getTrust(s: string) { return this.trust.get(s) ?? 0.5; }
  async setTrust(s: string, _b: number, after: number) { this.trust.set(s, after); }
  async saveEquity() {}
  async reportSent(d: string) { return this.reports.has(d); }
  async saveReport(d: string) { this.reports.add(d); }
  async policyEmailSeen(id: string) { return this.emails.some((e) => e.messageId === id); }
  async savePolicyEmail(e: { messageId: string; accepted: boolean; reason: string }) { this.emails.push(e); }
  async reportData() { return { trades: this.trades, skips: this.decisions.filter((d) => d.action === "skip").length, aiCalls: this.aiCalls.length, errors: 0, skipReasons: [], headlines: {}, nearMisses: [] }; }
  async isHealthy() { return !this.down; }
  async lastTickAt() { return null; }
}

export class FakeAi implements AiReader {
  calls = 0;
  verdictFor: (it: NewsItem) => AiVerdict | null = (it) => ({ isNews: true, ticker: it.ticker!, sentiment: "positive", strength: 0.9, reason: "good" });
  broken = false;
  proposal: Record<string, unknown> | null = null; // what the fake "reads" from a plain-English policy email
  async interpretPolicy() { return { proposal: this.proposal }; }
  async read(it: NewsItem) {
    this.calls++;
    const usage: AiUsage = { model: "fake", inputTokens: 1, outputTokens: 1, latencyMs: 1, costUsd: null };
    if (this.broken) return { verdict: null, usage, error: "AI HTTP 400" };
    return { verdict: this.verdictFor(it), usage };
  }
}

export class FakeMail implements Mailer {
  sent: { to: string; subject: string; text: string }[] = [];
  inbox: InboundMail[] = [];
  async send(to: string, subject: string, text: string, html?: string) { this.sent.push({ to, subject, text, html } as never); }
  async fetchInbound() { return this.inbox; }
}

export function makeNews(over: Partial<NewsItem> = {}): NewsItem {
  const id = over.externalId ?? "n1";
  return { source: "alpaca_news", externalId: id, ticker: "ABCD", headline: "ABCD wins big contract", summary: "details", url: "https://example.com/" + id, publishedAt: new Date("2026-12-15T15:00:00Z"), contentHash: "h" + id, ...over };
}

export function makeDeps(over: { now?: Date; sources?: NewsSource[]; halts?: HaltFeed; env?: Partial<Deps["env"]> } = {}) {
  let nowV = over.now ?? new Date("2026-12-15T15:10:00Z"); // 10:10 New York
  const now = () => nowV;
  const broker = new FakeBroker(now);
  const store = new MemStore();
  const ai = new FakeAi();
  const mail = new FakeMail();
  broker.prices.set("ABCD", D(50));
  broker.prevClose.set("ABCD", D(49));
  broker.priceAtNews.set("ABCD", D(49.5));
  const deps: Deps = {
    broker, store, ai, mail, now,
    sources: over.sources ?? [],
    halts: over.halts ?? { getHalted: async () => new Set<string>() },
    env: { paperUrl: "https://paper-api.alpaca.markets", expectedAccount: "PA123", killSwitch: false, dryRun: false, pilotStart: "2026-12-14", pilotEnd: "2026-12-18", reportTo: "r@x.co", policySender: "boss@x.co", ...over.env },
  };
  return { deps, broker, store, ai, mail, setNow: (d: Date) => { nowV = d; } };
}

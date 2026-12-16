import type Decimal from "decimal.js";
import type { Rules } from "./config";

export type Money = Decimal;

export interface AccountInfo {
  accountNumber: string;
  equity: Decimal;
  lastEquity: Decimal; // previous close equity
  cash: Decimal;
}
export interface ClockInfo {
  now: Date;
  isOpen: boolean;
}
export interface CalendarDay {
  date: string; // YYYY-MM-DD
  open: string; // HH:MM New York
  close: string; // HH:MM New York
}
export interface BrokerPosition {
  symbol: string;
  qty: number;
  avgEntry: Decimal;
  marketValue: Decimal;
  currentPrice: Decimal;
}
export interface BrokerOrder {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: string;
  status: string; // alpaca status string
  qty: number;
  filledQty: number;
  filledAvgPrice: Decimal | null;
  stopPrice: Decimal | null;
  filledAt: Date | null;
  submittedAt: Date | null;
}
export interface OrderRequest {
  symbol: string;
  qty: number;
  side: "buy" | "sell";
  type: "market" | "stop" | "limit";
  timeInForce: "day" | "gtc";
  clientOrderId: string;
  stopPrice?: Decimal;
  limitPrice?: Decimal;
}

export interface Broker {
  getAccount(): Promise<AccountInfo>;
  getClock(): Promise<ClockInfo>;
  getCalendar(start: string, end: string): Promise<CalendarDay[]>;
  getPositions(): Promise<BrokerPosition[]>;
  getOrders(status: "open" | "closed" | "all", afterIso?: string): Promise<BrokerOrder[]>;
  getOrderByClientId(clientOrderId: string): Promise<BrokerOrder | null>;
  getOrder(id: string): Promise<BrokerOrder>;
  submitOrder(req: OrderRequest): Promise<BrokerOrder>;
  cancelOrder(id: string): Promise<void>;
  getLatestTrade(symbol: string): Promise<{ price: Decimal; time: Date } | null>;
  getPrevClose(symbol: string): Promise<Decimal | null>;
  /** Price of the first 1-minute bar at or after `at`, or null if unknown. */
  getPriceAt(symbol: string, at: Date): Promise<Decimal | null>;
  getAsset(symbol: string): Promise<{ symbol: string; tradable: boolean; active: boolean; exchange: string; isCommonStockLike: boolean } | null>;
}

// ----- news / AI -----
export interface NewsItem {
  source: string; // sec_8k | prnewswire | alpaca_news
  externalId: string;
  ticker: string | null;
  headline: string;
  summary: string;
  url: string;
  publishedAt: Date;
  contentHash: string;
  meta?: Record<string, string>; // e.g. 8-K items
}
export interface NewsSource {
  name: string;
  fetch(since: Date): Promise<NewsItem[]>;
}
export interface HaltFeed {
  /** Set of currently halted symbols. Throws when the feed cannot be read (fail closed). */
  getHalted(): Promise<Set<string>>;
}
export interface AiVerdict {
  isNews: boolean;
  ticker: string;
  sentiment: "positive" | "negative" | "neutral";
  strength: number;
  reason: string;
}
export interface AiUsage {
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
  costUsd: number | null;
}
export interface AiReader {
  read(item: NewsItem): Promise<{ verdict: AiVerdict | null; usage: AiUsage; error?: string; rateLimited?: boolean }>;
  /** Turns a plain-English rule-change email into a PROPOSED structured change. Fixed code validates it. */
  interpretPolicy?(text: string): Promise<{ proposal: Record<string, unknown> | null; error?: string }>;
}

// ----- mail -----
export interface InboundMail {
  messageId: string;
  from: string;
  subject: string;
  text: string;
  receivedAt: Date;
  dkim: { pass: boolean; domain: string | null };
}
export interface Mailer {
  send(to: string, subject: string, text: string, html?: string): Promise<void>;
  fetchInbound(): Promise<InboundMail[]>;
}

// ----- store (database port) -----
export interface PositionRow {
  symbol: string;
  qty: number;
  avgEntry: string;
  openedAt: Date;
  sellBy: Date;
  stopOrderId: string | null;
  newsId: number | null;
  tradeId: number | null;
  source: string | null;
}
export interface DecisionRecord {
  newsId: number;
  ticker: string;
  score: number | null;
  action: "buy" | "skip";
  skipReason: string | null;
  inputs: Record<string, unknown>;
  checks: { name: string; pass: boolean; detail: string }[];
  orderClientId: string | null;
}
export interface TradeRow {
  id: number;
  symbol: string;
  source: string | null;
  newsId: number | null;
  entryPrice: string;
  qty: number;
  openedAt: Date;
  exitPrice: string | null;
  closedAt: Date | null;
  exitReason: string | null;
  pnl: string | null;
  trustApplied: boolean;
}
export interface NewsRow extends NewsItem {
  id: number;
  status: string; // new | skipped | judged | traded
  skipReason: string | null;
}
export interface Store {
  // lock
  acquireLock(owner: string, seconds: number): Promise<boolean>;
  releaseLock(owner: string): Promise<void>;
  // runs
  recordRun(phase: string, ok: boolean, detail: string, ms: number): Promise<void>;
  // rules
  getRules(): Promise<Rules>;
  setRules(rules: Rules, source: string): Promise<void>;
  // news
  insertNews(item: NewsItem): Promise<{ id: number; inserted: boolean }>;
  markNews(id: number, status: string, reason: string | null): Promise<void>;
  newsByStatus(status: string, limit: number): Promise<NewsRow[]>;
  getNews(id: number): Promise<NewsRow | null>;
  negativeNewsSince(symbol: string, since: Date): Promise<boolean>;
  // AI
  aiCallsToday(day: string): Promise<number>;
  aiCallsLastMinute(): Promise<number>;
  reserveAiCall(newsId: number, model: string): Promise<number>;
  finishAiCall(callId: number, usage: AiUsage, verdict: AiVerdict | null, error: string | null): Promise<void>;
  cachedVerdict(contentHash: string): Promise<AiVerdict | null>;
  latestVerdict(newsId: number): Promise<AiVerdict | null>;
  // decisions / orders
  recordDecision(d: DecisionRecord): Promise<void>;
  hasDecision(newsId: number): Promise<boolean>;
  recordOrderIntent(o: { clientOrderId: string; symbol: string; side: string; qty: number; newsId: number | null; purpose: string }): Promise<boolean>;
  updateOrder(clientOrderId: string, o: BrokerOrder): Promise<void>;
  recordFill(o: BrokerOrder): Promise<void>;
  // positions / trades
  listPositions(): Promise<PositionRow[]>;
  upsertPosition(p: PositionRow): Promise<void>;
  removePosition(symbol: string): Promise<void>;
  openTrade(t: Omit<TradeRow, "id" | "exitPrice" | "closedAt" | "exitReason" | "pnl" | "trustApplied">): Promise<number>;
  closeTrade(id: number, exitPrice: string, reason: string, pnl: string, at: Date): Promise<void>;
  tradesWithoutTrust(): Promise<TradeRow[]>;
  markTrustApplied(tradeId: number): Promise<void>;
  // trust
  getTrust(source: string): Promise<number>;
  setTrust(source: string, before: number, after: number, tradeId: number, win: boolean): Promise<void>;
  // equity / reports / policy
  saveEquity(equity: string, cash: string): Promise<void>;
  reportSent(day: string): Promise<boolean>;
  saveReport(day: string, body: string): Promise<void>;
  policyEmailSeen(messageId: string): Promise<boolean>;
  savePolicyEmail(e: { messageId: string; from: string; subject: string; body: string; accepted: boolean; reason: string; changes: string | null }): Promise<void>;
  // reporting
  reportData(sinceIso: string): Promise<{ trades: TradeRow[]; skips: number; aiCalls: number; errors: number; skipReasons: { reason: string; n: number }[]; headlines: Record<number, string>; nearMisses: { ticker: string; score: number; headline: string }[] }>;
  isHealthy(): Promise<boolean>;
  lastTickAt(): Promise<Date | null>;
}

export interface Deps {
  broker: Broker;
  store: Store;
  ai: AiReader;
  sources: NewsSource[];
  halts: HaltFeed;
  mail: Mailer;
  now: () => Date;
  env: {
    paperUrl: string;
    expectedAccount: string | null;
    killSwitch: boolean;
    dryRun: boolean;
    pilotStart: string;
    pilotEnd: string;
    reportTo: string;
    policySender: string;
  };
}

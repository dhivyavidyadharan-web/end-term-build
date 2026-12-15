import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { DATA_BASE_URL } from "../contracts/config";
import type { HaltFeed, NewsItem, NewsSource } from "../contracts/types";

/* eslint-disable @typescript-eslint/no-explicit-any */
const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", cdataPropName: "__cdata", processEntities: true });
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: any): string => (v && typeof v === "object" ? String(v.__cdata ?? v["#text"] ?? "") : String(v ?? ""));
const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

type F = typeof fetch;

/** Tiny rate limiter: SEC allows 10 req/s; we stay at <= 5. */
function throttle(perSec: number) {
  let last = 0;
  return async () => {
    const gap = 1000 / perSec;
    const wait = Math.max(0, last + gap - Date.now());
    if (wait) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
  };
}

// ---------- SEC EDGAR 8-K ----------
export class SecEightK implements NewsSource {
  name = "sec_8k";
  private cikMap: Map<string, string> | null = null;
  private wait = throttle(5);
  constructor(private ua: string, private f: F = fetch) {}

  private async get(url: string): Promise<string> {
    await this.wait();
    const r = await this.f(url, { headers: { "User-Agent": this.ua, accept: "*/*" }, cache: "no-store" });
    if (!r.ok) throw new Error(`SEC ${r.status}`);
    return r.text();
  }
  private async ciks() {
    if (this.cikMap) return this.cikMap;
    const j = JSON.parse(await this.get("https://www.sec.gov/files/company_tickers.json"));
    this.cikMap = new Map(Object.values<any>(j).map((e) => [String(e.cik_str), String(e.ticker)]));
    return this.cikMap;
  }
  async fetch(since: Date): Promise<NewsItem[]> {
    const feed = xml.parse(await this.get("https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&company=&dateb=&owner=include&start=0&count=100&output=atom"));
    const ciks = await this.ciks();
    const out: NewsItem[] = [];
    for (const e of arr<any>(feed?.feed?.entry)) {
      const published = new Date(text(e.updated));
      if (!(published > since)) continue;
      const title = text(e.title); // "8-K - NAME (0001234567) (Filer)"
      const cik = /\((\d{10})\)/.exec(title)?.[1]?.replace(/^0+/, "");
      const items = [...text(e.summary).matchAll(/Item\s+(\d\.\d{2})/g)].map((m) => m[1]);
      const id = text(e.id).replace(/^.*accession-number=/, "");
      const url = e.link?.["@_href"] ?? "";
      const body = strip(text(e.summary));
      out.push({
        source: this.name,
        externalId: id,
        ticker: cik ? (ciks.get(cik) ?? null) : null,
        headline: strip(title.replace(/\(\d{10}\).*$/, "")) + " files 8-K: " + items.join(", "),
        summary: body.slice(0, 1500),
        url,
        publishedAt: published,
        contentHash: hash(id + body),
        meta: { items: items.join(",") },
      });
    }
    return out;
  }
}

// ---------- PR Newswire ----------
export class PrNewswire implements NewsSource {
  name = "prnewswire";
  constructor(private f: F = fetch) {}
  async fetch(since: Date): Promise<NewsItem[]> {
    const r = await this.f("https://www.prnewswire.com/rss/news-releases-list.rss", { headers: { "User-Agent": "Mozilla/5.0 AnchorlinePilot" }, cache: "no-store" });
    if (!r.ok) throw new Error(`PRN ${r.status}`);
    const feed = xml.parse(await r.text());
    const out: NewsItem[] = [];
    for (const it of arr<any>(feed?.rss?.channel?.item)) {
      const published = new Date(text(it.pubDate));
      if (!(published > since)) continue;
      const desc = strip(text(it.description));
      const m = /\((?:NYSE|Nasdaq|NASDAQ|NYSE American)\s*:\s*([A-Z.]{1,6})\)/.exec(text(it.title) + " " + desc);
      const url = text(it.link);
      out.push({
        source: this.name,
        externalId: text(it.guid) || url,
        ticker: m ? m[1] : null,
        headline: strip(text(it.title)),
        summary: desc.slice(0, 1500),
        url,
        publishedAt: published,
        contentHash: hash(url + text(it.title)),
      });
    }
    return out;
  }
}

// ---------- Alpaca news ----------
export class AlpacaNews implements NewsSource {
  name = "alpaca_news";
  constructor(private keyId: string, private secret: string, private f: F = fetch) {}
  async fetch(since: Date): Promise<NewsItem[]> {
    const r = await this.f(`${DATA_BASE_URL}/v1beta1/news?start=${encodeURIComponent(since.toISOString())}&limit=50&sort=desc&include_content=false`, {
      headers: { "APCA-API-KEY-ID": this.keyId, "APCA-API-SECRET-KEY": this.secret },
      cache: "no-store",
    });
    if (!r.ok) throw new Error(`Alpaca news ${r.status}`);
    const j: any = await r.json();
    const out: NewsItem[] = [];
    for (const n of arr<any>(j.news)) {
      const syms: string[] = n.symbols ?? [];
      out.push({
        source: this.name,
        externalId: String(n.id),
        ticker: syms.length === 1 ? syms[0] : null, // multi-symbol stories are ambiguous: no ticker
        headline: String(n.headline ?? ""),
        summary: String(n.summary ?? "").slice(0, 1500),
        url: String(n.url ?? ""),
        publishedAt: new Date(n.created_at),
        contentHash: hash(String(n.id) + n.headline),
      });
    }
    return out;
  }
}

// ---------- Nasdaq trade halts (safety input only) ----------
export class NasdaqHalts implements HaltFeed {
  private cache: { at: number; set: Set<string> } | null = null;
  constructor(private f: F = fetch) {}
  async getHalted(): Promise<Set<string>> {
    if (this.cache && Date.now() - this.cache.at < 60_000) return this.cache.set; // feed ttl is 1 minute
    const r = await this.f("https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts", { headers: { "User-Agent": "Mozilla/5.0 AnchorlinePilot" }, cache: "no-store" });
    if (!r.ok) throw new Error(`halt feed ${r.status}`);
    const feed = xml.parse(await r.text());
    const set = new Set<string>();
    for (const it of arr<any>(feed?.rss?.channel?.item)) {
      const resumed = text(it["ndaq:ResumptionTradeTime"]).trim();
      if (!resumed) set.add(text(it["ndaq:IssueSymbol"]).trim()); // no resumption time yet = still halted
    }
    this.cache = { at: Date.now(), set };
    return set;
  }
}

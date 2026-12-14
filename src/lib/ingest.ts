import { XMLParser } from "fast-xml-parser";
import { q } from "./db";
import { envOpt } from "./env";
import { getNews } from "./alpaca";
import { headlineSimilarity, isHttpUrl, normalizeUrl, tokens } from "./rules";

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", textNodeName: "#text" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arr = <T>(x: T | T[] | undefined): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

async function insertEvent(e: {
  url: string; source: string; headline: string; summary: string | null; publishedAt: Date; tickers: string[];
}): Promise<boolean> {
  if (!isHttpUrl(e.url) || !e.headline) return false;
  const key = normalizeUrl(e.url);
  const rows = await q(
    `INSERT INTO news_events (url, url_key, source, headline, summary, published_at, tickers)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (url_key) DO NOTHING RETURNING id`,
    [e.url, key, e.source, e.headline.slice(0, 500), e.summary?.slice(0, 1500) ?? null, e.publishedAt.toISOString(), e.tickers],
  );
  return rows.length > 0;
}

/** Recent headlines for one source, used to drop near-duplicate wire copies from the same source. */
async function recentHeadlines(source: string): Promise<string[]> {
  const r = await q<{ headline: string }>(
    `SELECT headline FROM news_events WHERE source = $1 AND published_at > now() - interval '24 hours' ORDER BY published_at DESC LIMIT 1500`,
    [source],
  );
  return r.map((x) => x.headline);
}

// ---------- Alpaca News (Benzinga) ----------
export async function ingestAlpacaNews(): Promise<{ seen: number; added: number }> {
  const since = new Date(Date.now() - 6 * 3600_000).toISOString();
  const items = await getNews(since, 50);
  const known = await recentHeadlines("benzinga");
  let added = 0;
  for (const n of items) {
    const tickers = (n.symbols ?? []).filter((s) => /^[A-Z]{1,5}$/.test(s));
    if (tickers.length < 1 || tickers.length > 3) continue;
    if (known.some((h) => headlineSimilarity(h, n.headline) >= 0.8)) continue;
    if (await insertEvent({ url: n.url, source: "benzinga", headline: n.headline, summary: n.summary, publishedAt: new Date(n.created_at), tickers })) {
      added++;
      known.push(n.headline);
    }
  }
  return { seen: items.length, added };
}

// ---------- SEC EDGAR 8-K ----------
const MATERIAL_ITEMS = ["1.01", "1.02", "2.01", "2.02", "2.05", "5.02", "8.01"];
let cikMap: Map<number, string> | null = null;

function secHeaders(): Record<string, string> {
  return { "User-Agent": envOpt("SEC_USER_AGENT") ?? "AnchorlinePilot class-project contact@example.com", accept: "application/json, text/html, application/atom+xml" };
}

async function loadCikMap(): Promise<Map<number, string>> {
  if (cikMap) return cikMap;
  const res = await fetch("https://www.sec.gov/files/company_tickers.json", { headers: secHeaders() });
  if (!res.ok) throw new Error(`SEC tickers ${res.status}`);
  const j = (await res.json()) as Record<string, { cik_str: number; ticker: string }>;
  cikMap = new Map(Object.values(j).map((r) => [r.cik_str, r.ticker.toUpperCase()]));
  return cikMap;
}

async function filingItems(indexUrl: string): Promise<{ codes: string[]; text: string }> {
  const res = await fetch(indexUrl, { headers: secHeaders() });
  if (!res.ok) return { codes: [], text: "" };
  const html = await res.text();
  const m = html.match(/Items<\/div>\s*<div class="info">([\s\S]*?)<\/div>/i);
  const text = (m?.[1] ?? "").replace(/<br\s*\/?>/gi, "; ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  const codes = [...text.matchAll(/(\d\.\d{2})/g)].map((x) => x[1]);
  return { codes, text };
}

export async function ingestEdgar(maxFetch = 15): Promise<{ seen: number; added: number }> {
  const feed = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&company=&dateb=&owner=include&start=0&count=40&output=atom";
  const res = await fetch(feed, { headers: secHeaders() });
  if (!res.ok) throw new Error(`EDGAR feed ${res.status}`);
  const doc = xml.parse(await res.text());
  const entries = arr<any>(doc?.feed?.entry);
  const map = await loadCikMap();
  let added = 0;
  let fetched = 0;
  for (const e of entries) {
    const title: string = e.title ?? "";
    const link: string = e.link?.["@_href"] ?? "";
    const cikM = title.match(/\((\d{10})\)/);
    if (!cikM || !link || !isHttpUrl(link)) continue;
    const ticker = map.get(Number(cikM[1]));
    if (!ticker) continue;
    const exists = await q(`SELECT 1 FROM news_events WHERE url_key = $1`, [normalizeUrl(link)]);
    if (exists.length || fetched >= maxFetch) continue;
    fetched++;
    await sleep(250); // stays under SEC's 10 req/s, and our own 5 req/s ceiling
    const { codes, text } = await filingItems(link);
    if (!codes.some((c) => MATERIAL_ITEMS.includes(c))) continue;
    const company = title.replace(/^8-K\S*\s*-\s*/, "").replace(/\s*\(\d{10}\).*$/, "");
    const ok = await insertEvent({
      url: link, source: "sec-edgar", headline: `${company} files 8-K: ${text}`, summary: `Form 8-K items: ${text}`,
      publishedAt: new Date(e.updated ?? Date.now()), tickers: [ticker],
    });
    if (ok) added++;
  }
  return { seen: entries.length, added };
}

// ---------- Google News RSS (secondary confirmation only) ----------
const UA = { "user-agent": "Mozilla/5.0 (compatible; AnchorlinePilot/1.0)" };

export async function resolveGoogleUrl(link: string): Promise<string | null> {
  const id = link.match(/\/articles\/([^?/]+)/)?.[1];
  if (!id) return null;
  try {
    const decoded = Buffer.from(id.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1");
    const u = decoded.match(/https?:\/\/[\x21-\x7e]+/);
    if (u && !u[0].includes("news.google.com")) return u[0];
  } catch {
    /* fall through */
  }
  try {
    const page = await fetch(`https://news.google.com/rss/articles/${id}`, { headers: UA, signal: AbortSignal.timeout(4000) });
    const html = await page.text();
    const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
    const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
    if (!sg || !ts) return null;
    const inner = JSON.stringify([
      "garturlreq",
      [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
      id, Number(ts), sg,
    ]);
    const body = "f.req=" + encodeURIComponent(JSON.stringify([[["Fbv4je", inner, null, "generic"]]]));
    const r = await fetch("https://news.google.com/_/DotsSplashUi/data/batchexecute", {
      method: "POST", headers: { ...UA, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" }, body, signal: AbortSignal.timeout(4000),
    });
    const parsed = JSON.parse((await r.text()).split("\n\n")[1]);
    const url = JSON.parse(parsed[0][2])[1];
    return isHttpUrl(url) ? url : null;
  } catch {
    return null;
  }
}

/** Fetch Google News items about this story and store them as secondary-source events. */
export async function fetchCorroboration(ticker: string, headline: string): Promise<number> {
  const words = [...tokens(headline)].slice(0, 6).join(" ");
  const query = encodeURIComponent(`${ticker} ${words} when:2d`);
  const res = await fetch(`https://news.google.com/rss/search?q=${query}&hl=en-US&gl=US&ceid=US:en`, { headers: UA, signal: AbortSignal.timeout(6000) });
  if (!res.ok) return 0;
  const items = arr<any>(xml.parse(await res.text())?.rss?.channel?.item).slice(0, 8);
  let added = 0;
  let resolved = 0;
  for (const it of items) {
    const title: string = typeof it.title === "string" ? it.title : it.title?.["#text"] ?? "";
    const gl: string = it.link ?? "";
    if (!title || !gl) continue;
    let url = gl;
    if (resolved < 4) {
      resolved++;
      url = (await resolveGoogleUrl(gl)) ?? gl;
    }
    const clean = title.replace(/\s+-\s+[^-]+$/, "");
    if (await insertEvent({ url, source: "google-news", headline: clean, summary: null, publishedAt: new Date(it.pubDate ?? Date.now()), tickers: [ticker] })) added++;
  }
  return added;
}

/** Number of distinct other-source articles in the last 48h about the same story. */
export async function countCorroboration(ticker: string, headline: string, primarySource: string, excludeEventId: number): Promise<number> {
  const rows = await q<{ headline: string; source: string; url: string }>(
    `SELECT headline, source, url FROM news_events WHERE $1 = ANY(tickers) AND id <> $2 AND source <> $3
     AND published_at > now() - interval '48 hours' LIMIT 200`,
    [ticker, excludeEventId, primarySource],
  );
  const own = tokens(headline);
  const hosts = new Set<string>();
  for (const r of rows) {
    const shared = [...tokens(r.headline)].filter((w) => own.has(w) && w !== ticker.toLowerCase()).length;
    if (headlineSimilarity(headline, r.headline) >= 0.25 || shared >= 3) {
      try {
        hosts.add(new URL(r.url).hostname.replace(/^www\./, ""));
      } catch {
        hosts.add(r.url);
      }
    }
  }
  return hosts.size;
}

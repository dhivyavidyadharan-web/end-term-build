import { AI } from "../contracts/config";
import type { AiReader, Store } from "../contracts/types";

/**
 * Phase 5. NOTE: this module may not import the broker or execution layers (architecture test).
 * It only turns 'ready' news into stored AI opinions. Caps are counted in the DB BEFORE each call.
 */
export async function analyseNews(
  d: { ai: AiReader; store: Store; now: () => Date; model: string; maxPerTick?: number },
  trustOf: (source: string) => Promise<number>,
  deadline: number,
): Promise<{ called: number; cached: number; skipped: number; stoppedBy: string | null }> {
  const out = { called: 0, cached: 0, skipped: 0, stoppedBy: null as string | null };
  const items = await d.store.newsByStatus("ready", 40);
  const ranked: typeof items = [];
  const trust = new Map<string, number>();
  for (const it of items) if (!trust.has(it.source)) trust.set(it.source, await trustOf(it.source));
  ranked.push(...items.sort((a, b) => (trust.get(b.source)! - trust.get(a.source)!) || b.publishedAt.getTime() - a.publishedAt.getTime()));

  const day = d.now().toISOString().slice(0, 10);
  for (const it of ranked.slice(0, d.maxPerTick ?? 6)) {
    if (Date.now() > deadline) {
      out.stoppedBy = "time budget";
      break;
    }
    const cached = await d.store.cachedVerdict(it.contentHash);
    if (cached) {
      out.cached++;
      await finish(d.store, it.id, cached, it.ticker);
      continue;
    }
    // caps counted in the database before each call
    if ((await d.store.aiCallsToday(day)) >= AI.dailyCap) {
      out.stoppedBy = "daily cap";
      break;
    }
    if ((await d.store.aiCallsLastMinute()) >= AI.perMinuteCap) {
      out.stoppedBy = "per-minute cap";
      break;
    }
    const callId = await d.store.reserveAiCall(it.id, d.model);
    const r = await d.ai.read(it);
    out.called++;
    await d.store.finishAiCall(callId, r.usage, r.verdict, r.error ?? null);
    if (r.rateLimited) {
      out.stoppedBy = "429 from AI provider";
      break;
    }
    if (!r.verdict) {
      out.skipped++;
      await d.store.markNews(it.id, "skipped", `AI unusable: ${r.error ?? "invalid output"}`.slice(0, 160));
      continue; // invalid output means skip, never retry into a trade
    }
    await finish(d.store, it.id, r.verdict, it.ticker);
  }
  return out;
}

async function finish(store: Store, id: number, v: { isNews: boolean; ticker: string; sentiment: string }, sourceTicker: string | null) {
  if (!v.isNews) return void (await store.markNews(id, "skipped", "AI: not news"));
  if (v.ticker.toUpperCase() !== (sourceTicker ?? "").toUpperCase()) return void (await store.markNews(id, "skipped", "AI ticker differs from source ticker"));
  if (v.sentiment === "negative") return void (await store.markNews(id, "negative", "AI: negative"));
  if (v.sentiment === "neutral") return void (await store.markNews(id, "neutral", "AI: neutral"));
  await store.markNews(id, "judged", null);
}

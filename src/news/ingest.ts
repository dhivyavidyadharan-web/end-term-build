import type { Deps } from "../contracts/types";
import { prefilter } from "./prefilter";

const BATCH = 8;

/**
 * Phase 4: read every source (a failing source never blocks the others), dedupe, store, then prefilter
 * in parallel batches under the tick's time budget. Unfiltered rows stay 'new' and are picked up next tick.
 */
export async function ingestNews(deps: Deps, deadline = Date.now() + 25_000): Promise<{ fetched: number; inserted: number; ready: number; pending: number; errors: string[] }> {
  const since = new Date(deps.now().getTime() - 26 * 3600_000);
  const out = { fetched: 0, inserted: 0, ready: 0, pending: 0, errors: [] as string[] };
  for (const src of deps.sources) {
    try {
      const items = await src.fetch(since);
      out.fetched += items.length;
      for (const it of items) {
        if (Date.now() > deadline) break;
        if ((await deps.store.insertNews(it)).inserted) out.inserted++;
      }
    } catch (e) {
      out.errors.push(`${src.name}: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  // newest first, so fresh news is judged before the backlog
  const todo = await deps.store.newsByStatus("new", 200);
  for (let i = 0; i < todo.length && Date.now() < deadline; i += BATCH) {
    const results = await Promise.all(todo.slice(i, i + BATCH).map((n) => prefilter(deps, n.id, n).catch(() => false)));
    out.ready += results.filter(Boolean).length;
  }
  out.pending = (await deps.store.newsByStatus("new", 500)).length;
  return out;
}

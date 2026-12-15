import type { Deps } from "../contracts/types";
import { prefilter } from "./prefilter";

/** Phase 4: read every source (a failing source never blocks the others), dedupe, prefilter. */
export async function ingestNews(deps: Deps): Promise<{ fetched: number; inserted: number; ready: number; errors: string[] }> {
  const since = new Date(deps.now().getTime() - 26 * 3600_000);
  const out = { fetched: 0, inserted: 0, ready: 0, errors: [] as string[] };
  for (const src of deps.sources) {
    try {
      const items = await src.fetch(since);
      out.fetched += items.length;
      for (const it of items) {
        const r = await deps.store.insertNews(it);
        if (!r.inserted) continue;
        out.inserted++;
        if (await prefilter(deps, r.id, it)) out.ready++;
      }
    } catch (e) {
      out.errors.push(`${src.name}: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  return out;
}

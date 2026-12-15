import { NEWS, MARKET_DATA } from "../contracts/config";
import type { Deps, NewsItem } from "../contracts/types";

const NOISE = /(investor alert|class action|law (firm|offices)|shareholder(s)? (alert|rights)|investigation on behalf|securities fraud|you are invited|invitation|to host|to present at|conference call|webcast|award|named (a )?(top|best)|recognized as|announces? (date|timing) of)/i;

/** Returns a rejection reason, or null if the item survives the cheap rules. */
export function cheapReject(item: NewsItem, now: Date): string | null {
  if (!item.ticker) return "no ticker";
  if (NOISE.test(item.headline)) return "noise: solicitation/event/award";
  if (item.source === "sec_8k") {
    const items = (item.meta?.items ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!items.some((i) => (NEWS.eightKItems as string[]).includes(i))) return `8-K items not in allow list (${items.join(",") || "none"})`;
  }
  return null;
}

/** Full prefilter: cheap rules, then broker asset and price checks. Records the reason for every rejection. */
export async function prefilter(deps: Deps, id: number, item: NewsItem): Promise<boolean> {
  const now = deps.now();
  const cheap = cheapReject(item, now);
  if (cheap) return reject(deps, id, cheap);
  try {
    const asset = await deps.broker.getAsset(item.ticker!);
    if (!asset || !asset.active || !asset.tradable) return reject(deps, id, "not an active tradable asset");
    if (!asset.isCommonStockLike) return reject(deps, id, "not a NYSE/Nasdaq common stock");
    const t = await deps.broker.getLatestTrade(item.ticker!);
    if (t && t.price.lt(MARKET_DATA.minPrice)) return reject(deps, id, "price under $5");
  } catch (e) {
    return reject(deps, id, `asset check failed: ${(e as Error).message.slice(0, 80)}`);
  }
  await deps.store.markNews(id, "ready", null);
  return true;
}

async function reject(deps: Deps, id: number, reason: string): Promise<false> {
  await deps.store.markNews(id, "skipped", reason);
  return false;
}

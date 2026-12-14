import { z } from "zod";
import { q } from "./db";
import { DEFAULT_CONFIG, type Config } from "./rules";

const list = z.array(z.string().regex(/^[A-Za-z .&-]{1,40}$/)).max(200);
export const ConfigPatchSchema = z
  .object({
    trading_paused: z.boolean(),
    position_cap_pct: z.number().min(0.5).max(10),
    position_min_pct: z.number().min(0.5).max(10),
    position_max_pct: z.number().min(0.5).max(10),
    max_hold_days: z.number().int().min(1).max(3),
    confidence_threshold: z.number().min(0.5).max(0.95),
    max_entries_per_day: z.number().int().min(0).max(10),
    excluded_tickers: z.array(z.string().regex(/^[A-Z]{1,5}$/)).max(200),
    allowed_tickers: z.array(z.string().regex(/^[A-Z]{1,5}$/)).max(200).nullable(),
    allowed_sectors: list.nullable(),
    excluded_sectors: list,
    stop_loss_pct: z.number().min(0.5).max(15),
    take_profit_pct: z.number().min(1).max(40),
    daily_loss_brake_pct: z.number().min(0.5).max(10),
    max_move_since_news_pct: z.number().min(0.5).max(10),
    min_trust: z.number().min(0.2).max(1.5),
    require_corroboration: z.boolean(),
  })
  .partial()
  .strict();
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;

export async function getConfig(): Promise<Config> {
  const rows = await q<{ key: string; value: unknown }>(`SELECT key, value FROM config`);
  const merged: Record<string, unknown> = { ...DEFAULT_CONFIG };
  for (const r of rows) if (r.key in DEFAULT_CONFIG) merged[r.key] = r.value;
  return merged as unknown as Config;
}

export async function applyConfigPatch(patch: ConfigPatch, by: string): Promise<void> {
  for (const [key, value] of Object.entries(patch)) {
    await q(
      `INSERT INTO config (key, value, updated_by) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [key, JSON.stringify(value), by],
    );
  }
}

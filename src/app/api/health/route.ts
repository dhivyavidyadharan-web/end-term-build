import { q, ensureSchema } from "@/lib/db";
import { PAPER_BASE } from "@/lib/alpaca";


const REQUIRED = ["ALPACA_KEY", "ALPACA_SECRET", "DATABASE_URL", "ANTHROPIC_API_KEY", "CRON_SECRET", "SEC_USER_AGENT"];

export async function GET() {
  const env = Object.fromEntries(REQUIRED.map((k) => [k, Boolean(process.env[k])]));
  const base = (process.env.ALPACA_BASE_URL ?? PAPER_BASE).replace(/\/+$/, "");
  const paperOnly = base === PAPER_BASE;
  let db: unknown = "not configured";
  if (process.env.DATABASE_URL) {
    try {
      await ensureSchema();
      const runs = await q<{ kind: string; last: string; ok: boolean | null }>(
        `SELECT DISTINCT ON (kind) kind, started_at AS last, ok FROM runs ORDER BY kind, started_at DESC`,
      );
      db = { connected: true, last_runs: Object.fromEntries(runs.map((r) => [r.kind, { at: r.last, ok: r.ok }])) };
    } catch {
      db = { connected: false };
    }
  }
  const healthy = paperOnly && typeof db === "object" && (db as any).connected === true;
  return Response.json(
    { ok: healthy, mode: "paper", paper_endpoint_only: paperOnly, env_present: env, db, disclaimer: "Paper trading - not investment advice" },
    { status: healthy ? 200 : 503 },
  );
}

import { neon } from "@neondatabase/serverless";
import { env } from "./env";

let _sql: ReturnType<typeof neon> | null = null;
function client() {
  if (!_sql) _sql = neon(env("DATABASE_URL"));
  return _sql;
}

/** Parameterised query returning rows. */
export async function q<T = Record<string, any>>(text: string, params: unknown[] = []): Promise<T[]> {
  return (await client().query(text, params)) as T[];
}

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS config (
    key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), updated_by text NOT NULL DEFAULT 'default')`,
  `CREATE TABLE IF NOT EXISTS config_audit (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), sender text, original_email text,
    change jsonb, applied boolean NOT NULL DEFAULT false, note text)`,
  `CREATE TABLE IF NOT EXISTS news_events (
    id bigserial PRIMARY KEY, url text NOT NULL, url_key text NOT NULL UNIQUE, source text NOT NULL,
    headline text NOT NULL, summary text, published_at timestamptz NOT NULL, tickers text[] NOT NULL DEFAULT '{}',
    fetched_at timestamptz NOT NULL DEFAULT now(), analysed boolean NOT NULL DEFAULT false)`,
  `CREATE INDEX IF NOT EXISTS news_events_pub ON news_events (published_at DESC)`,
  `CREATE TABLE IF NOT EXISTS analyses (
    id bigserial PRIMARY KEY, event_id bigint NOT NULL REFERENCES news_events(id), ticker text NOT NULL,
    event_type text NOT NULL, direction text NOT NULL, materiality real NOT NULL, confidence real NOT NULL,
    reason text NOT NULL, priced_in boolean NOT NULL, sector text, model text,
    state text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS analyses_state ON analyses (state, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS decisions (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), analysis_id bigint REFERENCES analyses(id),
    ticker text NOT NULL, outcome text NOT NULL, code text, reason text NOT NULL, news_url text, source text,
    confidence real)`,
  `CREATE TABLE IF NOT EXISTS trades (
    id bigserial PRIMARY KEY, client_order_id text NOT NULL UNIQUE, analysis_id bigint REFERENCES analyses(id),
    is_test boolean NOT NULL DEFAULT false, ticker text NOT NULL, side text NOT NULL DEFAULT 'buy', qty integer NOT NULL,
    status text NOT NULL, alpaca_order_id text, entry_price numeric, filled_qty numeric,
    reason text NOT NULL, news_url text, source text, confidence real, expected_hold_days integer,
    stop_price numeric, take_profit_price numeric, spy_entry_price numeric,
    created_at timestamptz NOT NULL DEFAULT now(), opened_at timestamptz, exit_by timestamptz,
    exit_order_id text, exit_reason text, closed_at timestamptz, exit_price numeric,
    return_pct real, spy_return_pct real, excess_return_pct real, error text)`,
  `CREATE INDEX IF NOT EXISTS trades_status ON trades (status)`,
  `CREATE TABLE IF NOT EXISTS source_trust (
    source text PRIMARY KEY, score real NOT NULL DEFAULT 1, n integer NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS llm_calls (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), purpose text NOT NULL, model text NOT NULL,
    input_tokens integer NOT NULL, output_tokens integer NOT NULL, cost_usd numeric NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS runs (
    id bigserial PRIMARY KEY, kind text NOT NULL, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
    ok boolean, summary jsonb, error text)`,
  `CREATE INDEX IF NOT EXISTS runs_kind ON runs (kind, started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS locks (name text PRIMARY KEY, locked_until timestamptz NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS emails_log (
    id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), direction text NOT NULL, address text,
    subject text, body text, verified boolean, note text)`,
];

let ready: Promise<void> | null = null;
/** Idempotent; runs once per server instance. */
export function ensureSchema(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      for (const stmt of SCHEMA) await client().query(stmt, []);
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

/** DB lock so overlapping runs cannot double-trade. Returns true if acquired. */
export async function acquireLock(name: string, seconds: number): Promise<boolean> {
  const rows = await q(
    `INSERT INTO locks (name, locked_until) VALUES ($1, now() + ($2 || ' seconds')::interval)
     ON CONFLICT (name) DO UPDATE SET locked_until = EXCLUDED.locked_until WHERE locks.locked_until < now()
     RETURNING name`,
    [name, String(seconds)],
  );
  return rows.length > 0;
}

export async function releaseLock(name: string): Promise<void> {
  await q(`UPDATE locks SET locked_until = now() - interval '1 second' WHERE name = $1`, [name]);
}

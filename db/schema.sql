-- Anchorline schema. Timestamps are timestamptz (UTC). Money is numeric. Unknowns are NULL.
CREATE TABLE IF NOT EXISTS news_items (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  external_id text NOT NULL,
  ticker text,
  headline text NOT NULL,
  summary text NOT NULL DEFAULT '',
  url text NOT NULL,
  published_at timestamptz NOT NULL,
  content_hash text NOT NULL,
  headline_key text NOT NULL,
  meta jsonb,
  status text NOT NULL DEFAULT 'new',
  skip_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS news_status_idx ON news_items (status, published_at DESC);
CREATE INDEX IF NOT EXISTS news_dedupe_idx ON news_items (ticker, headline_key, published_at);

CREATE TABLE IF NOT EXISTS ai_calls (
  id bigserial PRIMARY KEY,
  news_id bigint REFERENCES news_items(id),
  model text NOT NULL,
  day date NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  input_tokens integer,
  output_tokens integer,
  latency_ms integer,
  cost_usd numeric,
  verdict jsonb,
  error text
);
CREATE INDEX IF NOT EXISTS ai_calls_day_idx ON ai_calls (day);

CREATE TABLE IF NOT EXISTS decisions (
  id bigserial PRIMARY KEY,
  news_id bigint NOT NULL UNIQUE REFERENCES news_items(id),
  ticker text NOT NULL,
  score numeric,
  action text NOT NULL,
  skip_reason text,
  inputs jsonb,
  checks jsonb,
  order_client_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id bigserial PRIMARY KEY,
  client_order_id text NOT NULL UNIQUE,
  broker_order_id text,
  symbol text NOT NULL,
  side text NOT NULL,
  qty integer NOT NULL,
  purpose text NOT NULL,
  news_id bigint REFERENCES news_items(id),
  status text NOT NULL DEFAULT 'intent',
  filled_qty integer,
  filled_avg_price numeric,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS fills (
  id bigserial PRIMARY KEY,
  broker_order_id text NOT NULL UNIQUE,
  client_order_id text NOT NULL,
  symbol text NOT NULL,
  side text NOT NULL,
  qty integer NOT NULL,
  price numeric NOT NULL,
  filled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trades (
  id bigserial PRIMARY KEY,
  symbol text NOT NULL,
  source text,
  news_id bigint REFERENCES news_items(id),
  entry_price numeric NOT NULL,
  qty integer NOT NULL,
  opened_at timestamptz NOT NULL,
  exit_price numeric,
  closed_at timestamptz,
  exit_reason text,
  pnl numeric,
  trust_applied boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS positions (
  symbol text PRIMARY KEY,
  qty integer NOT NULL,
  avg_entry numeric NOT NULL,
  opened_at timestamptz NOT NULL,
  sell_by timestamptz NOT NULL,
  stop_order_id text,
  news_id bigint,
  trade_id bigint,
  source text
);

CREATE TABLE IF NOT EXISTS source_trust (
  source text PRIMARY KEY,
  trust numeric NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS trust_history (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  trade_id bigint NOT NULL UNIQUE,
  before numeric NOT NULL,
  after numeric NOT NULL,
  win boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS equity_snapshots (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  equity numeric NOT NULL,
  cash numeric NOT NULL
);

CREATE TABLE IF NOT EXISTS policy_emails (
  id bigserial PRIMARY KEY,
  message_id text NOT NULL UNIQUE,
  from_addr text NOT NULL,
  subject text,
  body text,
  accepted boolean NOT NULL,
  reason text NOT NULL,
  changes text,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rules (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  body jsonb NOT NULL,
  source text NOT NULL DEFAULT 'default',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS job_lock (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  owner text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  id bigserial PRIMARY KEY,
  phase text NOT NULL,
  ok boolean NOT NULL,
  detail text,
  ms integer,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS job_runs_at_idx ON job_runs (at DESC);

CREATE TABLE IF NOT EXISTS reports (
  day date PRIMARY KEY,
  body text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now()
);

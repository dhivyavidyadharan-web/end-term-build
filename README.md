# Anchorline Pilot

An autonomous, news-driven **paper-trading** system (Alpaca paper account only). Test window: 14-18 Dec 2026.

**The one rule: AI proposes, fixed code decides.** Gemini only reads news and returns a structured opinion.
Scoring, sizing, risk checks, orders and exits are deterministic code.

Paper trading only. Not investment advice.

## How it works

A scheduler calls `POST /api/tick` (bearer `TICK_SECRET`) every minute. Each tick runs, in order:

1. Startup checks (paper URL, expected account, kill switch)
2. Reconcile positions, stops and exits (always runs, no AI)
3. Policy emails (one authorised sender, DKIM must pass)
4. News ingest and prefilter (SEC 8-K, PR Newswire, Alpaca News, Nasdaq halts)
5. AI reading (Gemini, capped per day)
6. Decide and order (score >= 0.65, 5-10% sizing, all risk checks stored)
7. Learning (source trust +/-0.05 per closed trade)
8. Equity snapshot and daily report

A DB lock prevents overlapping ticks. Each phase fails independently; failures in news, AI, email or
reporting never stop stops and exits.

## Safety rules

See [CLAUDE.md](CLAUDE.md) for the 12 invariants (buy window, 10% stock cap, 10% cash floor, -3% stop,
+6% target, 3-day limit, flat by pilot end, 2% daily-loss brake, halt check, email-only rule changes,
paper-only URL, decimal money, no guessed values, exits never blocked).

## Run locally

```powershell
npm install
copy .env.example .env.local   # fill in values
npm run db:migrate
npm test
npm run dev
```

`DRY_RUN` defaults to true: everything is decided and logged, no orders are sent. Set `DRY_RUN=false`
only after reviewing logged decisions.

## Deploy

Vercel (project from this repo) + Neon Postgres. Scheduler: cron-job.org every minute, with the GitHub
Actions workflow `tick-backup.yml` every 5 minutes as backup. Both send `Authorization: Bearer <TICK_SECRET>`.

## Dashboard

One public page with seven sections (Overview, Trades, Holdings, News & AI, Rules, Costs, Family) plus
`/trades/[id]` for the full reasoning of each trade. Unknown values show as "unknown".

## Tests

`npm test` runs unit and whole-tick tests with fake clients, including the nine failure drills.

-- GSL Marketing Mirror — Intelligence layer schema (Supabase / Postgres)
-- Run this once in Supabase → SQL Editor. It is safe to re-run (IF NOT EXISTS everywhere).
--
-- Powers: snapshot history (anomaly baselines & trend memory), the CMO Morning Brief /
-- daily insights, generated alerts, and the advisory recommendation ledger.
-- All access is server-side via the SERVICE ROLE key, so Row Level Security is left OFF
-- (these tables are never queried directly from the browser).

-- ── 1. Snapshot history ──────────────────────────────────────────────────────
-- One row per nightly capture of the compact dashboard snapshot (the same JSON the
-- assistant is grounded in). Lets the engine compare "today vs. baseline".
create table if not exists snapshots (
  id          bigint generated always as identity primary key,
  captured_at timestamptz not null default now(),
  date_range  text        not null default 'last_30d',
  -- Flattened headline metrics for fast trend/anomaly queries without parsing JSON:
  spend       numeric,
  impressions bigint,
  clicks      bigint,
  leads       bigint,
  cpl         numeric,
  ctr         numeric,
  -- Full compact snapshot for the LLM and for per-campaign drill-down:
  payload     jsonb       not null
);
create index if not exists snapshots_captured_at_idx on snapshots (captured_at desc);

-- ── 2. Insights / digests ────────────────────────────────────────────────────
-- One row per generated brief (daily "Morning Brief", weekly market watch, on-demand critique).
create table if not exists insights (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  kind         text        not null,          -- 'morning_brief' | 'weekly_market' | 'critique' | 'ad_hoc'
  title        text,
  summary      text,                          -- the human-readable brief (markdown)
  body         jsonb,                         -- structured sections: wins[], problems[], actions[], sources[]
  snapshot_id  bigint references snapshots(id) on delete set null,
  model        text,
  provider     text
);
create index if not exists insights_created_at_idx on insights (created_at desc);
create index if not exists insights_kind_idx        on insights (kind, created_at desc);

-- ── 3. Alerts ────────────────────────────────────────────────────────────────
-- Discrete anomaly/threshold flags the dashboard can badge and the cron job can push to Slack.
create table if not exists alerts (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  severity    text        not null default 'medium', -- 'high' | 'medium' | 'low'
  metric      text,                          -- e.g. 'cpl', 'spend', 'ctr', 'frequency'
  entity      text,                          -- campaign / vertical name the alert is about
  message     text        not null,
  detail      jsonb,                         -- { current, baseline, deltaPct, ... }
  status      text        not null default 'open', -- 'open' | 'ack' | 'resolved'
  insight_id  bigint references insights(id) on delete set null
);
create index if not exists alerts_status_idx on alerts (status, created_at desc);

-- ── 4. Recommendation ledger (advisory) ──────────────────────────────────────
-- Every suggestion the AI makes, tracked so we can later measure whether acted-on ideas worked.
-- Advisory-only: a human sets accepted/rejected; no automatic write-back to Meta.
create table if not exists recommendations (
  id           bigint generated always as identity primary key,
  created_at   timestamptz not null default now(),
  mode         text,                         -- 'critic' | 'strategist' | 'market'
  entity       text,                         -- campaign / vertical the rec targets
  action       text        not null,         -- what the AI suggests doing
  rationale    text,                         -- why, grounded in the data
  expected     text,                         -- expected impact (e.g. "~40 more leads / ₹300 lower CPL")
  status       text        not null default 'proposed', -- 'proposed' | 'accepted' | 'rejected' | 'done'
  outcome      text,                         -- filled in later: did it work?
  insight_id   bigint references insights(id) on delete set null
);
create index if not exists recommendations_status_idx on recommendations (status, created_at desc);

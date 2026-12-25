-- phase: expand
-- Hosted coding jobs (plan 271): a job on OpenVibe's own Run workers (trust first-party), never on a machine of the
-- person's. Each row is one job: the intent it was asked with (so a retry is the same job), the budget it was given,
-- the evidence Run gave that it really ran on a hosted worker, a stop that was asked for, and the versioned receipt of
-- what was billed (OpenVibe.AI's counters for the run tokens, Run's metered seconds) against that budget. The run
-- tokens themselves are never stored: only their jtis and expiries.
-- Expand-only: a new table nothing older reads. Repeating this file is a no-op.
CREATE TABLE IF NOT EXISTS codes_hosted_jobs (
    id                text COLLATE "C" PRIMARY KEY,                 -- hjb_<ULID>
    subject           text COLLATE "C" NOT NULL,                    -- the person the job is for
    project_id        text COLLATE "C" NOT NULL,                    -- the project Run bills
    intent_key        text COLLATE "C" NOT NULL,                    -- the caller's idempotency key
    intent_hash       text COLLATE "C" NOT NULL,                    -- sha256 of what was asked: the same key is the same job
    job_id            text COLLATE "C",                             -- Run's job_<ULID>, once Run's answer names it
    agent             text COLLATE "C",
    tokens            jsonb NOT NULL DEFAULT '[]'::jsonb,           -- [{ jti, expires_at }]: every run token that could be the job's
    budget_usd        double precision NOT NULL,
    budget_minutes    integer NOT NULL,
    state             text COLLATE "C" NOT NULL DEFAULT 'starting', -- starting | refused | failed | submit_unknown | Run's job state
    hosted            boolean NOT NULL DEFAULT false,               -- Run's answer proves a hosted worker ran it
    evidence          jsonb NOT NULL DEFAULT '{}'::jsonb,           -- node, trust, started_at, or why not
    stop_requested_at timestamptz,                                  -- the owner asked to stop it (kept until Run confirms)
    spent_usd         double precision,                             -- OpenVibe.AI's counters, the highest read
    spent_tokens      bigint,
    run_seconds       double precision,                             -- Run's metered seconds, the highest read
    verdict           text COLLATE "C",                             -- unread | pending | within | over (null while running)
    final             boolean NOT NULL DEFAULT false,               -- the receipt no longer changes
    receipt_version   integer NOT NULL DEFAULT 0,                   -- bumped by every settlement that changed the receipt
    read_at           timestamptz,                                  -- the last time the counters were read
    created_at        timestamptz NOT NULL DEFAULT now(),
    settled_at        timestamptz                                   -- when the receipt became final
);
CREATE UNIQUE INDEX IF NOT EXISTS codes_hosted_jobs_intent ON codes_hosted_jobs (subject, intent_key);
CREATE INDEX IF NOT EXISTS codes_hosted_jobs_subject ON codes_hosted_jobs (subject, created_at DESC);

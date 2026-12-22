-- phase: expand
-- Hosted coding jobs (plan 271): a job on OpenVibe's own Run workers (trust first-party), never on a machine of the
-- person's. Each row is one job with the budget it was given, the evidence Run gave that it really ran on a hosted
-- worker, and the reconciliation of what was billed (OpenVibe.AI's counter for the run token, Run's metered seconds)
-- against that budget. The run token itself is never stored: only its jti.
-- Expand-only: a new table nothing older reads. Repeating this file is a no-op.
CREATE TABLE IF NOT EXISTS codes_hosted_jobs (
    id             text COLLATE "C" PRIMARY KEY,                 -- hjb_<ULID>
    subject        text COLLATE "C" NOT NULL,                    -- the person the job is for
    project_id     text COLLATE "C" NOT NULL,                    -- the project Run bills
    job_id         text COLLATE "C",                             -- Run's job_<ULID>
    agent          text COLLATE "C",
    jti            text COLLATE "C",                             -- the run token's id (its budget row at AI)
    budget_usd     double precision NOT NULL,
    budget_minutes integer NOT NULL,
    state          text COLLATE "C" NOT NULL DEFAULT 'queued',   -- Run's job state
    hosted         boolean NOT NULL DEFAULT false,               -- Run's answer proves a hosted worker ran it
    evidence       jsonb NOT NULL DEFAULT '{}'::jsonb,           -- node, trust, started_at, or why not
    spent_usd      double precision,                             -- OpenVibe.AI's counter, when read
    spent_tokens   bigint,
    run_seconds    double precision,                             -- Run's metered seconds
    verdict        text COLLATE "C",                             -- within | over | unread (null while running)
    created_at     timestamptz NOT NULL DEFAULT now(),
    settled_at     timestamptz
);
CREATE INDEX IF NOT EXISTS codes_hosted_jobs_subject ON codes_hosted_jobs (subject, created_at DESC);

-- phase: expand
-- Free coding minutes on OpenVibe's shared nodes (plan new 269, server/domain/free-minutes.js). Every Run job that may
-- run on a shared node holds a bounded number of minutes before it is submitted: the job's wall clock is capped to the
-- hold, and the hold is charged to the UTC day it was granted on. When the job ends the hold is settled with what the
-- job really ran (the rest is released); a job that never started releases all of it. Expand-only: two new tables.

-- One row per person, locked while a hold is granted, so two starts never both take the last minute.
CREATE TABLE IF NOT EXISTS codes_free_minute_people (
    subject text COLLATE "C" PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS codes_free_minute_holds (
    id text COLLATE "C" PRIMARY KEY,
    subject text COLLATE "C" NOT NULL,
    day date NOT NULL,                                     -- the UTC day the hold was granted on, and is charged to
    task_id text COLLATE "C",
    job_key text COLLATE "C" NOT NULL,                     -- the Run idempotency key: the task, the attempt or the turn
    job_id text COLLATE "C",
    node text COLLATE "C",                                 -- the shared node it is pinned to; NULL when Run places it
    held_ms bigint NOT NULL CHECK (held_ms > 0),
    used_ms bigint CHECK (used_ms IS NULL OR used_ms >= 0),
    state text COLLATE "C" NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'settled')),
    created_at timestamptz NOT NULL,
    started_at timestamptz,
    settled_at timestamptz
);
CREATE INDEX IF NOT EXISTS codes_free_minute_holds_day ON codes_free_minute_holds (subject, day);
CREATE UNIQUE INDEX IF NOT EXISTS codes_free_minute_holds_open ON codes_free_minute_holds (job_key) WHERE state = 'held';
CREATE INDEX IF NOT EXISTS codes_free_minute_holds_job ON codes_free_minute_holds (job_id) WHERE job_id IS NOT NULL;

-- phase: expand
-- Benchmark tasks waiting for a slot (plan 276, bench-b3-codes-runs.task.md:14: "limit each person to three benchmark
-- tasks running at once, including tasks from different cells of the same model and harness comparison"). Codes starts
-- at most three of a person's benchmark tasks at a time; the other cells of an admitted matrix wait here, oldest first,
-- and the next one starts when one of theirs ends (server/domain/bench-queue.js). Expand-only: one new table.
--
-- A cell is never deleted to start it. A worker claims it (claim, claimed_at) under the person's lock, starts its task
-- with the idempotency key bench:<id>, then writes task_id and empties args/actor_ref. A claim not finished within ten
-- minutes was interrupted and is taken over; the key finds the task it may already have started, so each cell runs
-- once. A started cell's row is kept a day (request_key answers a retried request), then the sweep deletes it.
CREATE TABLE IF NOT EXISTS codes_bench_waiting (
    id          text COLLATE "C" PRIMARY KEY,               -- bwt_…
    subject     text COLLATE "C" NOT NULL,                  -- usr_… whose benchmark it is
    session     text NOT NULL,                              -- the Bench run session the cell belongs to
    project_id  text COLLATE "C" NOT NULL,                  -- the person's bench project
    via         text,                                       -- the service that started the matrix
    request_key text COLLATE "C",                           -- the caller's Idempotency-Key for the whole matrix
    args        jsonb NOT NULL,                             -- the parsed job arguments of the cell ('{}' once started)
    actor_ref   jsonb NOT NULL,                             -- { bench: … } as the started task carries it ('{}' once started)
    n           integer NOT NULL,                           -- the cell's place in its matrix
    claim       text,                                       -- the worker's token while it hands the cell to a task
    claimed_at  bigint,
    task_id     text COLLATE "C",                           -- the task the cell started (NULL while it waits)
    created_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS codes_bench_waiting_subject ON codes_bench_waiting (subject, created_at, n);
CREATE INDEX IF NOT EXISTS codes_bench_waiting_session ON codes_bench_waiting (subject, session);
CREATE INDEX IF NOT EXISTS codes_bench_waiting_request ON codes_bench_waiting (subject, request_key) WHERE request_key IS NOT NULL;

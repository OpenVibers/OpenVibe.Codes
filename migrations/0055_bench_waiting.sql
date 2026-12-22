-- phase: expand
-- Benchmark tasks waiting for a slot (plan 276, bench-b3-codes-runs.task.md:14: "limit each person to three benchmark
-- tasks running at once, including tasks from different cells of the same model and harness comparison"). Codes starts
-- at most three of a person's benchmark tasks at a time; the other cells of an admitted matrix wait here, oldest first,
-- and the next one starts when one of theirs ends (server/domain/bench-queue.js). Expand-only: one new table.
CREATE TABLE IF NOT EXISTS codes_bench_waiting (
    id          text COLLATE "C" PRIMARY KEY,               -- bwt_…
    subject     text COLLATE "C" NOT NULL,                  -- usr_… whose benchmark it is
    session     text NOT NULL,                              -- the Bench run session the cell belongs to
    project_id  text COLLATE "C" NOT NULL,                  -- the person's bench project
    via         text,                                       -- the service that started the matrix
    args        jsonb NOT NULL,                             -- the parsed job arguments of the cell
    actor_ref   jsonb NOT NULL,                             -- { bench: … } as the started task will carry it
    n           integer NOT NULL,                           -- the cell's place in its matrix
    created_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS codes_bench_waiting_subject ON codes_bench_waiting (subject, created_at, n);

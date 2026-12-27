-- phase: expand
-- Codes plan 49: per machine and agent, the last finished job the person's task ran there. Ready can then say a job
-- actually ran on the machine, not only that sign-in and limits look fine. Only ids, state and time are stored.
CREATE TABLE IF NOT EXISTS codes_machine_last_jobs (
    subject     text COLLATE "C" NOT NULL,              -- usr_… who asked
    machine     text COLLATE "C" NOT NULL,              -- device id the attempt ran on (dev_… or sandbox)
    agent       text COLLATE "C" NOT NULL,              -- harness id (codex, minimax-code, …)
    task_id     text COLLATE "C" NOT NULL,              -- last finished task
    job_id      text COLLATE "C",                       -- its Run job, when known
    state       text COLLATE "C" NOT NULL,              -- done, failed, stopped, budget-stopped, interrupted
    finished_at timestamptz NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, machine, agent)
);
CREATE INDEX IF NOT EXISTS codes_machine_last_jobs_subject ON codes_machine_last_jobs (subject);

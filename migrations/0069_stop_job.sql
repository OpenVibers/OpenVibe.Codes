-- phase: expand
-- A Stop accepted by Run follows this job until its terminal event or read.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS stop_job_id text COLLATE "C";
-- An owner can close a conductor as soon as its turn ends, including while Run
-- is answering Stop. Concurrent requests each release only their own claim.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS conductor_stop_requests integer NOT NULL DEFAULT 0;

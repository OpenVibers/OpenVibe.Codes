-- phase: expand
-- A running job may acknowledge cancellation before its node actually cancels it.
-- Only a cancellation confirmed for this exact job may settle the task's approvals.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS actor_cancel_job_id text COLLATE "C";

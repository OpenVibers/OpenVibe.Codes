-- phase: expand
-- AI at work (plan-ai-activity-1217): a logical task is counted once. This column says that the work of
-- this task has already been counted, so a duplicate delivery of the same ending, a continue that starts a new
-- attempt and the recovery fallback cannot count the same task a second time. Expand-only: one nullable column.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS activity_counted_at timestamptz;

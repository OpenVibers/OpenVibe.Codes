-- phase: expand
-- Explicit pin and archive for a conversation (plan 273: "explicit archive and pin controls"). The person pins a
-- conversation to the top of the rail or archives it out of the rail; nothing is deleted, an archived one still opens
-- by its address and is listed at /tasks?archived=1, and carrying it on brings it back. Expand-only: two null columns.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS pinned_at timestamptz;
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS archived_at timestamptz;

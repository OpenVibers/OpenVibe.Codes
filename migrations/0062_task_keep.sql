-- phase: expand
-- Pin and archive a task (plan 273: "explicit archive and pin controls"), through PATCH /api/v1/tasks/:id so other
-- programs use them, not only the pages. The same two null columns as the conversation panel's own (IF NOT EXISTS:
-- whichever change lands first adds them, the other is a no-op). Nothing is deleted; archived only leaves the list.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS pinned_at timestamptz;
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS archived_at timestamptz;

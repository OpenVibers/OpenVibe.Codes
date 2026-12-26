-- phase: expand
-- The permission a coding task was started with (read, edit or full), kept on the task (plan 59). Before this, every
-- follow-up attempt (a continue after the person's worker restarted, a switch, a wrap-up, the owner's own continue) was
-- started with edit: a read-only review could edit files after a restart, and a task allowed to run anything lost it.
-- Expand-only: one nullable column. A task written before it has none, and its follow-ups keep the old edit.
ALTER TABLE run_tasks ADD COLUMN IF NOT EXISTS permission text COLLATE "C";

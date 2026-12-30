-- phase: expand
-- The Workbench's guess at the files a note's marks come from (server/domain/workbench-files.js): worked out when a note is
-- saved or its marks change, kept here beside the note. found_key: what the guess was made from; found: the guess, NULL
-- while it is being made. Expand-only: two new empty columns.
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS found_key text COLLATE "C";
ALTER TABLE workbench_notes ADD COLUMN IF NOT EXISTS found     jsonb;

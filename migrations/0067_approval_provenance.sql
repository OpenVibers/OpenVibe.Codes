-- phase: expand
-- Approval provenance (AL1, item 52): a decided approval row said allow/deny, when and the person's message, but
-- not who decided or from where (the task page, the inbox, the API, or the conductor stopping). decided_by is
-- the deciding person's subject ('conductor' for a stop), decided_via names the surface. Both stay NULL on rows
-- decided before this migration, and on a decision whose surface is unknown. Expand-only: two nullable columns.
ALTER TABLE codes_approvals ADD COLUMN IF NOT EXISTS decided_by text COLLATE "C";
ALTER TABLE codes_approvals ADD COLUMN IF NOT EXISTS decided_via text COLLATE "C";

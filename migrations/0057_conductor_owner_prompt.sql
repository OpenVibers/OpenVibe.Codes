-- phase: expand
-- Start of the owner-authored text inside a stored brief (JS string offset).
-- NULL means no owner words or unknown provenance for an older message.
ALTER TABLE codes_conductor_messages ADD COLUMN IF NOT EXISTS owner_prompt_start integer;

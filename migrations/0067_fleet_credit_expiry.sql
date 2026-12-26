-- phase: expand
-- Plan card 59 (W3-USAGE-04): promotional API credit that expires, kept apart from the plan windows. A window resets
-- (what was used comes back); a credit grant expires (what is left is gone). Each agent's machine reports its credits
-- as their own list, `credit_expiry`, and Codes keeps it here beside the windows: [{name, balance, currency,
-- expires_at}], labels, numbers and a time only, never a key or an account name. Expand-only: one column with a default.
ALTER TABLE codes_machine_fleet ADD COLUMN IF NOT EXISTS credit_expiry jsonb NOT NULL DEFAULT '[]'::jsonb;

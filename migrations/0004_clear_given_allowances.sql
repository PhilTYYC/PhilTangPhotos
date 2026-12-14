-- Allowances whose downloads have already been given come off the list (Unlimited ones stay).
DELETE FROM allowances WHERE unlimited = 0 AND applied_at IS NOT NULL;

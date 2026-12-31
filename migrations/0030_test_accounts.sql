-- Premium switched off for a test account (an email in the "Test Account" organization), whatever gives it Premium.
ALTER TABLE visitors ADD COLUMN premium_off INTEGER NOT NULL DEFAULT 0;

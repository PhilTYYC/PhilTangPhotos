-- Premium features (slide shows, photo editor) for one visitor, ticked in the admin's Visitors table.
-- Visitors with Unlimited downloads have them too, without this.
ALTER TABLE visitors ADD COLUMN premium INTEGER NOT NULL DEFAULT 0;

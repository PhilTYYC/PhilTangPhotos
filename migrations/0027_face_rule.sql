-- Which rule chose the faces of a pack (FACE_RULE in public/prepare.js): 1 skipped many that look up or down, 2 keeps more of them.
ALTER TABLE face_packs ADD COLUMN rule INTEGER NOT NULL DEFAULT 1;

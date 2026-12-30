-- "Prepare photo search" (src/faceprep.js) also finds what the people in the photos wear. Kept apart from the faces, so that
-- each can be made and searched without the other. The colours are in R2 (uniforms/<pack id>). Can be made again: not backed up.
CREATE TABLE uniform_packs (
  id      TEXT PRIMARY KEY,
  dir     TEXT NOT NULL,       -- as in face_packs
  photos  INTEGER NOT NULL,
  faces   INTEGER NOT NULL,    -- the number of people (named as in face_packs, so the same code serves both)
  bytes   INTEGER NOT NULL,
  created TEXT NOT NULL,
  rule    INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX uniform_packs_dir ON uniform_packs(dir);
CREATE TABLE uniform_photos (
  dir  TEXT NOT NULL,
  name TEXT NOT NULL,
  rev  TEXT NOT NULL,
  pack TEXT NOT NULL,
  PRIMARY KEY (dir, name)
) WITHOUT ROWID;
CREATE INDEX uniform_photos_pack ON uniform_photos(pack);
-- Photos without uniforms found yet; `missing` is the ones without faces. NULL: not looked at since, so all of them.
ALTER TABLE face_checks ADD COLUMN bare INTEGER;

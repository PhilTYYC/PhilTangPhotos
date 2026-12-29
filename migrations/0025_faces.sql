-- Faces found ahead of time ("Prepare faces", src/faceprep.js), so searches by face are quick on phones. The pictures of the
-- faces are in R2 (faces/<pack id>); nothing that identifies a person is kept here. Can be made again, so not backed up.
CREATE TABLE face_packs (
  id      TEXT PRIMARY KEY,
  dir     TEXT NOT NULL,       -- the Dropbox folder the photos are in, in lower case
  photos  INTEGER NOT NULL,
  faces   INTEGER NOT NULL,
  bytes   INTEGER NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX face_packs_dir ON face_packs(dir);
CREATE TABLE face_photos (
  dir  TEXT NOT NULL,
  name TEXT NOT NULL,          -- in lower case
  rev  TEXT NOT NULL,          -- the version of the photo that was looked at
  pack TEXT NOT NULL,
  PRIMARY KEY (dir, name)
) WITHOUT ROWID;
CREATE INDEX face_photos_pack ON face_photos(pack);
-- What the last look at each album found, for the list on the page.
CREATE TABLE face_checks (
  link_id TEXT PRIMARY KEY,
  folder  TEXT NOT NULL,
  photos  INTEGER NOT NULL,
  missing INTEGER NOT NULL,
  checked TEXT NOT NULL
);

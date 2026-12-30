-- "Prepare faces" on several computers at once (src/faceprep.js): which album each is working on. One that stops answering
-- loses its albums after a few minutes (expires).
CREATE TABLE face_claims (
  folder  TEXT PRIMARY KEY,    -- the album's Dropbox folder, in lower case
  link_id TEXT NOT NULL,
  owner   TEXT NOT NULL,       -- one run of the page
  label   TEXT NOT NULL,       -- the computer's name, to show
  done    INTEGER NOT NULL DEFAULT 0,
  total   INTEGER NOT NULL DEFAULT 0,
  expires TEXT NOT NULL
);
CREATE INDEX face_claims_owner ON face_claims(owner);

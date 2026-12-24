-- Premium: a collection offered to someone else. If they accept, they get a copy of their own.
-- state: pending | accepted | declined | cancelled (taken back, or the collection was deleted first).
-- seen: the sender has been shown the answer. from_email is 'admin' for the site owner, as in collections.
CREATE TABLE collection_shares (
  id            TEXT PRIMARY KEY,
  collection_id TEXT NOT NULL,
  name          TEXT NOT NULL,
  from_email    TEXT NOT NULL,
  to_email      TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'pending',
  created       TEXT NOT NULL,
  answered      TEXT,
  seen          INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX collection_shares_once ON collection_shares(collection_id, to_email) WHERE state = 'pending';
CREATE INDEX collection_shares_to ON collection_shares(to_email, state);
CREATE INDEX collection_shares_from ON collection_shares(from_email, created);

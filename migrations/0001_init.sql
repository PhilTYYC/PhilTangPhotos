-- Phil Tang Photos: everything that used to live in data/*.json(l).

-- Albums. `data` is the album as JSON (same shape as an entry of links.json).
CREATE TABLE links (
  id   TEXT PRIMARY KEY,
  data TEXT NOT NULL
);

-- Small documents; 'settings' is what data/settings.json held.
CREATE TABLE docs (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE visitors (
  email          TEXT PRIMARY KEY,
  first_seen     TEXT,
  last_seen      TEXT,
  last_verified  TEXT,
  verified_count INTEGER NOT NULL DEFAULT 0,
  blocked        INTEGER NOT NULL DEFAULT 0,
  blocked_at     TEXT
);

-- What visitors did (was data/activity.jsonl).
CREATE TABLE activity (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  t       TEXT NOT NULL,
  email   TEXT NOT NULL,
  type    TEXT NOT NULL,
  link_id TEXT NOT NULL DEFAULT '',
  album   TEXT NOT NULL DEFAULT '',
  path    TEXT NOT NULL DEFAULT '',
  ip      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX activity_email ON activity(email, type);

-- Download credits ledger (was data/credits.jsonl). A balance is the sum of delta.
CREATE TABLE credits (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  t        TEXT NOT NULL,
  email    TEXT NOT NULL,
  kind     TEXT NOT NULL,            -- purchase | download | free_download | grant | refund
  delta    INTEGER NOT NULL DEFAULT 0,
  link_id  TEXT,
  album    TEXT,
  path     TEXT,
  file_key TEXT,                     -- linkId|lower(path), for "already downloaded this file"
  ref      TEXT,                     -- Stripe Checkout Session id for purchases
  amount   INTEGER,
  currency TEXT,
  note     TEXT,
  why      TEXT
);
CREATE INDEX credits_email ON credits(email, file_key);
CREATE UNIQUE INDEX credits_purchase_once ON credits(ref) WHERE kind = 'purchase';

-- Verification codes waiting to be entered.
CREATE TABLE codes (
  email    TEXT PRIMARY KEY,
  hash     TEXT NOT NULL,
  exp      INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at  INTEGER NOT NULL
);

-- Rate limiting: one row per attempt (code emails per IP, album password tries).
CREATE TABLE hits (
  bucket TEXT NOT NULL,
  t      INTEGER NOT NULL
);
CREATE INDEX hits_bucket ON hits(bucket, t);

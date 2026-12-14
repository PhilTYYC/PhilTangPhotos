-- Download allowances set by the admin, before or after a visitor first signs in.
--   unlimited = 1 : never pays, from the moment the row exists.
--   otherwise     : `downloads` are given once, when they first sign in (or straight away if they already have).
--                   This replaces the free welcome downloads every new visitor gets.
CREATE TABLE allowances (
  email      TEXT PRIMARY KEY,
  downloads  INTEGER NOT NULL DEFAULT 0,
  unlimited  INTEGER NOT NULL DEFAULT 0,
  note       TEXT,
  created    TEXT NOT NULL,
  applied_at TEXT                 -- when `downloads` were given; NULL = waiting for them to sign in
);

-- The old "Unlimited" ticks (kept in settings) move here.
INSERT OR IGNORE INTO allowances (email, unlimited, created)
  SELECT lower(j.value), 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM docs, json_each(docs.value, '$.payments.unlimited') AS j
  WHERE docs.name = 'settings' AND json_valid(docs.value);

-- Each visitor gets the welcome downloads at most once.
CREATE UNIQUE INDEX credits_welcome_once ON credits(email) WHERE why = 'welcome';

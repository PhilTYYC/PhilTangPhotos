-- Power users and extra admins, added by email from the admin page. Each sets their own password after confirming
-- their email (pw_hash is empty until then). session_v changes when the password changes or the admin resets it,
-- which signs out their other sessions.
CREATE TABLE users (
  email     TEXT PRIMARY KEY,
  role      TEXT NOT NULL CHECK (role IN ('power', 'admin')),
  pw_hash   TEXT,
  pw_set_at TEXT,
  session_v INTEGER NOT NULL DEFAULT 1,
  added_at  TEXT NOT NULL,
  last_sign_in TEXT
);

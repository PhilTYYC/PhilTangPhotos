-- Visitors asking for an email when new albums are published (src/alerts.js).
-- filters: JSON { eventType: [], eventSubType: [], league: [], team: [] }; an empty list means any.
CREATE TABLE album_alerts (
  id      TEXT PRIMARY KEY,
  email   TEXT NOT NULL,
  filters TEXT NOT NULL,
  created TEXT NOT NULL
);
CREATE INDEX album_alerts_email ON album_alerts(email);

-- Albums just added, waiting a few minutes before anyone is told. added: ms.
CREATE TABLE alert_albums (
  link_id TEXT PRIMARY KEY,
  added   INTEGER NOT NULL
);

-- Who is told about which album. next_at and sent_at: ms; sent_at is empty until the email has gone out.
CREATE TABLE alert_mail (
  email   TEXT NOT NULL,
  link_id TEXT NOT NULL,
  tries   INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (email, link_id)
);
CREATE INDEX alert_mail_sent ON alert_mail(sent_at, next_at);

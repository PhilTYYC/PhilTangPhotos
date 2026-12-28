-- How emails went out each day (src/mail.js): via 'cloudflare', 'backup' (Cloudflare refused, the mail server took it), 'server' or 'failed'.
-- reason: the last thing that went wrong that day. No addresses.
CREATE TABLE mail_stats (
  day    TEXT NOT NULL,
  via    TEXT NOT NULL,
  n      INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (day, via)
);

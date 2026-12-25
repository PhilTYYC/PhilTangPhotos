-- News: visitors who want it, and what the admin sent (src/alerts.js). Who still has to get it is in alert_mail,
-- with 'news:' and the news id as link_id.
CREATE TABLE news_subs (
  email   TEXT PRIMARY KEY,
  created TEXT NOT NULL
);
CREATE TABLE news (
  id      TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  created TEXT NOT NULL,
  people  INTEGER NOT NULL
);

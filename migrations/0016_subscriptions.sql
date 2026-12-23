-- Subscription Unlimited: unlimited downloads, premium features and no watermarks until access_until.
-- One row per Stripe subscription (ref = its id), and at most one per visitor set by hand (ref = 'manual:' || email).
CREATE TABLE subscriptions (
  ref          TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  source       TEXT NOT NULL,              -- stripe | manual
  customer     TEXT,                       -- Stripe customer id
  status       TEXT NOT NULL,              -- Stripe's status, or 'manual'
  renews       INTEGER NOT NULL DEFAULT 0, -- 1 = will be charged again at `ends`
  ends         TEXT NOT NULL,              -- the date shown: a time (Stripe), or a day (by hand; that day included)
  access_until TEXT NOT NULL,              -- when access really stops (a little later for renewals, so a late charge doesn't cut anyone off)
  amount       INTEGER,
  currency     TEXT,
  created      TEXT NOT NULL,
  updated      TEXT NOT NULL
);
CREATE INDEX subscriptions_email ON subscriptions(email, access_until);

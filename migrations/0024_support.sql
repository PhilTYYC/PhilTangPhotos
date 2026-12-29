-- Organizations shown on the site (src/support.js): ones visitors can support on the Marketplace page, and sponsors on
-- their own page. donations: what was given.
CREATE TABLE support_orgs (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'support',  -- or 'sponsor'
  name        TEXT NOT NULL,
  url         TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  logo        TEXT NOT NULL DEFAULT '',  -- /api/about/images/…
  sort        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE donations (
  ref      TEXT PRIMARY KEY,             -- Stripe Checkout Session id, so each is only counted once
  t        TEXT NOT NULL,
  email    TEXT NOT NULL,
  org      TEXT NOT NULL,                -- support_orgs.id; kept when the organization is removed
  org_name TEXT NOT NULL,
  amount   INTEGER NOT NULL,             -- cents
  currency TEXT NOT NULL,
  refunded INTEGER NOT NULL DEFAULT 0    -- cents, as last seen by the payment check
);
CREATE INDEX donations_email ON donations(email, t);

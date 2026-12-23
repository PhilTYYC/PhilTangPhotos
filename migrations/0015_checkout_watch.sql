-- Lets the 2-minute payment check (src/stripe.js) find people who are paying without reading the whole activity table.
CREATE INDEX activity_checkout ON activity(t) WHERE type = 'checkout_started';

// Subscription Unlimited: while it is valid, a visitor has what Unlimited gives (downloads, premium features, no watermarks).
//
//  * Bought on the site: a yearly or monthly Stripe subscription that renews until cancelled. Stripe is the authority; the
//    `subscriptions` table is a copy, refreshed when the visitor returns from paying, by the webhook, and by the checks in
//    stripe.js (so it stays right even if the webhook doesn't work).
//  * Set by hand in the Visitors table: an end date, no payment.
//  * Cancelling and changing the card happen on Stripe's own customer page.
import crypto from 'node:crypto';
import { stripeCall, saveDoc } from './stripe.js';

const DAY = 86400;
const RENEW_GRACE = 2 * DAY; // a renewal is charged about an hour after the period ends
const FAILED_GRACE = 7 * DAY; // a failed renewal: time to fix the card
const iso = (seconds) => new Date(seconds * 1000).toISOString();

/** The visitor's subscription that lasts longest, if it is valid now; otherwise null. */
export const currentSubscription = (db, email) => db.prepare(
  'SELECT * FROM subscriptions WHERE email = ?1 AND access_until > ?2 ORDER BY renews DESC, access_until DESC LIMIT 1')
  .bind(email, new Date().toISOString()).first();
/** What the pages show. */
export const publicSubscription = (s) => s && { source: s.source, status: s.status, renews: Boolean(s.renews), ends: s.ends };

/** Copy one Stripe subscription into the table. Returns { email, started } (started: it wasn't known before and is valid). */
export async function syncSubscription(db, sub) {
  const email = String(sub?.metadata?.email || '').toLowerCase();
  if (sub?.metadata?.plan !== 'unlimited' || !email || sub.status === 'incomplete') return null; // incomplete: not paid yet
  const item = sub.items?.data?.[0]; // newer Stripe versions keep the period on the item
  const from = sub.current_period_start ?? item?.current_period_start, to = sub.current_period_end ?? item?.current_period_end;
  const now = Math.floor(Date.now() / 1000);
  let ends = sub.cancel_at || to, until = 0, renews = 0;
  if (sub.status === 'active' || sub.status === 'trialing') {
    renews = sub.cancel_at_period_end || sub.cancel_at ? 0 : 1;
    until = ends + (renews ? RENEW_GRACE : 0);
  } else if (sub.status === 'past_due') { ends = from; until = from + FAILED_GRACE; renews = 1; }
  else { ends = sub.ended_at || Math.min(now, from || now); until = Math.min(ends, now); } // cancelled, unpaid, expired
  if (!ends) throw new Error('Stripe sent a subscription without dates.');
  const t = new Date().toISOString(), price = item?.price;
  const values = [sub.id, email, typeof sub.customer === 'string' ? sub.customer : sub.customer?.id ?? null, sub.status, renews, iso(ends), iso(until),
    price?.unit_amount ?? null, price?.currency ?? null, iso(sub.created || now), t];
  const added = await db.prepare(`INSERT OR IGNORE INTO subscriptions (ref, email, source, customer, status, renews, ends, access_until, amount, currency, created, updated)
    VALUES (?1, ?2, 'stripe', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`).bind(...values).run();
  if (!added.meta.changes) {
    await db.prepare(`UPDATE subscriptions SET customer = ?2, status = ?3, renews = ?4, ends = ?5, access_until = ?6, amount = ?7, updated = ?8 WHERE ref = ?1`)
      .bind(sub.id, values[2], sub.status, renews, iso(ends), iso(until), values[7], t).run();
    return { email, started: false };
  }
  if (until <= now) return { email, started: false };
  await db.prepare('UPDATE visitors SET premium_off = 0 WHERE email = ?1 AND premium_off = 1').bind(email).run(); // a test account that just bought it
  await db.prepare('INSERT INTO activity (t, email, type, path) VALUES (?1, ?2, ?3, ?4)').bind(t, email, 'subscribed', `Unlimited until ${iso(ends).slice(0, 10)}`).run();
  return { email, started: true };
}
export const refreshSubscription = async (db, key, id) => syncSubscription(db, await stripeCall(key, 'GET', `/subscriptions/${encodeURIComponent(id)}`));

/** Bring every subscription up to date with Stripe (or only those started since `since`, in seconds). */
export async function syncAll(db, key, since) {
  let after = '', started = 0;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ limit: '100', status: 'all', ...(since ? { 'created[gte]': String(since) } : {}), ...(after ? { starting_after: after } : {}) });
    const list = await stripeCall(key, 'GET', `/subscriptions?${q}`);
    for (const s of list.data || []) if ((await syncSubscription(db, s))?.started) started++;
    if (!list.has_more || !list.data?.length) break;
    after = list.data.at(-1).id;
  }
  return started;
}

/** The ways to pay for it, in the order they are offered. */
export const PLANS = { month: 'monthly', year: 'yearly' };
/** What Checkout needs to sell the plan. every: 'month' or 'year'. */
export const checkoutParams = (email, every, priceCents, currency, customer) => ({
  mode: 'subscription',
  ...(customer ? { customer } : { customer_email: email }),
  client_reference_id: email,
  'metadata[email]': email,
  'metadata[plan]': 'unlimited',
  'subscription_data[metadata][email]': email,
  'subscription_data[metadata][plan]': 'unlimited',
  'line_items[0][quantity]': '1',
  'line_items[0][price_data][currency]': currency,
  'line_items[0][price_data][unit_amount]': String(priceCents),
  'line_items[0][price_data][recurring][interval]': every,
  'line_items[0][price_data][product_data][name]': `Unlimited, ${PLANS[every]} – Phil Tang Photos`,
});

/** The address of Stripe's page where this customer can cancel, change their card and see receipts. */
export async function portalUrl(db, key, customer, home) {
  // Its settings are made once per Stripe account and mode, so nothing has to be set up in Stripe.
  const mark = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  let saved = null;
  try { saved = JSON.parse(await db.prepare("SELECT value FROM docs WHERE name = 'stripe_portal'").first('value')); } catch { /* make it again */ }
  if (saved?.mark !== mark) {
    const made = await stripeCall(key, 'POST', '/billing_portal/configurations', {
      'features[subscription_cancel][enabled]': 'true',
      'features[subscription_cancel][mode]': 'at_period_end',
      'features[payment_method_update][enabled]': 'true',
      'features[invoice_history][enabled]': 'true',
      default_return_url: home,
    });
    saved = { id: made.id, mark };
    await saveDoc(db, 'stripe_portal', saved);
  }
  return (await stripeCall(key, 'POST', '/billing_portal/sessions', { customer, configuration: saved.id, return_url: `${home}?subscription=back` })).url;
}

/** Set or remove (day = '') the end date an admin gives by hand. The day itself is included, Alberta time. */
export async function setByHand(db, email, day) {
  const ref = `manual:${email}`;
  if (!day) return db.prepare('DELETE FROM subscriptions WHERE ref = ?1').bind(ref).run();
  const t = new Date().toISOString(), until = new Date(Date.parse(`${day}T07:00:00Z`) + DAY * 1000).toISOString();
  return db.prepare(`INSERT INTO subscriptions (ref, email, source, status, ends, access_until, created, updated) VALUES (?1, ?2, 'manual', 'manual', ?3, ?4, ?5, ?5)
    ON CONFLICT(ref) DO UPDATE SET ends = excluded.ends, access_until = excluded.access_until, updated = excluded.updated`).bind(ref, email, day, until, t).run();
}

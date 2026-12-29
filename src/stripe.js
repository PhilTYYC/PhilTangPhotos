// Stripe: the API call, turning a paid Checkout Session into downloads, and the hourly check for payments the site missed.
//
//  * A purchase normally reaches the site when the visitor comes back after paying, or through Stripe's webhook.
//    checkPayments asks Stripe for recent paid orders and adds any that neither of them brought in: hourly for the last
//    two weeks, and every 2 minutes while someone who started paying in the last hour has no purchase yet.
//  * credits.ref (unique for purchases) is the Checkout Session id, so an order is only ever added once.
import { syncAll } from './subscriptions.js';
import { recordDonation, noteRefund } from './support.js';

const LOOK_BACK_DAYS = 14;
const WATCH_MINUTES = 60;
const LATE_MS = 10 * 60 * 1000; // from here on, an admin may have stepped in
const SETTLE_MS = 60 * 1000; // leave the first minute to the return page and the webhook

export async function stripeCall(key, method, apiPath, params) {
  const res = await fetch('https://api.stripe.com/v1' + apiPath, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Stripe answered ${res.status}`);
  return data;
}

export const saveDoc = (db, name, value) => db.prepare('INSERT INTO docs (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
  .bind(name, JSON.stringify(value)).run();
/** Note that a correctly signed webhook arrived, so Settings can show whether Stripe's notices work. */
export const noteWebhook = (db) => saveDoc(db, 'stripe_webhook', { t: new Date().toISOString() });
export async function paymentStatus(db) {
  const { results } = await db.prepare("SELECT name, value FROM docs WHERE name IN ('stripe_webhook', 'payment_check')").all();
  const of = (name) => { try { return JSON.parse(results.find((r) => r.name === name)?.value || 'null'); } catch { return null; } };
  return { lastWebhook: of('stripe_webhook')?.t || null, lastCheck: of('payment_check') };
}

/** Has an admin already added these downloads by hand, after this order was started? Each one covers one order. */
async function addedByHand(db, email, credits, since) {
  const r = await db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN kind = 'grant' AND why IS NULL THEN delta END), 0) AS given,
      COALESCE(SUM(CASE WHEN kind = 'purchase' AND why = 'by_hand' THEN CAST(note AS INTEGER) END), 0) AS covered
    FROM credits WHERE email = ?1 AND t >= ?2`).bind(email, since).first();
  return r.given - r.covered >= credits;
}

/** Add a paid Checkout Session's downloads, once (the return page, the webhook and the hourly check may all call this). */
export async function creditSession(db, session) {
  if (session?.metadata?.kind === 'donation') return recordDonation(db, session);
  if (!session || session.payment_status !== 'paid') return { ok: false, pending: true };
  const email = session.metadata?.email;
  const credits = Number(session.metadata?.credits);
  if (!email || !(credits > 0)) return { ok: false };
  // Found late: an admin may have sorted it out by then. The sale is still recorded, without adding the downloads again.
  const started = Number(session.created) * 1000;
  const byHand = started > 0 && Date.now() - started > LATE_MS && await addedByHand(db, email, credits, new Date(started).toISOString());
  // The unique index on purchase refs makes this a no-op the second time.
  const r = await db.prepare(`INSERT OR IGNORE INTO credits (t, email, kind, delta, ref, amount, currency, note, why)
                              VALUES (?1, ?2, 'purchase', ?3, ?4, ?5, ?6, ?7, ?8)`)
    .bind(new Date().toISOString(), email, byHand ? 0 : credits, session.id, session.amount_total ?? null, session.currency ?? null,
      byHand ? `${credits} downloads, already added by hand` : null, byHand ? 'by_hand' : null).run();
  if (!r.meta.changes) return { ok: true, already: true, credits, email };
  console.log(`Credits: order ${session.id}, ${credits} downloads${byHand ? ' (already added by hand)' : ''}`);
  return { ok: true, credits, email, byHand };
}

/** Every 2 minutes: is anyone in the middle of paying? Asks Stripe only then. */
export async function watchPayments(env, loadSettings) {
  const since = new Date(Date.now() - WATCH_MINUTES * 60000).toISOString();
  const open = await env.DB.prepare(`SELECT 1 FROM activity a WHERE a.t >= ?1 AND a.type = 'checkout_started'
    AND NOT EXISTS (SELECT 1 FROM credits c WHERE c.email = a.email AND c.kind = 'purchase' AND c.t >= a.t)
    AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.email = a.email AND s.source = 'stripe' AND s.created >= a.t)
    AND NOT EXISTS (SELECT 1 FROM donations d WHERE d.email = a.email AND d.t >= a.t) LIMIT 1`).bind(since).first();
  return open ? checkPayments(env, await loadSettings(env), (WATCH_MINUTES + 5) * 60) : null;
}

/** Add paid orders (of the last two weeks, or `seconds`) that the site never heard about. Refunded and disputed ones are left alone. */
export async function checkPayments(env, settings, seconds = LOOK_BACK_DAYS * 86400) {
  const { stripeSecret: key, plans } = settings.getPayments();
  if (!key) return null;
  const db = env.DB, t = new Date().toISOString(), out = { t, paid: 0, added: 0, byHand: 0, refunded: 0 };
  try {
    const since = Math.floor(Date.now() / 1000) - seconds;
    let after = '';
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ limit: '100', status: 'complete', 'created[gte]': String(since), 'expand[]': 'data.payment_intent.latest_charge' });
      if (after) q.set('starting_after', after);
      const list = await stripeCall(key, 'GET', `/checkout/sessions?${q}`);
      for (const s of list.data || []) {
        if (s.payment_status !== 'paid' || !s.metadata?.email || Date.now() - s.created * 1000 < SETTLE_MS) continue;
        out.paid++;
        if (s.metadata.kind === 'donation') {
          const r = await recordDonation(db, s), back = s.payment_intent?.latest_charge?.amount_refunded || 0;
          if (r.ok) await noteRefund(db, s.id, back);
          if (r.ok && !r.already) {
            out.donations = (out.donations || 0) + 1;
            await db.prepare('INSERT INTO activity (t, email, type, path, detail) VALUES (?1, ?2, ?3, ?4, ?5)')
              .bind(t, r.email, 'supported', `$${(r.donation.amount / 100).toFixed(2)} for ${r.donation.name}`, 'Found by the payment check').run();
          }
          continue;
        }
        if (await db.prepare("SELECT 1 FROM credits WHERE kind = 'purchase' AND ref = ?1").bind(s.id).first()) continue;
        const charge = s.payment_intent?.latest_charge;
        if (charge?.amount_refunded > 0 || charge?.disputed) { out.refunded++; continue; }
        const r = await creditSession(db, s);
        if (!r.ok || r.already) continue;
        if (r.byHand) out.byHand++; else out.added++;
        await db.prepare('INSERT INTO activity (t, email, type, path, detail) VALUES (?1, ?2, ?3, ?4, ?5)')
          .bind(t, r.email, 'bought_downloads', `${r.credits} downloads`, r.byHand ? 'Found by the payment check; already added by hand' : 'Found by the payment check').run();
      }
      if (!list.has_more || !list.data?.length) break;
      after = list.data.at(-1).id;
    }
    // Subscriptions: new ones, renewals, cancellations and failed charges. Hourly all of them, otherwise only new ones.
    if (Object.values(plans).some((p) => p.on) || await db.prepare("SELECT 1 FROM subscriptions WHERE source = 'stripe' LIMIT 1").first()) {
      out.subscribed = await syncAll(db, key, seconds === LOOK_BACK_DAYS * 86400 ? 0 : since);
    }
  } catch (e) {
    out.error = String(e.message || e).slice(0, 300);
    console.error('payment check failed', out.error);
  }
  await saveDoc(db, 'payment_check', out);
  return out;
}

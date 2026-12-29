// Organizations an admin lists: "Help me support these organizations" on the Marketplace page, with donations through
// Stripe, and the Sponsors page (logo, name and website only). They share one table, told apart by `kind`.
//
//  * The money goes to the site owner's own Stripe account, like every other payment here. Passing it on is up to the
//    owner; the admin page shows what was given to each organization.
//  * A donation is recorded by whichever comes first: the visitor's return, the webhook or the payment check (stripe.js).
import crypto from 'node:crypto';
import { saveDoc } from './stripe.js';

const DEFAULT_AMOUNTS = [500, 1000, 2500, 5000]; // cents
const MIN = 200, MAX = 500000;
const ORGS_MAX = 30;
const LOGO = /^\/api\/about\/images\/[a-z0-9-]+\.[a-z]+$/;
const text = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
const cents = (v) => (/^\s*\d{1,6}([.,]\d{1,2})?\s*$/.test(String(v ?? '')) ? Math.round(Number(String(v).trim().replace(',', '.')) * 100) : NaN);

/** Record a paid donation, once. The answer has the same shape as creditSession's. */
export async function recordDonation(db, session) {
  if (session.payment_status !== 'paid') return { ok: false, pending: true };
  const m = session.metadata || {};
  if (!m.email || !m.org || !(session.amount_total > 0)) return { ok: false };
  const r = await db.prepare('INSERT OR IGNORE INTO donations (ref, t, email, org, org_name, amount, currency) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)')
    .bind(session.id, new Date().toISOString(), m.email, m.org, m.org_name || '', session.amount_total, session.currency || 'cad').run();
  return { ok: true, already: !r.meta.changes, email: m.email, donation: { name: m.org_name || '', amount: session.amount_total, currency: session.currency || 'cad' } };
}
/** The payment check found this order: keep the refunded part up to date. */
export const noteRefund = (db, ref, refunded) => db.prepare('UPDATE donations SET refunded = ?2 WHERE ref = ?1 AND refunded != ?2').bind(ref, refunded).run();

const orgs = async (db, kind = 'support') => (await db.prepare('SELECT id, name, url, description, logo FROM support_orgs WHERE kind = ?1 ORDER BY sort, name').bind(kind).all()).results;
/** What the Sponsors page shows. */
export const sponsorList = async (db) => (await orgs(db, 'sponsor')).map(({ name, url, logo }) => ({ name, url, logo }));
async function amounts(db) {
  try { const a = JSON.parse(await db.prepare("SELECT value FROM docs WHERE name = 'support'").first('value'))?.amounts; if (a?.length === 4) return a; } catch { /* not set */ }
  return DEFAULT_AMOUNTS;
}
/** What the Marketplace shows. */
export async function supportList(db) {
  const list = await orgs(db);
  return { orgs: list, amounts: list.length ? await amounts(db) : [], min: MIN, max: MAX };
}

export default function setupSupport(app, { requireVisitor, requireAdmin, track, wrap, stripe, comeBack, money, body, PayError }) {
  app.post('/api/support/checkout', requireVisitor, wrap(async (c) => {
    const p = c.get('settings').getPayments(), email = c.get('visitor'), b = await body(c), db = c.env.DB;
    if (!email) throw new PayError(400, 'Sign in with your email first.');
    const org = await db.prepare("SELECT id, name FROM support_orgs WHERE id = ?1 AND kind = 'support'").bind(String(b.org || '')).first();
    if (!org) throw new PayError(404, 'This organization is no longer listed. Please reload the page.');
    const amount = cents(b.amount);
    if (!(amount >= MIN && amount <= MAX)) throw new PayError(400, `Enter an amount from ${money(MIN, p.currency)} to ${money(MAX, p.currency)}.`);
    const session = await stripe(c, 'POST', '/checkout/sessions', {
      mode: 'payment',
      submit_type: 'donate',
      customer_email: email,
      client_reference_id: email,
      'metadata[kind]': 'donation',
      'metadata[email]': email,
      'metadata[org]': org.id,
      'metadata[org_name]': org.name,
      'payment_intent_data[description]': `Support for ${org.name}`,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': p.currency,
      'line_items[0][price_data][unit_amount]': String(amount),
      'line_items[0][price_data][product_data][name]': `Support ${org.name}`,
      'line_items[0][price_data][product_data][description]': 'Collected by Phil Tang Photos and passed on to the organization',
      ...comeBack(c, b),
    });
    track(c, 'checkout_started', null, `${money(amount, p.currency)} for ${org.name}`);
    return c.json({ url: session.url });
  }));

  // ------------------------------------------------------------ admin
  const everything = async (c) => {
    const db = c.env.DB;
    const [list, sponsors, four, sums, last] = await Promise.all([orgs(db), orgs(db, 'sponsor'), amounts(db),
      db.prepare('SELECT org, org_name AS name, currency, COUNT(*) AS n, SUM(amount - refunded) AS total, MAX(t) AS last FROM donations GROUP BY org, currency ORDER BY last DESC').all(),
      db.prepare('SELECT t, email, org_name AS name, amount, currency, refunded FROM donations ORDER BY t DESC LIMIT 20').all()]);
    return c.json({ orgs: list, sponsors, amounts: four.map((a) => a / 100), canPay: Boolean(c.get('settings').getPayments().stripeSecret),
      totals: sums.results.map((r) => ({ org: r.org, name: r.name, n: r.n, total: money(r.total, r.currency) })),
      recent: last.results.map((r) => ({ t: r.t, email: r.email, name: r.name, amount: money(r.amount, r.currency), refunded: r.refunded ? money(r.refunded, r.currency) : '' })) });
  };
  app.get('/api/admin/support', requireAdmin, everything);

  app.put('/api/admin/support/amounts', requireAdmin, wrap(async (c) => {
    const list = (await body(c)).amounts, got = Array.isArray(list) ? list.map(cents) : [];
    if (got.length !== 4 || got.some((a) => !(a >= MIN && a <= MAX))) throw new PayError(400, `Enter four amounts from ${MIN / 100} to ${MAX / 100}.`);
    if (new Set(got).size < 4) throw new PayError(400, 'The four amounts must be different.');
    await saveDoc(c.env.DB, 'support', { amounts: got.sort((a, b) => a - b) });
    return everything(c);
  }));

  // The order, as a list of ids.
  app.put('/api/admin/support/order', requireAdmin, wrap(async (c) => {
    const ids = (await body(c)).ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > ORGS_MAX) throw new PayError(400, 'Nothing to sort.');
    await c.env.DB.batch(ids.map((id, i) => c.env.DB.prepare('UPDATE support_orgs SET sort = ?2 WHERE id = ?1').bind(String(id), i)));
    return everything(c);
  }));

  // Add one, or change it when `id` is given.
  app.post('/api/admin/support/orgs', requireAdmin, wrap(async (c) => {
    const b = await body(c), db = c.env.DB, name = text(b.name, 80).replace(/\s+/g, ' '), description = text(b.description, 1000), logo = String(b.logo || '');
    if (!name) throw new PayError(400, 'Enter the organization\'s name.');
    let url = text(b.url, 500);
    if (url) {
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
      let u = null;
      try { u = new URL(url); } catch { /* not one */ }
      if (!u || !/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) throw new PayError(400, 'Enter a web address such as example.org.');
      url = u.href;
    }
    const kind = b.kind === 'sponsor' ? 'sponsor' : 'support';
    if (kind === 'sponsor' && !url) throw new PayError(400, 'Enter the sponsor\'s website, so the logo and name can link to it.');
    if (logo && !LOGO.test(logo)) throw new PayError(400, 'Upload the logo again.');
    if (b.id) {
      const r = await db.prepare('UPDATE support_orgs SET name = ?2, url = ?3, description = ?4, logo = ?5 WHERE id = ?1 AND kind = ?6').bind(String(b.id), name, url, description, logo, kind).run();
      if (!r.meta.changes) throw new PayError(404, 'This organization was removed.');
    } else {
      const { n, top } = await db.prepare('SELECT COUNT(*) AS n, MAX(sort) AS top FROM support_orgs WHERE kind = ?1').bind(kind).first();
      if (n >= ORGS_MAX) throw new PayError(400, `You can list up to ${ORGS_MAX} organizations.`);
      await db.prepare('INSERT INTO support_orgs (id, name, url, description, logo, sort, kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)').bind(crypto.randomUUID(), name, url, description, logo, (top ?? -1) + 1, kind).run();
    }
    return everything(c);
  }));
  app.delete('/api/admin/support/orgs/:id', requireAdmin, wrap(async (c) => {
    await c.env.DB.prepare('DELETE FROM support_orgs WHERE id = ?1').bind(c.req.param('id')).run();
    return everything(c);
  }));
}

// Paid downloads: visitors buy packs of download credits through Stripe Checkout.
//
//  * Ledger: the D1 `credits` table, one row per change (purchase, download, admin grant). Balances are its sum.
//  * Downloading an original file costs 1 credit; downloading the same file again is free.
//  * Free: admins, visitors with an Unlimited allowance or a valid Subscription Unlimited (subscriptions.js), and emails whose domain rule is Unlimited.
//  * New visitors get the welcome downloads (Settings, default 5) when they first sign in. A domain rule with a number
//    gives that many instead; an admin-set allowance (D1 `allowances`, set before or after they join) beats both.
//  * Videos still play (stream) for free; only the Download button / opening an original file is charged.
//  * Only active when "Charge for downloads" is on in Settings › Paid downloads.
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { stripeCall, creditSession, noteWebhook, paymentStatus } from './stripe.js';
import { planPriceOk } from './settings.js';
import { currentSubscription, publicSubscription, refreshSubscription, checkoutParams, PLANS, portalUrl, setByHand } from './subscriptions.js';
import setupSupport, { supportList } from './support.js';

const fileKey = (linkId, p) => `${linkId}|${String(p || '').toLowerCase()}`;
const body = (c) => c.req.json().catch(() => ({}));

class PayError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export default function setupCredits(app, { terms, requireVisitor, requireAdmin, requireSection, canSection, requireVisitorColumn, visitorColumns, track }) {
  // ------------------------------------------------------------ ledger
  const balanceOf = async (db, email) =>
    (await db.prepare('SELECT COALESCE(SUM(delta), 0) AS b FROM credits WHERE email = ?1').bind(email).first())?.b || 0;

  function record(db, e) {
    return db.prepare(`INSERT INTO credits (t, email, kind, delta, link_id, album, path, file_key, ref, amount, currency, note, why)
                       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`)
      .bind(new Date().toISOString(), e.email, e.kind, e.delta || 0, e.linkId ?? null, e.album ?? null, e.path ?? null,
        e.linkId ? fileKey(e.linkId, e.path) : null, e.ref ?? null, e.amount ?? null, e.currency ?? null, e.note ?? null, e.why ?? null);
  }

  /** Has this visitor already paid for (or freely downloaded) this file? */
  async function owns(db, email, linkId, p) {
    if (!email) return false;
    const r = await db.prepare(`SELECT
        SUM(CASE WHEN kind IN ('download', 'free_download') THEN 1 ELSE 0 END) AS got,
        SUM(CASE WHEN kind = 'refund' THEN 1 ELSE 0 END) AS back
      FROM credits WHERE email = ?1 AND file_key = ?2`).bind(email, fileKey(linkId, p)).first();
    return (r?.got || 0) > (r?.back || 0);
  }

  // ------------------------------------------------------------ allowances
  // Unlimited: ticked by an admin, or a subscription that is still valid. It ends by itself when the date passes.
  const ticked = async (db, email) =>
    Boolean((await db.prepare('SELECT unlimited FROM allowances WHERE email = ?1').bind(email).first())?.unlimited);
  // Not while an admin has Premium switched off for a test account (visitors.premium_off, set in visitors.js).
  const isUnlimited = async (db, email) => Boolean(await db.prepare(`SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM visitors WHERE email = ?1 AND premium_off = 1)
    AND (EXISTS (SELECT 1 FROM allowances WHERE email = ?1 AND unlimited = 1) OR EXISTS (SELECT 1 FROM subscriptions WHERE email = ?1 AND access_until > ?2))`).bind(email, new Date().toISOString()).first());

  const switchedOff = async (db, email) => Boolean(email && await db.prepare('SELECT 1 FROM visitors WHERE email = ?1 AND premium_off = 1').bind(email).first());

  /** Give an allowance's downloads, once, and take the visitor off the list (Unlimited ones stay: that's where Unlimited lives).
   *  Returns how many were given (0 if unlimited, none, or another request got there first). */
  async function applyAllowance(db, email) {
    const row = await db.prepare(`DELETE FROM allowances
        WHERE email = ?1 AND applied_at IS NULL AND unlimited = 0 RETURNING downloads`).bind(email).first();
    if (!row) return 0;
    if (row.downloads > 0) await record(db, { email, kind: 'grant', delta: row.downloads, note: 'Allowance set by admin', why: 'allowance' }).run();
    return row.downloads;
  }

  /** A visitor has just signed in for the first time: give their allowance, or else the welcome downloads. */
  async function onFirstSignIn(c, email) {
    const db = c.env.DB;
    try {
      const a = await db.prepare('SELECT 1 FROM allowances WHERE email = ?1').bind(email).first();
      if (a) { await applyAllowance(db, email); return; } // an allowance (even 0, or Unlimited) replaces the welcome downloads
      const p = c.get('settings').getPayments();
      const rule = domainRuleFor(email, p.domainRules);
      if (rule?.unlimited) return;
      const amount = rule ? rule.downloads : p.welcomeDownloads;
      if (!(amount > 0)) return;
      const note = rule ? `Welcome downloads (@${rule.domain})` : 'Welcome downloads';
      // INSERT OR IGNORE + the credits_welcome_once index: never twice, even if two sign-ins race.
      await db.prepare(`INSERT OR IGNORE INTO credits (t, email, kind, delta, note, why) VALUES (?1, ?2, 'grant', ?3, ?4, 'welcome')`)
        .bind(new Date().toISOString(), email, amount, note).run();
    } catch (e) {
      console.error('first sign-in downloads failed', e);
    }
  }

  // ------------------------------------------------------------ who pays
  const domainOf = (email) => String(email).split('@')[1] || '';
  /** The rule for this email's domain (subdomains included; the most specific rule wins), or null. */
  function domainRuleFor(email, rules) {
    const d = domainOf(email).toLowerCase();
    return rules.filter((r) => d === r.domain || d.endsWith('.' + r.domain))
      .sort((a, b) => b.domain.length - a.domain.length)[0] || null;
  }
  /** Photos without the watermark: admins, and visitors with their own Unlimited (ticked or subscribed). Premium alone keeps the
   *  watermark, and a domain rule set to Unlimited covers downloads only. */
  const isUnmarked = async (c) => Boolean(c.get('isAdmin') || (c.get('visitor') && await isUnlimited(c.env.DB, c.get('visitor'))));
  /** Premium (its features, and unlimited downloads: see access): admins, visitors with Premium ticked, and visitors with
   *  their own Unlimited allowance. Neither this nor isUnmarked depends on "Charge for downloads". */
  async function isPremium(c) {
    if (c.get('isAdmin')) return true;
    const email = c.get('visitor');
    if (!email) return false;
    return Boolean(await c.env.DB.prepare('SELECT 1 FROM visitors WHERE email = ?1 AND premium = 1 AND premium_off = 0').bind(email).first()) || isUnlimited(c.env.DB, email);
  }
  /** How downloads work for this request: off | admin | unlimited | domain | credits. */
  async function access(c) {
    const p = c.get('settings').getPayments();
    if (!p.charging) return { mode: 'off' };
    if (c.get('isAdmin')) return { mode: 'admin' };
    const email = c.get('visitor');
    if (!email) return { mode: 'credits', balance: 0 };
    if (await isPremium(c)) return { mode: 'unlimited' }; // Premium or their own Unlimited
    const rule = domainRuleFor(email, p.domainRules);
    if (rule?.unlimited) return { mode: 'domain', domain: rule.domain };
    return { mode: 'credits', balance: await balanceOf(c.env.DB, email) };
  }

  /** Before sending an original file: may this request have it? (Doesn't charge.) */
  async function checkDownload(c, link, p) {
    const a = await access(c);
    if (a.mode !== 'credits') return { allowed: true, mode: a.mode, cost: 0 };
    if (await owns(c.env.DB, c.get('visitor'), link.id, p)) return { allowed: true, mode: a.mode, owned: true, cost: 0, balance: a.balance };
    return { allowed: a.balance > 0, mode: a.mode, cost: 1, balance: a.balance };
  }
  /** After Dropbox has started sending the file: take the credit (once per file). */
  // Returns 'again' when they already had this file (no charge), otherwise 'new'.
  async function chargeDownload(c, link, p, mode) {
    if (mode === 'off' || mode === 'admin') return 'new';
    const db = c.env.DB, email = c.get('visitor');
    if (await owns(db, email, link.id, p)) return 'again';
    if (mode === 'credits') await record(db, { email, kind: 'download', delta: -1, linkId: link.id, album: link.alias, path: p }).run();
    else await record(db, { email, kind: 'free_download', delta: 0, linkId: link.id, album: link.alias, path: p, why: mode }).run();
    return 'new';
  }

  // ------------------------------------------------------------ Stripe
  async function stripe(c, method, apiPath, params) {
    const key = c.get('settings').getPayments().stripeSecret;
    if (!key) throw new PayError(503, "Buying downloads isn't set up yet.");
    try { return await stripeCall(key, method, apiPath, params); } catch (e) {
      console.error('Stripe error:', e.message);
      throw new PayError(502, 'The payment service had a problem. Please try again.');
    }
  }
  const origin = (c) => c.env.PUBLIC_URL?.replace(/\/+$/, '') || new URL(c.req.url).origin;
  const money = (cents, cur) => new Intl.NumberFormat('en-CA', { style: 'currency', currency: cur.toUpperCase() }).format(cents / 100);

  // Stripe signs webhooks: "t=…,v1=…" = HMAC-SHA256(secret, `${t}.${raw body}`).
  function verifyStripeSignature(raw, header, secret) {
    if (!raw || !header || !secret) return false;
    let t = '';
    const v1 = [];
    for (const kv of String(header).split(',')) {
      const [k, v] = kv.split('=');
      if (k === 't') t = v;
      if (k === 'v1') v1.push(v);
    }
    if (!t || !v1.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex'));
    return v1.some((sig) => { const b = Buffer.from(sig); return b.length === expected.length && crypto.timingSafeEqual(b, expected); });
  }

  const wrap = (fn) => (c) => fn(c).catch((err) => {
    if (!(err instanceof PayError)) console.error(err);
    return c.json({ error: err instanceof PayError ? err.message : 'Something went wrong.' }, err.status || 500);
  });

  // ------------------------------------------------------------ visitor endpoints
  app.get('/api/credits/me', requireVisitor, async (c) => {
    const settings = c.get('settings');
    const p = settings.getPayments(), email = c.get('visitor');
    const off = await switchedOff(c.env.DB, email); // a test account: sees what someone without a subscription sees
    const sub = email && !off ? await currentSubscription(c.env.DB, email) : null;
    return c.json({
      ...(await access(c)),
      premium: await isPremium(c),
      unmarked: await isUnmarked(c),
      terms: await terms.state(c), // { on, needed }: must they agree to the terms of use before downloading?
      canBuy: Boolean(p.stripeSecret),
      currency: p.currency,
      packs: p.packs.map((k) => ({ id: k.id, credits: k.credits, price: money(k.priceCents, p.currency) })),
      contact: settings.getSmtp().from || '',
      support: await supportList(c.env.DB), // organizations to support, on the Marketplace page
      subscription: publicSubscription(sub),
      // Offered to visitors who don't have Unlimited already (or whose date, set by hand, is nearly here).
      plans: Object.keys(PLANS).some((k) => p.plans[k].on) && p.stripeSecret && !(email && !off && !c.get('isAdmin') && await cannotSubscribe(c.env.DB, email)) // the admin always sees what is on sale, but can't buy
        ? Object.keys(PLANS).filter((k) => p.plans[k].on).map((k) => ({ id: k, price: money(p.plans[k].priceCents, p.currency), currency: p.currency.toUpperCase() })) : [],
    });
  });

  async function agreedFirst(c) {
    if ((await terms.state(c)).needed) throw new PayError(403, 'Please agree to the terms of use first. Reload the page and try again to see them.');
  }
  /** Why this visitor can't start a subscription now, or ''. */
  async function cannotSubscribe(db, email) {
    if (await ticked(db, email)) return 'You already have Unlimited.';
    const s = await currentSubscription(db, email);
    if (!s) return '';
    if (s.source === 'stripe') return 'You already have a subscription.';
    return Date.parse(s.access_until) - Date.now() > 30 * 86400000 ? `You already have Unlimited until ${s.ends}.` : '';
  }
  const comeBack = (c, b) => {
    const back = typeof b.returnTo === 'string' && b.returnTo.startsWith('#') ? '&r=' + encodeURIComponent(b.returnTo.slice(0, 500)) : '';
    return { success_url: `${origin(c)}/?paid={CHECKOUT_SESSION_ID}${back}`, cancel_url: `${origin(c)}/?paid=cancel${back}` };
  };

  setupSupport(app, { requireVisitor, requireAdmin, track, wrap, stripe, comeBack, money, body, PayError });

  app.post('/api/subscription/checkout', requireVisitor, wrap(async (c) => {
    const p = c.get('settings').getPayments(), email = c.get('visitor'), db = c.env.DB;
    if (!email) throw new PayError(400, 'Admins already have everything.');
    const b = await body(c), every = b.plan, plan = Object.hasOwn(PLANS, every) ? p.plans[every] : null;
    if (!plan?.on) throw new PayError(400, 'This subscription is not for sale right now. Reload the page to see what is.');
    const no = await cannotSubscribe(db, email);
    if (no) throw new PayError(400, await switchedOff(db, email) ? 'This test account already has Unlimited, with Premium switched off. Switch Premium back on in the Visitors table instead of buying it again.' : no);
    await agreedFirst(c);
    const known = await db.prepare("SELECT customer FROM subscriptions WHERE email = ?1 AND source = 'stripe' ORDER BY created DESC LIMIT 1").bind(email).first('customer');
    const session = await stripe(c, 'POST', '/checkout/sessions', { ...checkoutParams(email, every, plan.priceCents, p.currency, known), ...comeBack(c, b) });
    track(c, 'checkout_started', null, `Unlimited, ${PLANS[every]}`);
    return c.json({ url: session.url });
  }));

  // Stripe's own page: cancel, change the card, receipts.
  app.post('/api/subscription/manage', requireVisitor, wrap(async (c) => {
    const key = c.get('settings').getPayments().stripeSecret, email = c.get('visitor');
    const customer = email && await c.env.DB.prepare("SELECT customer FROM subscriptions WHERE email = ?1 AND source = 'stripe' AND customer IS NOT NULL ORDER BY access_until DESC LIMIT 1").bind(email).first('customer');
    if (!customer || !key) throw new PayError(404, 'There is no subscription to manage.');
    try { return c.json({ url: await portalUrl(c.env.DB, key, customer, `${origin(c)}/`) }); } catch (e) {
      console.error('Stripe customer page:', e.message);
      throw new PayError(502, 'The payment service had a problem. Please try again.');
    }
  }));
  // Back from that page: show what changed right away.
  app.post('/api/subscription/refresh', requireVisitor, wrap(async (c) => {
    const key = c.get('settings').getPayments().stripeSecret, email = c.get('visitor'), db = c.env.DB;
    const s = email ? await currentSubscription(db, email) : null;
    if (key && s?.source === 'stripe') await refreshSubscription(db, key, s.ref).catch((e) => console.error('subscription refresh failed', e.message));
    return c.json({ ok: true });
  }));

  app.post('/api/credits/checkout', requireVisitor, wrap(async (c) => {
    const p = c.get('settings').getPayments();
    const b = await body(c);
    const visitor = c.get('visitor');
    if (!p.charging) throw new PayError(400, 'Downloads are free right now.');
    if (!visitor) throw new PayError(400, 'Admins don\'t need to buy downloads.');
    const pack = p.packs.find((k) => k.id === b.packId);
    if (!pack) throw new PayError(400, 'Please pick a pack.');
    await agreedFirst(c);
    const session = await stripe(c, 'POST', '/checkout/sessions', {
      mode: 'payment',
      customer_email: visitor,
      client_reference_id: visitor,
      'metadata[email]': visitor,
      'metadata[credits]': String(pack.credits),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': p.currency,
      'line_items[0][price_data][unit_amount]': String(pack.priceCents),
      'line_items[0][price_data][product_data][name]': `${pack.credits} photo downloads – Phil Tang Photos`,
      ...comeBack(c, b),
    });
    track(c, 'checkout_started', null, `${pack.credits} downloads`);
    return c.json({ url: session.url });
  }));

  // The visitor lands back here after paying; credit right away (the webhook does the same, whichever is first).
  app.post('/api/credits/confirm', requireVisitor, wrap(async (c) => {
    const id = String((await body(c)).sessionId || '');
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new PayError(400, 'Unknown payment.');
    const session = await stripe(c, 'GET', `/checkout/sessions/${encodeURIComponent(id)}`);
    const visitor = c.get('visitor');
    if (visitor && session.metadata?.email !== visitor) throw new PayError(403, 'This payment belongs to a different email.');
    if (session.mode === 'subscription') {
      const id = typeof session.subscription === 'string' ? session.subscription : session.subscription?.id;
      if (session.status !== 'complete' || !id) return c.json({ ok: false, pending: true });
      const got = await refreshSubscription(c.env.DB, c.get('settings').getPayments().stripeSecret, id).catch((e) => { console.error('subscription not read', e.message); });
      const sub = got && await currentSubscription(c.env.DB, got.email);
      return c.json(sub ? { ok: true, subscription: publicSubscription(sub) } : { ok: false, pending: true });
    }
    const r = await creditSession(c.env.DB, session);
    if (r.donation) {
      if (r.ok && !r.already) track(c, 'supported', null, `${money(r.donation.amount, r.donation.currency)} for ${r.donation.name}`);
      return c.json({ ok: r.ok, donation: { name: r.donation.name, amount: money(r.donation.amount, r.donation.currency) } });
    }
    if (r.ok && !r.already) track(c, 'bought_downloads', null, `${r.credits} downloads`);
    return c.json({ ...r, balance: visitor ? await balanceOf(c.env.DB, visitor) : undefined });
  }));

  // Stripe → us, when a payment completes.
  app.post('/api/stripe/webhook', async (c) => {
    const raw = await c.req.text();
    const secret = c.get('settings').getPayments().webhookSecret;
    if (!verifyStripeSignature(raw, c.req.header('stripe-signature'), secret)) return c.json({ error: 'Bad signature.' }, 400);
    await noteWebhook(c.env.DB).catch((e) => console.warn('webhook note failed', e.message));
    let event = {};
    try { event = JSON.parse(raw); } catch { /* ignore */ }
    // Read fresh from Stripe, as notices can arrive late or out of order. A failure here makes Stripe send it again.
    const o = event.data?.object, subId = event.type?.startsWith('customer.subscription.') ? o?.id
      : event.type === 'checkout.session.completed' && o?.mode === 'subscription' ? o.subscription : '';
    if (typeof subId === 'string' && subId) await refreshSubscription(c.env.DB, c.get('settings').getPayments().stripeSecret, subId);
    else if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      await creditSession(c.env.DB, event.data?.object);
    }
    return c.json({ received: true });
  });

  // ------------------------------------------------------------ admin endpoints
  app.get('/api/admin/credits', requireSection('visitors'), async (c) => {
    const p = c.get('settings').getPayments();
    // Power users get only what their Visitors columns show.
    const cols = visitorColumns(c), left = cols.includes('credits');
    if (!left && !cols.includes('unlimited') && !cols.includes('premium') && !cols.includes('subscription')) return c.json({ accounts: {}, unlimited: [], domainRules: [], charging: p.charging });
    const { results } = !left ? { results: [] } : await c.env.DB.prepare(`SELECT email,
        SUM(delta) AS balance,
        SUM(CASE WHEN kind = 'purchase' THEN delta ELSE 0 END) AS purchased,
        SUM(CASE WHEN kind = 'download' THEN -delta WHEN kind = 'refund' THEN -delta ELSE 0 END) AS used,
        SUM(CASE WHEN kind = 'grant' THEN delta ELSE 0 END) AS granted
      FROM credits GROUP BY email`).all();
    const accounts = {};
    for (const r of results) accounts[r.email] = { balance: r.balance, purchased: r.purchased, used: r.used, granted: r.granted };
    const { results: un } = await c.env.DB.prepare('SELECT email FROM allowances WHERE unlimited = 1').all();
    // Each visitor's subscription: the valid one that lasts longest, or else the last one that ended.
    const { results: subs } = await c.env.DB.prepare('SELECT * FROM subscriptions ORDER BY access_until').all();
    const now = new Date().toISOString(), subscriptions = {};
    for (const s of subs) subscriptions[s.email] = { ...publicSubscription(s), valid: s.access_until > now };
    return c.json({ accounts, subscriptions, unlimited: un.map((r) => r.email), domainRules: left ? p.domainRules : [], charging: p.charging });
  });

  app.post('/api/admin/credits/:email', requireVisitorColumn('credits'), async (c) => {
    const email = String(c.req.param('email') || '').trim().toLowerCase();
    const b = await body(c);
    const delta = Math.round(Number(b.delta));
    if (!email.includes('@')) return c.json({ error: 'Unknown email.' }, 400);
    if (!delta || Math.abs(delta) > 10000) return c.json({ error: 'Enter a number of downloads, e.g. 10 or -2.' }, 400);
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 200) : '';
    const before = await balanceOf(c.env.DB, email);
    await record(c.env.DB, { email, kind: 'grant', delta, note }).run();
    track(c, 'manual_downloads', null, `${delta > 0 ? '+' : ''}${delta} (${before} → ${before + delta})${note ? ' · ' + note : ''}`, email);
    return c.json({ ok: true, balance: await balanceOf(c.env.DB, email) });
  });

  // Set how many downloads a visitor has left. Recorded as an adjustment, so the history still adds up.
  app.put('/api/admin/credits/:email/balance', requireVisitorColumn('credits'), async (c) => {
    const db = c.env.DB;
    const email = String(c.req.param('email') || '').trim().toLowerCase();
    const want = Number((await body(c)).balance);
    if (!email.includes('@')) return c.json({ error: 'Unknown email.' }, 400);
    if (!Number.isInteger(want) || want < 0 || want > 100000) return c.json({ error: 'Enter a whole number of downloads, 0 or more.' }, 400);
    const before = await balanceOf(db, email);
    const delta = want - before;
    if (delta) {
      await record(db, { email, kind: 'grant', delta, note: `Set to ${want} by admin` }).run();
      // Shows in Activity as e.g. "Manual change: +49 (1 → 50)".
      track(c, 'manual_downloads', null, `${delta > 0 ? '+' : ''}${delta} (${before} → ${want})`, email);
    }
    return c.json({ ok: true, balance: await balanceOf(db, email) });
  });

  // Subscription Unlimited by hand: { until: 'YYYY-MM-DD' }, or '' to take it away. Ones paid through Stripe are managed there.
  app.put('/api/admin/subscriptions/:email', requireVisitorColumn('subscription'), async (c) => {
    const email = String(c.req.param('email') || '').trim().toLowerCase(), until = String((await body(c)).until ?? '');
    if (!email.includes('@')) return c.json({ error: 'Unknown email.' }, 400);
    const today = new Date(Date.now() - 7 * 3600000).toISOString().slice(0, 10), last = `${Number(today.slice(0, 4)) + 10}${today.slice(4)}`;
    if (until && (!/^\d{4}-\d{2}-\d{2}$/.test(until) || Number.isNaN(Date.parse(until)) || new Date(until).toISOString().slice(0, 10) !== until || until < today || until > last)) {
      return c.json({ error: 'Pick an end date from today up to 10 years from now.' }, 400);
    }
    if (!(await c.env.DB.prepare('SELECT 1 FROM visitors WHERE email = ?1').bind(email).first())) return c.json({ error: 'Unknown visitor.' }, 404);
    await setByHand(c.env.DB, email, until);
    track(c, 'manual_subscription', null, until ? `Unlimited until ${until}` : 'Removed', email);
    return c.json({ ok: true });
  });

  // ---- allowances: set downloads (or Unlimited) for a visitor, before or after they first sign in
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  app.get('/api/admin/allowances', requireSection('allowances'), async (c) => {
    const { results } = await c.env.DB.prepare(`SELECT a.email, a.downloads, a.unlimited, a.note, a.created, a.applied_at,
        v.first_seen FROM allowances a LEFT JOIN visitors v ON v.email = a.email ORDER BY a.created DESC`).all();
    return c.json(results.map((r) => ({ email: r.email, downloads: r.downloads, unlimited: Boolean(r.unlimited), note: r.note || '',
      created: r.created, appliedAt: r.applied_at, joined: r.first_seen || null })));
  });

  // Add or change one. If they have already signed in, a number of downloads is given straight away.
  // (A power user with only the Unlimited column can turn Unlimited on and off, nothing else.)
  const requireAllowanceOrColumn = (c, next) => (canSection(c, 'allowances') ? next() : requireVisitorColumn('unlimited')(c, next));
  app.put('/api/admin/allowances/:email', requireAllowanceOrColumn, async (c) => {
    const db = c.env.DB;
    const email = String(c.req.param('email') || '').trim().toLowerCase();
    const b = await body(c);
    if (!EMAIL_RE.test(email) || email.length > 254) return c.json({ error: 'Enter a valid email address.' }, 400);
    const unlimited = Boolean(b.unlimited);
    const full = canSection(c, 'allowances');
    if (!full && !unlimited) return c.json({ error: 'Download allowances are not open to power users.' }, 403);
    const downloads = Math.round(Number(b.downloads ?? 0));
    if (!unlimited && (!Number.isInteger(downloads) || downloads < 0 || downloads > 10000)) return c.json({ error: 'Enter a number of downloads from 0 to 10000.' }, 400);
    const cur = await db.prepare('SELECT applied_at, note FROM allowances WHERE email = ?1').bind(email).first();
    const note = !full ? cur?.note || '' : typeof b.note === 'string' ? b.note.trim().slice(0, 200) : '';
    if (cur?.applied_at) {
      // Downloads already given: only Unlimited and the note can change ("Downloads left" in Visitors adjusts the rest).
      await db.prepare('UPDATE allowances SET unlimited = ?2, note = ?3 WHERE email = ?1').bind(email, unlimited ? 1 : 0, note).run();
    } else {
      await db.prepare(`INSERT INTO allowances (email, downloads, unlimited, note, created) VALUES (?1, ?2, ?3, ?4, ?5)
          ON CONFLICT(email) DO UPDATE SET downloads = excluded.downloads, unlimited = excluded.unlimited, note = excluded.note`)
        .bind(email, unlimited ? 0 : downloads, unlimited ? 1 : 0, note, new Date().toISOString()).run();
    }
    const joined = await db.prepare('SELECT 1 FROM visitors WHERE email = ?1 AND verified_count > 0').bind(email).first();
    const given = joined && !unlimited ? await applyAllowance(db, email) : 0;
    return c.json({ ok: true, given, joined: Boolean(joined) });
  });

  app.delete('/api/admin/allowances/:email', requireAllowanceOrColumn, async (c) => {
    const email = String(c.req.param('email') || '').trim().toLowerCase();
    await c.env.DB.prepare(`DELETE FROM allowances WHERE email = ?1${canSection(c, 'allowances') ? '' : ' AND unlimited = 1'}`).bind(email).run();
    return c.json({ ok: true });
  });

  app.get('/api/admin/payments', requireSection('payments'), async (c) => {
    const settings = c.get('settings');
    return c.json({ ...settings.getPaymentsPublic(), ...(await paymentStatus(c.env.DB)), webhookUrl: `${origin(c)}/api/stripe/webhook`,
      packs: settings.getPayments().packs.map((k) => ({ credits: k.credits, price: (k.priceCents / 100).toFixed(2) })) });
  });

  app.put('/api/admin/payments', requireSection('payments'), wrap(async (c) => {
    const b = await body(c);
    if (typeof b.stripeSecret === 'string' && b.stripeSecret.trim() && !/^(sk|rk)_(test|live)_/.test(b.stripeSecret.trim())) {
      throw new PayError(400, 'The Stripe secret key should start with sk_test_ or sk_live_.');
    }
    if (typeof b.webhookSecret === 'string' && b.webhookSecret.trim() && !/^whsec_/.test(b.webhookSecret.trim())) {
      throw new PayError(400, 'The webhook signing secret should start with whsec_.');
    }
    for (const k of Object.keys(PLANS)) if (b.plans?.[k]?.on && !planPriceOk(b.plans[k].price)) throw new PayError(400, `Enter a price from 1 to 10,000 for the ${PLANS[k]} subscription.`);
    const settings = c.get('settings');
    await settings.setPayments(b);
    const p = settings.getPayments();
    if (p.charging && !p.packs.length) throw new PayError(400, 'Saved, but add at least one pack so visitors can buy downloads.');
    return c.json({ ok: true });
  }));

  return { checkDownload, chargeDownload, access, isPremium, isUnmarked, onFirstSignIn };
}

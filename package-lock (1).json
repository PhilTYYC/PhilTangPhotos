// Paid downloads: visitors buy packs of download credits through Stripe Checkout.
//
//  * Ledger: data/credits.jsonl, one line per change (purchase, download, admin grant). Balances are its sum.
//  * Downloading an original file costs 1 credit; downloading the same file again is free.
//  * Free: admins, visitors ticked "Unlimited" in the admin page, and emails on the free-domain list.
//  * Videos still play (stream) for free; only the Download button / opening an original file is charged.
//  * Only active when "Charge for downloads" is on in Settings › Paid downloads.
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function setupCredits(app, { dataDir, settings, requireVisitor, requireAdmin, track }) {
  const FILE = path.join(dataDir, 'credits.jsonl');
  const state = new Map(); // email -> { balance, owned:Set<fileKey>, purchased, used, sessions:Set }
  const acct = (email) => {
    if (!state.has(email)) state.set(email, { balance: 0, owned: new Set(), purchased: 0, used: 0, granted: 0, sessions: new Set() });
    return state.get(email);
  };
  const fileKey = (linkId, p) => `${linkId}|${String(p || '').toLowerCase()}`;

  function apply(e) {
    const a = acct(e.email);
    a.balance += e.delta;
    if (e.kind === 'purchase') { a.purchased += e.delta; if (e.ref) a.sessions.add(e.ref); }
    if (e.kind === 'download') { a.used += -e.delta; a.owned.add(fileKey(e.linkId, e.path)); }
    if (e.kind === 'free_download') a.owned.add(fileKey(e.linkId, e.path));
    if (e.kind === 'grant') a.granted += e.delta;
    if (e.kind === 'refund') { a.used -= e.delta; a.owned.delete(fileKey(e.linkId, e.path)); }
  }
  try {
    for (const line of fs.readFileSync(FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { apply(JSON.parse(line)); } catch { /* skip a bad line */ }
    }
  } catch { /* no ledger yet */ }

  let chain = Promise.resolve();
  function record(entry) {
    const e = { t: new Date().toISOString(), ...entry };
    apply(e);
    chain = chain.then(async () => {
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.appendFile(FILE, JSON.stringify(e) + '\n');
    }).catch((err) => console.error('credits ledger write failed', err));
    return e;
  }

  // ------------------------------------------------------------ who pays
  const domainOf = (email) => String(email).split('@')[1] || '';
  function freeDomainFor(email, freeDomains) {
    const d = domainOf(email);
    return freeDomains.find((f) => d === f || d.endsWith('.' + f)) || '';
  }
  /** How downloads work for this request: off | admin | unlimited | domain | credits. */
  function access(req) {
    const p = settings.getPayments();
    if (!p.charging) return { mode: 'off' };
    if (req.isAdmin) return { mode: 'admin' };
    const email = req.visitor;
    if (!email) return { mode: 'credits', balance: 0 };
    if (p.unlimited.includes(email)) return { mode: 'unlimited' };
    const dom = freeDomainFor(email, p.freeDomains);
    if (dom) return { mode: 'domain', domain: dom };
    return { mode: 'credits', balance: acct(email).balance };
  }
  const owns = (email, linkId, p) => Boolean(email && state.get(email)?.owned.has(fileKey(linkId, p)));

  /** Before sending an original file: may this request have it? (Doesn't charge.) */
  function checkDownload(req, link, p) {
    const a = access(req);
    if (a.mode !== 'credits') return { allowed: true, mode: a.mode, cost: 0 };
    if (owns(req.visitor, link.id, p)) return { allowed: true, mode: a.mode, owned: true, cost: 0, balance: a.balance };
    return { allowed: a.balance > 0, mode: a.mode, cost: 1, balance: a.balance };
  }
  /** After Dropbox has started sending the file: take the credit (once per file). */
  function chargeDownload(req, link, p) {
    const a = access(req);
    if (a.mode === 'off' || a.mode === 'admin') return;
    if (owns(req.visitor, link.id, p)) return;
    if (a.mode === 'credits') record({ email: req.visitor, kind: 'download', delta: -1, linkId: link.id, album: link.alias, path: p });
    else record({ email: req.visitor, kind: 'free_download', delta: 0, linkId: link.id, album: link.alias, path: p, why: a.mode });
  }

  // ------------------------------------------------------------ Stripe
  class PayError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  async function stripe(method, apiPath, params) {
    const key = settings.getPayments().stripeSecret;
    if (!key) throw new PayError(503, "Buying downloads isn't set up yet.");
    const res = await fetch('https://api.stripe.com/v1' + apiPath, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params ? new URLSearchParams(params) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.error('Stripe error:', data.error?.message || res.status);
      throw new PayError(502, 'The payment service had a problem. Please try again.');
    }
    return data;
  }
  const origin = (req) => process.env.PUBLIC_URL?.replace(/\/+$/, '')
    || `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers['x-forwarded-host'] || req.get('host')}`;
  const money = (cents, cur) => new Intl.NumberFormat('en-CA', { style: 'currency', currency: cur.toUpperCase() }).format(cents / 100);

  /** Add a paid Checkout Session's credits, once (the return page and the webhook may both call this). */
  function creditSession(session) {
    if (!session || session.payment_status !== 'paid') return { ok: false, pending: true };
    const email = session.metadata?.email;
    const credits = Number(session.metadata?.credits);
    if (!email || !(credits > 0)) return { ok: false };
    if (acct(email).sessions.has(session.id)) return { ok: true, already: true, credits, email };
    record({ email, kind: 'purchase', delta: credits, ref: session.id, amount: session.amount_total, currency: session.currency });
    console.log(`Credits: ${email} bought ${credits} downloads (${session.id})`);
    return { ok: true, credits, email };
  }

  // Stripe signs webhooks: "t=…,v1=…" = HMAC-SHA256(secret, `${t}.${raw body}`).
  function verifyStripeSignature(raw, header, secret) {
    if (!raw || !header || !secret) return false;
    const parts = Object.fromEntries([]);
    const v1 = [];
    for (const kv of String(header).split(',')) {
      const [k, v] = kv.split('=');
      if (k === 't') parts.t = v;
      if (k === 'v1') v1.push(v);
    }
    if (!parts.t || !v1.length || Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(`${parts.t}.${raw}`).digest('hex'));
    return v1.some((sig) => { const b = Buffer.from(sig); return b.length === expected.length && crypto.timingSafeEqual(b, expected); });
  }

  const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
    if (!(err instanceof PayError)) console.error(err);
    res.status(err.status || 500).json({ error: err instanceof PayError ? err.message : 'Something went wrong.' });
  });

  // ------------------------------------------------------------ visitor endpoints
  app.get('/api/credits/me', requireVisitor, (req, res) => {
    const p = settings.getPayments();
    const a = access(req);
    res.json({
      ...a,
      canBuy: Boolean(p.stripeSecret),
      currency: p.currency,
      packs: p.packs.map((k) => ({ id: k.id, credits: k.credits, price: money(k.priceCents, p.currency) })),
      contact: settings.getSmtp().from || '',
    });
  });

  app.post('/api/credits/checkout', requireVisitor, wrap(async (req, res) => {
    const p = settings.getPayments();
    if (!p.charging) throw new PayError(400, 'Downloads are free right now.');
    if (!req.visitor) throw new PayError(400, 'Admins don\'t need to buy downloads.');
    const pack = p.packs.find((k) => k.id === req.body?.packId);
    if (!pack) throw new PayError(400, 'Please pick a pack.');
    const back = typeof req.body?.returnTo === 'string' && req.body.returnTo.startsWith('#') ? req.body.returnTo.slice(0, 500) : '';
    const base = origin(req);
    const session = await stripe('POST', '/checkout/sessions', {
      mode: 'payment',
      customer_email: req.visitor,
      client_reference_id: req.visitor,
      'metadata[email]': req.visitor,
      'metadata[credits]': String(pack.credits),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': p.currency,
      'line_items[0][price_data][unit_amount]': String(pack.priceCents),
      'line_items[0][price_data][product_data][name]': `${pack.credits} photo downloads – Phil Tang Photos`,
      success_url: `${base}/?paid={CHECKOUT_SESSION_ID}${back ? '&r=' + encodeURIComponent(back) : ''}`,
      cancel_url: `${base}/?paid=cancel${back ? '&r=' + encodeURIComponent(back) : ''}`,
    });
    track(req, 'checkout_started', null, `${pack.credits} downloads`);
    res.json({ url: session.url });
  }));

  // The visitor lands back here after paying; credit right away (the webhook does the same, whichever is first).
  app.post('/api/credits/confirm', requireVisitor, wrap(async (req, res) => {
    const id = String(req.body?.sessionId || '');
    if (!/^cs_[A-Za-z0-9_]+$/.test(id)) throw new PayError(400, 'Unknown payment.');
    const session = await stripe('GET', `/checkout/sessions/${encodeURIComponent(id)}`);
    if (req.visitor && session.metadata?.email !== req.visitor) throw new PayError(403, 'This payment belongs to a different email.');
    const r = creditSession(session);
    if (r.ok && !r.already) track(req, 'bought_downloads', null, `${r.credits} downloads`);
    res.json({ ...r, balance: req.visitor ? acct(req.visitor).balance : undefined });
  }));

  // Stripe → us, when a payment completes (needs the site to be reachable from the internet).
  app.post('/api/stripe/webhook', (req, res) => {
    const secret = settings.getPayments().webhookSecret;
    if (!verifyStripeSignature(req.rawBody?.toString('utf8'), req.headers['stripe-signature'], secret)) {
      return res.status(400).json({ error: 'Bad signature.' });
    }
    const event = req.body || {};
    if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      creditSession(event.data?.object);
    }
    res.json({ received: true });
  });

  // ------------------------------------------------------------ admin endpoints
  app.get('/api/admin/credits', requireAdmin, (req, res) => {
    const p = settings.getPayments();
    const out = {};
    for (const [email, a] of state) out[email] = { balance: a.balance, purchased: a.purchased, used: a.used, granted: a.granted };
    res.json({ accounts: out, unlimited: p.unlimited, freeDomains: p.freeDomains, charging: p.charging });
  });

  app.post('/api/admin/credits/:email', requireAdmin, (req, res) => {
    const email = String(req.params.email || '').trim().toLowerCase();
    const delta = Math.round(Number(req.body?.delta));
    if (!email.includes('@')) return res.status(400).json({ error: 'Unknown email.' });
    if (!delta || Math.abs(delta) > 10000) return res.status(400).json({ error: 'Enter a number of downloads, e.g. 10 or -2.' });
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : '';
    record({ email, kind: 'grant', delta, note });
    res.json({ ok: true, balance: acct(email).balance });
  });

  // Set how many downloads a visitor has left. Recorded as an adjustment, so the history still adds up.
  app.put('/api/admin/credits/:email/balance', requireAdmin, (req, res) => {
    const email = String(req.params.email || '').trim().toLowerCase();
    const want = Number(req.body?.balance);
    if (!email.includes('@')) return res.status(400).json({ error: 'Unknown email.' });
    if (!Number.isInteger(want) || want < 0 || want > 100000) return res.status(400).json({ error: 'Enter a whole number of downloads, 0 or more.' });
    const delta = want - acct(email).balance;
    if (delta) record({ email, kind: 'grant', delta, note: `Set to ${want} by admin` });
    res.json({ ok: true, balance: acct(email).balance });
  });

  app.put('/api/admin/credits/:email/unlimited', requireAdmin, async (req, res) => {
    const email = String(req.params.email || '').trim().toLowerCase();
    if (!email.includes('@')) return res.status(400).json({ error: 'Unknown email.' });
    await settings.setUnlimited(email, Boolean(req.body?.unlimited));
    res.json({ ok: true, unlimited: settings.getPayments().unlimited.includes(email) });
  });

  app.get('/api/admin/payments', requireAdmin, (req, res) => {
    res.json({ ...settings.getPaymentsPublic(), webhookUrl: `${origin(req)}/api/stripe/webhook`,
      packs: settings.getPayments().packs.map((k) => ({ credits: k.credits, price: (k.priceCents / 100).toFixed(2) })) });
  });

  app.put('/api/admin/payments', requireAdmin, wrap(async (req, res) => {
    const b = req.body || {};
    if (typeof b.stripeSecret === 'string' && b.stripeSecret.trim() && !/^(sk|rk)_(test|live)_/.test(b.stripeSecret.trim())) {
      throw new PayError(400, 'The Stripe secret key should start with sk_test_ or sk_live_.');
    }
    if (typeof b.webhookSecret === 'string' && b.webhookSecret.trim() && !/^whsec_/.test(b.webhookSecret.trim())) {
      throw new PayError(400, 'The webhook signing secret should start with whsec_.');
    }
    await settings.setPayments(b);
    const p = settings.getPayments();
    if (p.charging && !p.packs.length) throw new PayError(400, 'Saved, but add at least one pack so visitors can buy downloads.');
    res.json({ ok: true });
  }));

  return { checkDownload, chargeDownload, access };
};

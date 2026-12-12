// Settings changed from the admin page, stored in data/settings.json.
// Anything set here overrides the matching value in .env.
//  * Admin password: stored only as a salted scrypt hash.
//  * SMTP password: stored encrypted (AES-256-GCM, key derived from SESSION_SECRET), never sent back to the browser.
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

module.exports = function createSettings({ dataDir, secret }) {
  const FILE = path.join(dataDir, 'settings.json');
  const key = crypto.createHash('sha256').update('ptp-settings:' + secret).digest();
  let data = {};
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { data = {}; }

  let chain = Promise.resolve();
  const save = () => (chain = chain.then(async () => {
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = `${FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
    await fsp.rename(tmp, FILE);
  }));

  // ---------------------------------------------------------------- secrets
  function encrypt(plain) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  function decrypt(b64) {
    try {
      const buf = Buffer.from(b64, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    } catch {
      return ''; // e.g. SESSION_SECRET changed
    }
  }

  // ---------------------------------------------------------------- admin password
  const hashPassword = (pw) => {
    const salt = crypto.randomBytes(16);
    return `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
  };
  function verifyPassword(pw, envPassword) {
    if (data.adminPasswordHash) {
      const [salt, hash] = data.adminPasswordHash.split(':');
      const actual = crypto.scryptSync(String(pw), Buffer.from(salt, 'hex'), 32);
      const expected = Buffer.from(hash, 'hex');
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    if (!envPassword) return false;
    const a = crypto.createHash('sha256').update(String(pw)).digest();
    const b = crypto.createHash('sha256').update(envPassword).digest();
    return crypto.timingSafeEqual(a, b);
  }
  async function setAdminPassword(pw) {
    data.adminPasswordHash = hashPassword(pw);
    data.sessionVersion = (data.sessionVersion || 0) + 1; // signs out every other admin session
    data.adminPasswordChangedAt = new Date().toISOString();
    await save();
  }
  const sessionVersion = () => data.sessionVersion || 0;

  // ---------------------------------------------------------------- email (SMTP)
  const envSmtp = () => ({
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT) || 465,
    secure: (process.env.SMTP_SECURE || 'true') !== 'false',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
    fromName: process.env.MAIL_FROM_NAME || 'Phil Tang Photos',
  });
  /** Effective SMTP settings (saved settings over .env), including the password. Server-side only. */
  function getSmtp() {
    const s = { ...envSmtp(), ...(data.smtp || {}) };
    if (data.smtp?.passEncrypted) s.pass = decrypt(data.smtp.passEncrypted);
    delete s.passEncrypted;
    return s;
  }
  /** Same, safe to send to the admin page: no password. */
  function getSmtpPublic() {
    const { pass, ...rest } = getSmtp();
    return { ...rest, hasPassword: Boolean(pass), savedInSettings: Boolean(data.smtp) };
  }
  async function setSmtp(input) {
    const cur = data.smtp || {};
    const next = {
      host: String(input.host || '').trim(),
      port: Number(input.port) || 465,
      secure: Boolean(input.secure),
      user: String(input.user || '').trim(),
      from: String(input.from || '').trim(),
      fromName: String(input.fromName || '').trim() || 'Phil Tang Photos',
    };
    if (typeof input.pass === 'string' && input.pass !== '') next.passEncrypted = encrypt(input.pass.replace(/\s+/g, ''));
    else if (input.clearPass) next.passEncrypted = undefined;
    else next.passEncrypted = cur.passEncrypted || (envSmtp().pass ? encrypt(envSmtp().pass) : undefined);
    if (!next.passEncrypted) delete next.passEncrypted;
    data.smtp = next;
    await save();
  }

  // ---------------------------------------------------------------- paid downloads
  // Stripe keys: saved here (encrypted) or STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET in .env.
  const DEFAULT_PACKS = [{ id: 'p10', credits: 10, priceCents: 1000 }, { id: 'p30', credits: 30, priceCents: 2500 }];
  const normDomain = (d) => String(d || '').trim().toLowerCase().replace(/^.*@/, '').replace(/^\.+|\.+$/g, '');
  function getPayments() {
    const p = data.payments || {};
    return {
      charging: Boolean(p.charging),
      currency: p.currency || 'cad',
      packs: Array.isArray(p.packs) ? p.packs : DEFAULT_PACKS,
      freeDomains: Array.isArray(p.freeDomains) ? p.freeDomains : [],
      unlimited: Array.isArray(p.unlimited) ? p.unlimited : [],
      stripeSecret: p.stripeSecretEnc ? decrypt(p.stripeSecretEnc) : (process.env.STRIPE_SECRET_KEY || ''),
      webhookSecret: p.webhookSecretEnc ? decrypt(p.webhookSecretEnc) : (process.env.STRIPE_WEBHOOK_SECRET || ''),
    };
  }
  /** Safe for the admin page: no secrets, just whether they are set and test/live. */
  function getPaymentsPublic() {
    const { stripeSecret, webhookSecret, ...rest } = getPayments();
    const mode = /^(sk|rk)_live_/.test(stripeSecret) ? 'live' : /^(sk|rk)_test_/.test(stripeSecret) ? 'test' : '';
    return { ...rest, hasStripeKey: Boolean(stripeSecret), stripeMode: mode, hasWebhookSecret: Boolean(webhookSecret) };
  }
  async function setPayments(input) {
    const cur = data.payments || {};
    const next = {
      ...cur,
      charging: Boolean(input.charging),
      currency: /^[a-z]{3}$/i.test(input.currency || '') ? input.currency.toLowerCase() : 'cad',
      packs: (Array.isArray(input.packs) ? input.packs : [])
        .map((p, i) => ({ id: `p${i + 1}`, credits: Math.round(Number(p.credits)), priceCents: Math.round(Number(p.price) * 100) }))
        .filter((p) => p.credits > 0 && p.credits <= 10000 && p.priceCents >= 50 && p.priceCents <= 1000000)
        .slice(0, 5),
      freeDomains: [...new Set((Array.isArray(input.freeDomains) ? input.freeDomains : []).map(normDomain).filter((d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)))],
    };
    if (typeof input.stripeSecret === 'string' && input.stripeSecret.trim()) next.stripeSecretEnc = encrypt(input.stripeSecret.trim());
    if (input.clearStripeSecret) delete next.stripeSecretEnc;
    if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim()) next.webhookSecretEnc = encrypt(input.webhookSecret.trim());
    if (input.clearWebhookSecret) delete next.webhookSecretEnc;
    data.payments = next;
    await save();
  }
  async function setUnlimited(email, on) {
    const p = (data.payments ||= {});
    const list = new Set(Array.isArray(p.unlimited) ? p.unlimited : []);
    if (on) list.add(email); else list.delete(email);
    p.unlimited = [...list];
    await save();
  }

  return { verifyPassword, setAdminPassword, sessionVersion, getSmtp, getSmtpPublic, setSmtp, encrypt, decrypt,
    getPayments, getPaymentsPublic, setPayments, setUnlimited, normDomain };
};

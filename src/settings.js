// Settings changed from the admin page, stored in the D1 `docs` table under 'settings'.
// Anything set here overrides the matching Worker variable / secret.
//  * Admin password: stored only as a salted scrypt hash.
//  * SMTP password and Stripe keys: stored encrypted (AES-256-GCM, key derived from SESSION_SECRET).
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

// Admin-page sections the admin can open to power users (the Users list and site pages never are).
// The Visitors table's columns ('activity' is the Activity button). Power users see the ones an admin ticked.
/** A subscription costs from 1 to 10,000 dollars. */
export const planPriceOk = (v) => Number(v) >= 1 && Number(v) <= 10000;
export const VISITOR_COLUMNS = ['blocked', 'email', 'organizations', 'credits', 'unlimited', 'subscription', 'premium', 'firstSeen', 'lastSeen', 'albums', 'photos', 'videos', 'uniqueDownloads', 'downloads', 'activity'];
const NEED_EMAIL = ['blocked', 'organizations', 'credits', 'unlimited', 'subscription', 'premium', 'activity']; // they act on, or open, one visitor
export const POWER_SECTION_KEYS = ['links', 'visitors', 'summary', 'allowances', 'activity', 'email', 'tags', 'filetypes', 'social', 'photosDropbox', 'backup', 'payments'];
// File type names until the admin edits the list.
export const DEFAULT_FILE_TYPES = {
  jpg: 'Image', jpeg: 'Image', png: 'Image', gif: 'Image', webp: 'Image', heic: 'Image', heif: 'Image', bmp: 'Image', tif: 'Image', tiff: 'Image',
  raf: 'Raw photo', cr2: 'Raw photo', cr3: 'Raw photo', nef: 'Raw photo', arw: 'Raw photo', dng: 'Raw photo',
  mp4: 'Video', m4v: 'Video', mov: 'Video', avi: 'Video', webm: 'Video', '3gp': 'Video', mkv: 'Video',
  pdf: 'Document',
};

export async function loadSettings(env) {
  const row = await env.DB.prepare("SELECT value FROM docs WHERE name = 'settings'").first();
  let data = {};
  try { data = JSON.parse(row?.value || '{}') || {}; } catch { data = {}; }
  return createSettings(env, data);
}

export function createSettings(env, data) {
  const key = crypto.createHash('sha256').update('ptp-settings:' + (env.SESSION_SECRET || '')).digest();
  const save = () => env.DB.prepare(
    "INSERT INTO docs (name, value) VALUES ('settings', ?1) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
  ).bind(JSON.stringify(data)).run();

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
  // A stored "salt:hash" (from hashPassword) against a typed password.
  function checkPassword(pw, stored) {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const actual = crypto.scryptSync(String(pw), Buffer.from(salt, 'hex'), 32);
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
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
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT) || 465,
    secure: (env.SMTP_SECURE || 'true') !== 'false',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || env.SMTP_USER || '',
    fromName: env.MAIL_FROM_NAME || 'Phil Tang Photos',
  });
  /** Effective SMTP settings (saved settings over Worker secrets), including the password. Server-side only. */
  function getSmtp() {
    const s = { ...envSmtp(), ...(data.smtp || {}) };
    if (data.smtp?.passEncrypted) s.pass = decrypt(data.smtp.passEncrypted);
    delete s.passEncrypted;
    if (s.via !== 'smtp') s.via = 'cloudflare'; // see src/mail.js
    s.inbox ||= s.from; // where backups and Help messages go (blank = the Send from address)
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
      via: input.via === 'smtp' ? 'smtp' : 'cloudflare',
      host: String(input.host || '').trim(),
      port: Number(input.port) || 465,
      secure: Boolean(input.secure),
      user: String(input.user || '').trim(),
      from: String(input.from || '').trim(),
      inbox: String(input.inbox || '').trim(),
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
  // Stripe keys: saved here (encrypted) or STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET secrets.
  const DEFAULT_PACKS = [{ id: 'p10', credits: 10, priceCents: 1000 }, { id: 'p30', credits: 30, priceCents: 2500 }];
  const normDomain = (d) => String(d || '').trim().toLowerCase().replace(/^.*@/, '').replace(/^\.+|\.+$/g, '');
  const validDomain = (d) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d);
  /** Email domain rules: [{ domain, unlimited, downloads }]. Old saves kept a plain list of free domains (= unlimited). */
  function domainRulesOf(p) {
    if (Array.isArray(p.domainRules)) return p.domainRules;
    return (Array.isArray(p.freeDomains) ? p.freeDomains : []).map((domain) => ({ domain, unlimited: true, downloads: 0 }));
  }
  function cleanDomainRules(list) {
    const seen = new Set(), out = [];
    for (const r of Array.isArray(list) ? list : []) {
      const domain = normDomain(typeof r === 'string' ? r : r?.domain);
      if (!validDomain(domain) || seen.has(domain)) continue;
      seen.add(domain);
      const unlimited = typeof r === 'string' ? true : Boolean(r.unlimited);
      out.push({ domain, unlimited, downloads: unlimited ? 0 : Math.max(0, Math.min(10000, Math.round(Number(r.downloads)) || 0)) });
    }
    return out.slice(0, 500);
  }
  function getPayments() {
    const p = data.payments || {};
    return {
      charging: Boolean(p.charging),
      currency: p.currency || 'cad',
      packs: Array.isArray(p.packs) ? p.packs : DEFAULT_PACKS,
      domainRules: domainRulesOf(p),
      // Subscription Unlimited, sold per year, per month or both: each is switched on by itself.
      plans: { year: { on: Boolean(p.plan?.on), priceCents: p.plan?.priceCents || 20000 }, month: { on: Boolean(p.planMonth?.on), priceCents: p.planMonth?.priceCents || 2000 } },
      // Downloads every new visitor gets when they first sign in (unless a domain rule or an allowance says otherwise).
      welcomeDownloads: Number.isInteger(p.welcomeDownloads) ? p.welcomeDownloads : 5,
      stripeSecret: p.stripeSecretEnc ? decrypt(p.stripeSecretEnc) : (env.STRIPE_SECRET_KEY || ''),
      webhookSecret: p.webhookSecretEnc ? decrypt(p.webhookSecretEnc) : (env.STRIPE_WEBHOOK_SECRET || ''),
    };
  }
  /** Safe for the admin page: no secrets, just whether they are set and test/live. */
  function getPaymentsPublic() {
    const { stripeSecret, webhookSecret, ...rest } = getPayments();
    const mode = /^(sk|rk)_live_/.test(stripeSecret) ? 'live' : /^(sk|rk)_test_/.test(stripeSecret) ? 'test' : '';
    return { ...rest, hasStripeKey: Boolean(stripeSecret), stripeMode: mode, hasWebhookSecret: Boolean(webhookSecret) };
  }
  // The price has been checked by then (credits.js); one that is off keeps its old price if the new one makes no sense.
  const planOf = (p, was) => {
    if (!p) return was;
    const cents = Math.round(Number(p.price) * 100);
    return { on: Boolean(p.on), priceCents: planPriceOk(p.price) ? cents : was?.priceCents };
  };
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
      plan: planOf(input.plans?.year, cur.plan),
      planMonth: planOf(input.plans?.month, cur.planMonth),
      welcomeDownloads: input.welcomeDownloads === undefined ? cur.welcomeDownloads
        : Math.max(0, Math.min(1000, Math.round(Number(input.welcomeDownloads)) || 0)),
      domainRules: input.domainRules === undefined ? domainRulesOf(cur) : cleanDomainRules(input.domainRules),
    };
    delete next.freeDomains;
    if (typeof input.stripeSecret === 'string' && input.stripeSecret.trim()) next.stripeSecretEnc = encrypt(input.stripeSecret.trim());
    if (input.clearStripeSecret) delete next.stripeSecretEnc;
    if (typeof input.webhookSecret === 'string' && input.webhookSecret.trim()) next.webhookSecretEnc = encrypt(input.webhookSecret.trim());
    if (input.clearWebhookSecret) delete next.webhookSecretEnc;
    data.payments = next;
    await save();
  }

  // ---------------------------------------------------------------- Dropbox app for the photos
  // Connected from the admin page; overrides the DROPBOX_APP_KEY / _SECRET / _REFRESH_TOKEN secrets.
  function getDropboxPhotos() {
    const d = data.dropboxPhotos;
    if (!d?.refreshEnc) return null;
    return { appKey: d.appKey, appSecret: decrypt(d.appSecretEnc), refreshToken: decrypt(d.refreshEnc), connectedAt: d.connectedAt };
  }
  async function setDropboxPhotos(v) {
    if (v) data.dropboxPhotos = { appKey: v.appKey, appSecretEnc: encrypt(v.appSecret), refreshEnc: encrypt(v.refreshToken), connectedAt: new Date().toISOString() };
    else delete data.dropboxPhotos;
    await save();
  }

  // ---------------------------------------------------------------- social media accounts (Instagram, Facebook)
  // Each is { url, name }: shown on the site as its icon and name, linking to the account. Blank = not shown.
  const SOCIAL = {
    instagram: { hosts: /^(www\.)?instagram\.com$/i, base: 'https://www.instagram.com/', label: 'Instagram', handle: /^[A-Za-z0-9._]{1,30}$/ },
    facebook: { hosts: /^((www|m|web)\.)?(facebook|fb)\.com$/i, base: 'https://www.facebook.com/', label: 'Facebook', handle: /^[A-Za-z0-9.\-]{2,80}$/ },
  };
  /** "@name", "name" or a full link to the account → { url, handle }; throws a message if it isn't one. */
  function socialUrl(kind, raw) {
    const s = SOCIAL[kind], v = String(raw || '').trim();
    if (!v) return null;
    const bare = v.replace(/^@/, '');
    if (s.handle.test(bare)) return { url: s.base + bare, handle: bare };
    let u;
    try { u = new URL(/^https?:\/\//i.test(v) ? v : 'https://' + v); } catch { throw new Error(`Enter your ${s.label} name or a link to it.`); }
    if (!s.hosts.test(u.hostname) || u.pathname.length < 2) throw new Error(`The ${s.label} link must be to an account on ${s.base.replace('https://www.', '').replace(/\/$/, '')}.`);
    // Standard address, without tracking bits; Facebook profiles without a username keep their ?id=.
    const keepId = /\/profile\.php$/i.test(u.pathname) && u.searchParams.get('id');
    const path = u.pathname.replace(/\/+$/, '');
    const url = s.base.replace(/\/$/, '') + path + (keepId ? '?id=' + encodeURIComponent(keepId) : '');
    const handle = keepId ? '' : decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
    return { url, handle: handle || s.label };
  }
  const getSocial = () => ({ instagram: data.social?.instagram || null, facebook: data.social?.facebook || null });
  /** The configured ones, in display order, for the public site. */
  const getSocialPublic = () => Object.keys(SOCIAL).map((kind) => data.social?.[kind] && { kind, ...data.social[kind] }).filter(Boolean);
  async function setSocial(input) {
    const next = {};
    for (const kind of Object.keys(SOCIAL)) {
      const i = input?.[kind] || {};
      const r = socialUrl(kind, i.account);
      if (!r) continue;
      const name = String(i.name || '').trim().slice(0, 60) || (kind === 'instagram' ? '@' + r.handle : r.handle);
      next[kind] = { url: r.url, name };
    }
    if (Object.keys(next).length) data.social = next; else delete data.social;
    await save();
    return getSocial();
  }

  // ---------------------------------------------------------------- power users: which admin-page sections they see
  // Visitors shows when at least one of its columns does, and Activity when the Activity button does.
  const fromColumns = (k) => k === 'visitors' || k === 'activity';
  const getPowerVisitorColumns = () => {
    if (Array.isArray(data.powerVisitorColumns)) return data.powerVisitorColumns.filter((k) => VISITOR_COLUMNS.includes(k));
    const old = data.powerSections || []; // from before columns could be chosen: a checkbox for each of the two sections
    if (old.includes('visitors')) return VISITOR_COLUMNS.filter((k) => k !== 'premium' && k !== 'subscription' && (k !== 'activity' || old.includes('activity')));
    return old.includes('activity') ? ['email', 'activity'] : [];
  };
  async function setPowerVisitorColumns(keys) {
    const want = new Set(Array.isArray(keys) ? keys : []);
    if (NEED_EMAIL.some((k) => want.has(k))) want.add('email');
    data.powerVisitorColumns = VISITOR_COLUMNS.filter((k) => want.has(k));
    await save();
    return getPowerVisitorColumns();
  }
  const getPowerSections = () => {
    const cols = getPowerVisitorColumns(), on = Array.isArray(data.powerSections) ? data.powerSections : [];
    return POWER_SECTION_KEYS.filter((k) => (k === 'visitors' ? cols.length > 0 : k === 'activity' ? cols.includes('activity') : on.includes(k)));
  };
  async function setPowerSections(keys) {
    data.powerVisitorColumns = getPowerVisitorColumns(); // settled before the old checkboxes are dropped
    data.powerSections = POWER_SECTION_KEYS.filter((k) => !fromColumns(k) && Array.isArray(keys) && keys.includes(k));
    await save();
    return getPowerSections();
  }

  // ---------------------------------------------------------------- file types: a name for each file extension
  const getFileTypes = () => {
    const m = data.fileTypes && typeof data.fileTypes === 'object' ? data.fileTypes : DEFAULT_FILE_TYPES;
    return Object.fromEntries(Object.entries(m).sort(([a], [b]) => a.localeCompare(b)));
  };
  async function setFileTypes(input) {
    const out = {};
    for (const row of Array.isArray(input) ? input : []) {
      const ext = String(row?.ext || '').trim().toLowerCase().replace(/^\.+/, '');
      const name = String(row?.name || '').trim().replace(/\s+/g, ' ');
      if (!ext && !name) continue;
      if (!/^[a-z0-9]{1,10}$/.test(ext)) throw new Error(`"${row?.ext || ''}" isn't a file extension (letters and digits, like jpg).`);
      if (!name || name.length > 30) throw new Error(`Give .${ext} a name of up to 30 characters.`);
      if (out[ext]) throw new Error(`.${ext} is listed twice.`);
      out[ext] = name;
    }
    if (Object.keys(out).length > 200) throw new Error('Too many extensions (200 at most).');
    data.fileTypes = out;
    await save();
    return getFileTypes();
  }

  // ---------------------------------------------------------------- team tags
  const getTagging = () => ({ maxTeams: Number.isInteger(data.tagging?.maxTeams) ? data.tagging.maxTeams : 10 });
  async function setTagging(input) {
    const n = Math.round(Number(input?.maxTeams));
    if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('Enter a number of teams from 1 to 100.');
    data.tagging = { maxTeams: n };
    await save();
    return getTagging();
  }

  return { getPowerSections, setPowerSections, getPowerVisitorColumns, setPowerVisitorColumns, getFileTypes, setFileTypes, hashPassword, checkPassword, getTagging, setTagging, getDropboxPhotos, setDropboxPhotos, verifyPassword, setAdminPassword, sessionVersion, getSmtp, getSmtpPublic, setSmtp, encrypt, decrypt,
    getPayments, getPaymentsPublic, setPayments, normDomain, getSocial, getSocialPublic, setSocial };
}

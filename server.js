// Phil Tang Photos — small Express server.
//  * Public viewer:  GET /            (public/index.html)
//  * Admin page:     GET /admin       (public/admin.html, password protected API)
//  * Dropbox proxy:  /api/dropbox/*   renders shared-link folders/files without exposing the token
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const setupVisitors = require('./visitors');
const setupCredits = require('./credits');
const watermark = require('./watermark');
const createSettings = require('./settings');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env file: use real env vars */ }

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'links.json');
const THUMB_DIR = process.env.THUMB_DIR || path.join(__dirname, 'data', 'thumbs');
const settings = createSettings({ dataDir: path.dirname(DATA_FILE), secret: SESSION_SECRET });

const DBX = {
  appKey: process.env.DROPBOX_APP_KEY || '',
  appSecret: process.env.DROPBOX_APP_SECRET || '',
  refreshToken: process.env.DROPBOX_REFRESH_TOKEN || '',
  staticToken: process.env.DROPBOX_ACCESS_TOKEN || '',
};
const dropboxApiEnabled = Boolean(DBX.staticToken || (DBX.appKey && DBX.appSecret && DBX.refreshToken));

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) console.warn('[warn] ADMIN_EMAIL / ADMIN_PASSWORD are not set — the admin page will refuse all logins.');
if (!dropboxApiEnabled) console.warn('[warn] Dropbox API credentials are not set — the viewer will fall back to the Dropbox Embedder / open-in-Dropbox.');

// ---------------------------------------------------------------- storage
// eventName is no longer edited or shown; albums that have one keep it in links.json.
const FIELDS = ['alias', 'url', 'date', 'location', 'city', 'eventType', 'eventSubType', 'league'];
let links = [];

function loadLinks() {
  try {
    links = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(links)) links = [];
    // Older links had a home and an away team; they now have one list of teams.
    for (const l of links) {
      if ('homeTeam' in l || 'awayTeam' in l) {
        l.teams = cleanTeams([...(l.teams || []), l.homeTeam, l.awayTeam]);
        delete l.homeTeam; delete l.awayTeam;
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    links = [];
  }
}

let writeChain = Promise.resolve();
function saveLinks() {
  // Serialize writes and write atomically (temp file + rename).
  writeChain = writeChain.then(async () => {
    await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true });
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(links, null, 2));
    await fsp.rename(tmp, DATA_FILE);
  });
  return writeChain;
}

// Any number of teams; blanks and repeats (ignoring case) are dropped.
function cleanTeams(list) {
  const seen = new Set(), out = [];
  for (const t of Array.isArray(list) ? list : []) {
    const v = typeof t === 'string' ? t.trim().slice(0, 200) : '';
    if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); }
  }
  return out.slice(0, 50);
}

function cleanLink(body) {
  const out = {};
  for (const f of FIELDS) out[f] = typeof body?.[f] === 'string' ? body[f].trim() : '';
  out.teams = cleanTeams(body?.teams);
  const errors = [];
  if (!out.alias) errors.push('Alias is required.');
  if (!out.date) errors.push('Date is required.');
  if (!out.eventType) errors.push('Event type is required.');
  if (!out.location) errors.push('Location is required.');
  if (!out.city) errors.push('City is required.');
  if (!out.url) errors.push('Dropbox link is required.');
  else {
    let u;
    try { u = new URL(out.url); } catch { errors.push('Dropbox link is not a valid URL.'); }
    if (u && !(u.protocol === 'https:' && /(^|\.)dropbox\.com$/i.test(u.hostname))) {
      errors.push('Link must be an https://www.dropbox.com/… shared link.');
    }
  }
  if (out.date && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) errors.push('Date must be YYYY-MM-DD.');
  return { link: out, errors };
}

const sortLinks = () => links.sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.alias.localeCompare(b.alias));

// ---------------------------------------------------------------- admin auth
const COOKIE = 'ptp_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
// The signature includes the password "version", so changing the password signs out every other session.
// (Version 0 keeps the original format so existing sign-ins survive the upgrade.)
const sessionSig = (exp) => { const v = settings.sessionVersion(); return v ? sign(`admin:${exp}:v${v}`) : sign(exp); };
function makeSession() {
  const exp = String(Date.now() + SESSION_MS);
  return `${exp}.${sessionSig(exp)}`;
}
function validSession(token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig) return false;
  const a = Buffer.from(sig), b = Buffer.from(sessionSig(exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(exp) > Date.now();
}
function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function requireAdmin(req, res, next) {
  if (validSession(readCookie(req, COOKIE))) return next();
  res.status(401).json({ error: 'Not signed in.' });
}

// ---------------------------------------------------------------- Dropbox
let cachedToken = { value: DBX.staticToken, exp: DBX.staticToken ? Infinity : 0 };

async function dropboxToken() {
  if (cachedToken.value && cachedToken.exp > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: DBX.refreshToken,
      client_id: DBX.appKey,
      client_secret: DBX.appSecret,
    }),
  });
  if (!res.ok) throw new DropboxError(502, `Token refresh failed (${res.status}): ${await res.text()}`);
  const json = await res.json();
  cachedToken = { value: json.access_token, exp: Date.now() + json.expires_in * 1000 };
  return cachedToken.value;
}

class DropboxError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function dbxRpc(endpoint, body) {
  const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await dropboxToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new DropboxError(res.status === 409 ? (/shared_link_access_denied|restricted_content/.test(text) ? 403 : 404) : 502, `Dropbox ${endpoint}: ${text}`);
  return JSON.parse(text);
}

// The Dropbox-API-Arg header must be ASCII; escape everything else as \uXXXX.
const apiArg = (obj) => JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

async function dbxContent(endpoint, arg, extraHeaders = {}) {
  const res = await fetch(`https://content.dropboxapi.com/2/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await dropboxToken()}`, 'Dropbox-API-Arg': apiArg(arg), ...extraHeaders },
  });
  if (!res.ok && res.status !== 206) {
    const text = await res.text();
    throw new DropboxError(res.status === 409 ? (/shared_link_access_denied|restricted_content/.test(text) ? 403 : 404) : 502, `Dropbox ${endpoint}: ${text}`);
  }
  return res;
}

// Small in-memory cache for folder listings.
const listCache = new Map();
const LIST_TTL = 5 * 60 * 1000;

function normPath(p) {
  p = typeof p === 'string' ? p.trim() : '';
  if (!p || p === '/') return '';
  if (p.split('/').some((seg) => seg === '..')) throw new DropboxError(400, 'Bad path.');
  return p.startsWith('/') ? p : '/' + p;
}

function linkById(id) {
  const link = links.find((l) => l.id === id);
  if (!link) throw new DropboxError(404, 'Unknown link.');
  return link;
}

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|tiff?|heic|heif|cr2|cr3|nef|arw|dng|raf|orf|rw2)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|avi|mkv|3gp)$/i;
const kindOf = (name) => (IMAGE_EXT.test(name) ? 'image' : VIDEO_EXT.test(name) ? 'video' : 'file');

function shapeEntry(e, parentPath) {
  const p = `${parentPath}/${e.name}`;
  return e['.tag'] === 'folder'
    ? { type: 'folder', name: e.name, path: p }
    : { type: 'file', kind: kindOf(e.name), name: e.name, path: p, size: e.size, rev: e.rev, modified: e.client_modified || e.server_modified };
}

// A Dropbox shared link can have its own password (set in Dropbox). It's stored encrypted and sent with each Dropbox call.
const dropboxLinkPassword = (link) => (link.linkPasswordEnc ? settings.decrypt(link.linkPasswordEnc) : '');

async function listFolder(link, folderPath) {
  const pw = dropboxLinkPassword(link);
  const key = `${link.id}|${link.url}|${link.linkPasswordEnc || ''}|${folderPath}`;
  const hit = listCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;

  // A shared link may point at a single file rather than a folder.
  if (!folderPath) {
    const meta = await dbxRpc('sharing/get_shared_link_metadata', { url: link.url, ...(pw ? { link_password: pw } : {}) });
    if (meta['.tag'] === 'file') {
      const value = { root: 'file', entries: [{ type: 'file', kind: kindOf(meta.name), name: meta.name, path: '', size: meta.size, modified: meta.client_modified }] };
      listCache.set(key, { value, exp: Date.now() + LIST_TTL });
      return value;
    }
  }

  let page = await dbxRpc('files/list_folder', { path: folderPath, shared_link: { url: link.url, ...(pw ? { password: pw } : {}) }, limit: 2000 });
  const raw = [...page.entries];
  while (page.has_more && raw.length < 10000) {
    page = await dbxRpc('files/list_folder/continue', { cursor: page.cursor });
    raw.push(...page.entries);
  }
  const entries = raw
    .filter((e) => e['.tag'] === 'folder' || e['.tag'] === 'file')
    .map((e) => shapeEntry(e, folderPath))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'folder' ? -1 : 1));
  const value = { root: 'folder', entries };
  listCache.set(key, { value, exp: Date.now() + LIST_TTL });
  return value;
}

// ---------------------------------------------------------------- app
loadLinks();
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb', verify: (req, res, buf) => { req.rawBody = buf; } })); // raw copy for Stripe webhook signatures

const isAdmin = (req) => validSession(readCookie(req, COOKIE));
const { requireVisitor, track, reloadMail, testMail } = setupVisitors(app, { sign, readCookie, isAdmin, requireAdmin, settings, dataDir: path.dirname(DATA_FILE) });
const credits = setupCredits(app, { dataDir: path.dirname(DATA_FILE), settings, requireVisitor, requireAdmin, track });

// ---------------------------------------------------------------- album passwords
// An album with a password stays listed, but its photos only load for visitors who have entered it.
// The password is stored encrypted (so the admin can see it to pass it on); visitors who unlocked an album
// get it remembered in a signed cookie, tied to the password, so changing the password locks them out again.
const UNLOCK_COOKIE = 'ptp_albums';
const UNLOCK_MS = 180 * 24 * 60 * 60 * 1000;
const albumPassword = (link) => (link.passwordEnc ? settings.decrypt(link.passwordEnc) : '');
const unlockToken = (link) => `${link.id}:${sign(`album:${link.id}:${albumPassword(link)}`).slice(0, 12)}`;

function readUnlocked(req) {
  const raw = readCookie(req, UNLOCK_COOKIE);
  const dot = raw.lastIndexOf('.');
  if (dot < 0) return [];
  const body = raw.slice(0, dot), sig = raw.slice(dot + 1);
  const a = Buffer.from(sig), b = Buffer.from(sign(`albums:${body}`));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return [];
  return body.split(',').filter(Boolean);
}
const isUnlocked = (req, link) => !link.passwordEnc || req.isAdmin || readUnlocked(req).includes(unlockToken(link));

function requireUnlocked(req, res, next) {
  const link = links.find((l) => l.id === req.query.id);
  if (!link || isUnlocked(req, link)) return next(); // unknown ids are handled (404) by the route
  res.status(403).json({ error: 'This album needs a password.', locked: true });
}

// Visitors never receive the raw Dropbox link (they browse through /api/dropbox/*); only the admin does.
const publicLink = (req) => ({ id, alias, date, location, city, eventType, eventSubType, league, teams, passwordEnc }) =>
  ({ id, alias, date, location, city, eventType, eventSubType, league, teams: teams || [], ...(passwordEnc ? { locked: true, unlocked: isUnlocked(req, { id, passwordEnc }) } : {}) });
const adminLink = ({ passwordEnc, linkPasswordEnc, ...l }) => ({
  ...l,
  password: passwordEnc ? settings.decrypt(passwordEnc) : '',
  linkPassword: linkPasswordEnc ? settings.decrypt(linkPasswordEnc) : '',
});

const unlockTries = new Map(); // ip|album -> recent failed attempt times

app.get('/api/config', (req, res) => {
  res.json({ dropboxApi: dropboxApiEnabled, embedderKey: dropboxApiEnabled ? '' : DBX.appKey });
});

app.get('/api/links', requireVisitor, (req, res) => res.json(req.isAdmin ? links.map(adminLink) : links.map(publicLink(req))));

app.post('/api/links/:id/unlock', requireVisitor, (req, res) => {
  const link = links.find((l) => l.id === req.params.id);
  if (!link) return res.status(404).json({ error: 'Unknown album.' });
  if (!link.passwordEnc) return res.json({ ok: true });
  const key = `${req.ip}|${link.id}`;
  const recent = (unlockTries.get(key) || []).filter((t) => t > Date.now() - 10 * 60 * 1000);
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many tries. Please wait a few minutes and try again.' });
  const given = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  const expected = albumPassword(link); // '' only if it can't be decrypted (SESSION_SECRET changed): then nothing unlocks it
  if (!given || !expected || !safeEqual(given, expected)) {
    recent.push(Date.now());
    unlockTries.set(key, recent);
    return res.status(400).json({ error: 'That password is not right.' });
  }
  unlockTries.delete(key);
  const tokens = readUnlocked(req).filter((t) => !t.startsWith(link.id + ':'));
  tokens.push(unlockToken(link));
  const body = tokens.slice(-60).join(',');
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${UNLOCK_COOKIE}=${encodeURIComponent(`${body}.${sign(`albums:${body}`)}`)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${UNLOCK_MS / 1000}${secure}`);
  track(req, 'unlock_album', link, '');
  res.json({ ok: true });
});

// --- admin
app.post('/api/admin/login', (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const pw = typeof req.body?.password === 'string' ? req.body.password : '';
  const emailOk = safeEqual(email, ADMIN_EMAIL);
  const pwOk = settings.verifyPassword(pw, ADMIN_PASSWORD);
  if (!ADMIN_EMAIL || !emailOk || !pwOk) return res.status(401).json({ error: 'Wrong email or password.' });
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeSession())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
});
app.get('/api/admin/me', (req, res) => res.json({ signedIn: validSession(readCookie(req, COOKIE)) }));

// --- admin settings
function setAdminCookie(req, res) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeSession())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
}

app.post('/api/admin/password', requireAdmin, async (req, res) => {
  const current = typeof req.body?.current === 'string' ? req.body.current : '';
  const next = typeof req.body?.next === 'string' ? req.body.next : '';
  if (!settings.verifyPassword(current, ADMIN_PASSWORD)) return res.status(400).json({ error: 'Current password is wrong.' });
  if (next.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  if (next === current) return res.status(400).json({ error: 'New password must be different from the current one.' });
  await settings.setAdminPassword(next);
  setAdminCookie(req, res); // keep this browser signed in; other sessions are signed out
  res.json({ ok: true });
});

app.get('/api/admin/email-settings', requireAdmin, (req, res) => res.json(settings.getSmtpPublic()));

app.put('/api/admin/email-settings', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const errors = [];
  if (!String(b.host || '').trim()) errors.push('SMTP server is required.');
  const port = Number(b.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('Port must be a number from 1 to 65535.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.from || '').trim())) errors.push('"Send from" must be an email address.');
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  await settings.setSmtp(b);
  const check = await reloadMail();
  res.json({ ok: true, settings: settings.getSmtpPublic(), check });
});

app.post('/api/admin/email-settings/test', requireAdmin, async (req, res) => res.json(await testMail()));

// What's in the admin form's password box is the album's password; blank means no password.
function setLinkPassword(record, pw) {
  const value = typeof pw === 'string' ? pw.trim().slice(0, 200) : '';
  if (value) record.passwordEnc = settings.encrypt(value);
  else delete record.passwordEnc;
}

// Before saving, ask Dropbox whether it will open the link with this password (or with none).
// Only a clear "access denied" stops the save; if Dropbox can't be reached the link is saved anyway.
async function checkDropboxLinkPassword(url, pw) {
  if (!dropboxApiEnabled) return '';
  try {
    await dbxRpc('sharing/get_shared_link_metadata', { url, ...(pw ? { link_password: pw } : {}) });
    return '';
  } catch (err) {
    if (err instanceof DropboxError && err.status === 403) {
      return pw ? 'Dropbox says that link password is wrong.' : 'This Dropbox link is password protected. Enter its password in "Dropbox link password".';
    }
    return '';
  }
}

// The Dropbox link's own password, for shared links that have one; blank means none.
function setDropboxLinkPassword(record, pw) {
  const value = typeof pw === 'string' ? pw.slice(0, 200) : '';
  if (value) record.linkPasswordEnc = settings.encrypt(value);
  else delete record.linkPasswordEnc;
}

app.post('/api/admin/links', requireAdmin, async (req, res) => {
  const { link, errors } = cleanLink(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  const pwProblem = await checkDropboxLinkPassword(link.url, typeof req.body?.linkPassword === 'string' ? req.body.linkPassword : '');
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  const record = { id: crypto.randomUUID(), ...link, createdAt: new Date().toISOString() };
  setLinkPassword(record, req.body?.password);
  setDropboxLinkPassword(record, req.body?.linkPassword);
  links.push(record);
  sortLinks();
  await saveLinks();
  res.status(201).json(adminLink(record));
});

app.put('/api/admin/links/:id', requireAdmin, async (req, res) => {
  const existing = links.find((l) => l.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'Not found.' });
  const { link, errors } = cleanLink(req.body);
  if (errors.length) return res.status(400).json({ error: errors.join(' ') });
  const pwProblem = await checkDropboxLinkPassword(link.url, typeof req.body?.linkPassword === 'string' ? req.body.linkPassword : '');
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  Object.assign(existing, link, { updatedAt: new Date().toISOString() });
  setLinkPassword(existing, req.body?.password);
  setDropboxLinkPassword(existing, req.body?.linkPassword);
  sortLinks();
  await saveLinks();
  res.json(adminLink(existing));
});

app.delete('/api/admin/links/:id', requireAdmin, async (req, res) => {
  const i = links.findIndex((l) => l.id === req.params.id);
  if (i < 0) return res.status(404).json({ error: 'Not found.' });
  links.splice(i, 1);
  await saveLinks();
  res.json({ ok: true });
});

// --- Dropbox proxy (only for links stored in our list)
const wrap = (fn) => (req, res) => fn(req, res).catch((err) => {
  const status = err instanceof DropboxError ? err.status : 500;
  if (status >= 500) console.error(err);
  const message = status === 404 ? 'Not found in Dropbox (the link may have expired or been removed).'
    : status === 403 ? 'Dropbox wouldn\'t open this album: its link password is missing or wrong.'
    : 'Dropbox request failed.';
  if (!res.headersSent) res.status(status).json({ error: message });
  else res.end();
});

function requireDropbox(req, res, next) {
  if (dropboxApiEnabled) return next();
  res.status(503).json({ error: 'Dropbox API is not configured on the server.' });
}

app.get('/api/dropbox/list', requireVisitor, requireUnlocked, requireDropbox, wrap(async (req, res) => {
  const link = linkById(req.query.id);
  const p = normPath(req.query.path);
  const result = await listFolder(link, p);
  track(req, p ? 'open_folder' : 'open_album', link, p);
  res.json(result);
}));

app.get('/api/dropbox/thumb', requireVisitor, requireUnlocked, requireDropbox, wrap(async (req, res) => {
  const link = linkById(req.query.id);
  const size = ['w256h256', 'w480h320', 'w640h480', 'w960h640', 'w1024h768', 'w2048h1536'].includes(req.query.size) ? req.query.size : 'w480h320';
  const p = normPath(req.query.path);
  const resource = { '.tag': 'link', url: link.url };
  const linkPw = dropboxLinkPassword(link);
  if (linkPw) resource.password = linkPw;
  if (p) resource.path = p;
  // Disk cache: each thumbnail is fetched from Dropbox once. `v` (file rev) busts it when a file changes.
  const rev = typeof req.query.v === 'string' ? req.query.v.slice(0, 64) : '';
  // Watermarked previews are cached under their own key, so changing the watermark redraws them.
  const wm = watermark.enabled ? watermark.VERSION : 'plain';
  const key = crypto.createHash('sha256').update(`${link.url}|${p}|${size}|${rev}|${wm}`).digest('hex');
  const file = path.join(THUMB_DIR, key.slice(0, 2), key + '.jpg');
  // The large size is what the full-screen viewer shows, so each one counts as a photo view.
  const isView = size === 'w2048h1536' && !req.query.pre;
  if (isView) track(req, 'view_photo', link, p);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', isView ? 'private, no-cache' : 'private, max-age=86400');
  try { return res.end(await fsp.readFile(file)); } catch { /* not cached yet */ }
  const upstream = await dbxContent('files/get_thumbnail_v2', { resource, format: 'jpeg', size, mode: 'fitone_bestfit' });
  const buf = await watermark.addWatermark(Buffer.from(await upstream.arrayBuffer()));
  res.end(buf);
  fsp.mkdir(path.dirname(file), { recursive: true }).then(() => fsp.writeFile(file, buf)).catch((e) => console.warn('thumb cache write failed', e.message));
}));

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', pdf: 'application/pdf',
};

// Would downloading this file use a credit? (The visitor page asks before starting a download.)
app.get('/api/credits/check', requireVisitor, requireUnlocked, wrap(async (req, res) => {
  res.json(credits.checkDownload(req, linkById(req.query.id), normPath(req.query.path)));
}));

app.get('/api/dropbox/file', requireVisitor, requireUnlocked, requireDropbox, wrap(async (req, res) => {
  const link = linkById(req.query.id);
  const p = normPath(req.query.path);
  const range = typeof req.headers.range === 'string' ? req.headers.range : '';
  // Paid downloads: an original file costs a credit unless it's a video being played (streamed) in the viewer.
  const isOriginal = Boolean(req.query.download) || !VIDEO_EXT.test(p);
  if (isOriginal) {
    const check = credits.checkDownload(req, link, p);
    if (!check.allowed) return res.status(402).json({ error: 'You have no downloads left. Buy more to download this file.', needCredits: true });
  }
  if (req.query.download) track(req, 'download', link, p);
  else if (VIDEO_EXT.test(p)) { if (!range || /^bytes=0-/.test(range)) track(req, 'play_video', link, p); } // videos fetch in many ranged parts
  else track(req, 'open_file', link, p);
  const arg = { url: link.url };
  if (p) arg.path = p;
  const linkPw = dropboxLinkPassword(link);
  if (linkPw) arg.link_password = linkPw;
  const headers = {};
  if (typeof req.headers.range === 'string') headers.Range = req.headers.range;
  const upstream = await dbxContent('sharing/get_shared_link_file', arg, headers);
  if (isOriginal && upstream.ok) credits.chargeDownload(req, link, p); // only once Dropbox is actually sending it

  let name = p.split('/').pop();
  try { name = JSON.parse(upstream.headers.get('dropbox-api-result') || '{}').name || name; } catch { /* ignore */ }
  const ext = (name.split('.').pop() || '').toLowerCase();
  res.status(upstream.status);
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  const disposition = req.query.download ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(name)}`);

  const { Readable } = require('node:stream');
  const body = Readable.fromWeb(upstream.body);
  req.on('close', () => body.destroy());
  body.pipe(res);
}));

// --- pages & static files
app.use('/vendor/flatpickr', express.static(path.join(__dirname, 'node_modules', 'flatpickr', 'dist')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => console.log(`Phil Tang Photos running at http://localhost:${PORT}  (admin: /admin)`));

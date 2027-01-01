// Phil Tang Photos — Cloudflare Worker.
//  * Pages and static files (public/) are served by Workers static assets: / is index.html, /admin is admin.html.
//  * /api/* is handled here. Data lives in D1 (binding DB); previews are watermarked with Cloudflare Images (binding IMAGES).
//  * Dropbox proxy: /api/dropbox/* shows album folders and files without exposing the token.
import { Hono } from 'hono';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { loadSettings, POWER_SECTION_KEYS, VISITOR_COLUMNS } from './settings.js';
import setupVisitors, { periodStart, clientIp, secureFlag, hitCount, addHit, clearHits } from './visitors.js';
import { EMAIL_RE } from './visitors.js';
import { testMail, mailStats } from './mail.js';
import setupCredits from './credits.js';
import setupTerms from './terms.js';
import { sponsorList } from './support.js';
import { DEFAULT_HOWTO } from './howto-text.js';
import { ADMIN_HOWTO } from './howto-admin.js';
import { addWatermark, WM_TILED_VERSION } from './watermark.js';
const PLAIN_VERSION = 'plain1'; // grid thumbnails: no burned-in watermark (drawn over them in the page)
import * as previews from './previews.js';
import { sendBackup, runScheduled, mailer } from './backup.js';
import * as dbxBackup from './dropbox-backup.js';
import setupAlerts, { albumAdded } from './alerts.js';
import setupLogos from './logos.js';
import setupMaker, { isReserved, isReservedName, previewPath, PREVIEW_DIR } from './maker.js';
import setupFaces, { purgeFaces } from './faceprep.js';

const app = new Hono();
const body = (c) => c.req.json().catch(() => ({}));

// ---------------------------------------------------------------- signing (SESSION_SECRET)
let signer = { secret: null, sign: null };
function signFor(env) {
  if (signer.secret !== env.SESSION_SECRET) {
    if (!env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set.');
    const secret = env.SESSION_SECRET;
    signer = { secret, sign: (value) => crypto.createHmac('sha256', secret).update(value).digest('base64url') };
  }
  return signer.sign;
}
// Routes are registered once, but the secret comes from env per request: sign through the current one.
let currentSign = null;
const sign = (v) => currentSign(v);

function readCookie(c, name) {
  for (const part of (c.req.header('cookie') || '').split(';')) {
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

// ---------------------------------------------------------------- admin auth
const COOKIE = 'ptp_admin';
const SESSION_MS = 12 * 60 * 60 * 1000;
// The signature includes the password "version", so changing the password signs out every other session.
const sessionSig = (settings, exp) => { const v = settings.sessionVersion(); return v ? sign(`admin:${exp}:v${v}`) : sign(exp); };
function makeSession(settings) {
  const exp = String(Date.now() + SESSION_MS);
  return `${exp}.${sessionSig(settings, exp)}`;
}
function validSession(settings, token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig) return false;
  const a = Buffer.from(sig), b = Buffer.from(sessionSig(settings, exp));
  return a.length === b.length && crypto.timingSafeEqual(a, b) && Number(exp) > Date.now();
}
function setAdminCookie(c) {
  c.header('Set-Cookie', `${COOKIE}=${encodeURIComponent(makeSession(c.get('settings')))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secureFlag(c)}`);
}
async function requireAdmin(c, next) {
  if (c.get('isAdmin')) return next();
  return c.json({ error: 'Not signed in.' }, 401);
}

// ---------------------------------------------------------------- power users and extra admins (table users)
// The site owner signs in with ADMIN_EMAIL + the admin password (cookie ptp_admin). People the admin adds to the
// Users list confirm their email, set their own password, and then get a ptp_user cookie: role 'admin' has the same
// rights as the owner; role 'power' can tag teams and sees the admin-page sections the admin opened to power users.
const USER_COOKIE = 'ptp_user';
const USER_SESSION_MS = { power: 30 * 864e5, admin: SESSION_MS };
const SETUP_MS = 30 * 60 * 1000; // after confirming their email, this long to set a password
const b64u = (s) => Buffer.from(s).toString('base64url');
const normEmail = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
function userToken(email, role, v) {
  const b = `${b64u(email)}.${Date.now() + USER_SESSION_MS[role]}`;
  return `${b}.${sign(`user:${b}:${v}`)}`;
}
function setUserCookie(c, email, role, v) {
  c.header('Set-Cookie', `${USER_COOKIE}=${userToken(email, role, v)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${USER_SESSION_MS[role] / 1000}${secureFlag(c)}`, { append: true });
}
const clearUserCookie = (c) => c.header('Set-Cookie', `${USER_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, { append: true });
async function readUser(c, token) {
  const [e, exp, sig] = String(token || '').split('.');
  if (!e || !exp || !sig || Number(exp) < Date.now()) return null;
  const email = Buffer.from(e, 'base64url').toString();
  const row = await c.env.DB.prepare('SELECT role, session_v, pw_hash FROM users WHERE email = ?1').bind(email).first();
  if (!row?.pw_hash) return null;
  const a = Buffer.from(sig), b = Buffer.from(sign(`user:${e}.${exp}:${row.session_v}`));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? { email, role: row.role } : null;
}
// A short-lived pass, given after the email code is confirmed, to set a password.
const setupToken = (email) => { const b = `${b64u(email)}.${Date.now() + SETUP_MS}`; return `${b}.${sign(`setup:${b}`)}`; };
function readSetupToken(token) {
  const [e, exp, sig] = String(token || '').split('.');
  if (!e || !exp || !sig || Number(exp) < Date.now()) return '';
  const a = Buffer.from(sig), b = Buffer.from(sign(`setup:${e}.${exp}`));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Buffer.from(e, 'base64url').toString() : '';
}
// Strong enough: 12+ characters, three of four kinds, not the email name, no long runs, no common words.
function passwordProblem(pw, email) {
  if (typeof pw !== 'string' || pw.length < 12) return 'Use at least 12 characters.';
  if (pw.length > 200) return 'Use at most 200 characters.';
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (kinds < 3) return 'Mix at least three of: lowercase letters, capitals, numbers, symbols.';
  const name = String(email || '').split('@')[0].toLowerCase();
  if (name.length >= 4 && pw.toLowerCase().includes(name)) return "Don't use your email name in the password.";
  if (/(.)\1{3,}/.test(pw)) return "Don't repeat the same character four or more times.";
  if (/password|qwerty|123456|abcdef|letmein|welcome|philtang/i.test(pw.replace(/[^a-z0-9]/gi, ''))) return 'Avoid common words and sequences like "password" or "123456".';
  return '';
}
// Who may do what.
const canTag = (c) => Boolean(c.get('isAdmin') || c.get('isPower'));
const canSection = (c, key) => Boolean(c.get('isAdmin') || (c.get('isPower') && c.get('settings').getPowerSections().includes(key)));
const requireSection = (key) => async (c, next) => {
  if (canSection(c, key)) return next();
  return c.get('isPower') ? c.json({ error: 'This part of the admin page is not open to power users.' }, 403) : c.json({ error: 'Not signed in.' }, 401);
};
// The Visitors table's columns this person may see (and, for Block, Organizations, Downloads left, Unlimited and Premium, change).
const visitorColumns = (c) => (c.get('isAdmin') ? VISITOR_COLUMNS : c.get('isPower') ? c.get('settings').getPowerVisitorColumns() : []);
const requireVisitorColumn = (key) => async (c, next) => (visitorColumns(c).includes(key) ? next()
  : c.get('isPower') ? c.json({ error: 'This part of the Visitors table is not open to power users.' }, 403) : c.json({ error: 'Not signed in.' }, 401));
const requireAnySection = (...keys) => async (c, next) => (keys.some((k) => canSection(c, k)) ? next() : requireSection(keys[0])(c, next));
async function requireTagger(c, next) {
  if (canTag(c)) return next();
  return c.json({ error: 'Only power users and admins can tag teams.' }, 403);
}

// Every API request, and the main page: settings (one D1 read) and who is asking.
for (const path of ['/', '/api/*']) app.use(path, async (c, next) => {
  currentSign = signFor(c.env);
  const settings = await loadSettings(c.env);
  c.set('settings', settings);
  currentDbx = settings.getDropboxPhotos();
  c.set('isAdmin', validSession(settings, readCookie(c, COOKIE)));
  if (c.get('isAdmin')) c.set('role', 'owner');
  else if (readCookie(c, USER_COOKIE)) {
    const u = await readUser(c, readCookie(c, USER_COOKIE));
    if (u) {
      c.set('userEmail', u.email);
      c.set('role', u.role);
      if (u.role === 'admin') c.set('isAdmin', true); else c.set('isPower', true);
    }
  }
  await next();
});

// ---------------------------------------------------------------- links (albums)
// eventName is no longer edited or shown; albums that have one keep it.
const FIELDS = ['alias', 'folder', 'date', 'location', 'city', 'eventType', 'eventSubType', 'league'];

// Every request (each thumbnail too) needs the album list, so each Worker instance keeps it in memory.
// A one-row version stamp in docs says when it changed: any save or delete writes a new stamp, and every
// instance reloads the list when the stamp it sees differs (reading all albums each time used up D1's daily reads).
const LINKS_VERSION = 'links_version';
const LINKS_MAX_AGE = 10 * 60 * 1000; // reload now and then anyway (e.g. after a change made straight in the database)
let linksMem = { version: null, links: null, at: 0 };

async function getLinks(c) {
  if (!c.get('links')) {
    const db = c.env.DB;
    const version = (await db.prepare('SELECT value FROM docs WHERE name = ?1').bind(LINKS_VERSION).first('value')) || '';
    if (!linksMem.links || linksMem.version !== version || Date.now() - linksMem.at > LINKS_MAX_AGE) {
      const { results } = await db.prepare('SELECT data FROM links').all();
      const links = results.map((r) => JSON.parse(r.data));
      links.sort((a, b) => (b.date || '').localeCompare(a.date || '') || (a.alias || '').localeCompare(b.alias || ''));
      linksMem = { version, links, at: Date.now() };
    }
    c.set('links', structuredClone(linksMem.links)); // a copy: routes change the objects before saving them
  }
  return c.get('links');
}
const bumpLinksVersion = (db) => db.prepare('INSERT INTO docs (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
  .bind(LINKS_VERSION, crypto.randomUUID());
async function saveLink(c, link) {
  const db = c.env.DB;
  await db.batch([
    db.prepare('INSERT INTO links (id, data) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET data = excluded.data').bind(link.id, JSON.stringify(link)),
    bumpLinksVersion(db),
  ]);
  linksMem.links = null;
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

function cleanLink(b) {
  const out = {};
  for (const f of FIELDS) out[f] = typeof b?.[f] === 'string' ? b[f].trim() : '';
  out.teams = cleanTeams(b?.teams);
  const errors = [];
  if (!out.alias) errors.push('Alias is required.');
  if (!out.date) errors.push('Date is required.');
  if (!out.eventType) errors.push('Event type is required.');
  if (!out.league) errors.push('League is required.');
  if (!out.location) errors.push('Location is required.');
  if (!out.city) errors.push('City is required.');
  // An album is a folder in the connected Dropbox account.
  out.folder = '/' + out.folder.replace(/\\/g, '/').split('/').map((s) => s.trim()).filter(Boolean).join('/');
  if (out.folder === '/') errors.push('A Dropbox folder is required.');
  if (out.folder.split('/').some((s) => s === '..' || s === '.')) errors.push('That folder path is not valid.');
  if (out.date && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) errors.push('Date must be YYYY-MM-DD.');
  return { link: out, errors };
}

// ---------------------------------------------------------------- Dropbox
// The Dropbox app connected from the admin page (set per request by the /api middleware from settings) wins over
// the DROPBOX_* secrets.
let currentDbx = null;
const dbxConfig = (env) => (currentDbx?.appKey && currentDbx.appSecret && currentDbx.refreshToken
  ? { appKey: currentDbx.appKey, appSecret: currentDbx.appSecret, refreshToken: currentDbx.refreshToken, staticToken: '', fromAdmin: true }
  : {
    appKey: env.DROPBOX_APP_KEY || '',
    appSecret: env.DROPBOX_APP_SECRET || '',
    refreshToken: env.DROPBOX_REFRESH_TOKEN || '',
    staticToken: env.DROPBOX_ACCESS_TOKEN || '',
  });
const dropboxApiEnabled = (env) => { const d = dbxConfig(env); return Boolean(d.staticToken || (d.appKey && d.appSecret && d.refreshToken)); };

class DropboxError extends Error {
  // upstream: what Dropbox itself answered (429 = slow down, for retryAfter seconds).
  constructor(status, message, res = null) { super(message); this.status = status; this.upstream = res?.status || 0; this.retryAfter = Number(res?.headers.get('retry-after')) || 0; }
}

let cachedToken = { value: '', exp: 0, for: '' }; // per Worker instance
async function dropboxToken(env) {
  const DBX = dbxConfig(env);
  if (DBX.staticToken) return DBX.staticToken;
  if (cachedToken.value && cachedToken.for === DBX.refreshToken && cachedToken.exp > Date.now() + 60_000) return cachedToken.value;
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: DBX.refreshToken, client_id: DBX.appKey, client_secret: DBX.appSecret }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.error(`Dropbox sign-in failed (${res.status}): ${text}`);
    throw new DropboxError(502, /app is disabled/.test(text)
      ? 'Dropbox has disabled the app this site uses. Connect a new Dropbox app in the admin page.'
      : `Dropbox sign-in failed (${res.status}).`);
  }
  const json = await res.json();
  cachedToken = { value: json.access_token, exp: Date.now() + json.expires_in * 1000, for: DBX.refreshToken };
  return cachedToken.value;
}

const dbxStatus = (status) => (status === 409 ? 404 : 502);

async function dbxRpc(env, endpoint, payload) {
  const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await dropboxToken(env)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new DropboxError(dbxStatus(res.status), `Dropbox ${endpoint}: ${text}`, res);
  return JSON.parse(text);
}

// The Dropbox-API-Arg header must be ASCII; escape everything else as \uXXXX.
const apiArg = (obj) => JSON.stringify(obj).replace(/[\u007f-￿]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

async function dbxContent(env, endpoint, arg, extraHeaders = {}, bytes = undefined) {
  const res = await fetch(`https://content.dropboxapi.com/2/${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await dropboxToken(env)}`, 'Dropbox-API-Arg': apiArg(arg), ...extraHeaders },
    ...(bytes ? { body: bytes } : {}),
  });
  if (!res.ok && res.status !== 206) {
    const text = await res.text();
    throw new DropboxError(dbxStatus(res.status), `Dropbox ${endpoint}: ${text}`, res);
  }
  return res;
}

// Small per-instance cache for folder listings.
const listCache = new Map();
const LIST_TTL = 5 * 60 * 1000;

function normPath(p) {
  p = typeof p === 'string' ? p.trim() : '';
  if (!p || p === '/') return '';
  if (p.split('/').some((seg) => seg === '..')) throw new DropboxError(400, 'Bad path.');
  return p.startsWith('/') ? p : '/' + p;
}

async function linkById(c, id) {
  const link = (await getLinks(c)).find((l) => l.id === id);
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

// An album's files live in a folder of the connected Dropbox account. linkSource is part of the preview keys.
const linkSource = (link) => `folder:${link.folder}`;
const inFolder = (link, p) => `${link.folder}${p}`; // p is '' or starts with '/'

async function listFolder(c, link, folderPath) {
  const env = c.env;
  const key = `${link.id}|${linkSource(link)}|${folderPath}`;
  const hit = listCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  if (listCache.size > 500) listCache.clear();

  let page = await dbxRpc(env, 'files/list_folder', { path: inFolder(link, folderPath), limit: 2000 });
  const raw = [...page.entries];
  while (page.has_more && raw.length < 10000) {
    page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
    raw.push(...page.entries);
  }
  const entries = raw
    .filter((e) => (e['.tag'] === 'folder' && !isReservedName(e.name)) || e['.tag'] === 'file') // no preview or thumbnails folders
    .map((e) => shapeEntry(e, folderPath))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, undefined, { numeric: true }) : a.type === 'folder' ? -1 : 1));
  const value = { root: 'folder', entries };
  listCache.set(key, { value, exp: Date.now() + LIST_TTL });
  return value;
}

// Every photo and video under a folder of the album, subfolders included (for slide shows).
async function listMedia(c, link, folderPath) {
  const env = c.env, key = `media|${link.id}|${linkSource(link)}|${folderPath}`;
  const hit = listCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  if (listCache.size > 500) listCache.clear();
  let page = await dbxRpc(env, 'files/list_folder', { path: inFolder(link, folderPath), recursive: true, limit: 2000 });
  const raw = [...page.entries];
  while (page.has_more && raw.length < 40000) { // previews are in the list too
    page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
    raw.push(...page.entries);
  }
  // Only the last part of path_display is sure to have the right capitals, so each folder's own name is used: the paths
  // then match the ones the album listing gives (and so do the stored previews).
  const base = inFolder(link, folderPath).toLowerCase();
  const names = new Map(raw.filter((e) => e['.tag'] === 'folder').map((e) => [e.path_lower, e.name]));
  const parentOf = (lower) => {
    let at = base, out = folderPath;
    for (const seg of lower.slice(base.length).split('/').filter(Boolean).slice(0, -1)) { at += '/' + seg; out += '/' + (names.get(at) || seg); }
    return out;
  };
  const value = raw.filter((e) => e['.tag'] === 'file' && kindOf(e.name) !== 'file' && !isReserved(e.path_lower.slice(base.length))).map((e) => {
    const { kind, name, path, size, rev, modified } = shapeEntry(e, parentOf(e.path_lower));
    return { kind, name, path, size, rev, modified };
  });
  listCache.set(key, { value, exp: Date.now() + LIST_TTL });
  return value;
}

// ---------------------------------------------------------------- visitors & credits
// `credits` is set up just below; the visitor code only calls this after a sign-in, by which time it exists.
const { requireVisitor, track } = setupVisitors(app, { sign, readCookie, requireAdmin, requireSection, requireVisitorColumn, visitorColumns, onFirstSignIn: (c, email) => credits.onFirstSignIn(c, email),
  roleInfo: (c, email) => roleInfo(c, email), afterVerify: (c, email) => afterVerify(c, email) });
const terms = setupTerms(app, { requireVisitor, requireAdmin, track });
const credits = setupCredits(app, { terms, requireVisitor, requireAdmin, requireSection, canSection, requireVisitorColumn, visitorColumns, track });
setupAlerts(app, { requireVisitor, requireAdmin, track, mailer });

// ---------------------------------------------------------------- album passwords
// An album with a password stays listed, but its photos only load for visitors who have entered it.
// The password is stored encrypted (so the admin can see it to pass it on); visitors who unlocked an album
// get it remembered in a signed cookie, tied to the password, so changing the password locks them out again.
const UNLOCK_COOKIE = 'ptp_albums';
const UNLOCK_MS = 180 * 24 * 60 * 60 * 1000;
const albumPassword = (c, link) => (link.passwordEnc ? c.get('settings').decrypt(link.passwordEnc) : '');
const unlockToken = (c, link) => `${link.id}:${sign(`album:${link.id}:${albumPassword(c, link)}`).slice(0, 12)}`;

function readUnlocked(c) {
  const raw = readCookie(c, UNLOCK_COOKIE);
  const dot = raw.lastIndexOf('.');
  if (dot < 0) return [];
  const b = raw.slice(0, dot), sig = raw.slice(dot + 1);
  const x = Buffer.from(sig), y = Buffer.from(sign(`albums:${b}`));
  if (x.length !== y.length || !crypto.timingSafeEqual(x, y)) return [];
  return b.split(',').filter(Boolean);
}
// Visitors in one of the album's permitted organizations (set on the visitor in the admin's Visitors table) skip the password.
const orgPass = (c, link) => {
  if (!link.orgs?.length) return false;
  const mine = new Set((c.get('visitorOrgs') || []).map((o) => o.toLowerCase()));
  return link.orgs.some((o) => mine.has(o.toLowerCase()));
};
const isUnlocked = (c, link) => !link.passwordEnc || c.get('isAdmin') || orgPass(c, link) || readUnlocked(c).includes(unlockToken(c, link));

async function requireUnlocked(c, next) {
  const link = (await getLinks(c)).find((l) => l.id === c.req.query('id'));
  if (!link || isUnlocked(c, link)) return next(); // unknown ids are handled (404) by the route
  return c.json({ error: 'This album needs a password.', locked: true }, 403);
}

// Staff (admins and power users) may list an album's files and get plain copies for the face search, premium or not.
async function requirePremiumOrStaff(c, next) { return canTag(c) ? next() : requirePremium(c, next); }
async function requirePremium(c, next) {
  if (await credits.isPremium(c)) return next();
  return c.json({ error: 'This is a premium feature.' }, 403);
}

// ---------------------------------------------------------------- hidden folders and files
// The admin can hide a folder or file inside an album from visitors (link.hidden: paths inside the album).
// A hidden folder hides everything in it. Visitors don't see hidden items listed and can't open them by address.
const hiddenSet = (link) => new Set((link.hidden || []).map((h) => h.toLowerCase()));
function isHidden(link, p) {
  if (!link.hidden?.length || !p) return false;
  const lp = p.toLowerCase();
  return link.hidden.some((h) => { const lh = h.toLowerCase(); return lp === lh || lp.startsWith(lh + '/'); });
}
async function requireShown(c, next) {
  let p = '';
  try { p = normPath(c.req.query('path')); } catch { return next(); } // the route rejects a bad path
  if (isReserved(p)) return c.json({ error: 'Not found.' }, 404); // the folders with ready-made previews (maker.js): for nobody
  if (c.get('isAdmin')) return next();
  const link = (await getLinks(c)).find((l) => l.id === c.req.query('id'));
  if (link && isHidden(link, p)) return c.json({ error: 'Not found.' }, 404);
  return next();
}

// Visitors never receive the Dropbox folder (they browse through /api/dropbox/*); only the admin does.
const publicLink = (c) => ({ id, alias, date, location, city, eventType, eventSubType, league, teams, passwordEnc, orgs }) =>
  ({ id, alias, date, location, city, eventType, eventSubType, league, teams: teams || [], ...(passwordEnc ? { locked: true, unlocked: isUnlocked(c, { id, passwordEnc, orgs }) } : {}) });
const adminLink = (c) => ({ passwordEnc, ...l }) => ({
  ...l,
  password: passwordEnc ? c.get('settings').decrypt(passwordEnc) : '',
});

app.get('/api/config', async (c) => {
  return c.json({ sponsors: await sponsorList(c.env.DB), dropboxApi: dropboxApiEnabled(c.env), social: c.get('settings').getSocialPublic(), fileTypes: c.get('settings').getFileTypes() });
});

// Instagram and Facebook accounts shown on the site.
app.get('/api/admin/social', requireSection('social'), (c) => c.json(c.get('settings').getSocial()));
app.put('/api/admin/social', requireSection('social'), async (c) => {
  try { return c.json(await c.get('settings').setSocial(await body(c))); }
  catch (e) { return c.json({ error: e.message }, 400); }
});

app.get('/api/links', requireVisitor, async (c) => {
  const links = await getLinks(c);
  return c.json(canSection(c, 'links') ? links.map(adminLink(c)) : links.map(publicLink(c)));
});

app.post('/api/links/:id/unlock', requireVisitor, async (c) => {
  const db = c.env.DB;
  const link = (await getLinks(c)).find((l) => l.id === c.req.param('id'));
  if (!link) return c.json({ error: 'Unknown album.' }, 404);
  if (!link.passwordEnc) return c.json({ ok: true });
  const bucket = `unlock:${clientIp(c)}|${link.id}`;
  if (await hitCount(db, bucket, 10 * 60 * 1000) >= 10) return c.json({ error: 'Too many tries. Please wait a few minutes and try again.' }, 429);
  const b = await body(c);
  const given = typeof b.password === 'string' ? b.password.trim() : '';
  const expected = albumPassword(c, link); // '' only if it can't be decrypted (SESSION_SECRET changed): then nothing unlocks it
  if (!given || !expected || !safeEqual(given, expected)) {
    await addHit(db, bucket);
    return c.json({ error: 'That password is not right.' }, 400);
  }
  await clearHits(db, bucket);
  const tokens = readUnlocked(c).filter((t) => !t.startsWith(link.id + ':'));
  tokens.push(unlockToken(c, link));
  const val = tokens.slice(-60).join(',');
  c.header('Set-Cookie', `${UNLOCK_COOKIE}=${encodeURIComponent(`${val}.${sign(`albums:${val}`)}`)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${UNLOCK_MS / 1000}${secureFlag(c)}`);
  track(c, 'unlock_album', link, '');
  return c.json({ ok: true });
});

// --- admin
// Sign in on the admin page or the gallery: the site owner, or a listed admin / power user with their own password.
// Ten wrong tries per address or per email in 15 minutes, then a pause.
const LOGIN_LIMIT = { count: 10, windowMs: 15 * 60 * 1000 };
async function signIn(c) {
  const b = await body(c);
  const db = c.env.DB;
  const ADMIN_EMAIL = (c.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const email = normEmail(b.email);
  const pw = typeof b.password === 'string' ? b.password : '';
  const buckets = [`login:${clientIp(c)}`, `login:${email}`];
  for (const k of buckets) if (await hitCount(db, k, LOGIN_LIMIT.windowMs) >= LOGIN_LIMIT.count) return c.json({ error: 'Too many tries. Please wait 15 minutes and try again.' }, 429);
  if (ADMIN_EMAIL && safeEqual(email, ADMIN_EMAIL) && c.get('settings').verifyPassword(pw, c.env.ADMIN_PASSWORD || '')) {
    setAdminCookie(c);
    return c.json({ ok: true, role: 'owner' });
  }
  const row = email ? await db.prepare('SELECT role, pw_hash, session_v FROM users WHERE email = ?1').bind(email).first() : null;
  if (row?.pw_hash && c.get('settings').checkPassword(pw, row.pw_hash)) {
    await db.prepare('UPDATE users SET last_sign_in = ?2 WHERE email = ?1').bind(email, new Date().toISOString()).run();
    await Promise.all(buckets.map((k) => clearHits(db, k)));
    setUserCookie(c, email, row.role, row.session_v);
    return c.json({ ok: true, role: row.role });
  }
  await Promise.all(buckets.map((k) => addHit(db, k)));
  if (row && !row.pw_hash) return c.json({ error: 'You have not set a password yet. Open the gallery and confirm your email to set one.' }, 401);
  return c.json({ error: 'Wrong email or password.' }, 401);
}
app.post('/api/admin/login', signIn);
app.post('/api/user/login', signIn);
const signOut = (c) => {
  c.header('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  clearUserCookie(c);
  return c.json({ ok: true });
};
app.post('/api/admin/logout', signOut);
app.post('/api/user/logout', signOut);
// The admin page asks who is signed in: the owner, a listed admin, or a power user (and which sections they see).
app.get('/api/admin/me', (c) => {
  const role = c.get('role') || '';
  return c.json({ signedIn: Boolean(c.get('isAdmin') || c.get('isPower')), role, email: c.get('userEmail') || (role === 'owner' ? (c.env.ADMIN_EMAIL || '') : ''),
    sections: c.get('isAdmin') ? POWER_SECTION_KEYS : c.get('isPower') ? c.get('settings').getPowerSections() : [],
    visitorColumns: visitorColumns(c),
    powerVisitorColumns: c.get('isAdmin') ? c.get('settings').getPowerVisitorColumns() : undefined,
    powerSections: c.get('isAdmin') ? c.get('settings').getPowerSections() : undefined });
});

// For the gallery (via /api/visitor/me): is this visitor on the Users list, and do they still need to set a password
// (roleSetup) or sign in with it (roleSignIn)? staff: their settings button opens the admin page (visitors get album alerts).
async function roleInfo(c, email) {
  if (c.get('role')) return { staff: true, role: c.get('role'), canTag: canTag(c) };
  if (!email) return {};
  if (email === normEmail(c.env.ADMIN_EMAIL)) return { staff: true }; // the site owner, not signed in as admin
  const row = await c.env.DB.prepare('SELECT role, pw_hash FROM users WHERE email = ?1').bind(email).first();
  if (!row) return {};
  return { staff: true, ...(row.pw_hash ? { roleSignIn: row.role } : { roleSetup: row.role }) };
}
// After the email code is confirmed: someone on the list without a password gets a pass to set one.
async function afterVerify(c, email) {
  if (email === normEmail(c.env.ADMIN_EMAIL)) return { staff: true };
  const row = await c.env.DB.prepare('SELECT role, pw_hash FROM users WHERE email = ?1').bind(email).first();
  if (!row) return {};
  return { staff: true, ...(row.pw_hash ? { roleSignIn: row.role } : { setupToken: setupToken(email), roleSetup: row.role }) };
}
app.post('/api/user/set-password', async (c) => {
  const b = await body(c);
  const email = readSetupToken(b.token);
  if (!email) return c.json({ error: 'This step has expired. Please confirm your email again.', expired: true }, 400);
  const db = c.env.DB;
  const row = await db.prepare('SELECT role, pw_hash, session_v FROM users WHERE email = ?1').bind(email).first();
  if (!row) return c.json({ error: 'This email is no longer on the list. Ask the site owner.' }, 404);
  if (row.pw_hash) return c.json({ error: 'A password is already set. Sign in with it.' }, 400);
  const pw = typeof b.password === 'string' ? b.password : '';
  const problem = passwordProblem(pw, email);
  if (problem) return c.json({ error: problem }, 400);
  if (b.confirm !== pw) return c.json({ error: "The two passwords don't match." }, 400);
  const v = (row.session_v || 1) + 1, now = new Date().toISOString();
  await db.prepare('UPDATE users SET pw_hash = ?2, pw_set_at = ?3, session_v = ?4, last_sign_in = ?3 WHERE email = ?1')
    .bind(email, c.get('settings').hashPassword(pw), now, v).run();
  setUserCookie(c, email, row.role, v);
  return c.json({ ok: true, role: row.role });
});

// Users list (admins only): add or change an email's role, remove it, or make them set a new password.
app.get('/api/admin/users', requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT email, role, pw_set_at, added_at, last_sign_in FROM users ORDER BY role, email').all();
  return c.json(results.map((r) => ({ email: r.email, role: r.role, passwordSet: Boolean(r.pw_set_at), addedAt: r.added_at, lastSignIn: r.last_sign_in || '' })));
});
app.put('/api/admin/users', requireAdmin, async (c) => {
  const b = await body(c);
  const email = normEmail(b.email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return c.json({ error: 'Enter a valid email address.' }, 400);
  if (!['power', 'admin'].includes(b.role)) return c.json({ error: 'Pick Power user or Admin.' }, 400);
  if (email === (c.env.ADMIN_EMAIL || '').trim().toLowerCase()) return c.json({ error: 'That is the site owner\'s email, which is already an admin.' }, 400);
  await c.env.DB.prepare(`INSERT INTO users (email, role, added_at) VALUES (?1, ?2, ?3)
      ON CONFLICT(email) DO UPDATE SET role = excluded.role, session_v = users.session_v + (users.role != excluded.role)`)
    .bind(email, b.role, new Date().toISOString()).run();
  return c.json({ ok: true });
});
app.delete('/api/admin/users/:email', requireAdmin, async (c) => {
  await c.env.DB.prepare('DELETE FROM users WHERE email = ?1').bind(normEmail(c.req.param('email'))).run();
  return c.json({ ok: true });
});
app.post('/api/admin/users/:email/reset', requireAdmin, async (c) => {
  // Clears their password and signs them out: next visit they confirm their email and set a new one.
  await c.env.DB.prepare('UPDATE users SET pw_hash = NULL, pw_set_at = NULL, session_v = session_v + 1 WHERE email = ?1').bind(normEmail(c.req.param('email'))).run();
  return c.json({ ok: true });
});
// Which admin-page sections power users see.
app.put('/api/admin/power-sections', requireAdmin, async (c) => c.json({ sections: await c.get('settings').setPowerSections((await body(c)).sections) }));

// Which Visitors columns they see: none hides the table; the Activity button's column also opens the Activity table.
app.put('/api/admin/power-visitor-columns', requireAdmin, async (c) => c.json({ columns: await c.get('settings').setPowerVisitorColumns((await body(c)).columns) }));

// File type names (case-insensitive extensions), for the gallery's File type filter.
app.get('/api/admin/file-types', requireSection('filetypes'), (c) => c.json(c.get('settings').getFileTypes()));
app.put('/api/admin/file-types', requireSection('filetypes'), async (c) => {
  try { return c.json(await c.get('settings').setFileTypes((await body(c)).types)); }
  catch (e) { return c.json({ error: e.message }, 400); }
});

// --- admin settings
// Change password: whoever is signed in changes their own (a listed admin or power user theirs, the owner the admin password).
app.post('/api/admin/password', async (c) => {
  const b = await body(c);
  const settings = c.get('settings');
  const current = typeof b.current === 'string' ? b.current : '';
  const next = typeof b.next === 'string' ? b.next : '';
  const me = c.get('userEmail');
  if (me) {
    const db = c.env.DB;
    const row = await db.prepare('SELECT role, pw_hash, session_v FROM users WHERE email = ?1').bind(me).first();
    if (!row?.pw_hash || !settings.checkPassword(current, row.pw_hash)) return c.json({ error: 'Current password is wrong.' }, 400);
    const problem = passwordProblem(next, me);
    if (problem) return c.json({ error: problem }, 400);
    if (next === current) return c.json({ error: 'New password must be different from the current one.' }, 400);
    if (typeof b.confirm === 'string' && b.confirm !== next) return c.json({ error: "The two new passwords don't match." }, 400);
    const v = row.session_v + 1;
    await db.prepare('UPDATE users SET pw_hash = ?2, pw_set_at = ?3, session_v = ?4 WHERE email = ?1').bind(me, settings.hashPassword(next), new Date().toISOString(), v).run();
    setUserCookie(c, me, row.role, v); // keep this browser signed in; other sessions are signed out
    return c.json({ ok: true });
  }
  if (c.get('role') !== 'owner') return c.json({ error: 'Not signed in.' }, 401);
  if (!settings.verifyPassword(current, c.env.ADMIN_PASSWORD || '')) return c.json({ error: 'Current password is wrong.' }, 400);
  if (next.length < 8) return c.json({ error: 'New password must be at least 8 characters.' }, 400);
  if (next === current) return c.json({ error: 'New password must be different from the current one.' }, 400);
  await settings.setAdminPassword(next);
  setAdminCookie(c); // keep this browser signed in; other sessions are signed out
  return c.json({ ok: true });
});

app.get('/api/admin/email-settings', requireSection('email'), async (c) => c.json({ ...c.get('settings').getSmtpPublic(), stats: await mailStats(c.env) }));

app.put('/api/admin/email-settings', requireSection('email'), async (c) => {
  const b = await body(c);
  const errors = [];
  const port = Number(b.port), hasServer = Boolean(String(b.host || '').trim());
  if (!hasServer && b.via === 'smtp') errors.push('SMTP server is required.');
  if (!hasServer) { /* Cloudflare without a backup */ }
  else if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('Port must be a number from 1 to 65535.');
  else if (port === 25) errors.push('Port 25 is blocked on Cloudflare. Use 465 (secure) or 587.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.from || '').trim())) errors.push('"Send from" must be an email address.');
  if (String(b.inbox || '').trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.inbox).trim())) errors.push('"Your inbox" must be an email address.');
  if (errors.length) return c.json({ error: errors.join(' ') }, 400);
  const settings = c.get('settings');
  await settings.setSmtp(b);
  const check = await testMail(c.env, settings);
  return c.json({ ok: true, settings: settings.getSmtpPublic(), check });
});

// Email a backup of all the data to the configured address now (it also goes every night at midnight).
app.post('/api/admin/backup/send', requireSection('email'), async (c) => {
  try {
    const r = await sendBackup(c.env, c.get('settings'));
    return c.json({ ok: true, ...r });
  } catch (e) {
    console.error('backup email failed', e);
    return c.json({ error: e.status === 503 ? e.message : `The backup couldn't be sent: ${e.message}` }, e.status || 502);
  }
});

// The Dropbox app that reads the photos: status (checks it can sign in), connect a new one, go back to the secrets.
const DBX_TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
app.get('/api/admin/dropbox', requireSection('photosDropbox'), async (c) => {
  const d = dbxConfig(c.env);
  const out = { source: d.fromAdmin ? 'admin' : (d.appKey || d.staticToken ? 'secrets' : 'none'), connectedAt: currentDbx?.connectedAt || null };
  if (out.source === 'none') return c.json({ ...out, ok: false, error: 'No Dropbox app is connected.' });
  try {
    cachedToken = { value: '', exp: 0, for: '' }; // really sign in, so this shows the current state
    await dbxRpc(c.env, 'files/list_folder', { path: '', limit: 1 });
    return c.json({ ...out, ok: true });
  } catch (e) { return c.json({ ...out, ok: false, error: e.message }); }
});
// Folder picker: the subfolders of a folder in the connected Dropbox, plus how many photos/videos sit directly in it.
// "Fully used" folders, for the folder picker: a folder an album uses, or one whose subfolders are all fully used
// (so there is nothing left to pick inside it). Only folders that contain an album are looked into, one level at a
// time; their subfolder lists are cached for a couple of minutes.
const subfolderCache = new Map();
const SUBFOLDER_TTL = 2 * 60 * 1000;
async function subfoldersOf(env, pathLower) {
  const hit = subfolderCache.get(pathLower);
  if (hit && hit.exp > Date.now()) return hit.value;
  if (subfolderCache.size > 2000) subfolderCache.clear();
  let page = await dbxRpc(env, 'files/list_folder', { path: pathLower, limit: 2000 });
  const raw = [...page.entries];
  while (page.has_more && raw.length < 10000) {
    page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
    raw.push(...page.entries);
  }
  const value = raw.filter((e) => e['.tag'] === 'folder' && !isReservedName(e.name)).map((e) => e.path_lower);
  subfolderCache.set(pathLower, { value, exp: Date.now() + SUBFOLDER_TTL });
  return value;
}
function fullyUsedChecker(env, used) {
  const usedPaths = [...used.keys()];
  const memo = new Map();
  let lookups = 0; // safety limit on Dropbox calls per request; past it, folders are just shown
  const check = (p) => {
    if (used.has(p)) return Promise.resolve(true);
    if (!usedPaths.some((u) => u.startsWith(p + '/'))) return Promise.resolve(false);
    if (!memo.has(p)) memo.set(p, (async () => {
      if (++lookups > 80) return false;
      const subs = await subfoldersOf(env, p);
      return subs.length > 0 && (await Promise.all(subs.map(check))).every(Boolean);
    })().catch(() => false));
    return memo.get(p);
  };
  return check;
}

app.get('/api/admin/dropbox/folders', requireAnySection('links', 'photosDropbox'), requireDropbox, async (c) => {
  let path;
  try { path = normPath(c.req.query('path')); } catch { return c.json({ error: 'That folder path is not valid.' }, 400); }
  try {
    let page = await dbxRpc(c.env, 'files/list_folder', { path, limit: 2000 });
    const raw = [...page.entries];
    while (page.has_more && raw.length < 10000) {
      page = await dbxRpc(c.env, 'files/list_folder/continue', { cursor: page.cursor });
      raw.push(...page.entries);
    }
    // Folders already used by an album (Dropbox paths ignore case), so the picker can leave them out. The album
    // being edited (?self=id) doesn't count, so its own folder stays pickable.
    const self = c.req.query('self') || '';
    const used = new Map();
    for (const l of await getLinks(c)) if (l.folder && l.id !== self) used.set(l.folder.toLowerCase(), { id: l.id, alias: l.alias });
    const fullyUsed = fullyUsedChecker(c.env, used);
    const folders = await Promise.all(raw.filter((e) => e['.tag'] === 'folder' && !isReservedName(e.name)).map(async (e) => ({
      name: e.name, path: e.path_display, usedBy: used.get(e.path_lower) || null, done: await fullyUsed(e.path_lower),
    })));
    folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const files = raw.filter((e) => e['.tag'] === 'file');
    const media = files.filter((e) => IMAGE_EXT.test(e.name) || VIDEO_EXT.test(e.name)).length;
    // Dropbox's own spelling of this folder's path (list_folder entries carry their parent's path).
    const display = raw[0]?.path_display ? raw[0].path_display.slice(0, raw[0].path_display.lastIndexOf('/')) : path;
    const here = path.toLowerCase();
    return c.json({ path: display || path, folders, media, files: files.length, usedBy: path ? used.get(here) || null : null,
      done: path ? folders.length > 0 && folders.every((f) => f.done) : false });
  } catch (e) {
    const msg = String(e.message || '');
    if (/missing_scope/.test(msg)) return c.json({ error: 'The Dropbox app needs the files.metadata.read permission. Tick it on the app\'s Permissions tab in the Dropbox developer console, then reconnect it under "Dropbox for the photos".' }, 409);
    if (e instanceof DropboxError && e.status === 404) return c.json({ error: 'That folder was not found in Dropbox.' }, 404);
    console.error('Folder picker:', msg);
    return c.json({ error: e instanceof DropboxError && e.status === 502 && /disabled/.test(msg) ? msg : 'Dropbox could not list that folder.' }, 502);
  }
});
/** Check the app can read file contents (needed for folder albums' previews and downloads). */
app.get('/api/admin/dropbox/folder-check', requireAnySection('links', 'photosDropbox'), requireDropbox, async (c) => {
  let path;
  try { path = normPath(c.req.query('path')); } catch { return c.json({ error: 'That folder path is not valid.' }, 400); }
  try {
    const page = await dbxRpc(c.env, 'files/list_folder', { path, limit: 200 });
    const img = page.entries.find((e) => e['.tag'] === 'file' && IMAGE_EXT.test(e.name));
    if (!img) return c.json({ ok: true, checked: false });
    await (await dbxContent(c.env, 'files/get_thumbnail_v2', { resource: { '.tag': 'path', path: img.path_lower }, format: 'jpeg', size: 'w32h32' })).arrayBuffer();
    return c.json({ ok: true, checked: true });
  } catch (e) {
    const msg = String(e.message || '');
    if (/missing_scope/.test(msg)) return c.json({ ok: false, error: 'The Dropbox app needs the files.content.read permission to show photos from a folder. Tick it on the app\'s Permissions tab in the Dropbox developer console, then reconnect it under "Dropbox for the photos".' });
    return c.json({ ok: false, error: 'Dropbox could not open a photo in that folder.' });
  }
});
app.get('/api/admin/dropbox/authorize-url', requireSection('photosDropbox'), (c) => {
  const key = String(c.req.query('appKey') || '').trim();
  if (!/^[a-z0-9]{5,40}$/i.test(key)) return c.json({ error: 'Enter the app key first.' }, 400);
  return c.json({ url: `https://www.dropbox.com/oauth2/authorize?${new URLSearchParams({ client_id: key, response_type: 'code', token_access_type: 'offline' })}` });
});
app.put('/api/admin/dropbox', requireSection('photosDropbox'), async (c) => {
  const b = await body(c);
  const appKey = String(b.appKey || '').trim(), appSecret = String(b.appSecret || '').trim(), code = String(b.code || '').trim();
  if (!appKey || !appSecret || !code) return c.json({ error: 'Enter the app key, app secret and the code from Dropbox.' }, 400);
  const res = await fetch(DBX_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: appKey, client_secret: appSecret }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.refresh_token) return c.json({ error: j.error_description || j.error || 'Dropbox didn\'t accept that code. Get a new code and try again.' }, 400);
  // Check the listing permission (files.metadata.read) before switching the site over. files.content.read is checked
  // when a folder is picked for an album.
  for (const [ep, payload, perm] of [['files/list_folder', { path: '', limit: 1 }, 'files.metadata.read']]) {
    const r = await fetch(`https://api.dropboxapi.com/2/${ep}`, { method: 'POST', headers: { Authorization: `Bearer ${j.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (!r.ok) {
      const t = await r.text();
      return c.json({ error: /missing_scope/.test(t)
        ? `The app is missing the ${perm} permission. Tick files.metadata.read and files.content.read on its Permissions tab, Submit, then get a new code.`
        : /path\/not_found|app_folder/.test(t) && ep === 'files/list_folder' ? 'This looks like an "App folder" app. The photo app needs "Full Dropbox" access.'
        : `Dropbox check failed: ${t.slice(0, 200)}` }, 400);
    }
  }
  await c.get('settings').setDropboxPhotos({ appKey, appSecret, refreshToken: j.refresh_token });
  currentDbx = c.get('settings').getDropboxPhotos();
  cachedToken = { value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, for: j.refresh_token };
  listCache.clear();
  return c.json({ ok: true });
});
app.delete('/api/admin/dropbox', requireSection('photosDropbox'), async (c) => {
  await c.get('settings').setDropboxPhotos(null);
  currentDbx = null;
  cachedToken = { value: '', exp: 0, for: '' };
  return c.json({ ok: true });
});

// Hourly Dropbox backup: status, connect (app key + secret + one-time code), back up now, disconnect.
const backupErr = (c, e) => { console.error('dropbox backup', e); return c.json({ error: e.message }, e.status || 502); };
app.get('/api/admin/backup/dropbox', requireSection('backup'), async (c) => c.json(await dbxBackup.status(c.env)));
app.get('/api/admin/backup/dropbox/authorize-url', requireSection('backup'), (c) => {
  const key = String(c.req.query('appKey') || '').trim();
  if (!/^[a-z0-9]{5,40}$/i.test(key)) return c.json({ error: 'Enter the app key first.' }, 400);
  return c.json({ url: dbxBackup.authorizeUrl(key) });
});
app.put('/api/admin/backup/dropbox', requireSection('backup'), async (c) => {
  try {
    await dbxBackup.connect(c.env, c.get('settings'), await body(c));
    const first = await dbxBackup.runDropboxBackup(c.env, c.get('settings')).catch((e) => ({ ok: false, error: e.message }));
    return c.json({ ok: true, first });
  } catch (e) { return backupErr(c, e); }
});
app.post('/api/admin/backup/dropbox/run', requireSection('backup'), async (c) => {
  try { return c.json(await dbxBackup.runDropboxBackup(c.env, c.get('settings'))); } catch (e) { return backupErr(c, e); }
});
app.delete('/api/admin/backup/dropbox', requireSection('backup'), async (c) => {
  await dbxBackup.disconnect(c.env, c.get('settings'));
  return c.json({ ok: true });
});

// How many watermarked previews are kept in R2, and how much space they use.
app.get('/api/admin/previews', requireSection('photosDropbox'), async (c) => c.json(await previews.stats(c.env)));

app.post('/api/admin/email-settings/test', requireSection('email'), async (c) => c.json(await testMail(c.env, c.get('settings'), { send: true })));

// What's in the admin form's password box is the album's password; blank means no password.
function setLinkPassword(c, record, pw) {
  const value = typeof pw === 'string' ? pw.trim().slice(0, 200) : '';
  if (value) record.passwordEnc = c.get('settings').encrypt(value);
  else delete record.passwordEnc;
}
// Organizations whose visitors don't need the album's password (compared without regard to case).
function setLinkOrgs(record, list) {
  const seen = new Set(), out = [];
  for (const o of Array.isArray(list) ? list : []) {
    const v = typeof o === 'string' ? o.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); }
  }
  if (out.length > 30) throw new Error('At most 30 organizations per album.');
  if (out.length) record.orgs = out; else delete record.orgs;
}
// Every organization in use (on visitors and albums), for the album form's suggestions.
app.get('/api/admin/organizations', requireSection('links'), async (c) => {
  const { results } = await c.env.DB.prepare('SELECT organizations FROM visitors WHERE organizations IS NOT NULL').all();
  const seen = new Map();
  const add = (o) => { if (typeof o === 'string' && o && !seen.has(o.toLowerCase())) seen.set(o.toLowerCase(), o); };
  for (const r of results) { try { (JSON.parse(r.organizations) || []).forEach(add); } catch { /* skip */ } }
  for (const l of await getLinks(c)) (l.orgs || []).forEach(add);
  return c.json([...seen.values()].sort((a, b) => a.localeCompare(b)));
});

/** Another album already using this Dropbox folder (paths ignore case), or undefined. */
const folderTakenBy = (links, folder, selfId) =>
  folder ? links.find((l) => l.id !== selfId && l.folder && l.folder.toLowerCase() === folder.toLowerCase()) : undefined;

app.post('/api/admin/links', requireSection('links'), async (c) => {
  const b = await body(c);
  const { link, errors } = cleanLink(b);
  if (errors.length) return c.json({ error: errors.join(' ') }, 400);
  const taken = folderTakenBy(await getLinks(c), link.folder, null);
  if (taken) return c.json({ error: `That Dropbox folder is already used by “${taken.alias}”.` }, 400);
  const record = { id: crypto.randomUUID(), ...link, createdAt: new Date().toISOString() };
  setLinkPassword(c, record, b.password);
  try { setLinkOrgs(record, b.organizations); } catch (e) { return c.json({ error: e.message }, 400); }
  await saveLink(c, record);
  let notify = 0; // how many people get an email about it (src/alerts.js)
  try { notify = await albumAdded(c.env.DB, record); } catch (e) { console.error('album alerts', e.message); }
  return c.json({ ...adminLink(c)(record), notify }, 201);
});

app.put('/api/admin/links/:id', requireSection('links'), async (c) => {
  const b = await body(c);
  const existing = (await getLinks(c)).find((l) => l.id === c.req.param('id'));
  if (!existing) return c.json({ error: 'Not found.' }, 404);
  const { link, errors } = cleanLink(b);
  if (errors.length) return c.json({ error: errors.join(' ') }, 400);
  const taken = folderTakenBy(await getLinks(c), link.folder, existing.id);
  if (taken) return c.json({ error: `That Dropbox folder is already used by “${taken.alias}”.` }, 400);
  Object.assign(existing, link, { updatedAt: new Date().toISOString() });
  delete existing.url; delete existing.linkPasswordEnc; // left over from shared-link albums
  setLinkPassword(c, existing, b.password);
  try { setLinkOrgs(existing, b.organizations); } catch (e) { return c.json({ error: e.message }, 400); }
  await saveLink(c, existing);
  return c.json(adminLink(c)(existing));
});

app.delete('/api/admin/links/:id', requireSection('links'), async (c) => {
  const db = c.env.DB;
  const [r] = await db.batch([db.prepare('DELETE FROM links WHERE id = ?1').bind(c.req.param('id')), bumpLinksVersion(db),
    db.prepare('DELETE FROM preview_done WHERE link_id = ?1').bind(c.req.param('id')), db.prepare('DELETE FROM face_checks WHERE link_id = ?1').bind(c.req.param('id'))]);
  linksMem.links = null;
  if (!r.meta.changes) return c.json({ error: 'Not found.' }, 404);
  c.executionCtx.waitUntil(purgeFaces(c.env).catch((e) => console.warn('clearing prepared faces failed', e.message)));
  return c.json({ ok: true });
});

// --- Dropbox proxy (only for links stored in our list)
const wrap = (fn) => (c) => fn(c).catch((err) => {
  const status = err instanceof DropboxError ? err.status : 500;
  if (status >= 500) console.error(err);
  const message = status === 404 ? 'Not found in Dropbox (the folder may have been moved or removed).'
    : status === 400 ? 'Bad request.'
    : 'Dropbox request failed.';
  return c.json({ error: message }, status);
});

async function requireDropbox(c, next) {
  if (dropboxApiEnabled(c.env)) return next();
  return c.json({ error: 'Dropbox API is not configured on the server.' }, 503);
}

app.get('/api/dropbox/list', requireVisitor, requireUnlocked, requireShown, requireDropbox, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const p = normPath(c.req.query('path'));
  const result = await listFolder(c, link, p);
  track(c, p ? 'open_folder' : 'open_album', link, p);
  const hidden = hiddenSet(link);
  if (!c.get('isAdmin')) return c.json({ ...result, entries: result.entries.filter((e) => !hidden.has(e.path.toLowerCase())) });
  // The admin sees everything, with hidden items marked.
  const entries = result.entries.map((e) => (hidden.has(e.path.toLowerCase()) ? { ...e, hidden: true } : e));
  return c.json({ ...result, entries, admin: true, insideHidden: isHidden(link, p) });
}));

// The picture for an album on the welcome screen: its first photo that isn't hidden, looking in the first few folders
// when there is none at the top. Not in Activity: nobody opened the album.
app.get('/api/dropbox/cover', requireVisitor, requireUnlocked, requireDropbox, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id')), queue = [''];
  for (let looked = 0; queue.length && looked < 5; looked++) {
    const entries = (await listFolder(c, link, queue.shift())).entries.filter((e) => !isHidden(link, e.path));
    const photo = entries.find((e) => e.type === 'file' && e.kind === 'image');
    if (photo) return c.json({ path: photo.path, rev: photo.rev || '' });
    queue.push(...entries.filter((e) => e.type === 'folder').map((e) => e.path));
  }
  return c.json({ path: '' });
}));

// ---------------------------------------------------------------- premium visitors: slide shows and edited downloads
app.get('/api/premium/media', requireVisitor, requirePremiumOrStaff, requireUnlocked, requireShown, requireDropbox, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const files = await listMedia(c, link, normPath(c.req.query('path')));
  return c.json(files.filter((f) => !isHidden(link, f.path))); // hidden files stay out of slide shows, the admin's too
}));

// Activity: a slide show is one entry (not one per photo), as is an edited photo saved from its preview.
app.post('/api/premium/log', requireVisitor, requirePremiumOrStaff, wrap(async (c) => {
  const b = await body(c);
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  let p = '';
  try { p = normPath(typeof b.path === 'string' ? b.path.slice(0, 1000) : ''); } catch { return c.json({ error: 'Bad request.' }, 400); }
  if (link && (!isUnlocked(c, link) || isHidden(link, p))) return c.json({ error: 'Bad request.' }, 400);
  const albums = Math.floor(Number(b.albums)) || 0, event = !link && typeof b.event === 'string' && b.event.trim() && albums > 0 && albums <= 5000 ? `${b.event.trim().slice(0, 100)}, ${albums} album${albums === 1 ? '' : 's'}` : '';
  if (b.kind === 'slideshow') {
    const n = Math.max(0, Math.min(100000, Math.floor(Number(b.count)) || 0));
    const title = typeof b.title === 'string' ? b.title.trim().slice(0, 150) : '';
    track(c, 'slideshow', link, link ? p : '', '', `${title ? title + ' · ' : ''}${n} slide${n === 1 ? '' : 's'}`);
  } else if (b.kind === 'edit' && link && p) track(c, 'edit_preview', link, p);
  else if ((link && (b.kind === 'faces' || b.kind === 'uniforms' || (b.kind === 'face_saved' && p))) || (event && (b.kind === 'faces' || b.kind === 'uniforms'))) { // the photo it started from, the album, or the albums of an event
    // Visitors must confirm that a face search is for themselves or their child; the page doesn't search without this.
    const face = b.kind !== 'uniforms', must = face && !canTag(c);
    if (must && b.confirmed !== true) return c.json({ error: 'Please confirm that you are this person, or their parent or guardian.' }, 400);
    track(c, { faces: 'face_search', uniforms: 'uniform_search', face_saved: 'face_saved' }[b.kind], link, p, '', [link ? '' : event, face && b.saved === true ? 'saved face' : '', must ? 'confirmed: is this person, or their parent or guardian' : ''].filter(Boolean).join(' · '));
  }
  else return c.json({ error: 'Bad request.' }, 400);
  return c.json({ ok: true });
}));

// Hide (or show again) a folder or file inside an album.
app.put('/api/admin/links/:id/hidden', requireAdmin, async (c) => {
  const b = await body(c);
  const link = (await getLinks(c)).find((l) => l.id === c.req.param('id'));
  if (!link) return c.json({ error: 'Not found.' }, 404);
  let p;
  try { p = normPath(b.path); } catch { return c.json({ error: 'Bad path.' }, 400); }
  if (!p) return c.json({ error: 'Pick a folder or file inside the album.' }, 400);
  const list = (link.hidden || []).filter((h) => h.toLowerCase() !== p.toLowerCase());
  if (b.hidden) list.push(p);
  if (list.length > 5000) return c.json({ error: 'Too many hidden items in this album.' }, 400);
  if (list.length) link.hidden = list; else delete link.hidden;
  link.updatedAt = new Date().toISOString();
  await saveLink(c, link);
  return c.json({ ok: true, path: p, hidden: Boolean(b.hidden) });
});

// ---------------------------------------------------------------- favorites
// A visitor stars files; the Favorites node shows them all as one album. The admin's own favorites are kept under 'admin'.
const favOwner = (c) => c.get('visitor') || (c.get('isAdmin') ? 'admin' : '');
// Files they may still see: the album exists, is unlocked on this device and the file isn't hidden.
const favVisible = (c, link, p) => link && isUnlocked(c, link) && (c.get('isAdmin') || !isHidden(link, p));

app.get('/api/favorites', requireVisitor, async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT f.link_id, f.path, f.name, f.kind, f.size, f.rev, f.created,
      (SELECT GROUP_CONCAT(t.team, char(10)) FROM tags t WHERE t.link_id = f.link_id AND t.path = f.path) AS teams
      FROM favorites f WHERE f.email = ?1 ORDER BY f.created DESC`).bind(favOwner(c)).all();
  const byId = new Map((await getLinks(c)).map((l) => [l.id, l]));
  const out = [];
  for (const r of results) {
    const link = byId.get(r.link_id);
    if (!link) continue; // album deleted
    const locked = !isUnlocked(c, link);
    if (!c.get('isAdmin') && isHidden(link, r.path)) continue;
    out.push({ linkId: r.link_id, album: link.alias, albumDate: link.date || '', path: r.path, name: r.name, kind: r.kind, size: r.size, rev: r.rev || '', added: r.created,
      ...(locked ? { locked: true } : {}), ...(r.teams ? { teams: r.teams.split('\n') } : {}) });
  }
  return c.json(out);
});

// ---------------------------------------------------------------- collections (named lists, like Favorites, for every visitor) and premium's saved looks
const LIST_MAX = 200, LIST_FILES_MAX = 2000, LOOKS_MAX = 60;
const cleanName = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 60) : '');
const myList = (c) => c.env.DB.prepare('SELECT id, name, parent FROM collections WHERE id = ?1 AND email = ?2').bind(c.req.param('id'), favOwner(c)).first();
// Favorites is every visitor's built-in collection (its files are in `favorites`), so no other one on the same level has its name.
const isFavName = (name) => /^favou?rites$/i.test(name);
const FAV_NAME = 'Favorites is already your built-in collection. Please pick another name.';
const nameTaken = (e) => /UNIQUE/i.test(String(e?.message || e));

// A collection can hold others, two levels deep (parent: the outer one's id, or ''). ids of a collection and all those in it:
const FAMILY = '(SELECT id FROM collections WHERE id = ?1 OR parent = ?1 OR parent IN (SELECT id FROM collections WHERE parent = ?1))';
// Every list with its number of files, each followed by those inside it; with ?id&path, `has` says which ones hold that file.
app.get('/api/collections', requireVisitor, wrap(async (c) => {
  const id = c.req.query('id') || '', p = id ? normPath(c.req.query('path')) : '';
  const { results } = await c.env.DB.prepare(`SELECT l.id, l.name, l.parent, COUNT(i.path) AS n, MAX(CASE WHEN i.link_id = ?2 AND i.path = ?3 THEN 1 ELSE 0 END) AS has
      FROM collections l LEFT JOIN collection_items i ON i.collection_id = l.id WHERE l.email = ?1 GROUP BY l.id`).bind(favOwner(c), id, p).all();
  const byId = new Map(results.map((r) => [r.id, r])), chain = (r) => (r ? [...chain(byId.get(r.parent)), r.name] : []);
  const rows = results.map((r) => ({ r, names: chain(r) })), byName = new Intl.Collator('en', { sensitivity: 'base' });
  rows.sort((a, b) => { // an outer one comes right before those in it
    for (let k = 0; k < a.names.length && k < b.names.length; k++) { const d = byName.compare(a.names[k], b.names[k]); if (d) return d; }
    return a.names.length - b.names.length;
  });
  return c.json(rows.map(({ r, names }) => ({ id: r.id, name: r.name, parent: r.parent, full: names.join(' › '), n: r.n, has: Boolean(r.has) })));
}));
app.post('/api/collections', requireVisitor, wrap(async (c) => {
  const b = await body(c), name = cleanName(b.name), email = favOwner(c), db = c.env.DB, parent = typeof b.parent === 'string' ? b.parent : '';
  if (!name) return c.json({ error: 'Type a name.' }, 400);
  if (parent) {
    const outer = await db.prepare("SELECT p.parent AS up FROM collections l LEFT JOIN collections p ON p.id = l.parent WHERE l.id = ?1 AND l.email = ?2").bind(parent, email).first();
    if (!outer) return c.json({ error: 'Unknown collection.' }, 404);
    if (outer.up) return c.json({ error: 'Collections can only go two levels deep.' }, 400);
  } else if (isFavName(name)) return c.json({ error: FAV_NAME }, 409);
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM collections WHERE email = ?1').bind(email).first();
  if (n >= LIST_MAX) return c.json({ error: `You can have up to ${LIST_MAX} collections.` }, 400);
  const id = crypto.randomUUID();
  try { await db.prepare('INSERT INTO collections (id, email, name, created, parent) VALUES (?1, ?2, ?3, ?4, ?5)').bind(id, email, name, new Date().toISOString(), parent).run(); }
  catch (e) { if (nameTaken(e)) return c.json({ error: `You already have a ${parent ? 'sub ' : ''}collection with that name${parent ? ' here' : ''}.` }, 409); throw e; }
  return c.json({ id, name, parent, n: 0, has: false });
}));
app.put('/api/collections/:id', requireVisitor, wrap(async (c) => {
  const name = cleanName((await body(c)).name);
  if (!name) return c.json({ error: 'Type a name.' }, 400);
  const list = await myList(c);
  if (!list) return c.json({ error: 'Unknown collection.' }, 404);
  if (!list.parent && isFavName(name)) return c.json({ error: FAV_NAME }, 409);
  try { await c.env.DB.prepare('UPDATE collections SET name = ?2 WHERE id = ?1').bind(c.req.param('id'), name).run(); }
  catch (e) { if (nameTaken(e)) return c.json({ error: 'You already have a collection with that name.' }, 409); throw e; }
  return c.json({ ok: true, name });
}));
app.delete('/api/collections/:id', requireVisitor, wrap(async (c) => {
  if (!(await myList(c))) return c.json({ error: 'Unknown collection.' }, 404);
  const db = c.env.DB, id = c.req.param('id');
  await db.batch([ // with the ones inside it
    db.prepare(`DELETE FROM collection_items WHERE collection_id IN ${FAMILY}`).bind(id),
    db.prepare(`UPDATE collection_shares SET state = 'cancelled' WHERE collection_id IN ${FAMILY} AND state = 'pending'`).bind(id),
    db.prepare(`DELETE FROM collections WHERE id IN ${FAMILY}`).bind(id)]);
  return c.json({ ok: true });
}));
app.get('/api/collections/:id', requireVisitor, wrap(async (c) => {
  if (!(await myList(c))) return c.json({ error: 'Unknown collection.' }, 404);
  const { results } = await c.env.DB.prepare('SELECT * FROM collection_items WHERE collection_id = ?1 ORDER BY created DESC').bind(c.req.param('id')).all();
  const byId = new Map((await getLinks(c)).map((l) => [l.id, l])), out = [];
  for (const r of results) {
    const link = byId.get(r.link_id);
    if (!link || (!c.get('isAdmin') && isHidden(link, r.path))) continue;
    // A copy from someone else can hold files of albums this visitor hasn't unlocked: those are only counted, not named.
    if (!isUnlocked(c, link)) { out.push({ linkId: r.link_id, album: link.alias, albumDate: link.date || '', path: '', name: '', kind: r.kind, locked: true }); continue; }
    out.push({ linkId: r.link_id, album: link.alias, albumDate: link.date || '', path: r.path, name: r.name, kind: r.kind, size: r.size, rev: r.rev || '', added: r.created });
  }
  return c.json(out);
}));
// Take a whole album out of a list. The page may only know the album: files of a locked one aren't named to it.
app.delete('/api/collections/:id/albums/:link', requireVisitor, wrap(async (c) => {
  if (!(await myList(c))) return c.json({ error: 'Unknown collection.' }, 404);
  const r = await c.env.DB.prepare('DELETE FROM collection_items WHERE collection_id = ?1 AND link_id = ?2').bind(c.req.param('id'), c.req.param('link')).run();
  return c.json({ ok: true, changed: r.meta.changes || 0 });
}));
// Put files in a list or take them out: { on, files: [{ id, path, name?, size?, rev? }] }.
app.post('/api/collections/:id/files', requireVisitor, wrap(async (c) => {
  const b = await body(c), db = c.env.DB, id = c.req.param('id');
  if (!(await myList(c))) return c.json({ error: 'Unknown collection.' }, 404);
  if (!Array.isArray(b.files) || !b.files.length || b.files.length > 1000) return c.json({ error: 'Pick 1 to 1,000 files.' }, 400);
  const byId = new Map((await getLinks(c)).map((l) => [l.id, l])), ops = [], now = new Date().toISOString();
  for (const f of b.files) {
    const link = byId.get(f?.id);
    let p = '';
    try { p = normPath(f?.path); } catch { /* skipped below */ }
    if (!link || !p) continue;
    if (!b.on) { ops.push(db.prepare('DELETE FROM collection_items WHERE collection_id = ?1 AND link_id = ?2 AND path = ?3').bind(id, link.id, p)); continue; }
    if (!favVisible(c, link, p)) continue;
    const name = p.split('/').pop();
    ops.push(db.prepare(`INSERT INTO collection_items (collection_id, link_id, path, name, kind, size, rev, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT DO NOTHING`)
      .bind(id, link.id, p, name, kindOf(name), Number.isFinite(f.size) ? f.size : null, typeof f.rev === 'string' ? f.rev.slice(0, 100) : '', now));
  }
  if (b.on) {
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM collection_items WHERE collection_id = ?1').bind(id).first();
    if (n + ops.length > LIST_FILES_MAX) return c.json({ error: `A collection can hold up to ${LIST_FILES_MAX.toLocaleString('en-CA')} files.` }, 400);
  }
  let changed = 0;
  for (let i = 0; i < ops.length; i += 50) changed += (await db.batch(ops.slice(i, i + 50))).reduce((s, r) => s + (r.meta.changes || 0), 0);
  return c.json({ ok: true, changed });
}));

// Sharing a collection: the receiver is asked the next time they open the site. Accepting copies the collection as it is
// then; the sender sees the answer the next time they open the site. Nothing says whether an address belongs to a visitor.
const SHARES_PER_DAY = 50;
// Shares are in the activity table whoever makes them. Other things the admin does are not (see track), and 'admin' is not
// a visitor, so that one is written without touching the visitors table.
function logShare(c, type, detail) {
  const me = favOwner(c);
  if (me !== 'admin') return track(c, type, null, '', me, detail);
  c.executionCtx.waitUntil(c.env.DB.prepare("INSERT INTO activity (t, email, type, link_id, album, path, ip, detail) VALUES (?1, 'admin', ?2, '', '', '', ?3, ?4)")
    .bind(new Date().toISOString(), type, clientIp(c), detail).run().catch((e) => console.error('activity write failed', e)));
}
app.get('/api/shares', requireVisitor, wrap(async (c) => {
  const db = c.env.DB, me = favOwner(c), list = c.req.query('list');
  if (list) { // who one collection was shared with: the latest for each address
    const { results } = await db.prepare(`SELECT id, to_email, state, MAX(created) FROM collection_shares WHERE collection_id = ?1 AND from_email = ?2 AND state <> 'cancelled'
        GROUP BY to_email ORDER BY MAX(created) DESC LIMIT 200`).bind(list, me).all();
    return c.json(results.map((r) => ({ id: r.id, to: r.to_email, state: r.state })));
  }
  const [inc, ans] = await db.batch([
    db.prepare(`SELECT s.id, s.from_email, l.name, (SELECT COUNT(*) FROM collection_items i WHERE i.collection_id = l.id OR i.collection_id IN (SELECT id FROM collections WHERE parent = l.id OR parent IN (SELECT id FROM collections WHERE parent = l.id))) AS n,
        (SELECT COUNT(*) FROM collections k WHERE k.id IN (SELECT id FROM collections WHERE parent = l.id OR parent IN (SELECT id FROM collections WHERE parent = l.id))) AS subs
        FROM collection_shares s JOIN collections l ON l.id = s.collection_id WHERE s.to_email = ?1 AND s.state = 'pending' ORDER BY s.created LIMIT 50`).bind(me),
    db.prepare(`SELECT id, to_email, name, state FROM collection_shares WHERE from_email = ?1 AND state IN ('accepted', 'declined') AND seen = 0 ORDER BY answered LIMIT 50`).bind(me),
  ]);
  return c.json({ incoming: inc.results.map((r) => ({ id: r.id, from: r.from_email, name: r.name, n: r.n, subs: r.subs })), answers: ans.results.map((r) => ({ id: r.id, to: r.to_email, name: r.name, state: r.state })) });
}));
app.post('/api/shares', requireVisitor, wrap(async (c) => {
  const b = await body(c), db = c.env.DB, me = favOwner(c), to = normEmail(b.email);
  if (!EMAIL_RE.test(to) || to.length > 254) return c.json({ error: 'Please enter a valid email address.' }, 400);
  if (to === me) return c.json({ error: 'That is your own address.' }, 400);
  const l = await db.prepare(`SELECT id, name, (SELECT COUNT(*) FROM collection_items WHERE collection_id IN ${FAMILY}) AS n FROM collections WHERE id = ?1 AND email = ?2`).bind(String(b.id || ''), me).first();
  if (!l) return c.json({ error: 'Unknown collection.' }, 404);
  if (!l.n) return c.json({ error: 'This collection is empty. Add some photos first.' }, 400);
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM collection_shares WHERE from_email = ?1 AND created > ?2').bind(me, new Date(Date.now() - 864e5).toISOString()).first();
  if (n >= SHARES_PER_DAY) return c.json({ error: `You can share up to ${SHARES_PER_DAY} times a day. Please try again tomorrow.` }, 429);
  try { await db.prepare('INSERT INTO collection_shares (id, collection_id, name, from_email, to_email, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind(crypto.randomUUID(), l.id, l.name, me, to, new Date().toISOString()).run(); }
  catch (e) { if (nameTaken(e)) return c.json({ error: 'You already shared this with them. They have not answered yet.' }, 409); throw e; }
  logShare(c, 'share_sent', `${l.name} · to ${to}`);
  return c.json({ ok: true, to });
}));
app.post('/api/shares/seen', requireVisitor, wrap(async (c) => {
  const ids = ((await body(c)).ids || []), db = c.env.DB, me = favOwner(c);
  if (!Array.isArray(ids) || ids.length > 50) return c.json({ error: 'Bad request.' }, 400);
  if (ids.length) await db.batch(ids.map((id) => db.prepare("UPDATE collection_shares SET seen = 1 WHERE id = ?1 AND from_email = ?2 AND state <> 'pending'").bind(String(id), me)));
  return c.json({ ok: true });
}));
app.delete('/api/shares/:id', requireVisitor, wrap(async (c) => {
  const r = await c.env.DB.prepare("UPDATE collection_shares SET state = 'cancelled' WHERE id = ?1 AND from_email = ?2 AND state = 'pending'").bind(c.req.param('id'), favOwner(c)).run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'They have already answered.' }, 409);
}));
// When the name is already taken by a collection of theirs, `mode` says what to do: 'merge' adds what is missing to it,
// 'replace' empties it first, 'new' makes a separate one with a number after its name (also when no mode is sent). 'ask'
// changes nothing in that case and answers { choose }.
app.post('/api/shares/:id/answer', requireVisitor, wrap(async (c) => {
  const db = c.env.DB, me = favOwner(c), id = c.req.param('id'), b = await body(c), accept = b.accept === true, now = new Date().toISOString();
  const gone = () => c.json({ error: 'This collection is no longer being shared with you.' }, 404);
  const s = await db.prepare(`SELECT l.id, l.name, s.from_email FROM collection_shares s JOIN collections l ON l.id = s.collection_id WHERE s.id = ?1 AND s.to_email = ?2 AND s.state = 'pending'`).bind(id, me).first();
  if (!s) return gone();
  const settle = (state) => db.prepare("UPDATE collection_shares SET state = ?3, answered = ?4, name = ?5 WHERE id = ?1 AND to_email = ?2 AND state = 'pending'").bind(id, me, state, now, s.name);
  const from = s.from_email === 'admin' ? 'the site owner' : s.from_email;
  if (!accept) {
    if (!(await settle('declined').run()).meta.changes) return gone();
    logShare(c, 'share_declined', `${s.name} · from ${from}`);
    return c.json({ ok: true });
  }
  const count = (list) => db.prepare(`SELECT COUNT(*) AS n FROM collection_items WHERE collection_id IN ${FAMILY}`).bind(list).first('n');
  const [{ results: mine }, { results: subs }] = await db.batch([
    db.prepare('SELECT id, name, parent FROM collections WHERE email = ?1').bind(me),
    db.prepare('SELECT id, name, parent FROM collections WHERE id IN (SELECT id FROM collections WHERE parent = ?1 OR parent IN (SELECT id FROM collections WHERE parent = ?1))').bind(s.id)]);
  const inside = (list, top) => { const first = list.filter((r) => r.parent === top); return [...first, ...first.flatMap((x) => list.filter((r) => r.parent === x.id))]; }; // the outer ones first
  const lower = (r) => r.name.toLowerCase();
  const have = mine.find((r) => !r.parent && lower(r) === s.name.toLowerCase());
  if (have && b.mode === 'ask') return c.json({ choose: { name: have.name, n: await count(have.id), subs: inside(mine, have.id).length, incoming: await count(s.id) } });
  const mode = have && ['merge', 'replace'].includes(b.mode) ? b.mode : 'new';
  const oldSubs = mode === 'new' ? [] : inside(mine, have.id);
  const target = mode === 'new' ? crypto.randomUUID() : have.id;
  let name = mode === 'new' ? s.name : have.name;
  if (mode === 'new') {
    const taken = new Set(mine.filter((r) => !r.parent).map(lower));
    for (let i = 2; taken.has(name.toLowerCase()) || isFavName(name); i++) name = `${s.name.slice(0, 60 - ` (${i})`.length)} (${i})`;
  }
  // Each sub collection goes to theirs of the same name in the same place when merging, else to a new one.
  const placed = new Map([[s.id, target]]); // theirs -> mine
  const pairs = inside(subs, s.id).map((x) => {
    const parent = placed.get(x.parent), same = mode === 'merge' && oldSubs.find((o) => o.parent === parent && lower(o) === lower(x)), to = same ? same.id : crypto.randomUUID();
    placed.set(x.id, to);
    return { from: x.id, to, parent, made: !same };
  });
  const added = pairs.filter((x) => x.made).length + (mode === 'new' ? 1 : 0) - (mode === 'replace' ? oldSubs.length : 0);
  if (added > 0 && mine.length + added > LIST_MAX) return c.json({ error: `You can have up to ${LIST_MAX} collections. Delete some first, then accept this.` }, 400);
  if (mode === 'merge') {
    const totals = await db.batch([{ from: s.id, to: target }, ...pairs.filter((x) => !x.made)].map((x) => db.prepare('SELECT COUNT(*) AS n FROM (SELECT link_id, path FROM collection_items WHERE collection_id = ?1 UNION SELECT link_id, path FROM collection_items WHERE collection_id = ?2)').bind(x.from, x.to)));
    if (totals.some((t) => t.results[0].n > LIST_FILES_MAX)) return c.json({ error: `Together that is more than the ${LIST_FILES_MAX.toLocaleString('en-CA')} files a collection can hold. Keep both instead.` }, 400);
  }
  // One transaction, and nothing in it happens unless the offer is still open and the collection it goes into is still
  // theirs: a second click or tab can't do it twice. The copy is an outer collection, also when a sub collection was
  // shared; the ones inside it come along.
  const open = "EXISTS (SELECT 1 FROM collection_shares WHERE id = ?1 AND to_email = ?2 AND state = 'pending')";
  const theirs = `${open} AND EXISTS (SELECT 1 FROM collections WHERE id = ?3 AND email = ?2)`;
  const copyFiles = (to, from) => db.prepare(`INSERT INTO collection_items (collection_id, link_id, path, name, kind, size, rev, created) SELECT ?3, link_id, path, name, kind, size, rev, created FROM collection_items
        WHERE collection_id = ?4 AND ${theirs} ON CONFLICT DO NOTHING`).bind(id, me, to, from);
  const inOld = '(SELECT id FROM collections WHERE parent = ?3 OR parent IN (SELECT id FROM collections WHERE parent = ?3))';
  const steps = [], copies = []; // copies: which steps copy files
  const copy = (to, from) => { copies.push(steps.length); steps.push(copyFiles(to, from)); };
  if (mode === 'new') steps.push(db.prepare(`INSERT INTO collections (id, email, name, created) SELECT ?3, ?2, ?4, ?5 WHERE ${open}`).bind(id, me, target, name, now));
  if (mode === 'replace') steps.push(
    db.prepare(`DELETE FROM collection_items WHERE (collection_id = ?3 OR collection_id IN ${inOld}) AND ${theirs}`).bind(id, me, target),
    db.prepare(`UPDATE collection_shares SET state = 'cancelled' WHERE collection_id IN ${inOld} AND state = 'pending' AND ${theirs}`).bind(id, me, target),
    db.prepare(`DELETE FROM collections WHERE id IN ${inOld} AND ${theirs}`).bind(id, me, target));
  copy(target, s.id);
  for (const x of pairs) {
    if (x.made) steps.push(db.prepare(`INSERT INTO collections (id, email, name, created, parent) SELECT ?4, ?2, name, ?5, ?3 FROM collections WHERE id = ?6 AND ${theirs}`).bind(id, me, x.parent, x.to, now, x.from));
    copy(x.to, x.from);
  }
  steps.push(db.prepare(`UPDATE collection_shares SET state = 'accepted', answered = ?4, name = ?5 WHERE id = ?1 AND to_email = ?2 AND state = 'pending' AND ${theirs}`).bind(id, me, target, now, s.name));
  const done = await db.batch(steps);
  if (!done.at(-1).meta.changes) return gone();
  const files = copies.reduce((n, i) => n + (done[i].meta.changes || 0), 0);
  logShare(c, 'share_accepted', `${s.name} · from ${from}${mode === 'merge' ? ` · added to their own (${files} new)` : mode === 'replace' ? ' · replaced their own' : ''}`);
  return c.json({ ok: true, id: target, name, mode, files });
}));

// Saved looks: a filter, its strength and the light and colour settings.
const LOOK_KEYS = ['bright', 'contrast', 'highlights', 'shadows', 'sat', 'warm', 'tint'];
app.get('/api/looks', requireVisitor, requirePremium, wrap(async (c) => {
  const { results } = await c.env.DB.prepare('SELECT id, name, data FROM looks WHERE email = ?1 ORDER BY name').bind(favOwner(c)).all();
  return c.json(results.map((r) => ({ id: r.id, name: r.name, ...JSON.parse(r.data) })));
}));
app.post('/api/looks', requireVisitor, requirePremium, wrap(async (c) => {
  const b = await body(c), name = cleanName(b.name), email = favOwner(c), db = c.env.DB;
  if (!name) return c.json({ error: 'Type a name.' }, 400);
  const num = (v, lo) => Math.max(lo, Math.min(100, Math.round(Number(v)) || 0));
  const look = { filter: /^[a-z0-9]{1,20}$/.test(b.filter || '') ? b.filter : 'none', strength: num(b.strength ?? 100, 0), adj: Object.fromEntries(LOOK_KEYS.map((k) => [k, num(b.adj?.[k], -100)]).filter(([, v]) => v)) };
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM looks WHERE email = ?1 AND name != ?2').bind(email, name).first();
  if (n >= LOOKS_MAX) return c.json({ error: `You can save up to ${LOOKS_MAX} looks.` }, 400);
  const row = await db.prepare(`INSERT INTO looks (id, email, name, data, created) VALUES (?1, ?2, ?3, ?4, ?5)
      ON CONFLICT(email, name) DO UPDATE SET data = excluded.data, name = excluded.name RETURNING id`).bind(crypto.randomUUID(), email, name, JSON.stringify(look), new Date().toISOString()).first();
  return c.json({ id: row.id, name, ...look });
}));
app.delete('/api/looks/:id', requireVisitor, requirePremium, wrap(async (c) => {
  await c.env.DB.prepare('DELETE FROM looks WHERE id = ?1 AND email = ?2').bind(c.req.param('id'), favOwner(c)).run();
  return c.json({ ok: true });
}));

// Star or unstar one file: { id, path, on, name?, size?, rev? }.
app.put('/api/favorites', requireVisitor, async (c) => {
  const b = await body(c);
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  let p;
  try { p = normPath(b.path); } catch { return c.json({ error: 'Bad path.' }, 400); }
  if (!link || !p) return c.json({ error: 'Unknown file.' }, 404);
  const email = favOwner(c), db = c.env.DB;
  if (b.on) {
    if (!favVisible(c, link, p)) return c.json({ error: 'Unknown file.' }, 404);
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 300) : p.split('/').pop();
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM favorites WHERE email = ?1').bind(email).first();
    if (n >= 5000) return c.json({ error: 'You can have up to 5,000 favorites.' }, 400);
    const r = await db.prepare(`INSERT INTO favorites (email, link_id, path, name, kind, size, rev, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
        ON CONFLICT(email, link_id, path) DO UPDATE SET name = excluded.name, size = excluded.size, rev = excluded.rev`)
      .bind(email, link.id, p, name, kindOf(name), Number.isFinite(b.size) ? b.size : null, typeof b.rev === 'string' ? b.rev.slice(0, 100) : '', new Date().toISOString()).run();
    if (r.meta.changes) track(c, 'favorite_add', link, p);
  } else {
    const r = await db.prepare('DELETE FROM favorites WHERE email = ?1 AND link_id = ?2 AND path = ?3').bind(email, link.id, p).run();
    if (r.meta.changes) track(c, 'favorite_remove', link, p);
  }
  return c.json({ ok: true, on: Boolean(b.on) });
});

// Star many files of one album at once, or unstar them (on: false): { id, on?, files: [{ path, size?, rev? }] }. One Activity entry with the number changed.
app.post('/api/favorites/bulk', requireVisitor, wrap(async (c) => {
  const b = await body(c), db = c.env.DB, email = favOwner(c), now = new Date().toISOString();
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  const off = b.on === false;
  if (!link) return c.json({ error: 'Unknown album.' }, 404);
  if (!Array.isArray(b.files) || !b.files.length || b.files.length > 500) return c.json({ error: 'Pick 1 to 500 files.' }, 400);
  const ops = [];
  for (const f of b.files) {
    let p = '';
    try { p = normPath(f?.path); } catch { /* skipped below */ }
    if (!p) continue;
    if (off) { ops.push(db.prepare('DELETE FROM favorites WHERE email = ?1 AND link_id = ?2 AND path = ?3').bind(email, link.id, p)); continue; }
    if (!favVisible(c, link, p)) continue;
    const name = p.split('/').pop();
    ops.push(db.prepare('INSERT INTO favorites (email, link_id, path, name, kind, size, rev, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT DO NOTHING')
      .bind(email, link.id, p, name, kindOf(name), Number.isFinite(f.size) ? f.size : null, typeof f.rev === 'string' ? f.rev.slice(0, 100) : '', now));
  }
  const { n } = await db.prepare('SELECT COUNT(*) AS n FROM favorites WHERE email = ?1').bind(email).first();
  if (!off && n + ops.length > 5000) return c.json({ error: 'You can have up to 5,000 favorites.' }, 400);
  let changed = 0;
  for (let i = 0; i < ops.length; i += 50) changed += (await db.batch(ops.slice(i, i + 50))).reduce((s, r) => s + (r.meta.changes || 0), 0);
  if (changed) track(c, off ? 'favorite_remove' : 'favorite_add', link, '', '', `${changed} file${changed === 1 ? '' : 's'}`);
  return c.json({ ok: true, changed });
}));

// Take a whole album out of Favorites.
app.delete('/api/favorites/albums/:link', requireVisitor, wrap(async (c) => {
  const link = (await getLinks(c)).find((l) => l.id === c.req.param('link'));
  if (!link) return c.json({ error: 'Unknown album.' }, 404);
  const { meta: { changes: n = 0 } } = await c.env.DB.prepare('DELETE FROM favorites WHERE email = ?1 AND link_id = ?2').bind(favOwner(c), link.id).run();
  if (n) track(c, 'favorite_remove', link, '', '', `${n} file${n === 1 ? '' : 's'}`);
  return c.json({ ok: true, changed: n });
}));

// ---------------------------------------------------------------- team tags
// Albums with one or two teams: every file counts as tagged with them (nothing stored). Albums with three or more
// (or none): visitors tag single files from the viewer, picking from the team list; only the admin can add a new team.
// A visitor can remove their own tags; the admin can remove any. Each file carries at most N teams (Settings).
const PLACEHOLDER_TEAM = /^all\s*teams?$/i; // "All Teams" on e.g. cross country isn't a real team
const realTeams = (link) => [...new Set((link.teams || []).map((t) => String(t).trim()).filter((t) => t && !PLACEHOLDER_TEAM.test(t)))];
const impliedTeams = (link) => { const t = realTeams(link); return t.length >= 1 && t.length <= 2 ? t : null; };
async function allTeams(c) {
  const seen = new Map();
  for (const l of await getLinks(c)) for (const t of realTeams(l)) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  const { results } = await c.env.DB.prepare('SELECT name FROM teams').all();
  for (const r of results) if (!seen.has(r.name.toLowerCase()) && !PLACEHOLDER_TEAM.test(r.name)) seen.set(r.name.toLowerCase(), r.name);
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}
// The site owner's tags are 'admin'; everyone else's are their email (listed admins and power users too).
const tagOwner = (c) => c.get('userEmail') || (c.get('isAdmin') ? 'admin' : c.get('visitor') || '');

// The team list (for the viewer's picker and the Team filter) and how many tagged files each has.
app.get('/api/teams', requireVisitor, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT team, n FROM tag_counts WHERE n > 0').all();
  return c.json({ teams: await allTeams(c), counts: Object.fromEntries(results.map((r) => [r.team, r.n])), maxTeams: c.get('settings').getTagging().maxTeams });
});

// One file's teams: the album's own (one or two teams) or its tags.
app.get('/api/tags', requireVisitor, requireUnlocked, requireShown, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const p = normPath(c.req.query('path'));
  const implied = impliedTeams(link);
  const me = tagOwner(c), admin = c.get('isAdmin');
  const tags = implied ? [] : (await c.env.DB.prepare('SELECT team, email FROM tags WHERE link_id = ?1 AND path = ?2 ORDER BY created').bind(link.id, p).all())
    .results.map((r) => ({ team: r.team, mine: r.email === me, removable: admin || (canTag(c) && r.email === me), ...(admin ? { by: r.email } : {}) }));
  // For suggestions: the teams tagged most in this album, and this person's most recent tags (newest first).
  let albumTagged = [], recent = [];
  if (!implied) {
    const [a, r] = await c.env.DB.batch([
      c.env.DB.prepare('SELECT team, COUNT(*) AS n FROM tags WHERE link_id = ?1 GROUP BY team ORDER BY n DESC LIMIT 8').bind(link.id),
      c.env.DB.prepare('SELECT team FROM tags WHERE email = ?1 ORDER BY created DESC LIMIT 30').bind(me),
    ]);
    albumTagged = a.results.map((x) => x.team);
    recent = [...new Set(r.results.map((x) => x.team))].slice(0, 8);
  }
  return c.json({ implied, tags, albumTeams: realTeams(link), albumTagged, recent, maxTeams: c.get('settings').getTagging().maxTeams, canAddTeams: admin, canTag: canTag(c) });
}));

// Add or remove one team on one file: { id, path, team, on, name?, size?, rev? }.
app.put('/api/tags', requireVisitor, requireTagger, wrap(async (c) => {
  const b = await body(c);
  const db = c.env.DB, admin = c.get('isAdmin'), me = tagOwner(c);
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  let p;
  try { p = normPath(b.path); } catch { return c.json({ error: 'Bad path.' }, 400); }
  if (!link || !p || !isUnlocked(c, link) || (!admin && isHidden(link, p))) return c.json({ error: 'Unknown file.' }, 404);
  if (impliedTeams(link)) return c.json({ error: "This album's teams are set for every photo already." }, 400);
  const raw = String(b.team || '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.length > 60) return c.json({ error: 'Pick a team.' }, 400);
  if (b.on) {
    let team = (await allTeams(c)).find((t) => t.toLowerCase() === raw.toLowerCase());
    if (!team) {
      if (!admin || PLACEHOLDER_TEAM.test(raw)) return c.json({ error: 'Pick a team from the list.' }, 400);
      team = raw; // the admin typed a new team: it joins the list
      await db.prepare('INSERT INTO teams (name, created) VALUES (?1, ?2) ON CONFLICT(name) DO NOTHING').bind(team, new Date().toISOString()).run();
    }
    const { n } = await db.prepare('SELECT COUNT(*) AS n FROM tags WHERE link_id = ?1 AND path = ?2').bind(link.id, p).first();
    const max = c.get('settings').getTagging().maxTeams;
    if (n >= max) return c.json({ error: `A photo can have at most ${max} team${max === 1 ? '' : 's'}.` }, 400);
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 300) : p.split('/').pop();
    const [ins] = await db.batch([
      db.prepare(`INSERT INTO tags (link_id, path, team, email, name, kind, size, rev, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
        ON CONFLICT(link_id, path, team) DO NOTHING`)
        .bind(link.id, p, team, me, name, kindOf(name), Number.isFinite(b.size) ? b.size : null, typeof b.rev === 'string' ? b.rev.slice(0, 100) : '', new Date().toISOString()),
    ]);
    if (ins.meta.changes) {
      await db.prepare('INSERT INTO tag_counts (team, n) VALUES (?1, 1) ON CONFLICT(team) DO UPDATE SET n = n + 1').bind(team).run();
      track(c, 'tag_add', link, p, '', team);
    }
    return c.json({ ok: true, team });
  }
  const row = await db.prepare('SELECT team, email FROM tags WHERE link_id = ?1 AND path = ?2 AND team = ?3 COLLATE NOCASE').bind(link.id, p, raw).first();
  if (!row) return c.json({ ok: true });
  if (!admin && row.email !== me) return c.json({ error: 'Only the person who added this tag, or an admin, can remove it.' }, 403);
  const del = await db.prepare('DELETE FROM tags WHERE link_id = ?1 AND path = ?2 AND team = ?3').bind(link.id, p, row.team).run();
  if (del.meta.changes) {
    await db.prepare('UPDATE tag_counts SET n = MAX(0, n - 1) WHERE team = ?1').bind(row.team).run();
    track(c, 'tag_remove', link, p, '', row.team);
  }
  return c.json({ ok: true });
}));

// Every tagged file of one team (the Team filter's "tagged photos" album). Files in hidden places are left out;
// files in albums not unlocked on this device come back marked locked.
// Admin: add or remove one team on many files of one album at once.
// { id, team, on, files: [{ path, name?, size?, rev? }] } -> { team, changed, skipped } (skipped: files already at the cap).
const BULK_TAG_MAX = 1000;
app.post('/api/admin/tags/bulk', requireTagger, wrap(async (c) => {
  const b = await body(c);
  const db = c.env.DB, me = tagOwner(c), admin = c.get('isAdmin');
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  if (!link) return c.json({ error: 'Unknown album.' }, 404);
  if (impliedTeams(link)) return c.json({ error: "This album's teams are set for every photo already." }, 400);
  const raw = String(b.team || '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.length > 60) return c.json({ error: 'Pick a team.' }, 400);
  if (!Array.isArray(b.files) || !b.files.length) return c.json({ error: 'Select some files first.' }, 400);
  if (b.files.length > BULK_TAG_MAX) return c.json({ error: `Select at most ${BULK_TAG_MAX} files at a time.` }, 400);
  const files = new Map();
  for (const f of b.files) {
    let p;
    try { p = normPath(f?.path); } catch { continue; }
    if (p) files.set(p, f);
  }
  if (!files.size) return c.json({ error: 'Select some files first.' }, 400);
  const paths = [...files.keys()];
  const now = new Date().toISOString();

  if (b.on) {
    let team = (await allTeams(c)).find((t) => t.toLowerCase() === raw.toLowerCase());
    if (!team) {
      if (!admin || PLACEHOLDER_TEAM.test(raw)) return c.json({ error: 'Pick a team from the list.' }, 400);
      team = raw; // a new team (admins only): it joins the list
      await db.prepare('INSERT INTO teams (name, created) VALUES (?1, ?2) ON CONFLICT(name) DO NOTHING').bind(team, now).run();
    }
    // How many teams each file has now, and which already have this one, so the cap is kept.
    const counts = new Map(), has = new Set();
    const { results } = await db.prepare('SELECT path, team FROM tags WHERE link_id = ?1').bind(link.id).all();
    for (const r of results) {
      counts.set(r.path, (counts.get(r.path) || 0) + 1);
      if (r.team.toLowerCase() === team.toLowerCase()) has.add(r.path);
    }
    const max = c.get('settings').getTagging().maxTeams;
    const todo = paths.filter((p) => !has.has(p) && (counts.get(p) || 0) < max);
    const skipped = paths.filter((p) => !has.has(p) && (counts.get(p) || 0) >= max).length;
    let changed = 0;
    for (let i = 0; i < todo.length; i += 50) {
      const res = await db.batch(todo.slice(i, i + 50).map((p) => {
        const f = files.get(p);
        const name = typeof f.name === 'string' && f.name.trim() ? f.name.trim().slice(0, 300) : p.split('/').pop();
        return db.prepare(`INSERT INTO tags (link_id, path, team, email, name, kind, size, rev, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
          ON CONFLICT(link_id, path, team) DO NOTHING`)
          .bind(link.id, p, team, me, name, kindOf(name), Number.isFinite(f.size) ? f.size : null, typeof f.rev === 'string' ? f.rev.slice(0, 100) : '', now);
      }));
      changed += res.reduce((s, r) => s + (r.meta.changes || 0), 0);
    }
    if (changed) {
      await db.prepare('INSERT INTO tag_counts (team, n) VALUES (?1, ?2) ON CONFLICT(team) DO UPDATE SET n = n + ?2').bind(team, changed).run();
      track(c, 'tag_add', link, changed === 1 ? todo[0] : '', '', `${team} (${changed} file${changed === 1 ? '' : 's'})`);
    }
    return c.json({ team, changed, skipped });
  }

  // Removing: an admin can take off anyone's tag; a power user only their own.
  const row = await db.prepare('SELECT team FROM tags WHERE link_id = ?1 AND team = ?2 COLLATE NOCASE LIMIT 1').bind(link.id, raw).first();
  if (!row) return c.json({ team: raw, changed: 0, skipped: 0 });
  let changed = 0;
  for (let i = 0; i < paths.length; i += 90) { // D1 allows up to 100 bound values per statement
    const chunk = paths.slice(i, i + 90);
    const r = await db.prepare(`DELETE FROM tags WHERE link_id = ?1 AND team = ?2 AND path IN (${chunk.map((_, j) => `?${j + 4}`).join(',')})
        AND (?3 = '' OR email = ?3)`).bind(link.id, row.team, admin ? '' : me, ...chunk).run();
    changed += r.meta.changes || 0;
  }
  if (changed) {
    await db.prepare('UPDATE tag_counts SET n = MAX(0, n - ?2) WHERE team = ?1').bind(row.team, changed).run();
    track(c, 'tag_remove', link, '', '', `${row.team} (${changed} file${changed === 1 ? '' : 's'})`);
  }
  return c.json({ team: row.team, changed, skipped: 0 });
}));

// The files in one album that have team tags, for the tag mark on grid tiles: { "/path": ["Team", …] }.
// (Albums with one or two teams have every photo tagged already: no marks needed there.)
app.get('/api/tags/album', requireVisitor, requireUnlocked, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const out = {};
  if (impliedTeams(link)) return c.json(out);
  const { results } = await c.env.DB.prepare('SELECT path, team FROM tags WHERE link_id = ?1 ORDER BY created').bind(link.id).all();
  for (const r of results) {
    if (!c.get('isAdmin') && isHidden(link, r.path)) continue;
    (out[r.path] ||= []).push(r.team);
  }
  return c.json(out);
}));

app.get('/api/tags/team', requireVisitor, async (c) => {
  const team = String(c.req.query('team') || '').trim();
  if (!team) return c.json([]);
  const { results } = await c.env.DB.prepare('SELECT link_id, path, name, kind, size, rev, created FROM tags WHERE team = ?1 COLLATE NOCASE ORDER BY created DESC LIMIT 5000')
    .bind(team).all();
  const byId = new Map((await getLinks(c)).map((l) => [l.id, l]));
  const out = [];
  for (const r of results) {
    const link = byId.get(r.link_id);
    if (!link || (!c.get('isAdmin') && isHidden(link, r.path))) continue;
    out.push({ linkId: r.link_id, album: link.alias, albumDate: link.date || '', path: r.path, name: r.name, kind: r.kind, size: r.size, rev: r.rev || '', added: r.created,
      ...(isUnlocked(c, link) ? {} : { locked: true }) });
  }
  return c.json(out);
});

// Admin: the latest tags (to spot and undo bad ones) and the per-file cap.
// The Team tags table: the latest 200 matching the column filters (day, team, album name, file name, who added it).
app.get('/api/admin/tags', requireSection('tags'), async (c) => {
  const db = c.env.DB, q = c.req.query();
  const links = await getLinks(c);
  const byId = new Map(links.map((l) => [l.id, l]));
  const where = [], args = [];
  const arg = (v) => { args.push(v); return `?${args.length}`; };
  const like = (v) => `%${String(v).toLowerCase().replace(/[\\%_]/g, (m) => '\\' + m)}%`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.day || '')) {
    // That day in the admin's time zone (tz = the browser's offset in minutes, as getTimezoneOffset gives it).
    const start = Date.parse(q.day + 'T00:00:00Z') + (Math.max(-900, Math.min(900, Number(q.tz) || 0))) * 60000;
    where.push(`created >= ${arg(new Date(start).toISOString())} AND created < ${arg(new Date(start + 864e5).toISOString())}`);
  }
  if (q.team) where.push(`team = ${arg(q.team)} COLLATE NOCASE`);
  if (q.by) where.push(`email = ${arg(q.by)}`);
  if (q.file) where.push(`LOWER(path) LIKE ${arg(like(q.file))} ESCAPE '\\'`);
  if (q.album) {
    const ids = links.filter((l) => String(l.alias || '').toLowerCase().includes(q.album.toLowerCase())).map((l) => l.id).slice(0, 90);
    where.push(ids.length ? `link_id IN (${ids.map(arg).join(',')})` : '0');
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [{ results }, matched, total, teams, by] = await Promise.all([
    db.prepare(`SELECT link_id, path, team, email, created FROM tags ${w} ORDER BY created DESC LIMIT 200`).bind(...args).all(),
    db.prepare(`SELECT COUNT(*) AS n FROM tags ${w}`).bind(...args).first(),
    db.prepare('SELECT COUNT(*) AS n FROM tags').first(),
    db.prepare('SELECT DISTINCT team FROM tags ORDER BY team COLLATE NOCASE').all(),
    db.prepare('SELECT DISTINCT email FROM tags ORDER BY email').all(),
  ]);
  return c.json({ total: total?.n || 0, matched: matched?.n || 0, teams: teams.results.map((r) => r.team), by: by.results.map((r) => r.email),
    rows: results.map((r) => ({ linkId: r.link_id, album: byId.get(r.link_id)?.alias || '(deleted album)', path: r.path, team: r.team, email: r.email, t: r.created })) });
});
app.get('/api/admin/tagging', requireSection('tags'), (c) => c.json(c.get('settings').getTagging()));
app.put('/api/admin/tagging', requireSection('tags'), async (c) => {
  try { return c.json(await c.get('settings').setTagging(await body(c))); }
  catch (e) { return c.json({ error: e.message }, 400); }
});

// Ready-made previews with the watermark in them, in a "preview" folder next to the photos in Dropbox (made on the admin's "Make previews"
// page, maker.js). They need no image transformation at any size: Dropbox makes the smaller ones from them.
const noPreviews = new Map(); // folder -> until when not to look again, for folders without previews
async function readyPreview(c, link, p, size) {
  const folder = inFolder(link, p.slice(0, p.lastIndexOf('/'))).toLowerCase();
  if (noPreviews.get(folder) > Date.now() || !IMAGE_EXT.test(p)) return null;
  if (noPreviews.size > 2000) noPreviews.clear();
  const path = inFolder(link, previewPath(p));
  try {
    const r = size === 'w2048h1536' ? await dbxContent(c.env, 'files/download', { path })
      : await dbxContent(c.env, 'files/get_thumbnail_v2', { resource: { '.tag': 'path', path }, format: 'jpeg', ...asThumb(size) });
    const bytes = await r.arrayBuffer();
    return bytes.byteLength ? bytes : null;
  } catch (e) {
    if (e.upstream === 409) {
      await dbxRpc(c.env, 'files/get_metadata', { path: `${folder}/${PREVIEW_DIR}` }).catch((err) => {
        if (err.upstream === 409) noPreviews.set(folder, Date.now() + LIST_TTL);
      });
    }
    return null; // made the usual way instead
  }
}
setupMaker(app, { requireAdmin, requireDropbox, getLinks, linkById, inFolder, normPath, dbxRpc, dbxContent, isImage: (name) => IMAGE_EXT.test(name),
  onChange: () => noPreviews.clear() });
setupLogos(app, { requireVisitor, requireAdmin, requireDropbox, dbxRpc, dbxContent, allTeams });
setupFaces(app, { requireAdmin, requireDropbox, requireSearch: [requireVisitor, requirePremiumOrStaff, requireUnlocked, requireShown], getLinks, linkById, inFolder, normPath, dbxRpc,
  isImage: (name) => IMAGE_EXT.test(name), isHidden });

// Dropbox's sizes. Except for the smallest one of the grid, the first number is the photo's short side: w480h320 gives 720×480.
// s240 (384×256) and s320 (480×320) are two small ones more, for slide shows that should use little data.
const THUMB_SIZES = ['w256h256', 'w480h320', 'w640h480', 'w960h640', 'w1024h768', 'w2048h1536', 's240', 's320'];
const asThumb = (size) => (size === 's240' ? { size: 'w256h256', mode: 'fitone_bestfit' } : size === 's320' ? { size: 'w480h320', mode: 'strict' } : { size, mode: size === 'w256h256' ? 'strict' : 'fitone_bestfit' });
// Only the smallest grid thumbnail (about 256×171) goes out plain, with the watermark drawn over it in the page;
// every bigger size has it burned in, whatever the page or a hand-edited address asks for (except for visitors with
// unlimited downloads: the server checks that itself).
const PLAIN_SIZE = 'w256h256';

// A file opened in the admin page's Activity popup (look=1): not recorded as a view, or the log would fill with its own readers.
const isAdminLook = (c) => c.req.query('look') === '1' && canSection(c, 'activity');

app.get('/api/dropbox/thumb', requireVisitor, requireUnlocked, requireShown, requireDropbox, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const q = c.req.query();
  const size = THUMB_SIZES.includes(q.size) ? q.size : PLAIN_SIZE;
  const p = normPath(q.path);
  // The large size is what the full-screen viewer shows, so each one counts as a photo view.
  const look = isAdminLook(c);
  // The search by face or uniform (faces.js) compares every photo of an album, in the browser. The people who may search get
  // copies without the watermark, straight from Dropbox: never shown or stored, so they use no image transformations and
  // no preview storage. scan=1: a copy of about 2,000 pixels; scan=full: the
  // original file, for staff and Unlimited only (Premium alone gets the copy: originals are what downloads are paid for).
  const scan = Boolean(q.scan) && (canTag(c) || await credits.isPremium(c));
  const isView = size === 'w2048h1536' && !q.pre && !look && !scan;
  if (isView) track(c, 'view_photo', link, p);
  const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': isView ? 'private, no-cache' : 'private, max-age=86400' };

  // Where a preview comes from, fastest first: this data centre's edge cache, then R2 (kept for good, up to the cap),
  // then the album's ready-made previews, then Dropbox + watermark (which then fills R2 and the edge cache). `v` (file rev) is in the key, so a changed file
  // gets a new preview.
  // The admin popup doesn't know the rev, so it is looked up: that finds the preview the gallery already made.
  if (scan) {
    const full = q.scan === 'full' && (canTag(c) || await credits.isUnmarked(c)), path = inFolder(link, p), dest = c.req.header('sec-fetch-dest');
    if (!IMAGE_EXT.test(p)) return c.json({ error: 'Not a photo.' }, 400);
    // Only for the search's own requests: opened in a tab or put in a page, an original would be a free download.
    if (dest && dest !== 'empty') return c.json({ error: 'Not available.' }, 403);
    try {
      const r = full ? await dbxContent(c.env, 'files/download', { path })
        : await dbxContent(c.env, 'files/get_thumbnail_v2', { resource: { '.tag': 'path', path }, format: 'jpeg', size: 'w2048h1536', mode: 'fitone_bestfit' });
      return new Response(r.body, { headers: { 'Content-Type': full ? 'application/octet-stream' : 'image/jpeg', 'Cache-Control': 'private, no-store' } });
    } catch (e) {
      if (e.upstream === 429) return c.json({ error: 'Dropbox is busy. Try again in a moment.' }, 429);
      throw e;
    }
  }
  const rev = look ? String((await dbxRpc(c.env, 'files/get_metadata', { path: inFolder(link, p) })).rev || '') : typeof q.v === 'string' ? q.v.slice(0, 64) : '';
  // Unlimited visitors get every size without the watermark (kept apart from the marked ones). The admin popup shows
  // the picture other visitors get, which is usually already made.
  const large = size !== PLAIN_SIZE && (look || !(await credits.isUnmarked(c))); // burned-in tiled watermark
  const key = crypto.createHash('sha256').update(`${linkSource(link)}|${p}|${size}|${rev}|${large ? WM_TILED_VERSION : PLAIN_VERSION}`).digest('hex');
  const cacheKey = new Request(`${new URL(c.req.url).origin}/__thumbs/${key}.jpg`);
  const cache = caches.default;
  const edgeCopy = (bytes) => cache.put(cacheKey, new Response(bytes, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=2592000' } }));
  const hit = await cache.match(cacheKey);
  if (hit) {
    c.executionCtx.waitUntil(previews.noteView(c.env, key));
    return new Response(hit.body, { headers });
  }
  const stored = await previews.getStored(c.env, key).catch(() => null);
  if (stored) {
    c.executionCtx.waitUntil(Promise.all([previews.noteView(c.env, key), edgeCopy(stored)]));
    return new Response(stored, { headers });
  }

  // A ready-made one stays in Dropbox for good, so it isn't copied to R2 (that room is for the ones that cost something).
  const ready = large ? await readyPreview(c, link, p, size) : null;
  if (ready) {
    c.executionCtx.waitUntil(edgeCopy(ready));
    return new Response(ready, { headers });
  }

  const resource = { '.tag': 'path', path: inFolder(link, p) };
  // The smallest grid size fits inside 256×256 (a 3:2 photo comes back 256×171); the others cover their size.
  const upstream = await dbxContent(c.env, 'files/get_thumbnail_v2', { resource, format: 'jpeg', ...asThumb(size) });
  const plain = await upstream.arrayBuffer();
  if (!upstream.ok || !plain.byteLength) return c.json({ error: 'This preview is not available right now.' }, 502);
  let marked = plain;
  if (large) {
    // Every size but the smallest gets the watermark repeated all over (one Cloudflare Images transformation, once);
    // other visitors never get it without. The smallest grid thumbnail needs no transformation at all.
    try {
      marked = await (await addWatermark(c.env, plain, new URL(c.req.url).origin, { tiled: true })).arrayBuffer();
    } catch (err) {
      console.warn('Watermark failed:', err.message);
      return c.json({ error: 'This preview is not available right now.' }, 503);
    }
  }
  c.executionCtx.waitUntil(Promise.all([edgeCopy(marked), previews.store(c.env, key, marked)]));
  return new Response(marked, { headers });
}));

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', pdf: 'application/pdf',
};

// The gallery noticed a visitor trying to save a photo, or what looks like a screenshot (a hint only: most screenshots
// can't be seen by a web page). Recorded once per file, visitor and day; track() leaves admins out.
const SIGNALS = { save: 'save_attempt', shot: 'screenshot', card_open: 'card_open', card_save: 'card_save', card_share: 'card_share' }; // card_…: trading cards (public/card.js)
const SIGNALS_PER_DAY = 300; // per visitor and kind, so the log can't be flooded
// The file a page's report is about, { link, p }, if this visitor can see it.
async function reported(c, b) {
  const link = (await getLinks(c)).find((l) => l.id === b.id);
  let p;
  try { p = normPath(typeof b.path === 'string' ? b.path.slice(0, 1000) : ''); } catch { return null; }
  return link && isUnlocked(c, link) && !isHidden(link, p) ? { link, p } : null;
}
app.post('/api/signal', requireVisitor, wrap(async (c) => {
  const b = await body(c);
  const type = Object.hasOwn(SIGNALS, b.kind) ? SIGNALS[b.kind] : '';
  const { link, p } = (await reported(c, b)) || {};
  if (!type || !link) return c.json({ error: 'Bad request.' }, 400);
  if (c.get('isAdmin')) return c.json({ ok: true });
  const seen = await c.env.DB.prepare('SELECT COUNT(*) AS n, SUM(link_id = ?4 AND path = ?5) AS same FROM activity WHERE email = ?1 AND type = ?2 AND t >= ?3')
    .bind(c.get('visitor'), type, periodStart(Date.now(), 'day'), link.id, p).first();
  if (!seen?.same && (seen?.n || 0) < SIGNALS_PER_DAY) track(c, type, link, p);
  return c.json({ ok: true });
}));

// Puzzles (public/puzzle.js) in the activity log: opened, finished with the time, and sent to someone as a challenge.
const PUZZLES = { start: 'puzzle_start', done: 'puzzle_done', share: 'puzzle_share' };
app.post('/api/puzzle', requireVisitor, wrap(async (c) => {
  const b = await body(c), type = Object.hasOwn(PUZZLES, b.what) ? PUZZLES[b.what] : '';
  const whole = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const { link, p } = (await reported(c, b)) || {};
  if (!type || !link || !p || !whole(b.n, 100) || b.n < 2 || !whole(b.beat ?? 0, 1e6) || (b.what !== 'start' && !whole(b.s, 1e6))) return c.json({ error: 'Bad request.' }, 400);
  if (c.get('isAdmin')) return c.json({ ok: true });
  const seen = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM activity WHERE email = ?1 AND type = ?2 AND t >= ?3').bind(c.get('visitor'), type, periodStart(Date.now(), 'day')).first();
  const two = (n) => String(n).padStart(2, '0'), clock = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}` : Math.floor(s / 60)) + ':' + two(s % 60);
  const text = [`${b.n} pieces${b.what === 'start' ? '' : ` in ${clock(b.s)}`}`, b.beat && b.what === 'start' ? `challenged to beat ${clock(b.beat)}` : '',
    b.beat && b.what === 'done' ? `${b.s < b.beat ? 'beat' : b.s === b.beat ? 'tied with' : 'did not beat'} the challenge of ${clock(b.beat)}` : ''].filter(Boolean).join(', ');
  if ((seen?.n || 0) < SIGNALS_PER_DAY) track(c, type, link, p, '', text);
  return c.json({ ok: true });
}));

// Would downloading this file use a credit? (The visitor page asks before starting a download.)
app.get('/api/credits/check', requireVisitor, requireUnlocked, requireShown, wrap(async (c) => {
  const check = await credits.checkDownload(c, await linkById(c, c.req.query('id')), normPath(c.req.query('path')));
  return c.json({ ...check, needsTerms: (await terms.state(c)).needed });
}));

const TERMS_FIRST = 'Please agree to the terms of use first. Reload the page and download again to see them.';
app.get('/api/dropbox/file', requireVisitor, requireUnlocked, requireShown, requireDropbox, wrap(async (c) => {
  const link = await linkById(c, c.req.query('id'));
  const p = normPath(c.req.query('path'));
  const download = Boolean(c.req.query('download'));
  const range = c.req.header('range') || '';
  // Paid downloads: an original file costs a credit unless it's a video being played (streamed) in the viewer.
  const isOriginal = download || !VIDEO_EXT.test(p);
  let check = null;
  if (isOriginal) {
    if ((await terms.state(c)).needed) return c.json({ error: TERMS_FIRST, needsTerms: true }, 403);
    check = await credits.checkDownload(c, link, p);
    if (!check.allowed) return c.json({ error: 'You have no downloads left. Buy more to download this file.', needCredits: true }, 402);
  }
  // (A download is logged further down, only once Dropbox is actually sending the file.)
  if (download) { /* logged below */ } else if (VIDEO_EXT.test(p)) { if (isAdminLook(c)) { /* not a view */ } else if (!range || /^bytes=0-/.test(range)) track(c, 'play_video', link, p); } // videos fetch in many ranged parts
  else track(c, 'open_file', link, p);
  const upstream = await dbxContent(c.env, 'files/download', { path: inFolder(link, p) }, range ? { Range: range } : {});
  if (isOriginal && upstream.ok) { // only once Dropbox is actually sending it
    const how = await credits.chargeDownload(c, link, p, check.mode);
    if (download) track(c, how === 'again' ? 'download_again' : 'download', link, p, '', c.req.query('edited') === 'card' ? 'trading card' : c.req.query('edited') ? 'edited' : '');
  }

  let name = p.split('/').pop();
  try { name = JSON.parse(upstream.headers.get('dropbox-api-result') || '{}').name || name; } catch { /* ignore */ }
  const ext = (name.split('.').pop() || '').toLowerCase();
  const headers = new Headers({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'private, max-age=3600',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}));

// ---------------------------------------------------------------- About me and FAQ pages
// (And How to, which starts with the words in howto-text.js.)
// Each page is HTML written in the admin's editor, kept in docs (so it's in the nightly backup).
// Their pictures are kept in R2 under about/ (separate from the previews, which are under previews/).
const PAGE_DOCS = { about: 'about_page', faq: 'faq_page', howto: 'howto_page' };
const PAGE_FIRST = { howto: DEFAULT_HOWTO }; // shown until the admin saves the page
const ABOUT_MAX = 500_000;
const ABOUT_IMG_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const ABOUT_IMG_MAX = 10 * 1024 * 1024;
const ABOUT_IMG_NAME = /^[a-f0-9-]{36}\.(jpg|png|webp|gif)$/;

async function readPage(c, key) {
  const v = await c.env.DB.prepare('SELECT value FROM docs WHERE name = ?1').bind(PAGE_DOCS[key]).first('value');
  let d = {};
  try { d = JSON.parse(v || '{}'); } catch { /* treat as empty */ }
  return c.json({ html: d.html || PAGE_FIRST[key] || '', updatedAt: d.updatedAt || '' });
}
app.get('/api/about', (c) => readPage(c, 'about'));
app.get('/api/page/:key', (c) => (PAGE_DOCS[c.req.param('key')] ? readPage(c, c.req.param('key')) : c.json({ error: 'Not found.' }, 404)));

// The admins' part of How to: only for them, and kept apart from the page they edit.
app.get('/api/admin/howto', requireAdmin, (c) => { c.header('Cache-Control', 'private, no-store'); return c.json({ html: ADMIN_HOWTO }); });

app.put('/api/admin/page/:key', requireAdmin, async (c) => {
  const doc = PAGE_DOCS[c.req.param('key')];
  if (!doc) return c.json({ error: 'Not found.' }, 404);
  const b = await body(c);
  if (typeof b.html !== 'string') return c.json({ error: 'Nothing to save.' }, 400);
  if (b.html.length > ABOUT_MAX) return c.json({ error: 'The page is too long to save.' }, 400);
  const updatedAt = new Date().toISOString();
  await c.env.DB.prepare('INSERT INTO docs (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value')
    .bind(doc, JSON.stringify({ html: b.html, updatedAt })).run();
  return c.json({ ok: true, updatedAt });
});

// Takes pictures as a form upload (the editor sends one or more) or a single raw picture body.
app.post('/api/admin/about/images', requireAdmin, async (c) => {
  if (!c.env.THUMBS) return c.json({ ok: false, error: 'Picture storage is not set up.' }, 503);
  const ctype = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();
  let pics = [];
  if (ctype === 'multipart/form-data') {
    const form = await c.req.formData();
    for (const v of form.values()) if (typeof v === 'object' && v && 'arrayBuffer' in v) pics.push({ type: (v.type || '').toLowerCase(), bytes: await v.arrayBuffer() });
  } else pics = [{ type: ctype, bytes: await c.req.arrayBuffer() }];
  if (!pics.length) return c.json({ ok: false, error: 'No picture was sent.' }, 400);
  if (pics.length > 20) return c.json({ ok: false, error: 'Add at most 20 pictures at a time.' }, 400);
  for (const p of pics) {
    if (!ABOUT_IMG_TYPES[p.type]) return c.json({ ok: false, error: 'Use a JPEG, PNG, WebP or GIF picture.' }, 400);
    if (!p.bytes.byteLength) return c.json({ ok: false, error: 'The picture is empty.' }, 400);
    if (p.bytes.byteLength > ABOUT_IMG_MAX) return c.json({ ok: false, error: 'The picture is too big (10 MB at most).' }, 400);
  }
  const urls = [];
  for (const p of pics) {
    const name = `${crypto.randomUUID()}.${ABOUT_IMG_TYPES[p.type]}`;
    await c.env.THUMBS.put(`about/${name}`, p.bytes, { httpMetadata: { contentType: p.type } });
    urls.push(`/api/about/images/${name}`);
  }
  return c.json({ ok: true, url: urls[0], urls });
});

app.get('/api/about/images/:name', async (c) => {
  const name = c.req.param('name');
  if (!ABOUT_IMG_NAME.test(name) || !c.env.THUMBS) return c.json({ error: 'Not found.' }, 404);
  const obj = await c.env.THUMBS.get(`about/${name}`);
  if (!obj) return c.json({ error: 'Not found.' }, 404);
  return new Response(obj.body, { headers: { 'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
});

// ---------------------------------------------------------------- the main page
// Signed in: the start page (index.html). Everyone else, search engines too: classic.html, which introduces the site and
// confirms the email. Albums and pages opened from the start page are at /view, the older one-page site at /classic: both classic.html.
const htmlFile = (c, path) => c.env.ASSETS.fetch(new Request(new URL(path, c.req.url), c.req.raw));
async function mainPage(c, signedIn) {
  const file = await htmlFile(c, signedIn ? '/' : '/classic'), r = new Response(file.body, file);
  r.headers.set('Cache-Control', 'private, no-cache');
  return r;
}
app.get('/', (c) => mainPage(c, c.get('isAdmin') || c.get('visitor')));
app.get('/view', (c) => htmlFile(c, '/classic'));
app.get('/new', (c) => c.redirect('/')); // where the start page was tried out

app.all('/api/*', (c) => c.json({ error: 'Not found.' }, 404));
app.onError((err, c) => {
  console.error(err);
  if (c.req.path === '/') return mainPage(c, false);
  return c.json({ error: 'Something went wrong.' }, 500);
});

// `scheduled` runs from the cron triggers in wrangler.jsonc (the nightly backup email).
export default { fetch: app.fetch, scheduled: runScheduled };

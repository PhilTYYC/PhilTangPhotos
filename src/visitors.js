// Visitor email verification, visitor cookie, and activity tracking.
//
//  POST /api/visitor/start   { email }        -> emails a 6-digit code
//  POST /api/visitor/verify  { email, code }  -> sets the visitor cookie
//  GET  /api/visitor/me                       -> { verified, email }
//  POST /api/visitor/logout
//  Admin: GET /api/admin/visitors, /api/admin/activity, /api/admin/activity.csv
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { sendMail, mailReady } from './mail.js';

const VISITOR_COOKIE = 'ptp_visitor';
const VISITOR_DAYS = 180;
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 45 * 1000;
const MAX_ATTEMPTS = 5;
const SENDS_PER_IP_PER_HOUR = 10;
export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;
const BLOCKED_MSG = 'Access to the photos has been turned off for this email.';

export const clientIp = (c) => c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0].trim() || '';
export const secureFlag = (c) => (new URL(c.req.url).protocol === 'https:' ? '; Secure' : '');
const DOWNLOAD_TYPES = "('download', 'download_again')";
const VIEW_TYPES = "('view_photo', 'play_video', 'open_file')";
const TZ = 'America/Edmonton';

/** Minutes Alberta is ahead of UTC at this instant (negative). */
function zoneOffset(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 60000;
}
/** Start of today / this week (Monday) / this month in Alberta, as an ISO time. */
export function periodStart(ms, kind) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  let day = +p.day;
  if (kind === 'week') day -= ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday);
  if (kind === 'month') day = 1;
  const midnight = Date.UTC(+p.year, p.month - 1, day); // that date's midnight, read as UTC
  let t = midnight - zoneOffset(midnight) * 60000;
  t = midnight - zoneOffset(t) * 60000; // right across a daylight-saving change
  return new Date(t).toISOString();
}
const normEmail = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
const body = (c) => c.req.json().catch(() => ({}));

// ------------------------------------------------------------ email
async function sendCode(env, settings, email, code) {
  if (!mailReady(env, settings)) {
    console.log(`[dev] Verification code for ${email}: ${code}`);
    return;
  }
  await sendMail(env, settings, {
    to: email,
    subject: `${code} is your Phil Tang Photos code`,
    text: `Your verification code is ${code}\n\nEnter it on the Phil Tang Photos site to view the photos. It expires in 10 minutes.\n\nIf you didn't ask for this, you can ignore this email.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:420px;margin:auto;padding:24px;color:#222">
        <div style="font-size:18px;letter-spacing:.15em;text-transform:uppercase">Phil Tang <span style="color:#b9873d">Photos</span></div>
        <p>Your verification code is</p>
        <div style="font-size:34px;font-weight:700;letter-spacing:.3em;margin:8px 0 16px">${code}</div>
        <p style="color:#555">Enter it on the site to view the photos. It expires in 10 minutes.</p>
        <p style="color:#999;font-size:12px">If you didn't ask for this, you can ignore this email.</p></div>`,
  });
}

// ------------------------------------------------------------ rate limits (shared by all Worker instances)
/** Attempts in `bucket` within the last `windowMs`. */
export async function hitCount(db, bucket, windowMs) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM hits WHERE bucket = ?1 AND t > ?2').bind(bucket, Date.now() - windowMs).first();
  return r?.n || 0;
}
export const addHit = (db, bucket) => db.prepare('INSERT INTO hits (bucket, t) VALUES (?1, ?2)').bind(bucket, Date.now()).run();
export const clearHits = (db, bucket) => db.prepare('DELETE FROM hits WHERE bucket = ?1').bind(bucket).run();

/** Housekeeping, run now and then: old rate-limit rows and expired codes. */
export async function sweep(db) {
  await db.batch([
    db.prepare('DELETE FROM hits WHERE t < ?1').bind(Date.now() - 24 * 3600e3),
    db.prepare('DELETE FROM codes WHERE exp < ?1').bind(Date.now() - 3600e3),
  ]);
}

// ------------------------------------------------------------ cookie
/** The organizations column (a JSON list) as an array. */
// Emails in this organization are the owner's own, for trying the site: Premium can be switched off for them at any time.
const isTest = (orgs) => orgs.some((o) => o.trim().toLowerCase() === 'test account');
const parseOrgs = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter((x) => typeof x === 'string') : []; } catch { return []; } };

export function visitorTokens(sign) {
  const b64u = (s) => Buffer.from(s).toString('base64url');
  return {
    make(email) {
      const b = `${b64u(email)}.${Date.now() + VISITOR_DAYS * 864e5}`;
      return `${b}.${sign('visitor:' + b)}`;
    },
    read(token) {
      const [e, exp, sig] = String(token || '').split('.');
      if (!e || !exp || !sig) return '';
      const a = Buffer.from(sig), b = Buffer.from(sign(`visitor:${e}.${exp}`));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || Number(exp) < Date.now()) return '';
      return Buffer.from(e, 'base64url').toString();
    },
  };
}

export default function setupVisitors(app, { sign, readCookie, requireAdmin, requireSection, requireVisitorColumn, visitorColumns, onFirstSignIn, roleInfo, afterVerify }) {
  const tokens = visitorTokens(sign);
  const hashCode = (email, code) => sign(`code:${email}:${code}`);
  const blockedReply = (c) => ({ error: BLOCKED_MSG, blocked: true, contact: c.get('settings').getSmtp().from || '' });

  // Identify every request (admin or verified visitor).
  // A blocked visitor keeps their cookie but is treated as having no access (and is not tracked).
  for (const path of ['/', '/api/*']) app.use(path, async (c, next) => {
    // A signed-in power user or listed admin counts as that verified visitor.
    let visitor = c.get('userEmail') || tokens.read(readCookie(c, VISITOR_COOKIE));
    if (visitor && !c.get('isAdmin')) {
      const row = await c.env.DB.prepare('SELECT blocked, organizations FROM visitors WHERE email = ?1').bind(visitor).first();
      if (row?.blocked) { c.set('blockedEmail', visitor); visitor = ''; }
      else c.set('visitorOrgs', parseOrgs(row?.organizations)); // for albums whose password permitted organizations skip
    }
    c.set('visitor', visitor);
    await next();
  });

  async function requireVisitor(c, next) {
    if (c.get('isAdmin') || c.get('visitor')) return next();
    if (c.get('blockedEmail')) return c.json(blockedReply(c), 403);
    return c.json({ error: 'Email verification required.', needsVerification: true }, 401);
  }

  /** Record one visitor action. Admin sessions are not tracked. Runs after the response is sent.
   *  forEmail: record it against this visitor even though the admin did it (e.g. the admin changing their downloads). */
  function track(c, type, link, filePath = '', forEmail = '', detail = '') {
    if (!forEmail && (c.get('isAdmin') || !c.get('visitor'))) return;
    const email = forEmail || c.get('visitor');
    const t = new Date().toISOString();
    const db = c.env.DB;
    c.executionCtx.waitUntil(db.batch([
      db.prepare('INSERT INTO activity (t, email, type, link_id, album, path, ip, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
        .bind(t, email, type, link?.id || '', link?.alias || '', filePath || '', clientIp(c), detail || null),
      db.prepare(`INSERT INTO visitors (email, first_seen, last_seen) VALUES (?1, ?2, ?2)
                  ON CONFLICT(email) DO UPDATE SET last_seen = excluded.last_seen`).bind(email, t),
    ]).catch((e) => console.error('activity write failed', e)));
  }

  const isBlocked = async (db, email) => Boolean((await db.prepare('SELECT blocked FROM visitors WHERE email = ?1').bind(email).first())?.blocked);

  // ------------------------------------------------------------ verification flow
  app.get('/api/visitor/me', async (c) => {
    const blocked = c.get('blockedEmail');
    return c.json({ verified: Boolean(c.get('isAdmin') || c.get('visitor')), email: c.get('visitor') || blocked || '', admin: c.get('isAdmin'),
      ...(blocked ? { ...blockedReply(c), message: BLOCKED_MSG } : {}), ...(roleInfo && !blocked ? await roleInfo(c, c.get('visitor')) : {}) });
  });

  app.post('/api/visitor/start', async (c) => {
    const db = c.env.DB;
    const email = normEmail((await body(c)).email);
    if (!EMAIL_RE.test(email) || email.length > 254) return c.json({ error: 'Please enter a valid email address.' }, 400);
    if (await isBlocked(db, email)) return c.json(blockedReply(c), 403);

    const prev = await db.prepare('SELECT sent_at FROM codes WHERE email = ?1').bind(email).first();
    if (prev && Date.now() - prev.sent_at < RESEND_AFTER_MS) {
      const wait = Math.ceil((RESEND_AFTER_MS - (Date.now() - prev.sent_at)) / 1000);
      return c.json({ error: `Please wait ${wait}s before asking for another code.`, retryAfter: wait }, 429);
    }
    const bucket = `code:${clientIp(c)}`;
    if (await hitCount(db, bucket, 3600e3) >= SENDS_PER_IP_PER_HOUR) return c.json({ error: 'Too many codes requested. Please try again later.' }, 429);

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    try {
      await sendCode(c.env, c.get('settings'), email, code);
    } catch (e) {
      console.error('Sending verification email failed:', e.message);
      return c.json({ error: "We couldn't send an email to that address. Please check it and try again." }, 502);
    }
    const now = Date.now();
    await db.batch([
      db.prepare(`INSERT INTO codes (email, hash, exp, attempts, sent_at) VALUES (?1, ?2, ?3, 0, ?4)
                  ON CONFLICT(email) DO UPDATE SET hash = excluded.hash, exp = excluded.exp, attempts = 0, sent_at = excluded.sent_at`)
        .bind(email, hashCode(email, code), now + CODE_TTL_MS, now),
      db.prepare('INSERT INTO hits (bucket, t) VALUES (?1, ?2)').bind(bucket, now),
    ]);
    if (Math.random() < 0.05) c.executionCtx.waitUntil(sweep(db));
    return c.json({ ok: true, resendAfter: RESEND_AFTER_MS / 1000 });
  });

  app.post('/api/visitor/verify', async (c) => {
    const db = c.env.DB;
    const b = await body(c);
    const email = normEmail(b.email);
    const code = typeof b.code === 'string' ? b.code.replace(/\D/g, '') : '';
    const p = await db.prepare('SELECT hash, exp, attempts FROM codes WHERE email = ?1').bind(email).first();
    if (!p || p.exp < Date.now()) return c.json({ error: 'That code has expired. Please request a new one.', expired: true }, 400);
    const forget = () => db.prepare('DELETE FROM codes WHERE email = ?1').bind(email).run();
    if (p.attempts >= MAX_ATTEMPTS) { await forget(); return c.json({ error: 'Too many wrong tries. Please request a new code.', expired: true }, 429); }
    const x = Buffer.from(hashCode(email, code)), y = Buffer.from(p.hash);
    if (code.length !== 6 || x.length !== y.length || !crypto.timingSafeEqual(x, y)) {
      await db.prepare('UPDATE codes SET attempts = attempts + 1 WHERE email = ?1').bind(email).run();
      const left = MAX_ATTEMPTS - p.attempts - 1;
      return c.json({ error: left > 0 ? `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Please request a new code.', expired: left <= 0 }, 400);
    }
    await forget();
    if (await isBlocked(db, email)) return c.json(blockedReply(c), 403); // blocked after the code went out
    const now = new Date().toISOString();
    const v = await db.prepare(`INSERT INTO visitors (email, first_seen, last_seen, last_verified, verified_count) VALUES (?1, ?2, ?2, ?2, 1)
                      ON CONFLICT(email) DO UPDATE SET last_seen = ?2, last_verified = ?2, verified_count = verified_count + 1
                      RETURNING verified_count`).bind(email, now).first();
    if (v?.verified_count === 1 && onFirstSignIn) await onFirstSignIn(c, email); // welcome downloads / admin-set allowance
    c.set('visitor', email);
    track(c, 'verified', null);
    c.header('Set-Cookie', `${VISITOR_COOKIE}=${tokens.make(email)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${VISITOR_DAYS * 86400}${secureFlag(c)}`);
    return c.json({ ok: true, email, ...(afterVerify ? await afterVerify(c, email) : {}) });
  });

  app.post('/api/visitor/logout', (c) => {
    c.header('Set-Cookie', `${VISITOR_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ help messages
  // A verified visitor writes to the site owner. The email goes to "Your inbox" in Settings › Email (or the
  // Send from address). It comes from the Send from address with Reply-To set to the visitor: pressing Reply
  // answers the visitor.
  const HELP_PER_HOUR = 5;
  const escHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  // The gallery reports a visitor's searches, filter choices and favourite events (a short summary), so they show in Activity.
  app.post('/api/visitor/filters', requireVisitor, async (c) => {
    const b = await body(c);
    const summary = typeof b.filters === 'string' ? b.filters.replace(/[\r\n]+/g, ' ').trim().slice(0, 600) : '';
    if (b.events === true) track(c, 'events_chosen', null, summary || 'None');
    else track(c, summary.startsWith('Search: ') ? 'search' : 'filter', null, summary || 'No filters');
    return c.json({ ok: true });
  });

  app.post('/api/help', requireVisitor, async (c) => {
    const email = c.get('visitor');
    if (!email) return c.json({ error: 'Sign in with your email (not as admin) to send a message.' }, 400);
    const b = await body(c);
    const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 150) : '';
    const message = typeof b.message === 'string' ? b.message.trim().slice(0, 5000) : '';
    if (!subject || !message) return c.json({ error: 'Please fill in a subject and a message.' }, 400);
    const db = c.env.DB;
    const bucket = `help:${email}`;
    if (await hitCount(db, bucket, 3600e3) >= HELP_PER_HOUR) return c.json({ error: 'You have sent several messages already. Please try again later.' }, 429);
    const settings = c.get('settings');
    if (!mailReady(c.env, settings)) return c.json({ error: "Messages can't be sent right now. Please try again later." }, 503);
    try {
      await sendMail(c.env, settings, {
        fromName: `${email} via Phil Tang Photos`, to: settings.getSmtp().inbox, replyTo: email,
        subject: `[Help] ${subject}`,
        text: `From: ${email}\n\n${message}\n\n--\nSent with the help form on Phil Tang Photos. Reply to this email to answer ${email}.`,
        html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;color:#222">
          <p style="color:#555">From <a href="mailto:${escHtml(email)}">${escHtml(email)}</a></p>
          <p style="white-space:pre-wrap">${escHtml(message)}</p>
          <p style="color:#999;font-size:12px">Sent with the help form on Phil Tang Photos. Reply to this email to answer ${escHtml(email)}.</p></div>`,
      });
    } catch (e) {
      console.error('Sending help message failed:', e.message);
      return c.json({ error: 'Your message could not be sent. Please try again later.' }, 502);
    }
    await addHit(db, bucket);
    track(c, 'help_message', null, subject);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ admin reports
  app.get('/api/admin/visitors', requireSection('visitors'), async (c) => {
    const db = c.env.DB;
    const [vis, counts, albums, uniq] = await db.batch([
      db.prepare('SELECT * FROM visitors'),
      db.prepare('SELECT email, type, COUNT(*) AS n FROM activity GROUP BY email, type'),
      db.prepare("SELECT email, COUNT(DISTINCT album) AS n FROM activity WHERE type = 'open_album' AND link_id != '' GROUP BY email"),
      db.prepare(`SELECT email, COUNT(DISTINCT link_id || '|' || path) AS n FROM activity WHERE type IN ${DOWNLOAD_TYPES} GROUP BY email`),
    ]);
    const n = {};
    for (const r of counts.results) (n[r.email] ||= {})[r.type] = r.n;
    const al = Object.fromEntries(albums.results.map((r) => [r.email, r.n]));
    const un = Object.fromEntries(uniq.results.map((r) => [r.email, r.n]));
    const rows = vis.results.map((v) => ({
      email: v.email, firstSeen: v.first_seen, lastSeen: v.last_seen, verifiedCount: v.verified_count || 0,
      albums: al[v.email] || 0,
      photos: n[v.email]?.view_photo || 0, videos: n[v.email]?.play_video || 0,
      // Every download counts in downloads; uniqueDownloads counts each file once (repeats are free).
      downloads: (n[v.email]?.download || 0) + (n[v.email]?.download_again || 0), uniqueDownloads: un[v.email] || 0,
      files: n[v.email]?.open_file || 0,
      blocked: Boolean(v.blocked), blockedAt: v.blocked_at || '', premium: Boolean(v.premium), testAccount: isTest(parseOrgs(v.organizations)), premiumOff: Boolean(v.premium_off), organizations: parseOrgs(v.organizations),
    })).sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
    if (c.get('isAdmin')) return c.json(rows);
    // Power users: only the columns opened to them leave the server.
    const cols = visitorColumns(c);
    const keys = cols.flatMap((k) => (k === 'blocked' ? ['blocked', 'blockedAt'] : k === 'premium' ? ['premium', 'testAccount', 'premiumOff'] : k in (rows[0] || {}) ? [k] : []));
    return c.json(rows.map((r) => Object.fromEntries(keys.map((k) => [k, r[k]]))));
  });

  // Block or unblock a visitor. Takes effect on their next request; they can't get a new code for that email either.
  app.put('/api/admin/visitors/:email/block', requireVisitorColumn('blocked'), async (c) => {
    const email = normEmail(c.req.param('email'));
    const on = Boolean((await body(c)).blocked);
    const r = await c.env.DB.prepare('UPDATE visitors SET blocked = ?2, blocked_at = ?3 WHERE email = ?1')
      .bind(email, on ? 1 : 0, on ? new Date().toISOString() : null).run();
    if (!r.meta.changes) return c.json({ error: 'Unknown visitor.' }, 404);
    return c.json({ ok: true, email, blocked: on });
  });

  // Premium features for one visitor (credits.isPremium). Takes effect the next time they load the page.
  app.put('/api/admin/visitors/:email/premium', requireVisitorColumn('premium'), async (c) => {
    const email = normEmail(c.req.param('email'));
    const on = (await body(c)).premium;
    if (typeof on !== 'boolean') return c.json({ error: 'Send premium as true or false.' }, 400);
    const db = c.env.DB, v = await db.prepare('SELECT organizations FROM visitors WHERE email = ?1').bind(email).first();
    // A test account is switched off whatever gives it Premium (its subscription goes on), and on again to what it had.
    const r = v && isTest(parseOrgs(v.organizations))
      ? await db.prepare(`UPDATE visitors SET premium_off = ?2, premium = CASE WHEN ?2 = 1 OR EXISTS (SELECT 1 FROM allowances WHERE email = ?1 AND unlimited = 1)
          OR EXISTS (SELECT 1 FROM subscriptions WHERE email = ?1 AND access_until > ?3) THEN premium ELSE 1 END WHERE email = ?1`).bind(email, on ? 0 : 1, new Date().toISOString()).run()
      : await db.prepare('UPDATE visitors SET premium = ?2 WHERE email = ?1').bind(email, on ? 1 : 0).run();
    if (!r.meta.changes) return c.json({ error: 'Unknown visitor.' }, 404);
    return c.json({ ok: true, email, premium: on });
  });

  // Organizations (schools, teams, clubs…): a list set by the admin, kept as JSON. An empty list clears it.
  app.put('/api/admin/visitors/:email/organizations', requireVisitorColumn('organizations'), async (c) => {
    const email = normEmail(c.req.param('email'));
    const b = await body(c);
    if (!Array.isArray(b.organizations)) return c.json({ error: 'Send a list of organizations.' }, 400);
    const seen = new Set(), list = [];
    for (const o of b.organizations) {
      const v = typeof o === 'string' ? o.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
      if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); list.push(v); }
    }
    if (list.length > 30) return c.json({ error: 'At most 30 organizations per visitor.' }, 400);
    const r = await c.env.DB.prepare('UPDATE visitors SET organizations = ?2, premium_off = CASE WHEN ?3 = 1 THEN premium_off ELSE 0 END WHERE email = ?1')
      .bind(email, list.length ? JSON.stringify(list) : null, isTest(list) ? 1 : 0).run(); // no longer a test account: it has what it has
    if (!r.meta.changes) return c.json({ error: 'Unknown visitor.' }, 404);
    return c.json({ ok: true, email, organizations: list });
  });

  // Totals for today, this week (from Monday), this month and all time, in Alberta time.
  app.get('/api/admin/summary', requireSection('summary'), async (c) => {
    const db = c.env.DB, now = Date.now();
    const periods = [['today', periodStart(now, 'day')], ['week', periodStart(now, 'week')], ['month', periodStart(now, 'month')], ['all', '']];
    const stmts = periods.flatMap(([, since]) => [
      db.prepare(`SELECT
          SUM(type = 'open_album' AND link_id != '') AS albumOpens,
          COUNT(DISTINCT CASE WHEN type = 'open_album' AND link_id != '' THEN link_id END) AS albums,
          SUM(type IN ${VIEW_TYPES}) AS views,
          COUNT(DISTINCT CASE WHEN type IN ${VIEW_TYPES} THEN link_id || '|' || path END) AS uniqueViews,
          SUM(type IN ${DOWNLOAD_TYPES}) AS downloads,
          COUNT(DISTINCT CASE WHEN type IN ${DOWNLOAD_TYPES} THEN email || '|' || link_id || '|' || path END) AS uniqueDownloads,
          COUNT(DISTINCT email) AS visitors
        FROM activity WHERE t >= ?1`).bind(since),
      db.prepare(`SELECT link_id AS linkId, MAX(album) AS album, COUNT(*) AS n, COUNT(DISTINCT email) AS people FROM activity
        WHERE type = 'open_album' AND link_id != '' AND t >= ?1 GROUP BY link_id ORDER BY n DESC, people DESC LIMIT 5`).bind(since),
      db.prepare(`SELECT link_id AS linkId, MAX(album) AS album, path, COUNT(*) AS n, COUNT(DISTINCT email) AS people FROM activity
        WHERE type IN ${DOWNLOAD_TYPES} AND t >= ?1 GROUP BY link_id, path ORDER BY n DESC, people DESC LIMIT 5`).bind(since),
    ]);
    const res = await db.batch(stmts);
    const out = {};
    periods.forEach(([key, since], i) => {
      const s = res[i * 3].results[0] || {};
      out[key] = {
        since,
        albumOpens: s.albumOpens || 0, albums: s.albums || 0, views: s.views || 0, uniqueViews: s.uniqueViews || 0,
        downloads: s.downloads || 0, uniqueDownloads: s.uniqueDownloads || 0, visitors: s.visitors || 0,
        topAlbums: res[i * 3 + 1].results, topDownloads: res[i * 3 + 2].results,
      };
    });
    return c.json(out);
  });

  const eventRow = (r) => ({ t: r.t, email: r.email, type: r.type, linkId: r.link_id, album: r.album, path: r.path, ip: r.ip, detail: r.detail || '' });

  // What the Activity table can be narrowed by: visitor, time (from <= t < to, ISO), action, album and file type (the
  // names under File types in the admin; "Other" = any extension not listed there).
  const IS_FILE = "path LIKE '/%.%' AND type NOT IN ('open_album', 'open_folder')";
  const EXT = "LOWER(REPLACE(path, RTRIM(path, REPLACE(path, '.', '')), ''))"; // what follows the last dot
  function activityWhere(c) {
    const q = c.req.query(), where = [], args = [];
    const add = (sql, v) => { args.push(v); where.push(sql.replace('?', `?${args.length}`)); };
    const iso = (v) => { const t = Date.parse(v || ''); return Number.isNaN(t) ? '' : new Date(t).toISOString(); };
    if (normEmail(q.email)) add('email = ?', normEmail(q.email));
    if (normEmail(q.emailHas)) add('instr(email, ?) > 0', normEmail(q.emailHas).slice(0, 254)); // any part of the address
    if (iso(q.from)) add('t >= ?', iso(q.from));
    if (iso(q.to)) add('t < ?', iso(q.to));
    if (q.action) add('type = ?', q.action);
    if (q.album) add('link_id = ?', q.album);
    if (q.fileType) {
      const known = Object.entries(c.get('settings').getFileTypes()).filter(([ext]) => /^[a-z0-9]+$/.test(ext));
      const list = (rows) => rows.map(([ext]) => `'${ext}'`).join(',');
      const mine = known.filter(([, name]) => name === q.fileType);
      where.push(IS_FILE, mine.length ? `${EXT} IN (${list(mine)})` : q.fileType === 'Other' ? `${EXT} NOT IN (${list(known)})` : '0');
    }
    return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
  }
  // The values that occur in one visitor's history (or everyone's), for the table's dropdowns.
  app.get('/api/admin/activity/values', requireSection('activity'), async (c) => {
    const email = normEmail(c.req.query('email'));
    const stmt = c.env.DB.prepare(`SELECT type, link_id, album, CASE WHEN ${IS_FILE} THEN ${EXT} END AS ext, MAX(id) AS last
      FROM activity ${email ? 'WHERE email = ?1' : ''} GROUP BY 1, 2, 4`);
    const { results } = await (email ? stmt.bind(email) : stmt).all();
    const names = c.get('settings').getFileTypes();
    const albums = new Map(), types = new Set();
    for (const r of results) {
      if (r.link_id && (albums.get(r.link_id)?.last ?? -1) < r.last) albums.set(r.link_id, { last: r.last, name: r.album }); // its latest name
      if (r.ext) types.add(names[r.ext] || 'Other');
    }
    return c.json({ actions: [...new Set(results.map((r) => r.type))], albums: [...albums].map(([id, a]) => ({ id, name: a.name })), fileTypes: [...types] });
  });

  app.get('/api/admin/activity', requireSection('activity'), async (c) => {
    const db = c.env.DB;
    const limit = Math.min(Math.max(Math.floor(Number(c.req.query('limit'))) || 500, 1), 5000);
    const offset = Math.min(Math.max(Math.floor(Number(c.req.query('offset'))) || 0, 0), 1e9);
    const { sql: where, args } = activityWhere(c);
    const bind = (s) => (args.length ? s.bind(...args) : s);
    const [total, rows] = await db.batch([
      bind(db.prepare(`SELECT COUNT(*) AS n FROM activity ${where}`)),
      bind(db.prepare(`SELECT * FROM activity ${where} ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`)),
    ]);
    c.header('X-Total-Count', String(total.results[0]?.n || 0)); // for the pager: "26–50 of N"
    return c.json(rows.results.map(eventRow));
  });

  // Full activity as a spreadsheet; takes the same filters as the table.
  app.get('/api/admin/activity.csv', requireSection('activity'), async (c) => {
    const email = normEmail(c.req.query('email'));
    const { sql: where, args } = activityWhere(c);
    const stmt = c.env.DB.prepare(`SELECT * FROM activity ${where} ORDER BY id`);
    const { results } = await (args.length ? stmt.bind(...args) : stmt).all();
    const name = email ? `photo-activity-${email.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.csv` : 'photo-activity.csv';
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = ['time,email,action,album,path,detail,ip', ...results.map((e) => [e.t, e.email, e.type, e.album, e.path, e.detail, e.ip].map(cell).join(','))].join('\r\n');
    return new Response('﻿' + csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` } });
  });

  return { requireVisitor, track };
}

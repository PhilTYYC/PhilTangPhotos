// Visitor email verification, visitor cookie, and activity tracking.
//
//  POST /api/visitor/start   { email }        -> emails a 6-digit code
//  POST /api/visitor/verify  { email, code }  -> sets the visitor cookie
//  GET  /api/visitor/me                       -> { verified, email }
//  POST /api/visitor/logout
//  Admin: GET /api/admin/visitors, /api/admin/activity, /api/admin/activity.csv
'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');

const VISITOR_COOKIE = 'ptp_visitor';
const VISITOR_DAYS = 180;
const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_AFTER_MS = 45 * 1000;
const MAX_ATTEMPTS = 5;
const SENDS_PER_IP_PER_HOUR = 10;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;

module.exports = function setupVisitors(app, { sign, readCookie, isAdmin, requireAdmin, settings, dataDir }) {
  // ------------------------------------------------------------ email
  // Built from the saved settings (admin page) over .env; rebuilt whenever the admin changes them.
  let SMTP = null, transport = null;
  const mailConfigured = (c) => Boolean(c.host && c.from && (!c.user || c.pass));
  const smtpError = (e) => (/auth|535|534|credentials|username|password/i.test(e.message)
    ? 'Login was rejected. For Gmail, use an App Password (not your normal password).'
    : `Could not connect: ${e.message}`);

  async function reloadMail({ log = true } = {}) {
    if (transport) transport.close();
    SMTP = settings.getSmtp();
    transport = mailConfigured(SMTP)
      ? nodemailer.createTransport({ host: SMTP.host, port: SMTP.port, secure: SMTP.secure, auth: SMTP.user ? { user: SMTP.user, pass: SMTP.pass } : undefined, connectionTimeout: 15000 })
      : null;
    if (!transport) {
      if (log) console.warn('[warn] Email is not configured — verification codes will be printed to this console instead of emailed.');
      return { ok: false, error: 'Email is not fully set up (server, send-from address and password are needed).' };
    }
    return testMail(log);
  }

  async function testMail(log = true) {
    if (!transport) return { ok: false, error: 'Email is not fully set up (server, send-from address and password are needed).' };
    try {
      await transport.verify();
      if (log) console.log(`Email: sending codes as ${SMTP.from} via ${SMTP.host}`);
      return { ok: true, message: `Signed in to ${SMTP.host} as ${SMTP.user || SMTP.from}.` };
    } catch (e) {
      if (log) console.warn(`[warn] SMTP login failed (${e.message}).`);
      return { ok: false, error: smtpError(e) };
    }
  }
  reloadMail();

  async function sendCode(email, code) {
    if (!transport) {
      console.log(`[dev] Verification code for ${email}: ${code}`);
      return;
    }
    await transport.sendMail({
      from: { name: SMTP.fromName, address: SMTP.from },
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

  // ------------------------------------------------------------ storage
  const VISITORS_FILE = path.join(dataDir, 'visitors.json');
  const ACTIVITY_FILE = path.join(dataDir, 'activity.jsonl');
  let visitors = {};
  try { visitors = JSON.parse(fs.readFileSync(VISITORS_FILE, 'utf8')) || {}; } catch { visitors = {}; }

  let writeChain = Promise.resolve();
  const queue = (fn) => (writeChain = writeChain.then(fn).catch((e) => console.error('visitor store write failed', e)));
  const saveVisitors = () => queue(async () => {
    await fsp.mkdir(dataDir, { recursive: true });
    const tmp = `${VISITORS_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(visitors, null, 2));
    await fsp.rename(tmp, VISITORS_FILE);
  });

  let saveTimer = null;
  const saveVisitorsSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(saveVisitors, 2000); };

  const clientIp = (req) => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

  /** Record one visitor action. Admin sessions are not tracked. */
  function track(req, type, link, filePath = '') {
    if (req.isAdmin || !req.visitor) return;
    const email = req.visitor;
    const event = { t: new Date().toISOString(), email, type, linkId: link?.id || '', album: link?.alias || '', path: filePath || '', ip: clientIp(req) };
    queue(async () => {
      await fsp.mkdir(dataDir, { recursive: true });
      await fsp.appendFile(ACTIVITY_FILE, JSON.stringify(event) + '\n');
    });
    const v = (visitors[email] ||= { firstSeen: event.t, verifiedCount: 0, counts: {} });
    v.lastSeen = event.t;
    v.counts ||= {};
    v.counts[type] = (v.counts[type] || 0) + 1;
    saveVisitorsSoon();
  }

  async function readActivity() {
    try {
      const text = await fsp.readFile(ACTIVITY_FILE, 'utf8');
      return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  // ------------------------------------------------------------ cookie
  const b64 = (s) => Buffer.from(s).toString('base64url');
  function makeVisitorToken(email) {
    const body = `${b64(email)}.${Date.now() + VISITOR_DAYS * 864e5}`;
    return `${body}.${sign('visitor:' + body)}`;
  }
  function readVisitor(req) {
    const token = readCookie(req, VISITOR_COOKIE);
    const [e, exp, sig] = token.split('.');
    if (!e || !exp || !sig) return '';
    const a = Buffer.from(sig), b = Buffer.from(sign(`visitor:${e}.${exp}`));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || Number(exp) < Date.now()) return '';
    return Buffer.from(e, 'base64url').toString();
  }
  const secureFlag = (req) => (req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');

  // Identify every request (admin or verified visitor).
  // A blocked visitor keeps their cookie but is treated as having no access (and is not tracked).
  const isBlocked = (email) => Boolean(email && visitors[email]?.blocked);
  const BLOCKED_MSG = 'Access to the photos has been turned off for this email.';
  // Who a blocked visitor can write to: the address the verification codes are sent from (Settings › Email).
  const blockedReply = () => ({ error: BLOCKED_MSG, blocked: true, contact: settings.getSmtp().from || '' });
  app.use((req, res, next) => {
    req.isAdmin = isAdmin(req);
    req.visitor = readVisitor(req);
    if (!req.isAdmin && isBlocked(req.visitor)) { req.blockedEmail = req.visitor; req.visitor = ''; }
    next();
  });

  function requireVisitor(req, res, next) {
    if (req.isAdmin || req.visitor) return next();
    if (req.blockedEmail) return res.status(403).json(blockedReply());
    res.status(401).json({ error: 'Email verification required.', needsVerification: true });
  }

  // ------------------------------------------------------------ verification flow
  const pending = new Map();   // email -> { hash, exp, attempts, sentAt }
  const ipSends = new Map();   // ip -> [timestamps]
  const hashCode = (email, code) => sign(`code:${email}:${code}`);

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of pending) if (v.exp < now) pending.delete(k);
    for (const [k, v] of ipSends) { const keep = v.filter((t) => t > now - 3600e3); keep.length ? ipSends.set(k, keep) : ipSends.delete(k); }
  }, 60e3).unref();

  const normEmail = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');

  app.get('/api/visitor/me', (req, res) => {
    res.json({ verified: Boolean(req.isAdmin || req.visitor), email: req.visitor || req.blockedEmail || '', admin: req.isAdmin,
      ...(req.blockedEmail ? { ...blockedReply(), message: BLOCKED_MSG } : {}) });
  });

  app.post('/api/visitor/start', async (req, res) => {
    const email = normEmail(req.body?.email);
    if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (isBlocked(email)) return res.status(403).json(blockedReply());

    const prev = pending.get(email);
    if (prev && Date.now() - prev.sentAt < RESEND_AFTER_MS) {
      const wait = Math.ceil((RESEND_AFTER_MS - (Date.now() - prev.sentAt)) / 1000);
      return res.status(429).json({ error: `Please wait ${wait}s before asking for another code.`, retryAfter: wait });
    }
    const ip = clientIp(req);
    const sends = (ipSends.get(ip) || []).filter((t) => t > Date.now() - 3600e3);
    if (sends.length >= SENDS_PER_IP_PER_HOUR) return res.status(429).json({ error: 'Too many codes requested. Please try again later.' });

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    try {
      await sendCode(email, code);
    } catch (e) {
      console.error('Sending verification email failed:', e.message);
      return res.status(502).json({ error: "We couldn't send an email to that address. Please check it and try again." });
    }
    pending.set(email, { hash: hashCode(email, code), exp: Date.now() + CODE_TTL_MS, attempts: 0, sentAt: Date.now() });
    ipSends.set(ip, [...sends, Date.now()]);
    res.json({ ok: true, resendAfter: RESEND_AFTER_MS / 1000 });
  });

  app.post('/api/visitor/verify', (req, res) => {
    const email = normEmail(req.body?.email);
    const code = typeof req.body?.code === 'string' ? req.body.code.replace(/\D/g, '') : '';
    const p = pending.get(email);
    if (!p || p.exp < Date.now()) return res.status(400).json({ error: 'That code has expired. Please request a new one.', expired: true });
    if (p.attempts >= MAX_ATTEMPTS) { pending.delete(email); return res.status(429).json({ error: 'Too many wrong tries. Please request a new code.', expired: true }); }
    const a = Buffer.from(hashCode(email, code)), b = Buffer.from(p.hash);
    if (code.length !== 6 || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      p.attempts += 1;
      const left = MAX_ATTEMPTS - p.attempts;
      return res.status(400).json({ error: left > 0 ? `That code isn't right. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Too many wrong tries. Please request a new code.', expired: left <= 0 });
    }
    pending.delete(email);
    if (isBlocked(email)) return res.status(403).json(blockedReply()); // blocked after the code went out
    const now = new Date().toISOString();
    const v = (visitors[email] ||= { firstSeen: now, verifiedCount: 0, counts: {} });
    v.verifiedCount = (v.verifiedCount || 0) + 1;
    v.lastVerified = v.lastSeen = now;
    saveVisitors();
    req.visitor = email;
    track(req, 'verified', null);
    res.setHeader('Set-Cookie', `${VISITOR_COOKIE}=${makeVisitorToken(email)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${VISITOR_DAYS * 86400}${secureFlag(req)}`);
    res.json({ ok: true, email });
  });

  app.post('/api/visitor/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${VISITOR_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  // ------------------------------------------------------------ admin reports
  app.get('/api/admin/visitors', requireAdmin, async (req, res) => {
    const events = await readActivity();
    const albums = {};
    for (const e of events) if (e.linkId && e.type === 'open_album') (albums[e.email] ||= new Set()).add(e.album);
    const rows = Object.entries(visitors).map(([email, v]) => ({
      email, firstSeen: v.firstSeen, lastSeen: v.lastSeen, verifiedCount: v.verifiedCount || 0,
      albums: albums[email] ? albums[email].size : 0,
      photos: v.counts?.view_photo || 0, videos: v.counts?.play_video || 0,
      downloads: v.counts?.download || 0, files: v.counts?.open_file || 0,
      blocked: Boolean(v.blocked), blockedAt: v.blockedAt || '',
    })).sort((a, b) => (b.lastSeen || '').localeCompare(a.lastSeen || ''));
    res.json(rows);
  });

  // Block or unblock a visitor. Takes effect on their next request; they can't get a new code for that email either.
  app.put('/api/admin/visitors/:email/block', requireAdmin, (req, res) => {
    const email = normEmail(req.params.email);
    const v = visitors[email];
    if (!v) return res.status(404).json({ error: 'Unknown visitor.' });
    if (req.body?.blocked) { v.blocked = true; v.blockedAt = new Date().toISOString(); }
    else { delete v.blocked; delete v.blockedAt; }
    saveVisitors();
    res.json({ ok: true, email, blocked: Boolean(v.blocked) });
  });

  app.get('/api/admin/activity', requireAdmin, async (req, res) => {
    let events = await readActivity();
    const email = normEmail(req.query.email);
    if (email) events = events.filter((e) => e.email === email);
    const limit = Math.min(Number(req.query.limit) || 500, 5000);
    res.setHeader('X-Total-Count', String(events.length)); // so the page can say "latest 100 of N"
    res.json(events.slice(-limit).reverse());
  });

  // Full activity as a spreadsheet; ?email=… limits it to one visitor.
  app.get('/api/admin/activity.csv', requireAdmin, async (req, res) => {
    let events = await readActivity();
    const email = normEmail(req.query.email);
    if (email) events = events.filter((e) => e.email === email);
    const name = email ? `photo-activity-${email.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.csv` : 'photo-activity.csv';
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = ['time,email,action,album,path,ip', ...events.map((e) => [e.t, e.email, e.type, e.album, e.path, e.ip].map(cell).join(','))].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send('﻿' + csv);
  });

  return { requireVisitor, track, reloadMail, testMail };
};

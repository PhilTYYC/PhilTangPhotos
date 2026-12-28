// Sending email. Two ways, chosen under Email settings:
//  * Cloudflare Email Sending (the EMAIL binding in wrangler.jsonc): nothing to sign in to. The "Send from" address must be
//    at a domain that has Email Sending turned on in Cloudflare. If it refuses an email, for instance because the day's
//    limit is reached, the mail server below is used instead, when one is filled in.
//  * A mail server (src/smtp.js), such as Resend or Gmail.
import { sendMail as smtpSend, verify as smtpVerify } from './smtp.js';

const TIMEOUT_MS = 20000;
const serverReady = (s) => Boolean(s.host && s.from && (!s.user || s.pass));
const viaCloudflare = (env, s) => s.via === 'cloudflare' && Boolean(env.EMAIL);
/** Can the site send email at all? */
export const mailReady = (env, settings) => { const s = settings.getSmtp(); return Boolean(s.from) && (viaCloudflare(env, s) || serverReady(s)); };

const WHY = {
  E_DAILY_LIMIT_EXCEEDED: "Cloudflare's daily limit was reached.",
  E_RATE_LIMIT_EXCEEDED: 'Too many emails at once for Cloudflare.',
  E_RECIPIENT_SUPPRESSED: 'Cloudflare stopped sending to that address after an earlier problem with it.',
  E_DELIVERY_FAILED: "The visitor's mail server refused the email.",
  E_SENDER_DOMAIN_NOT_AVAILABLE: 'Email Sending is not turned on in Cloudflare for the "Send from" domain.',
  E_SENDER_DOMAIN_NOT_CONFIGURED: 'Email Sending is not turned on in Cloudflare for the "Send from" domain.',
  E_SENDER_NOT_VERIFIED: 'Cloudflare does not accept the "Send from" address.',
  E_ACCOUNT_SUSPENDED: 'Cloudflare has suspended email sending for this account.',
};
const LIMITS = new Set(['E_DAILY_LIMIT_EXCEEDED', 'E_RATE_LIMIT_EXCEEDED']);
const why = (e) => WHY[e.code] || (e.code ? `Cloudflare answered ${e.code}.` : 'Cloudflare could not be reached.');

async function cloudflareSend(env, { fromName, from, to, replyTo, subject, text, html, attachments = [], headers = {} }) {
  const bytes = (d) => (typeof d === 'string' ? new TextEncoder().encode(d) : d); // a string would be taken for base64
  let t;
  try {
    return await Promise.race([
      env.EMAIL.send({
        to, from: fromName ? { email: from, name: fromName } : from, subject, text, html,
        ...(replyTo ? { replyTo } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
        ...(attachments.length ? { attachments: attachments.map((a) => ({ content: bytes(a.data), filename: a.filename, type: a.contentType || 'application/octet-stream', disposition: 'attachment' })) } : {}),
      }),
      new Promise((_, no) => { t = setTimeout(() => no(new Error('Cloudflare took too long.')), TIMEOUT_MS); }),
    ]);
  } finally { clearTimeout(t); }
}

const dayOf = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Edmonton' }).format(ms);
const count = (env, via, reason = '') => env.DB.prepare(`INSERT INTO mail_stats (day, via, n, reason) VALUES (?1, ?2, 1, ?3)
  ON CONFLICT(day, via) DO UPDATE SET n = n + 1, reason = excluded.reason`).bind(dayOf(Date.now()), via, reason).run()
  .catch((e) => console.warn('email not counted', e.message));

/** The last 7 days: { cloudflare, backup, server, failed, reason: the latest for a backup or a failure, today: Cloudflare's }. */
export async function mailStats(env) {
  const { results } = await env.DB.prepare('SELECT day, via, n, reason FROM mail_stats WHERE day > ?1 ORDER BY day DESC').bind(dayOf(Date.now() - 7 * 864e5)).all();
  const out = { cloudflare: 0, backup: 0, server: 0, failed: 0, today: 0, reason: '' };
  for (const r of results) {
    out[r.via] += r.n;
    if (r.via === 'cloudflare' && r.day === dayOf(Date.now())) out.today = r.n;
    if (!out.reason && r.reason) out.reason = r.reason;
  }
  return out;
}

/**
 * Sends one email from the site's address. msg: { to, subject, text, html, replyTo?, fromName?, headers?, attachments? }.
 * bulk: album alerts and news. At Cloudflare's limit those wait (the error has .limit) rather than use up the backup,
 * which is kept for people waiting for a code. only: no backup (the test).
 */
export async function sendMail(env, settings, msg, { bulk = false, only = false } = {}) {
  const s = settings.getSmtp(), m = { fromName: s.fromName, from: s.from, ...msg };
  let reason = '';
  if (viaCloudflare(env, s)) {
    try {
      await cloudflareSend(env, m);
      return await count(env, 'cloudflare');
    } catch (e) {
      reason = why(e);
      console.warn(`Cloudflare email: ${e.code || e.message}`);
      const limit = LIMITS.has(e.code);
      if (only || !serverReady(s) || (bulk && (limit || e.code === 'E_RECIPIENT_SUPPRESSED'))) {
        if (!(bulk && limit)) await count(env, 'failed', reason); // those are tried again later
        throw Object.assign(new Error(reason), { limit });
      }
    }
  }
  try { await smtpSend(s, m); } catch (e) {
    await count(env, 'failed', `${reason} The mail server failed too.`.trim());
    throw e;
  }
  await count(env, reason ? 'backup' : 'server', reason);
}

const serverError = (e) => (/auth|535|534|credentials|username|password/i.test(e.message)
  ? 'login was rejected. For Gmail, use an App Password (not your normal password).' : `could not connect: ${e.message}`);
async function checkServer(s) {
  try { await smtpVerify(s); return { ok: true, message: `signed in to ${s.host}.` }; } catch (e) { return { ok: false, message: serverError(e) }; }
}

/** After saving (send: false) or for "Send a test email": { ok, message | error }. Checks the mail server's sign-in as well. */
export async function testMail(env, settings, { send = false } = {}) {
  const s = settings.getSmtp(), cf = viaCloudflare(env, s);
  if (!mailReady(env, settings)) return { ok: false, error: 'Email is not fully set up.' };
  const said = [];
  let ok = true;
  if (send) {
    try {
      await sendMail(env, settings, {
        to: s.inbox, subject: 'Test email from Phil Tang Photos',
        text: `This test was sent through ${cf ? 'Cloudflare' : s.host}. If you can read it, email works.`,
        html: `<p style="font-family:Segoe UI,Arial,sans-serif;color:#222">This test was sent through ${cf ? 'Cloudflare' : 'the mail server'}. If you can read it, email works.</p>`,
      }, { only: true });
      said.push(`Test sent to ${s.inbox} through ${cf ? 'Cloudflare' : s.host}.`);
    } catch (e) { ok = false; said.push(`The test could not be sent. ${cf ? e.message : `Mail server: ${serverError(e)}`}`); }
  }
  if (serverReady(s)) {
    const r = await checkServer(s);
    ok = ok && r.ok;
    said.push(`${cf ? 'Backup mail server' : 'Mail server'}: ${r.message}`);
  } else if (cf) said.push('No backup mail server is filled in.');
  return ok ? { ok, message: said.join(' ') } : { ok, error: said.join(' ') };
}

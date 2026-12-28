// New album alerts: visitors choose event types, categories, leagues and teams, and are emailed when an album that
// matches is published. They can also subscribe to news, which the admin writes and sends on the admin page.
//
//  * An album added on the admin page waits 10 minutes (alert_albums), so a mistake can be corrected or the album deleted
//    before anyone hears about it. Albums added one after the other go out together, in one email per person.
//  * Then alert_mail gets a row per person and album, and the two-minute cron sends a few emails at a time. A failed
//    email is tried again, three times in all. At most DAY_MAX a day, so the mail account's own daily limit is left
//    for sign-in codes; the rest go out later.
//  * News goes through the same table and limits, each item as its own email, without the 10 minute wait.
//  * Every email has a link that turns all of it off without signing in.
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

const SITE = 'https://philtangphotos.ca';
const MIN = 60e3;
const WAIT = 10 * MIN, WAIT_MOST = 60 * MIN; // after the last album added; but no longer than an hour after the first
const PER_RUN = 10, DAY_MAX = 300, TRIES = 3;
const ALERTS_MAX = 10, VALUES_MAX = 1000;
export const ALERT_KEYS = ['eventType', 'eventSubType', 'league', 'team'];

const low = (s) => String(s ?? '').trim().toLowerCase();
const ALL_TEAMS = /^all\s*teams?$/i;
const escHtml = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

/** Any of the values picked in each list, and every list. An album for "All teams" counts as having every team. */
export function alertMatches(link, filters) {
  return ALERT_KEYS.every((k) => {
    const want = filters[k] || [];
    if (!want.length) return true;
    const has = (k === 'team' ? link.teams || [] : [link[k]]).filter(Boolean);
    if (k === 'team' && has.some((t) => ALL_TEAMS.test(String(t).trim()))) return true;
    const set = new Set(has.map(low));
    return want.some((v) => set.has(low(v)));
  });
}
function cleanFilters(f) {
  const out = {};
  for (const k of ALERT_KEYS) {
    const seen = new Map();
    for (const v of Array.isArray(f?.[k]) ? f[k] : []) {
      const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
      if (s && !seen.has(low(s))) seen.set(low(s), s);
    }
    if (seen.size > VALUES_MAX) throw new Error(`Pick at most ${VALUES_MAX} in one list.`);
    out[k] = [...seen.values()].sort((a, b) => a.localeCompare(b));
  }
  return out;
}
const parse = (s) => { try { return cleanFilters(JSON.parse(s)); } catch { return null; } };
const describe = (f) => ALERT_KEYS.map((k) => f[k].join(' or ')).filter(Boolean).join(' · ') || 'Every new album';

/** Everyone who should hear about this album: a list of emails. */
async function peopleFor(db, links) {
  const { results } = await db.prepare(`SELECT a.email, a.filters FROM album_alerts a LEFT JOIN visitors v ON v.email = a.email
    WHERE COALESCE(v.blocked, 0) = 0`).all();
  const rows = results.map((r) => ({ email: r.email, f: parse(r.filters) })).filter((r) => r.f);
  return links.map((l) => [...new Set(rows.filter((r) => alertMatches(l, r.f)).map((r) => r.email))]);
}

/** A new album was added: remember to tell people. Returns how many match it now. */
export async function albumAdded(db, link) {
  await db.prepare('INSERT OR IGNORE INTO alert_albums (link_id, added) VALUES (?1, ?2)').bind(link.id, Date.now()).run();
  return (await peopleFor(db, [link]))[0].length;
}

// ---------------------------------------------------------------- the link that turns alerts off
const offSig = (env, e) => crypto.createHmac('sha256', env.SESSION_SECRET).update(`alerts-off:${e}`).digest('base64url');
export function offUrl(env, email) {
  const e = Buffer.from(email).toString('base64url');
  return `${SITE}/api/alerts/off?${new URLSearchParams({ e, s: offSig(env, e) })}`;
}
function offEmail(env, q) {
  const e = String(q.e || ''), a = Buffer.from(String(q.s || '')), b = Buffer.from(offSig(env, e));
  return e && a.length === b.length && crypto.timingSafeEqual(a, b) ? Buffer.from(e, 'base64url').toString() : '';
}
const page = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Email subscriptions · Phil Tang Photos</title><link rel="stylesheet" href="/styles.css"></head><body>
<section class="card login-card"><h2>Email subscriptions</h2>${body}<p><a href="/">Go to Phil Tang Photos</a></p></section></body></html>`;

// ---------------------------------------------------------------- the email
const dateText = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '');
export function alertEmail(links, off) {
  const one = links.length === 1, change = `${SITE}/#alerts`;
  const facts = (l) => [dateText(l.date), [l.eventType, l.league, l.eventSubType].filter(Boolean).join(', '), (l.teams || []).join(' vs '), [l.location, l.city].filter(Boolean).join(', ')].filter(Boolean);
  const url = (l) => `${SITE}/#${new URLSearchParams({ a: l.id })}`;
  const intro = one ? 'A new album you asked to hear about is ready to view.' : `${links.length} new albums you asked to hear about are ready to view.`;
  const why = 'You are getting this because you turned on new album alerts at philtangphotos.ca.';
  return {
    subject: one ? `New album: ${links[0].alias}`.replace(/[\r\n]+/g, ' ') : `${links.length} new albums on Phil Tang Photos`,
    text: `${intro}\n\n${links.map((l) => [l.alias, ...facts(l), ...(l.passwordEnc ? ['This album needs a password.'] : []), url(l)].join('\n')).join('\n\n')}\n\n--\n${why}\nChange your alerts: ${change}\nTurn them off: ${off}`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
        <div style="font-size:18px;letter-spacing:.15em;text-transform:uppercase">Phil Tang <span style="color:#b9873d">Photos</span></div>
        <p>${intro}</p>
        ${links.map((l) => `<div style="border:1px solid #ddd;border-radius:8px;padding:14px 16px;margin:0 0 12px">
          <div style="font-size:17px;font-weight:600"><a href="${escHtml(url(l))}" style="color:#8a5f1f">${escHtml(l.alias)}</a></div>
          ${facts(l).map((x) => `<div style="color:#555;font-size:14px;margin-top:3px">${escHtml(x)}</div>`).join('')}
          ${l.passwordEnc ? '<div style="color:#555;font-size:14px;margin-top:3px">This album needs a password.</div>' : ''}</div>`).join('')}
        <p style="color:#777;font-size:12px">${why}<br><a href="${change}" style="color:#777">Change your alerts</a> · <a href="${escHtml(off)}" style="color:#777">Turn them off</a></p></div>`,
  };
}

/** News: plain text from the admin; web addresses in it become links. */
export function newsEmail({ subject, message }, off) {
  const why = 'You are getting this because you subscribed to news at philtangphotos.ca.', change = `${SITE}/#alerts`;
  const html = message.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]'])/g).map((x, i) => (i % 2 ? `<a href="${escHtml(x)}" style="color:#8a5f1f">${escHtml(x)}</a>` : escHtml(x))).join('');
  return {
    subject,
    text: `${message}\n\n--\n${why}\nChange your subscriptions: ${change}\nTurn them off: ${off}`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#222">
        <div style="font-size:18px;letter-spacing:.15em;text-transform:uppercase">Phil Tang <span style="color:#b9873d">Photos</span></div>
        <div style="font-size:19px;font-weight:600;margin:18px 0 10px">${escHtml(subject)}</div>
        <div style="white-space:pre-wrap;line-height:1.5">${html}</div>
        <p style="color:#777;font-size:12px;margin-top:24px">${why}<br><a href="${change}" style="color:#777">Change your subscriptions</a> · <a href="${escHtml(off)}" style="color:#777">Turn them off</a></p></div>`,
  };
}

const byIds = async (db, ids) => (await db.prepare('SELECT data FROM links WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(ids)).all()).results.map((r) => JSON.parse(r.data));

const NEWS = "(CASE WHEN link_id LIKE 'news:%' THEN substr(link_id, 6) ELSE '' END)"; // of an alert_mail row

/** From the two-minute cron. send({ to, subject, text, html, headers }) sends one email. */
export async function runAlerts(env, send, now = Date.now()) {
  const db = env.DB;
  const waiting = (await db.prepare('SELECT link_id, added FROM alert_albums').all()).results;
  if (waiting.length) {
    const times = waiting.map((w) => w.added), done = now - Math.max(...times) >= WAIT || now - Math.min(...times) >= WAIT_MOST;
    const due = done ? waiting.filter((w) => now - w.added >= WAIT).map((w) => w.link_id) : [];
    if (due.length) {
      const links = await byIds(db, due); // as they are now; deleted ones are gone
      const people = await peopleFor(db, links);
      await db.batch([
        ...links.map((l, i) => db.prepare('INSERT OR IGNORE INTO alert_mail (email, link_id, next_at) SELECT value, ?1, ?2 FROM json_each(?3)').bind(l.id, now, JSON.stringify(people[i]))),
        db.prepare('DELETE FROM alert_albums WHERE link_id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(due)),
      ]);
    }
  }
  // One email per person for all their albums, and one for each news item (news: its id). Albums go first.
  const { results } = await db.prepare(`SELECT DISTINCT m.email, ${NEWS} AS news FROM alert_mail m LEFT JOIN visitors v ON v.email = m.email
    WHERE m.sent_at IS NULL AND m.next_at <= ?1 AND m.tries < ?2 AND COALESCE(v.blocked, 0) = 0 ORDER BY news LIMIT ?3`).bind(now, TRIES, PER_RUN).all();
  if (!results.length) return 0;
  const today = (await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT DISTINCT email, sent_at, ${NEWS} FROM alert_mail WHERE sent_at > ?1)`).bind(now - 864e5).first()).n;
  let sent = 0;
  for (const { email, news } of results.slice(0, Math.max(0, DAY_MAX - today))) {
    // Claimed first, so that two runs at once don't both send it.
    const mine = (await db.prepare(`UPDATE alert_mail SET tries = tries + 1, next_at = ?2 WHERE email = ?1 AND sent_at IS NULL AND next_at <= ?3 AND tries < ?4 AND ${NEWS} = ?5
      RETURNING link_id`).bind(email, now + 10 * MIN, now, TRIES, news).all()).results.map((r) => r.link_id);
    if (!mine.length) continue;
    const off = offUrl(env, email);
    let mail = null;
    if (news) {
      const item = await db.prepare('SELECT subject, message FROM news WHERE id = ?1').bind(news).first();
      if (item) mail = newsEmail(item, off);
    } else {
      const links = (await byIds(db, mine)).sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.alias.localeCompare(b.alias));
      if (links.length) mail = alertEmail(links, off);
    }
    if (mail) {
      try { await send({ to: email, ...mail, headers: { 'List-Unsubscribe': `<${off}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }); }
      catch (e) {
        console.error('album alert not sent', e.message);
        if (!e.limit) continue;
        // The day's limit is reached: this doesn't count as a try, and the rest waits too.
        await db.prepare('UPDATE alert_mail SET tries = tries - 1, next_at = ?2 WHERE email = ?1 AND sent_at IS NULL AND link_id IN (SELECT value FROM json_each(?3))').bind(email, now + 60 * MIN, JSON.stringify(mine)).run();
        break;
      }
      sent++;
    }
    await db.prepare('UPDATE alert_mail SET sent_at = ?2 WHERE email = ?1 AND link_id IN (SELECT value FROM json_each(?3))').bind(email, now, JSON.stringify(mine)).run();
  }
  return sent;
}

// ---------------------------------------------------------------- the visitor's own alerts
export default function setupAlerts(app, { requireVisitor, requireAdmin, track, mailer }) {
  const body = (c) => c.req.json().catch(() => ({}));
  const listFor = async (db, email) => (await db.prepare('SELECT id, filters FROM album_alerts WHERE email = ?1 ORDER BY created, id').bind(email).all()).results
    .map((r) => ({ id: r.id, filters: parse(r.filters) })).filter((r) => r.filters);
  // With no alerts left, nothing more is sent, not even what was already waiting.
  const dropWaiting = (db, email) => db.prepare(`DELETE FROM alert_mail WHERE email = ?1 AND sent_at IS NULL AND link_id NOT LIKE 'news:%' AND NOT EXISTS (SELECT 1 FROM album_alerts WHERE email = ?1)`).bind(email);
  const needEmail = async (c, next) => (c.get('visitor') ? next() : c.json({ error: 'This is what visitors see. You are signed in only as the site owner, so there is no email address to subscribe here.' }, 400));

  const dropNews = (db, email) => [db.prepare('DELETE FROM news_subs WHERE email = ?1').bind(email), db.prepare("DELETE FROM alert_mail WHERE email = ?1 AND sent_at IS NULL AND link_id LIKE 'news:%'").bind(email)];
  const mineOf = async (db, email) => ({ alerts: await listFor(db, email), news: Boolean(await db.prepare('SELECT 1 AS x FROM news_subs WHERE email = ?1').bind(email).first()) });

  app.get('/api/alerts', requireVisitor, needEmail, async (c) => c.json(await mineOf(c.env.DB, c.get('visitor'))));
  app.put('/api/alerts-news', requireVisitor, needEmail, async (c) => {
    const db = c.env.DB, email = c.get('visitor'), on = (await body(c)).on === true;
    if (on) await db.prepare('INSERT OR IGNORE INTO news_subs (email, created) VALUES (?1, ?2)').bind(email, new Date().toISOString()).run();
    else await db.batch(dropNews(db, email));
    track(c, on ? 'news_on' : 'news_off', null);
    return c.json(await mineOf(db, email));
  });

  // Add one, or change one (with its id).
  const save = async (c) => {
    const db = c.env.DB, email = c.get('visitor'), id = c.req.param('id') || '';
    let f;
    try { f = cleanFilters((await body(c)).filters); } catch (e) { return c.json({ error: e.message }, 400); }
    const text = JSON.stringify(f), all = await listFor(db, email);
    if (id && !all.some((a) => a.id === id)) return c.json({ error: 'Not found.' }, 404);
    if (all.some((a) => a.id !== id && low(JSON.stringify(a.filters)) === low(text))) return c.json({ error: 'You already have this alert.' }, 400);
    if (!id && all.length >= ALERTS_MAX) return c.json({ error: `You can have at most ${ALERTS_MAX} alerts. Remove one first.` }, 400);
    if (id) await db.prepare('UPDATE album_alerts SET filters = ?3 WHERE id = ?1 AND email = ?2').bind(id, email, text).run();
    else await db.prepare('INSERT INTO album_alerts (id, email, filters, created) VALUES (?1, ?2, ?3, ?4)').bind(crypto.randomUUID(), email, text, new Date().toISOString()).run();
    track(c, 'alert_on', null, describe(f).slice(0, 600));
    return c.json(await mineOf(db, email));
  };
  app.post('/api/alerts', requireVisitor, needEmail, save);
  app.put('/api/alerts/:id', requireVisitor, needEmail, save);
  app.delete('/api/alerts/:id', requireVisitor, needEmail, async (c) => {
    const db = c.env.DB, email = c.get('visitor');
    const gone = await db.prepare('DELETE FROM album_alerts WHERE id = ?1 AND email = ?2 RETURNING filters').bind(c.req.param('id'), email).first();
    if (gone) {
      await dropWaiting(db, email).run();
      const f = parse(gone.filters);
      track(c, 'alert_off', null, f ? describe(f).slice(0, 600) : '');
    }
    return c.json(await mineOf(db, email));
  });

  // From the email. Opening the link only asks: mail scanners open links too. Mail apps' own Unsubscribe button sends the POST.
  app.get('/api/alerts/off', (c) => (offEmail(c.env, c.req.query())
    ? c.html(page('<p>Stop getting emails about new albums and news?</p><form method="post"><button class="btn primary" type="submit">Turn them off</button></form>'))
    : c.html(page('<p>This link is not complete. Please use the link in the email again.</p>'), 400)));
  app.post('/api/alerts/off', async (c) => {
    const email = offEmail(c.env, c.req.query()), db = c.env.DB;
    if (!email) return c.html(page('<p>This link is not complete. Please use the link in the email again.</p>'), 400);
    const [a, , n] = await db.batch([db.prepare('DELETE FROM album_alerts WHERE email = ?1').bind(email), dropWaiting(db, email), ...dropNews(db, email)]);
    if (a.meta.changes || n.meta.changes) await db.prepare('INSERT INTO activity (t, email, type, path) VALUES (?1, ?2, ?3, ?4)').bind(new Date().toISOString(), email, 'alert_off', 'All, from the link in an email').run();
    return c.html(page('<p>Your email subscriptions are off. You can turn them on again any time under Settings on the site.</p>'));
  });

  // ---------------------------------------------------------------- news, written on the admin page
  const newsOf = async (db) => {
    const [subs, items] = await db.batch([
      db.prepare('SELECT (SELECT COUNT(*) FROM news_subs s LEFT JOIN visitors v ON v.email = s.email WHERE COALESCE(v.blocked, 0) = 0) AS news, (SELECT COUNT(DISTINCT email) FROM album_alerts) AS albums'),
      db.prepare(`SELECT n.id, n.subject, n.message, n.created, n.people, COUNT(m.sent_at) AS sent, COALESCE(SUM(m.sent_at IS NULL AND m.tries < ${TRIES}), 0) AS waiting
        FROM news n LEFT JOIN alert_mail m ON m.link_id = 'news:' || n.id GROUP BY n.id ORDER BY n.created DESC LIMIT 20`),
    ]);
    return { subscribers: subs.results[0].news, albumSubscribers: subs.results[0].albums, items: items.results };
  };
  const readNews = async (c) => {
    const b = await body(c);
    const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 150) : '';
    const message = typeof b.message === 'string' ? b.message.replace(/\r\n/g, '\n').trim().slice(0, 10000) : '';
    return subject && message ? { subject, message } : null;
  };
  const FILL = 'Please fill in a subject and a message.', NO_MAIL = "Email isn't set up. Fill in Email settings first.";
  app.get('/api/admin/news', requireAdmin, async (c) => c.json(await newsOf(c.env.DB)));
  app.post('/api/admin/news', requireAdmin, async (c) => {
    const db = c.env.DB, n = await readNews(c), now = Date.now();
    if (!n) return c.json({ error: FILL }, 400);
    if (!mailer(c.env, c.get('settings'))) return c.json({ error: NO_MAIL }, 503);
    if (await db.prepare('SELECT 1 AS x FROM news WHERE subject = ?1 AND message = ?2 AND created > ?3').bind(n.subject, n.message, new Date(now - 60 * MIN).toISOString()).first()) return c.json({ error: 'You already sent this in the last hour.' }, 400);
    const { results } = await db.prepare('SELECT s.email FROM news_subs s LEFT JOIN visitors v ON v.email = s.email WHERE COALESCE(v.blocked, 0) = 0').all();
    if (!results.length) return c.json({ error: 'No one has subscribed to news yet.' }, 400);
    const id = crypto.randomUUID();
    await db.batch([
      db.prepare('INSERT INTO news (id, subject, message, created, people) VALUES (?1, ?2, ?3, ?4, ?5)').bind(id, n.subject, n.message, new Date(now).toISOString(), results.length),
      db.prepare('INSERT OR IGNORE INTO alert_mail (email, link_id, next_at) SELECT value, ?1, ?2 FROM json_each(?3)').bind(`news:${id}`, now, JSON.stringify(results.map((r) => r.email))),
    ]);
    return c.json(await newsOf(db), 201);
  });
  // Only to the admin's own inbox, right away.
  app.post('/api/admin/news/test', requireAdmin, async (c) => {
    const n = await readNews(c), s = c.get('settings').getSmtp(), send = mailer(c.env, c.get('settings'));
    if (!n) return c.json({ error: FILL }, 400);
    if (!send) return c.json({ error: NO_MAIL }, 503);
    try { await send({ to: s.inbox, ...newsEmail({ ...n, subject: `[Test] ${n.subject}` }, offUrl(c.env, s.inbox)) }); }
    catch (e) { console.error('test news not sent', e.message); return c.json({ error: 'The test could not be sent. Check Email settings.' }, 502); }
    return c.json({ to: s.inbox });
  });
  // Stop what hasn't gone out yet.
  app.post('/api/admin/news/:id/stop', requireAdmin, async (c) => {
    await c.env.DB.prepare('DELETE FROM alert_mail WHERE link_id = ?1 AND sent_at IS NULL').bind(`news:${c.req.param('id')}`).run();
    return c.json(await newsOf(c.env.DB));
  });
}

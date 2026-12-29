// Terms of use: a page the admin edits on the site, which visitors must agree to before downloading (once it is switched on).
//
//  * docs 'terms_page': { html, updatedAt, on, need }. Until the admin saves it, the words are DEFAULT_TERMS.
//  * While it is on, every saved change becomes a new row in terms_versions. `need` is the oldest version still good enough:
//    a small correction keeps earlier agreements, "ask everyone again" moves it up.
//  * Agreements are kept by verified email, so they count on every device. Admins are never asked.
import { DEFAULT_TERMS } from './terms-text.js';

const MAX = 200_000;
const body = (c) => c.req.json().catch(() => ({}));

export default function setupTerms(app, { requireVisitor, requireAdmin, track }) {
  async function read(db) {
    const v = await db.prepare("SELECT value FROM docs WHERE name = 'terms_page'").first('value');
    let d = {};
    try { d = JSON.parse(v || '{}') || {}; } catch { /* treat as never saved */ }
    return { html: d.html || DEFAULT_TERMS, updatedAt: d.updatedAt || '', on: Boolean(d.on), need: d.need || 0 };
  }
  const write = (db, d) => db.prepare("INSERT INTO docs (name, value) VALUES ('terms_page', ?1) ON CONFLICT(name) DO UPDATE SET value = excluded.value").bind(JSON.stringify(d));
  const latest = (db) => db.prepare('SELECT version, html, created FROM terms_versions ORDER BY version DESC LIMIT 1').first();
  const unfinished = (html) => /\[ADD\b/i.test(html);

  /** Save the page; while it is on, changed words become a new version. */
  async function publish(db, d, again) {
    const last = await latest(db), jobs = [];
    let version = last?.version || 0;
    if (d.on && last?.html !== d.html) {
      version++;
      jobs.push(db.prepare('INSERT INTO terms_versions (version, html, created) VALUES (?1, ?2, ?3)').bind(version, d.html, new Date().toISOString()));
      if (again || !d.need) d.need = version;
    }
    await db.batch([...jobs, write(db, d)]);
    return version;
  }

  /** For this request: are the terms on, and must this visitor still agree before downloading? */
  async function state(c) {
    const d = await read(c.env.DB);
    if (!d.on || c.get('isAdmin') || !c.get('visitor')) return { on: d.on, needed: false };
    const got = await c.env.DB.prepare('SELECT 1 FROM terms_agreed WHERE email = ?1 AND version >= ?2').bind(c.get('visitor'), d.need).first();
    return { on: true, needed: !got };
  }

  app.get('/api/page/terms', async (c) => {
    const d = await read(c.env.DB), admin = c.get('isAdmin');
    if (!d.on && !admin) return c.json({ error: 'Not found.' }, 404);
    const out = { html: d.html, updatedAt: d.updatedAt, on: d.on };
    if (admin) out.agreed = (await c.env.DB.prepare('SELECT COUNT(DISTINCT email) AS n FROM terms_agreed WHERE version >= ?1').bind(d.need).first())?.n || 0;
    return c.json(out);
  });
  app.put('/api/admin/page/terms', requireAdmin, async (c) => {
    const b = await body(c);
    if (typeof b.html !== 'string' || !b.html.trim()) return c.json({ error: 'The terms can\'t be empty.' }, 400);
    if (b.html.length > MAX) return c.json({ error: 'The page is too long to save.' }, 400);
    const d = { ...(await read(c.env.DB)), html: b.html, updatedAt: new Date().toISOString() };
    if (d.on && unfinished(d.html)) return c.json({ error: 'Fill in the parts marked [ADD …] first: visitors can already see this page.' }, 400);
    await publish(c.env.DB, d, Boolean(b.again));
    return c.json({ ok: true, updatedAt: d.updatedAt });
  });
  app.put('/api/admin/terms', requireAdmin, async (c) => {
    const d = await read(c.env.DB);
    d.on = Boolean((await body(c)).on);
    if (d.on && unfinished(d.html)) return c.json({ error: 'Fill in the parts marked [ADD …] first, and save.' }, 400);
    await publish(c.env.DB, d, true); // words changed while it was off: everyone is asked again
    return c.json({ ok: true, on: d.on });
  });

  // What to agree to: always a stored version, so what was agreed can be shown later.
  app.get('/api/terms', requireVisitor, async (c) => {
    if (!(await state(c)).needed) return c.json({ needed: false });
    const v = await latest(c.env.DB);
    return c.json({ needed: true, version: v.version, html: v.html, created: v.created });
  });
  app.post('/api/terms/agree', requireVisitor, async (c) => {
    if (c.get('isAdmin')) return c.json({ ok: true });
    const b = await body(c), v = await latest(c.env.DB);
    if (b.agree !== true || !v || !(await read(c.env.DB)).on) return c.json({ error: 'Please tick the box to agree.' }, 400);
    if (b.version !== v.version) return c.json({ error: 'The terms have just changed. Please read them again.', changed: true }, 409);
    const r = await c.env.DB.prepare('INSERT OR IGNORE INTO terms_agreed (email, version, t) VALUES (?1, ?2, ?3)').bind(c.get('visitor'), v.version, new Date().toISOString()).run();
    if (r.meta.changes) track(c, 'terms_agreed', null, '', '', `Version ${v.version}`);
    return c.json({ ok: true });
  });

  return { state };
}

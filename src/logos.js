// Team logos, for the trading cards. They are files in Dropbox, and nothing else is kept about them:
//   /Logos/<team>/<any name>.png (or .jpg, .webp)
// so a team can have several, and files put there by hand show up too. Only the admin page adds or deletes them here, and
// nothing outside that folder is ever read, written or deleted.
export const LOGO_DIR = '/Logos';
const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const MAX = 5 * 1024 * 1024, KEEP = 5 * 60 * 1000;
const typeOf = (name) => TYPES[/\.([a-z]+)$/i.exec(name)?.[1].toLowerCase()];
/** A name Dropbox and Windows accept for a folder or file. */
export const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 100).replace(/[. ]+$/, '');

/** Dropbox's list of the folder → [{ folder, logos: [{ name, v }] }]. */
export function sortLogos(entries) {
  const root = LOGO_DIR.toLowerCase() + '/', names = new Map(), out = new Map();
  for (const e of entries) if (e['.tag'] === 'folder') names.set(e.path_lower, e.name);
  for (const e of entries) {
    if (e['.tag'] !== 'file' || !e.path_lower.startsWith(root) || !typeOf(e.name) || e.size > MAX) continue;
    const segs = e.path_lower.slice(root.length).split('/');
    if (segs.length !== 2) continue;
    if (!out.has(segs[0])) out.set(segs[0], { folder: names.get(root + segs[0]) || segs[0], logos: [] });
    out.get(segs[0]).logos.push({ name: e.name, v: e.rev });
  }
  const by = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  for (const t of out.values()) t.logos.sort((a, b) => by(a.name, b.name));
  return [...out.values()].sort((a, b) => by(a.folder, b.folder));
}

export default function setupLogos(app, { requireVisitor, requireAdmin, requireDropbox, dbxRpc, dbxContent, allTeams }) {
  let kept = null; // { at, list }, in this copy of the Worker
  const wrap = (fn) => async (c) => {
    try { return await fn(c); } catch (e) {
      const msg = String(e.message || '');
      if (/missing_scope/.test(msg)) return c.json({ error: 'The Dropbox app is not allowed to save files yet. See Make previews for how to allow it.' }, 409);
      if (e.upstream === 429 || e.upstream >= 500) return c.json({ error: 'Dropbox is busy. Try again in a moment.' }, 503);
      if (e.status === 404) return c.json({ error: 'That logo was not found in Dropbox.' }, 404);
      console.error('logos', msg);
      return c.json({ error: /insufficient_space/.test(msg) ? 'Your Dropbox is full.' : 'Dropbox request failed.' }, 502);
    }
  };
  async function read(env, fresh) {
    if (!fresh && kept && Date.now() - kept.at < KEEP) return kept.list;
    const all = [];
    try {
      let page = await dbxRpc(env, 'files/list_folder', { path: LOGO_DIR, recursive: true, limit: 2000 });
      all.push(...page.entries);
      while (page.has_more && all.length < 20000) { page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor }); all.push(...page.entries); }
    } catch (e) { if (!/not_found/.test(e.message)) throw e; } // no logos yet
    kept = { at: Date.now(), list: sortLogos(all) };
    return kept.list;
  }
  // With the team's own name, where the folder's had to leave out a character.
  async function list(c, fresh) {
    const [found, teams] = await Promise.all([read(c.env, fresh), allTeams(c)]), name = new Map(teams.map((t) => [safeName(t).toLowerCase(), t]));
    return { teams, logos: found.map((f) => ({ ...f, team: name.get(f.folder.toLowerCase()) || f.folder })) };
  }
  // One file inside the folder; anything else is refused.
  function place(folder, name) {
    const ok = (s) => typeof s === 'string' && s && s.length <= 255 && !/[\\/\x00-\x1f]/.test(s) && !/^\.+$/.test(s);
    return ok(folder) && ok(name) && typeOf(name) ? `${LOGO_DIR}/${folder}/${name}` : '';
  }

  app.get('/api/team-logos', requireVisitor, requireDropbox, wrap(async (c) => c.json((await list(c)).logos)));
  app.get('/api/team-logos/file', requireVisitor, requireDropbox, wrap(async (c) => {
    const name = c.req.query('n'), path = place(c.req.query('t'), name);
    if (!path) return c.json({ error: 'Not found.' }, 404);
    const r = await dbxContent(c.env, 'files/download', { path });
    return new Response(r.body, { headers: { 'Content-Type': typeOf(name), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': c.req.query('v') ? 'private, max-age=31536000, immutable' : 'private, no-cache' } });
  }));

  app.get('/api/admin/team-logos', requireAdmin, requireDropbox, wrap(async (c) => c.json(await list(c, true))));
  // The picture itself is the body: a PNG, made by the page.
  app.post('/api/admin/team-logos', requireAdmin, requireDropbox, wrap(async (c) => {
    const team = (await allTeams(c)).find((t) => t === c.req.query('team')), folder = safeName(team);
    if (!folder) return c.json({ error: 'Pick a team first.' }, 400);
    if (Number(c.req.header('content-length')) > MAX) return c.json({ error: 'The logo is too big (5 MB at most).' }, 400);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > MAX) return c.json({ error: 'The logo is too big (5 MB at most).' }, 400);
    if (bytes.length < 50 || ![0x89, 0x50, 0x4e, 0x47].every((b, i) => bytes[i] === b)) return c.json({ error: 'That is not a picture the site can use.' }, 400);
    const name = safeName(String(c.req.query('name') || '').replace(/\.[a-z0-9]{2,5}$/i, '')).replace(/^\.+/, '') || 'Logo';
    await dbxContent(c.env, 'files/upload', { path: `${LOGO_DIR}/${folder}/${name}.png`, mode: 'add', autorename: true, mute: true }, { 'Content-Type': 'application/octet-stream' }, bytes);
    return c.json(await list(c, true));
  }));
  app.delete('/api/admin/team-logos', requireAdmin, requireDropbox, wrap(async (c) => {
    const b = await c.req.json().catch(() => ({})), path = place(b.folder, b.name);
    if (!path) return c.json({ error: 'Not found.' }, 404);
    try { await dbxRpc(c.env, 'files/delete_v2', { path }); } catch (e) { if (!/not_found/.test(e.message)) throw e; } // gone already
    return c.json(await list(c, true));
  }));
}

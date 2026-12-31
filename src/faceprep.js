// "Prepare photo search" (public/prepare.html, admins only): finds the faces and the uniforms in an album's photos ahead of
// time, in the admin's browser. Of each clear face it keeps a small picture (150 px). A search by face then only has to compare those, which
// takes a phone about a minute instead of half an hour.
//
//  * Only pictures of faces are kept, in R2 under faces/. What a face is compared by is worked out in the browser of
//    whoever searches, and never sent or stored.
//  * They come in packs of up to 40 photos from one folder: 4 bytes with the length of the header, the header
//    { photos: [{ n: name in lower case, v: rev, f: [size of each picture] }] } as JSON, then the JPEGs one after the other.
//  * Uniforms are kept the same way, on their own (KINDS), so that a photo can have one and not the other, and a search only
//    loads what it needs. In place of a picture there are the colours of one person's top, made by uniforms.js (squeeze).
//  * A photo counts as prepared only for the same rev, so a changed photo has to be prepared again. Checking an album
//    also takes out the faces of photos that are gone.
//  * Packs go only to people who may search, under the same rules as the photos: album password, hidden folders and files.
//  * Several computers can do this at once. Each claims an album before it starts (face_claims), and only then may it save
//    faces there. An album can't be claimed while one that shares its folders is (a club folder and a game in it). A
//    claim runs out by itself when its computer goes quiet. The totals are added up from the packs, never counted along.
import { isReserved } from './maker.js';

const CLAIM_MS = 3 * 60 * 1000; // the page renews its claims every 20 seconds
const PACK_MAX = 12 * 1024 * 1024, PHOTOS_MAX = 60;
// Where each kind is kept, and the smallest and largest size of one face or person.
const KINDS = {
  face: { packs: 'face_packs', photos: 'face_photos', at: 'faces/', least: 100, most: PACK_MAX, ok: (b) => b[0] === 0xff && b[1] === 0xd8 },
  uniform: { packs: 'uniform_packs', photos: 'uniform_photos', at: 'uniforms/', least: 6, most: 11000, ok: () => true },
};
const ALL = Object.values(KINDS), kindOf = (v) => (v === 'uniform' ? KINDS.uniform : KINDS.face);
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function readPack(K, buf) {
  if (buf.byteLength < 6) throw bad('Bad pack.');
  const len = new DataView(buf).getUint32(0);
  if (len > buf.byteLength - 4) throw bad('Bad pack.');
  let photos;
  try { ({ photos } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)))); } catch { throw bad('Bad pack.'); }
  if (!Array.isArray(photos) || photos.length > PHOTOS_MAX) throw bad('Bad pack.');
  let at = 4 + len;
  const out = photos.map((p) => {
    if (typeof p?.n !== 'string' || !p.n || p.n.length > 400 || p.n.includes('/') || typeof p.v !== 'string' || p.v.length > 64 || !Array.isArray(p.f)) throw bad('Bad pack.');
    const pics = p.f.map((n) => {
      if (!Number.isInteger(n) || n < K.least || n > K.most || at + n > buf.byteLength) throw bad('Bad pack.');
      const pic = new Uint8Array(buf, at, n); at += n;
      if (!K.ok(pic)) throw bad('Bad pack.');
      return pic;
    });
    return { n: p.n, v: p.v, pics };
  });
  if (at !== buf.byteLength) throw bad('Bad pack.');
  return out;
}
function writePack(photos) {
  const head = new TextEncoder().encode(JSON.stringify({ photos: photos.map((p) => ({ n: p.n, v: p.v, f: p.pics.map((x) => x.length) })) }));
  const out = new Uint8Array(4 + head.length + photos.reduce((s, p) => s + p.pics.reduce((n, x) => n + x.length, 0), 0));
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  let at = 4 + head.length;
  for (const p of photos) for (const x of p.pics) { out.set(x, at); at += x.length; }
  return out;
}

// Rows of a folder and the folders in it. (substr, not LIKE: folder names can contain % and _.)
const UNDER = "(dir = ?1 OR substr(dir, 1, length(?1) + 1) = ?1 || '/')";

async function drop(env, K, ids) {
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90), marks = some.map(() => '?').join(',');
    await env.THUMBS.delete(some.map((id) => K.at + id));
    await env.DB.batch([env.DB.prepare(`DELETE FROM ${K.photos} WHERE pack IN (${marks})`).bind(...some), env.DB.prepare(`DELETE FROM ${K.packs} WHERE id IN (${marks})`).bind(...some)]);
  }
}
const PLACE = "(?1 = folder OR substr(?1, 1, length(folder) + 1) = folder || '/')"; // folder ?1 is a claimed one, or in it
const SHARES = `(${PLACE} OR substr(folder, 1, length(?1) + 1) = ?1 || '/')`; // or has a claimed one in it
const at = (step) => (e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { step }); }; // says which part failed
const soon = () => new Date(Date.now() + CLAIM_MS).toISOString();

// Saves a pack. `run`: who has claimed the album. The claim is looked at in the same step as the pack is written down, so
// two computers can never both save. Without a run (a page opened before there were claims) nobody may have one here.
// `id`: chosen by the page, so a pack that is sent again because the answer got lost is only kept once.
// `from`: the pack this one replaces (tidy). Gives null when it wasn't allowed, or the old pack was replaced already.
async function put(env, K, dir, photos, { run = '', from = '', rule = 1, id = crypto.randomUUID() } = {}) {
  const saved = () => env.DB.prepare(`SELECT faces FROM ${K.packs} WHERE id = ?1`).bind(id).first('faces');
  const before = await saved();
  if (before !== null) return before;
  const bytes = writePack(photos), faces = photos.reduce((s, p) => s + p.pics.length, 0), now = new Date().toISOString();
  await env.THUMBS.put(K.at + id, bytes, { httpMetadata: { contentType: 'application/octet-stream' } }).catch(at('Storage (R2)'));
  const may = from ? `EXISTS (SELECT 1 FROM ${K.photos} WHERE pack = ?7)` : run ? `EXISTS (SELECT 1 FROM face_claims WHERE owner = ?7 AND ${PLACE})` : `NOT EXISTS (SELECT 1 FROM face_claims WHERE expires > ?7 AND ${PLACE})`;
  const [made] = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO ${K.packs} (id, dir, photos, faces, bytes, created, rule) SELECT ?2, ?1, ?3, ?4, ?5, ?6, ?8 WHERE ${may}`).bind(dir, id, photos.length, faces, bytes.length, now, from || run || now, rule),
    from ? env.DB.prepare(`UPDATE ${K.photos} SET pack = ?1 WHERE pack = ?2`).bind(id, from)
      : env.DB.prepare(`INSERT OR REPLACE INTO ${K.photos} (dir, name, rev, pack) SELECT ?1, json_extract(value, '$.n'), json_extract(value, '$.v'), ?2 FROM json_each(?3) WHERE EXISTS (SELECT 1 FROM ${K.packs} WHERE id = ?2)`).bind(dir, id, JSON.stringify(photos.map(({ n, v }) => ({ n, v })))),
    env.DB.prepare('UPDATE face_claims SET expires = ?1 WHERE owner = ?2').bind(soon(), run),
  ]).catch(at('Database (D1)'));
  if (made.meta.changes || (await saved()) !== null) return faces;
  await env.THUMBS.delete(K.at + id);
  return null;
}
// Packs holding faces of photos that are gone or were prepared again: made anew without them.
// Stops after 8 seconds, so that the answer to the page doesn't take long.
const tidy = async (env, under) => { const until = Date.now() + 8000; for (const K of ALL) await tidyKind(env, K, under, until); };
async function tidyKind(env, K, under, until) {
  const { results } = await env.DB.prepare(`SELECT id, dir, photos, rule, (SELECT COUNT(*) FROM ${K.photos} f WHERE f.pack = p.id) AS used FROM ${K.packs} p WHERE ${UNDER}`).bind(under).all();
  const stale = results.filter((p) => p.used < p.photos), gone = stale.filter((p) => !p.used).map((p) => p.id);
  for (const p of stale.filter((x) => x.used).slice(0, 40)) { // the rest at the next look
    if (Date.now() > until) break;
    const obj = await env.THUMBS.get(K.at + p.id);
    if (obj) {
      const { results: rows } = await env.DB.prepare(`SELECT name FROM ${K.photos} WHERE pack = ?1`).bind(p.id).all(), keep = new Set(rows.map((r) => r.name));
      const photos = readPack(K, await obj.arrayBuffer()).filter((x) => keep.has(x.n));
      if (photos.length) await put(env, K, p.dir, photos, { from: p.id, rule: p.rule });
    }
    gone.push(p.id);
  }
  await drop(env, K, gone);
}

/** Takes out the faces and uniforms of folders that are no longer in any album (nightly cron, and when an album is removed). */
export async function purgeFaces(env) {
  if (!env.THUMBS) return 0;
  const { results: links } = await env.DB.prepare('SELECT data FROM links').all();
  const roots = links.map((l) => String(JSON.parse(l.data).folder || '').toLowerCase()).filter(Boolean);
  let n = 0;
  for (const K of ALL) {
    const { results: dirs } = await env.DB.prepare(`SELECT id, dir FROM ${K.packs}`).all();
    const gone = dirs.filter((p) => !roots.some((r) => p.dir === r || p.dir.startsWith(r + '/'))).map((p) => p.id);
    await drop(env, K, gone);
    n += gone.length;
  }
  return n;
}

export default function setupFaces(app, { requireAdmin, requireDropbox, requireSearch, getLinks, linkById, inFolder, normPath, dbxRpc, isImage, isHidden }) {
  const wrap = (fn) => async (c) => {
    try { return await fn(c); } catch (e) {
      if (e.upstream === 429 || e.upstream >= 500) return c.json({ error: 'Dropbox is busy.', wait: Math.min(60, Math.max(1, e.retryAfter || 3)) }, 503);
      if (e.status === 404) return c.json({ error: 'Not found.' }, 404);
      if (e.status === 400) return c.json({ error: 'Bad request.' }, 400);
      const detail = `${e.step || 'Site'}: ${String(e.message || e).slice(0, 300)}`;
      console.error('faces', c.req.path, detail);
      return c.json({ error: 'That did not work. Please try again.', ...(c.req.path.startsWith('/api/admin/') ? { detail } : {}) }, 502);
    }
  };
  const albumPhotos = (entries, root) => entries.filter((e) => e['.tag'] === 'file' && isImage(e.name) && e.path_lower.startsWith(root + '/') && !isReserved(e.path_lower.slice(root.length)));
  const busyElsewhere = (env, root, run) => env.DB.prepare(`SELECT 1 FROM face_claims WHERE ${SHARES} AND owner <> ?2 AND expires > ?3`).bind(root, run, new Date().toISOString()).first();
  async function forget(env, K, rows) { // what is kept of these photos ({ dir, name }); tidy then makes their packs smaller
    for (let i = 0; i < rows.length; i += 500) await env.DB.prepare(`DELETE FROM ${K.photos} WHERE (dir, name) IN (SELECT json_extract(value, '$.dir'), json_extract(value, '$.name') FROM json_each(?1))`).bind(JSON.stringify(rows.slice(i, i + 500).map(({ dir, name }) => ({ dir, name })))).run();
  }
  async function noteCheck(env, link, photos, faceless, bare) {
    const checked = new Date().toISOString();
    await env.DB.prepare('INSERT OR REPLACE INTO face_checks (link_id, folder, photos, missing, bare, checked) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind(link.id, link.folder, photos, faceless, bare, checked).run();
    return checked;
  }
  const under = (link, p) => inFolder(link, p).toLowerCase();

  // ---------------------------------------------------------------- the admin's page
  // The totals, what each album's last look found, and who is working where. claims.run is only the start of it: enough
  // for a page to know its own, not enough to save in another's name.
  async function state(env) {
    const sums = (K) => env.DB.prepare(`SELECT COALESCE(SUM(photos), 0) AS photos, COALESCE(SUM(faces), 0) AS faces, COALESCE(SUM(bytes), 0) AS bytes FROM ${K.packs}`);
    const [total, uniforms, checks, claims] = await env.DB.batch([sums(KINDS.face), sums(KINDS.uniform),
      env.DB.prepare('SELECT link_id, folder, photos, missing, COALESCE(bare, photos) AS bare, checked FROM face_checks'),
      env.DB.prepare('SELECT folder, link_id AS id, substr(owner, 1, 8) AS run, label, done, total FROM face_claims WHERE expires > ?1').bind(new Date().toISOString())]);
    return { total: total.results[0], uniforms: uniforms.results[0], checks: checks.results, claims: claims.results };
  }
  const runOf = (v) => (/^[0-9a-f-]{36}$/.test(String(v || '')) ? String(v) : '');
  app.get('/api/admin/faces/state', requireAdmin, async (c) => c.json(await state(c.env)));

  // One computer takes an album: only when nobody has it, or one that shares its folders (this computer included).
  app.post('/api/admin/faces/claim', requireAdmin, wrap(async (c) => {
    const b = await c.req.json().catch(() => ({})), run = runOf(b.run), link = await linkById(c, b.id), folder = link.folder.toLowerCase(), db = c.env.DB;
    if (!run) throw bad('No run.');
    const [, made, other] = await db.batch([
      db.prepare('DELETE FROM face_claims WHERE expires <= ?1').bind(new Date().toISOString()),
      db.prepare(`INSERT OR REPLACE INTO face_claims (folder, link_id, owner, label, expires) SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM face_claims WHERE ${SHARES} AND NOT (folder = ?1 AND owner = ?3))`)
        .bind(folder, link.id, run, String(b.label || '').trim().slice(0, 40) || 'Another computer', soon()),
      db.prepare(`SELECT folder, label, owner FROM face_claims WHERE ${SHARES} AND NOT (folder = ?1 AND owner = ?2) LIMIT 1`).bind(folder, run)]);
    return c.json(made.meta.changes ? { ok: true } : { ok: false, by: other.results[0]?.label || '', mine: other.results[0]?.owner === run, same: other.results[0]?.folder === folder });
  }));
  // Every 20 seconds: still here, and how far each album is. Answers with the state.
  app.post('/api/admin/faces/beat', requireAdmin, wrap(async (c) => {
    const b = await c.req.json().catch(() => ({})), run = runOf(b.run), db = c.env.DB;
    if (!run) throw bad('No run.');
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 20);
    await db.batch([db.prepare('UPDATE face_claims SET expires = ?1 WHERE owner = ?2').bind(soon(), run),
      ...items.map((i) => db.prepare('UPDATE face_claims SET done = ?1, total = ?2 WHERE owner = ?3 AND link_id = ?4').bind(Math.floor(Number(i.done)) || 0, Math.floor(Number(i.total)) || 0, run, String(i.id)))]);
    return c.json(await state(c.env));
  }));
  // Done with an album (`missing` and `bare`: photos there still without faces and without uniforms, when known), or, without an id, with all of them.
  app.post('/api/admin/faces/release', requireAdmin, wrap(async (c) => {
    const b = await c.req.json().catch(() => ({})), run = runOf(b.run), db = c.env.DB;
    if (!run) throw bad('No run.');
    if (b.id && await db.prepare('SELECT 1 FROM face_claims WHERE owner = ?1 AND link_id = ?2').bind(run, String(b.id)).first()) await tidy(c.env, (await linkById(c, b.id)).folder.toLowerCase()); // packs replaced by a redo
    if (!b.id) await db.prepare('DELETE FROM face_claims WHERE owner = ?1').bind(run).run();
    else await db.batch([
      ...['missing', 'bare'].filter((k) => b[k] !== undefined).map((k) => db.prepare(`UPDATE face_checks SET ${k} = MIN(photos, ?1), checked = ?2 WHERE link_id = ?3 AND EXISTS (SELECT 1 FROM face_claims WHERE owner = ?4 AND link_id = ?3)`).bind(Math.max(0, Math.floor(Number(b[k])) || 0), new Date().toISOString(), String(b.id), run)),
      db.prepare('DELETE FROM face_claims WHERE owner = ?1 AND link_id = ?2').bind(run, String(b.id))]);
    return c.json({ ok: true });
  }));

  app.get('/api/admin/faces/albums', requireAdmin, async (c) => {
    const [links, { checks, ...now }] = await Promise.all([getLinks(c), state(c.env)]);
    const seen = new Map(checks.map((r) => [r.link_id, r]));
    return c.json({ ...now, albums: links.filter((l) => l.folder).map((l) => {
      const s = seen.get(l.id), a = { id: l.id, alias: l.alias, date: l.date || '', folder: l.folder };
      return s && s.folder === l.folder ? { ...a, photos: s.photos, missing: s.missing, bare: s.bare, checked: s.checked } : a;
    }) });
  });

  // Looks at an album in Dropbox, in short steps: one request for an album of 20,000 photos takes so long that connections
  // break, and it would have to start from the beginning. Each step is one page of Dropbox's list, and gives all its photos as
  // [path in lower case, rev, the rule its faces were chosen by, that of its uniforms] (0: not there, or changed since),
  // and the `cursor` of the next step. Those that need something, by the same `redo` and `uniforms` as check below, are in `todo` too.
  app.get('/api/admin/faces/list', requireAdmin, requireDropbox, wrap(async (c) => {
    const link = await linkById(c, c.req.query('id')), root = link.folder.toLowerCase(), cursor = c.req.query('cursor');
    const page = cursor ? await dbxRpc(c.env, 'files/list_folder/continue', { cursor }) : await dbxRpc(c.env, 'files/list_folder', { path: link.folder, recursive: true, limit: 2000 });
    const photos = albumPhotos(page.entries, root), keys = JSON.stringify(photos.map((e) => { const at = e.path_lower.lastIndexOf('/'); return [e.path_lower.slice(0, at), e.path_lower.slice(at + 1), e.rev]; }));
    const have = !photos.length ? [new Map(), new Map()] : (await c.env.DB.batch(ALL.map((K) => c.env.DB.prepare(`SELECT f.dir, f.name, (SELECT rule FROM ${K.packs} p WHERE p.id = f.pack) AS rule FROM json_each(?1) j CROSS JOIN ${K.photos} f
      WHERE f.dir = json_extract(j.value, '$[0]') AND f.name = json_extract(j.value, '$[1]') AND f.rev = json_extract(j.value, '$[2]')`).bind(keys)))).map((r) => new Map(r.results.map((x) => [`${x.dir}/${x.name}`, x.rule || 1])));
    const rule = Number(c.req.query('redo')) || 0, both = Number(c.req.query('uniforms')) || 0, all = [], todo = [];
    for (const e of photos) {
      const [face, worn] = have.map((m) => m.get(e.path_lower) || 0), lower = e.path_lower.slice(root.length), f = !face || face < rule, u = worn < both;
      all.push([lower, e.rev, face, worn]);
      if (f || u) todo.push({ path: e.path_display.slice(link.folder.length), lower, rev: e.rev, size: e.size, f, u, old: Boolean(face) });
    }
    return c.json({ all, todo, cursor: page.has_more ? page.cursor : '' });
  }));
  // The last step: notes what was found, and takes out what is kept of photos that are gone or changed. The page says how many photos it
  // saw with faces and with uniforms; only when more than that are kept here does it have to send which (`seen`: [path, rev]).
  app.post('/api/admin/faces/listed', requireAdmin, wrap(async (c) => {
    const env = c.env, b = await c.req.json().catch(() => ({})), link = await linkById(c, b.id), root = link.folder.toLowerCase(), run = runOf(b.run);
    const n = (v) => Math.max(0, Math.floor(Number(v)) || 0);
    if (!Array.isArray(b.kept) || b.kept.length !== 2) throw bad('No counts.');
    const busy = await busyElsewhere(env, root, run);
    if (!busy) {
      const kept = await env.DB.batch(ALL.map((K) => env.DB.prepare(`SELECT COUNT(*) AS n FROM ${K.photos} WHERE ${UNDER}`).bind(root)));
      if (kept.some((r, i) => r.results[0].n > n(b.kept[i]))) {
        if (!Array.isArray(b.seen)) return c.json({ send: true });
        const seen = new Set(b.seen.map(([p, rev]) => `${root}${p}|${rev}`));
        for (const K of ALL) await forget(env, K, (await env.DB.prepare(`SELECT dir, name, rev FROM ${K.photos} WHERE ${UNDER}`).bind(root).all()).results.filter((r) => !seen.has(`${r.dir}/${r.name}|${r.rev}`)));
      }
      await tidy(env, root);
    }
    return c.json({ checked: await noteCheck(env, link, n(b.photos), n(b.faceless), n(b.bare)) });
  }));

  // The same in one request, for pages opened before there were steps. Looks at an album in Dropbox: which photos have no faces (f) or uniforms (u) prepared yet, or changed since. old: it has
  // faces, only to be done again. `uniforms`: the oldest rule for describing them that will do; those of an older one count as not
  // there. (Pages opened before there were uniforms don't send it, and get the photos without faces.)
  app.get('/api/admin/faces/check', requireAdmin, requireDropbox, wrap(async (c) => {
    const env = c.env, link = await linkById(c, c.req.query('id')), root = link.folder.toLowerCase(), run = runOf(c.req.query('run'));
    let page = await dbxRpc(env, 'files/list_folder', { path: link.folder, recursive: true, limit: 2000 });
    const all = [...page.entries];
    while (page.has_more) {
      // Half a list would make photos look gone, so give up instead.
      if (all.length > 100000) throw new Error('This album has too many files to check.');
      page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
      all.push(...page.entries);
    }
    const photos = albumPhotos(all, root);
    const have = await Promise.all(ALL.map(async (K) => new Map((await env.DB.prepare(`SELECT dir, name, rev, (SELECT rule FROM ${K.packs} p WHERE p.id = pack) AS rule FROM ${K.photos} WHERE ${UNDER}`).bind(root).all()).results.map((r) => [`${r.dir}/${r.name}`, r]))));
    const rule = Number(c.req.query('redo')) || 0, both = Number(c.req.query('uniforms')) || 0, missing = [], redo = []; // rule: give the photos whose faces were chosen by an older one too
    let faceless = 0, bare = 0;
    for (const e of photos) {
      const [face, worn] = have.map((m) => { const h = m.get(e.path_lower); if (h?.rev !== e.rev) return null; m.delete(e.path_lower); return h; }), uniform = worn && worn.rule >= both;
      if (!face) faceless++;
      if (!uniform) bare++;
      const u = both && !uniform, f = !face || face.rule < rule;
      if (f || u) (face && !u ? redo : missing).push({ path: e.path_display.slice(link.folder.length), lower: e.path_lower.slice(root.length), rev: e.rev, size: e.size, ...(both ? { f, u, old: Boolean(face) } : {}) });
    }
    // While another computer works there it is only looked at, not tidied.
    const busy = await busyElsewhere(env, root, run);
    for (const [n, K] of ALL.entries()) await forget(env, K, busy ? [] : [...have[n].values()]);
    if (!busy) await tidy(env, root);
    const checked = await noteCheck(env, link, photos.length, faceless, bare);
    return c.json({ photos: photos.length, missing, redo, faceless, bare, checked });
  }));

  // One pack, for one folder of the album: of faces, or (kind=uniform) of uniforms.
  app.post('/api/admin/faces/save', requireAdmin, wrap(async (c) => {
    if (!c.env.THUMBS) return c.json({ error: 'Picture storage is not set up.' }, 503);
    const K = kindOf(c.req.query('kind')), link = await linkById(c, c.req.query('id')), dir = normPath(c.req.query('path'));
    if (isReserved(dir)) throw bad('Bad folder.');
    if (Number(c.req.header('content-length')) > PACK_MAX) return c.json({ error: 'Too large.' }, 413);
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength > PACK_MAX) return c.json({ error: 'Too large.' }, 413);
    const photos = readPack(K, buf);
    if (!photos.length || new Set(photos.map((p) => p.n)).size !== photos.length) throw bad('Bad pack.');
    const faces = await put(c.env, K, under(link, dir), photos, { run: runOf(c.req.query('run')), id: runOf(c.req.query('pack')) || undefined, rule: Math.floor(Number(c.req.query('rule'))) || 1 });
    if (faces === null) return c.json({ error: 'Another computer is working on this album.', taken: true }, 409);
    return c.json({ photos: photos.length, faces, bytes: buf.byteLength });
  }));

  // Takes out everything prepared for an album (and for other albums that share its folders).
  app.delete('/api/admin/faces/:id', requireAdmin, wrap(async (c) => {
    const link = await linkById(c, c.req.param('id')), root = link.folder.toLowerCase();
    if (await c.env.DB.prepare(`SELECT 1 FROM face_claims WHERE ${SHARES} AND expires > ?2`).bind(root, new Date().toISOString()).first()) return c.json({ error: 'A computer is working on this album. Stop it there first.' }, 409);
    let removed = 0;
    for (const K of ALL) {
      const { results } = await c.env.DB.prepare(`SELECT id FROM ${K.packs} WHERE ${UNDER}`).bind(root).all();
      await drop(c.env, K, results.map((r) => r.id));
      removed += results.length;
    }
    await c.env.DB.prepare(`DELETE FROM face_checks WHERE lower(folder) = ?1 OR substr(lower(folder), 1, length(?1) + 1) = ?1 || '/' OR substr(?1, 1, length(folder) + 1) = lower(folder) || '/'`).bind(root).run();
    return c.json({ removed });
  }));

  // ---------------------------------------------------------------- the search (faces.js)
  // The packs of a folder and the folders in it, and which photos (as "/folder/name" in lower case, with their rev) they cover.
  // kind=uniform: of uniforms.
  app.get('/api/premium/faces', ...requireSearch, wrap(async (c) => {
    const K = kindOf(c.req.query('kind')), link = await linkById(c, c.req.query('id')), at = under(link, normPath(c.req.query('path'))), root = link.folder.length;
    const [packs, photos] = await c.env.DB.batch([c.env.DB.prepare(`SELECT id, dir, faces FROM ${K.packs} WHERE ${UNDER}`).bind(at), c.env.DB.prepare(`SELECT dir, name, rev, pack FROM ${K.photos} WHERE ${UNDER}`).bind(at)]);
    const by = new Map(packs.results.map((p) => [p.id, { id: p.id, path: p.dir.slice(root), photos: [] }]));
    for (const f of photos.results) { const p = by.get(f.pack), path = `${f.dir.slice(root)}/${f.name}`; if (p && !isHidden(link, path)) p.photos.push([f.name, f.rev]); }
    return c.json([...by.values()].filter((p) => p.photos.length));
  }));
  app.get('/api/premium/faces/pack', ...requireSearch, wrap(async (c) => {
    const dest = c.req.header('sec-fetch-dest');
    if (dest && dest !== 'empty') return c.json({ error: 'Not available.' }, 403);
    const K = kindOf(c.req.query('kind')), link = await linkById(c, c.req.query('id')), path = normPath(c.req.query('path')), id = String(c.req.query('pack') || '');
    const row = await c.env.DB.prepare(`SELECT dir FROM ${K.packs} WHERE id = ?1`).bind(id).first();
    const obj = row?.dir === under(link, path) ? await c.env.THUMBS?.get(K.at + id) : null;
    if (!obj) return c.json({ error: 'Not found.' }, 404);
    let bytes = await obj.arrayBuffer();
    if (link.hidden?.length) { const all = readPack(K, bytes), shown = all.filter((p) => !isHidden(link, `${path}/${p.n}`)); if (shown.length < all.length) bytes = writePack(shown); }
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
  }));
}

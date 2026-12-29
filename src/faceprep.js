// "Prepare faces" (public/prepare.html, admins only): finds the faces in an album's photos ahead of time, in the admin's
// browser, and keeps a small picture of each clear one (150 px). A search by face then only has to compare those, which
// takes a phone about a minute instead of half an hour.
//
//  * Only pictures of faces are kept, in R2 under faces/. What a face is compared by is worked out in the browser of
//    whoever searches, and never sent or stored.
//  * They come in packs of up to 40 photos from one folder: 4 bytes with the length of the header, the header
//    { photos: [{ n: name in lower case, v: rev, f: [size of each picture] }] } as JSON, then the JPEGs one after the other.
//  * A photo counts as prepared only for the same rev, so a changed photo has to be prepared again. Checking an album
//    also takes out the faces of photos that are gone.
//  * Packs go only to people who may search, under the same rules as the photos: album password, hidden folders and files.
import { isReserved } from './maker.js';

const PACK_MAX = 12 * 1024 * 1024, PHOTOS_MAX = 60;
const objectKey = (id) => `faces/${id}`;
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

function readPack(buf) {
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
      if (!Number.isInteger(n) || n < 100 || at + n > buf.byteLength) throw bad('Bad pack.');
      const pic = new Uint8Array(buf, at, n); at += n;
      if (pic[0] !== 0xff || pic[1] !== 0xd8) throw bad('Bad pack.');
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

async function drop(env, ids) {
  for (let i = 0; i < ids.length; i += 90) {
    const some = ids.slice(i, i + 90), marks = some.map(() => '?').join(',');
    await env.THUMBS.delete(some.map(objectKey));
    await env.DB.batch([env.DB.prepare(`DELETE FROM face_photos WHERE pack IN (${marks})`).bind(...some), env.DB.prepare(`DELETE FROM face_packs WHERE id IN (${marks})`).bind(...some)]);
  }
}
async function put(env, dir, photos, id = crypto.randomUUID()) {
  const bytes = writePack(photos), faces = photos.reduce((s, p) => s + p.pics.length, 0);
  await env.THUMBS.put(objectKey(id), bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
  await env.DB.batch([
    env.DB.prepare('INSERT INTO face_packs (id, dir, photos, faces, bytes, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind(id, dir, photos.length, faces, bytes.length, new Date().toISOString()),
    env.DB.prepare("INSERT OR REPLACE INTO face_photos (dir, name, rev, pack) SELECT ?1, json_extract(value, '$.n'), json_extract(value, '$.v'), ?2 FROM json_each(?3)").bind(dir, id, JSON.stringify(photos.map(({ n, v }) => ({ n, v })))),
  ]);
  return faces;
}
// Packs holding faces of photos that are gone or were prepared again: made anew without them.
async function tidy(env, under) {
  const { results } = await env.DB.prepare(`SELECT id, dir, photos, (SELECT COUNT(*) FROM face_photos f WHERE f.pack = p.id) AS used FROM face_packs p WHERE ${UNDER}`).bind(under).all();
  const stale = results.filter((p) => p.used < p.photos), gone = stale.filter((p) => !p.used).map((p) => p.id);
  for (const p of stale.filter((x) => x.used).slice(0, 40)) { // the rest at the next look
    const obj = await env.THUMBS.get(objectKey(p.id));
    if (obj) {
      const { results: rows } = await env.DB.prepare('SELECT name FROM face_photos WHERE pack = ?1').bind(p.id).all(), keep = new Set(rows.map((r) => r.name));
      await put(env, p.dir, readPack(await obj.arrayBuffer()).filter((x) => keep.has(x.n)));
    }
    gone.push(p.id);
  }
  await drop(env, gone);
}

/** Takes out the faces of folders that are no longer in any album (nightly cron, and when an album is removed). */
export async function purgeFaces(env) {
  if (!env.THUMBS) return 0;
  const [{ results: dirs }, { results: links }] = await Promise.all([env.DB.prepare('SELECT id, dir FROM face_packs').all(), env.DB.prepare('SELECT data FROM links').all()]);
  if (!dirs.length) return 0;
  const roots = links.map((l) => String(JSON.parse(l.data).folder || '').toLowerCase()).filter(Boolean);
  const gone = dirs.filter((p) => !roots.some((r) => p.dir === r || p.dir.startsWith(r + '/'))).map((p) => p.id);
  await drop(env, gone);
  return gone.length;
}

export default function setupFaces(app, { requireAdmin, requireDropbox, requireSearch, getLinks, linkById, inFolder, normPath, dbxRpc, isImage, isHidden }) {
  const wrap = (fn) => async (c) => {
    try { return await fn(c); } catch (e) {
      if (e.upstream === 429 || e.upstream >= 500) return c.json({ error: 'Dropbox is busy.', wait: Math.min(60, Math.max(1, e.retryAfter || 3)) }, 503);
      if (e.status === 404) return c.json({ error: 'Not found.' }, 404);
      if (e.status === 400) return c.json({ error: 'Bad request.' }, 400);
      console.error('faces', e.message);
      return c.json({ error: 'That did not work. Please try again.' }, 502);
    }
  };
  const under = (link, p) => inFolder(link, p).toLowerCase();

  // ---------------------------------------------------------------- the admin's page
  app.get('/api/admin/faces/albums', requireAdmin, async (c) => {
    const [links, { results }, total] = await Promise.all([getLinks(c), c.env.DB.prepare('SELECT * FROM face_checks').all(),
      c.env.DB.prepare('SELECT COALESCE(SUM(photos), 0) AS photos, COALESCE(SUM(faces), 0) AS faces, COALESCE(SUM(bytes), 0) AS bytes FROM face_packs').first()]);
    const seen = new Map(results.map((r) => [r.link_id, r]));
    return c.json({ total, albums: links.filter((l) => l.folder).map((l) => {
      const s = seen.get(l.id), a = { id: l.id, alias: l.alias, date: l.date || '', folder: l.folder };
      return s && s.folder === l.folder ? { ...a, photos: s.photos, missing: s.missing, checked: s.checked } : a;
    }) });
  });

  // Looks at an album in Dropbox: which photos have no faces prepared yet, or changed since.
  app.get('/api/admin/faces/check', requireAdmin, requireDropbox, wrap(async (c) => {
    const env = c.env, link = await linkById(c, c.req.query('id')), root = link.folder.toLowerCase();
    let page = await dbxRpc(env, 'files/list_folder', { path: link.folder, recursive: true, limit: 2000 });
    const all = [...page.entries];
    while (page.has_more) {
      // Half a list would make photos look gone, so give up instead.
      if (all.length > 100000) throw new Error('This album has too many files to check.');
      page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
      all.push(...page.entries);
    }
    const photos = all.filter((e) => e['.tag'] === 'file' && isImage(e.name) && e.path_lower.startsWith(root + '/') && !isReserved(e.path_lower.slice(root.length)));
    const { results } = await env.DB.prepare(`SELECT dir, name, rev FROM face_photos WHERE ${UNDER}`).bind(root).all();
    const have = new Map(results.map((r) => [`${r.dir}/${r.name}`, r])), missing = [];
    for (const e of photos) {
      const h = have.get(e.path_lower);
      if (h && h.rev === e.rev) have.delete(e.path_lower);
      else missing.push({ path: e.path_display.slice(link.folder.length), lower: e.path_lower.slice(root.length), rev: e.rev, size: e.size });
    }
    const gone = [...have.values()].map(({ dir, name }) => ({ dir, name }));
    for (let i = 0; i < gone.length; i += 500) await env.DB.prepare("DELETE FROM face_photos WHERE (dir, name) IN (SELECT json_extract(value, '$.dir'), json_extract(value, '$.name') FROM json_each(?1))").bind(JSON.stringify(gone.slice(i, i + 500))).run();
    await tidy(env, root);
    const checked = new Date().toISOString();
    await env.DB.prepare('INSERT OR REPLACE INTO face_checks (link_id, folder, photos, missing, checked) VALUES (?1, ?2, ?3, ?4, ?5)').bind(link.id, link.folder, photos.length, missing.length, checked).run();
    return c.json({ photos: photos.length, missing, checked });
  }));

  // One pack, for one folder of the album.
  app.post('/api/admin/faces/save', requireAdmin, wrap(async (c) => {
    if (!c.env.THUMBS) return c.json({ error: 'Picture storage is not set up.' }, 503);
    const link = await linkById(c, c.req.query('id')), dir = normPath(c.req.query('path'));
    if (isReserved(dir)) throw bad('Bad folder.');
    if (Number(c.req.header('content-length')) > PACK_MAX) return c.json({ error: 'Too large.' }, 413);
    const buf = await c.req.arrayBuffer();
    if (buf.byteLength > PACK_MAX) return c.json({ error: 'Too large.' }, 413);
    const photos = readPack(buf);
    if (!photos.length || new Set(photos.map((p) => p.n)).size !== photos.length) throw bad('Bad pack.');
    return c.json({ photos: photos.length, faces: await put(c.env, under(link, dir), photos), bytes: buf.byteLength });
  }));

  // Takes out everything prepared for an album (and for other albums that share its folders).
  app.delete('/api/admin/faces/:id', requireAdmin, wrap(async (c) => {
    const link = await linkById(c, c.req.param('id')), root = link.folder.toLowerCase();
    const { results } = await c.env.DB.prepare(`SELECT id FROM face_packs WHERE ${UNDER}`).bind(root).all();
    await drop(c.env, results.map((r) => r.id));
    await c.env.DB.prepare(`DELETE FROM face_checks WHERE lower(folder) = ?1 OR substr(lower(folder), 1, length(?1) + 1) = ?1 || '/' OR substr(?1, 1, length(folder) + 1) = lower(folder) || '/'`).bind(root).run();
    return c.json({ removed: results.length });
  }));

  // ---------------------------------------------------------------- the search (faces.js)
  // The packs of a folder and the folders in it, and which photos (as "/folder/name" in lower case, with their rev) they cover.
  app.get('/api/premium/faces', ...requireSearch, wrap(async (c) => {
    const link = await linkById(c, c.req.query('id')), at = under(link, normPath(c.req.query('path'))), root = link.folder.length;
    const [packs, photos] = await c.env.DB.batch([c.env.DB.prepare(`SELECT id, dir, faces FROM face_packs WHERE ${UNDER}`).bind(at), c.env.DB.prepare(`SELECT dir, name, rev, pack FROM face_photos WHERE ${UNDER}`).bind(at)]);
    const by = new Map(packs.results.map((p) => [p.id, { id: p.id, path: p.dir.slice(root), photos: [] }]));
    for (const f of photos.results) { const p = by.get(f.pack), path = `${f.dir.slice(root)}/${f.name}`; if (p && !isHidden(link, path)) p.photos.push([f.name, f.rev]); }
    return c.json([...by.values()].filter((p) => p.photos.length));
  }));
  app.get('/api/premium/faces/pack', ...requireSearch, wrap(async (c) => {
    const dest = c.req.header('sec-fetch-dest');
    if (dest && dest !== 'empty') return c.json({ error: 'Not available.' }, 403);
    const link = await linkById(c, c.req.query('id')), path = normPath(c.req.query('path')), id = String(c.req.query('pack') || '');
    const row = await c.env.DB.prepare('SELECT dir FROM face_packs WHERE id = ?1').bind(id).first();
    const obj = row?.dir === under(link, path) ? await c.env.THUMBS?.get(objectKey(id)) : null;
    if (!obj) return c.json({ error: 'Not found.' }, 404);
    let bytes = await obj.arrayBuffer();
    if (link.hidden?.length) { const all = readPack(bytes), shown = all.filter((p) => !isHidden(link, `${path}/${p.n}`)); if (shown.length < all.length) bytes = writePack(shown); }
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' } });
  }));
}

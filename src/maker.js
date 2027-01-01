// "Make previews" (public/previews.html, admins only): fills a folder named "preview" inside each Dropbox folder with photos with
// watermarked copies, at most 2000 px on the longest side. The browser draws them; this side lists what is missing and passes
// the pictures between the browser and Dropbox, so the keys stay here and no image transformations are used.
//
//  * Every folder that has photos gets its own: /Game 1/IMG_1.JPG → /Game 1/preview/IMG_1.JPG. An album inside another album's
//    folder (a game in a club folder) so shares its previews with it.
//    Pictures that aren't JPEG get .jpg added: IMG_1.HEIC → IMG_1.HEIC.jpg.
//  * Folders named "preview" or "thumbnails" are never part of an album on the site, at any depth (isReserved).
//  * Everything written or deleted here is inside a "preview" folder of an album. Originals are never touched.
//  * The Dropbox app needs the files.content.write permission for this.

export const PREVIEW_DIR = 'preview';
const RESERVED = new Set([PREVIEW_DIR, 'thumbnails']);
/** A folder the site never shows. */
export const isReservedName = (name) => RESERVED.has(String(name).toLowerCase());
/** Is this path (inside an album) one of those folders, or in one? */
export const isReserved = (p) => String(p || '').split('/').some(isReservedName);
/** Where a photo's ready-made preview is, inside the album. */
export function previewPath(p) {
  const cut = p.lastIndexOf('/');
  return `${p.slice(0, cut)}/${PREVIEW_DIR}${p.slice(cut)}${/\.jpe?g$/i.test(p) ? '' : '.jpg'}`;
}

const UPLOAD_MAX = 12 * 1024 * 1024;

/**
 * Compares an album's photos with its previews. `entries`: everything in the album's folder, as Dropbox lists it.
 * Gives one item per folder that has photos or a preview folder (path '' is the album itself), with
 * missing: photos with no preview, or changed since theirs was made; extra: files in its preview folder that belong to no photo;
 * photos and bytes: its originals; previews and previewBytes: the files in its preview folder.
 */
export function comparePreviews(entries, base, isImage) {
  const root = base.toLowerCase(), folders = new Map(), names = new Map();
  const photos = [], have = new Map();
  const at = (lower) => {
    if (!folders.has(lower)) folders.set(lower, { lower, made: false, photos: 0, bytes: 0, previews: 0, previewBytes: 0, missing: [], extra: [] });
    return folders.get(lower);
  };
  for (const e of entries) {
    if (!e.path_lower.startsWith(root + '/')) continue;
    const lower = e.path_lower.slice(root.length), segs = lower.split('/'); // '/game 1/img_1.jpg' → '', 'game 1', 'img_1.jpg'
    const cut = segs.findIndex(isReservedName), file = e['.tag'] === 'file';
    if (e['.tag'] === 'folder') names.set(lower, e.name);
    if (cut > 0 && segs[cut] === PREVIEW_DIR && (e['.tag'] === 'folder' || segs.length > cut + 1)) {
      const owner = segs.slice(0, cut).join('/');
      at(owner).made = true;
      if (file) { at(owner).previews++; at(owner).previewBytes += e.size || 0; }
      if (file) have.set(lower, { path: e.path_display.slice(base.length), owner, at: e.server_modified || '' });
    } else if (file && cut < 0 && isImage(e.name)) photos.push({ path: e.path_display.slice(base.length), lower, at: e.server_modified || '', size: e.size || 0 });
  }
  const wanted = new Set();
  for (const p of photos) {
    const key = previewPath(p.lower), made = have.get(key), f = at(p.lower.slice(0, p.lower.lastIndexOf('/')));
    wanted.add(key);
    f.photos++; f.bytes += p.size;
    if (!made || made.at < p.at) f.missing.push(p.path);
  }
  for (const [k, v] of have) if (!wanted.has(k)) at(v.owner).extra.push(v.path);
  // Each folder's own name has the right capitals (path_display may not).
  const nameOf = (lower) => lower.split('/').slice(1).reduce((o, seg) => { const l = `${o.l}/${seg}`; return { l, out: `${o.out}/${names.get(l) || seg}` }; }, { l: '', out: '' }).out;
  return [...folders.values()].map(({ lower, ...f }) => ({ path: nameOf(lower), ...f }))
    .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

export default function setupMaker(app, { requireAdmin, requireDropbox, getLinks, linkById, inFolder, normPath, dbxRpc, dbxContent, isImage, onChange }) {
  const body = (c) => c.req.json().catch(() => ({}));
  const wrap = (fn) => async (c) => {
    try { return await fn(c); } catch (e) {
      const msg = String(e.message || '');
      if (/missing_scope/.test(msg)) return c.json({ error: 'The Dropbox app is not allowed to save files yet.', needsWrite: true }, 409);
      if (e.upstream === 429 || e.upstream >= 500) return c.json({ error: 'Dropbox is busy.', wait: Math.min(60, Math.max(1, e.retryAfter || 3)) }, 503);
      if (e.status === 404) return c.json({ error: 'Not found in Dropbox.' }, 404);
      if (e.status === 400) return c.json({ error: 'Bad request.' }, 400);
      console.error('previews', msg);
      return c.json({ error: /insufficient_space/.test(msg) ? 'Your Dropbox is full.' : /disabled/.test(msg) ? msg : 'Dropbox request failed.' }, 502);
    }
  };
  const guard = [requireAdmin, requireDropbox];
  // A photo of the album (not one of the previews themselves).
  const photoPath = (v) => {
    const p = normPath(v);
    if (!p || isReserved(p) || !isImage(p)) throw Object.assign(new Error('Not a photo.'), { status: 400 });
    return p;
  };

  async function scan(env, link) {
    let page = await dbxRpc(env, 'files/list_folder', { path: link.folder, recursive: true, limit: 2000 });
    const all = [...page.entries];
    while (page.has_more) {
      // Half a list would make good previews look like extras, so give up instead.
      if (all.length > 100000) throw new Error('This album has too many files to check.');
      page = await dbxRpc(env, 'files/list_folder/continue', { cursor: page.cursor });
      all.push(...page.entries);
    }
    // The album's own folder is in the list too, with Dropbox's spelling; only its length matters here.
    return comparePreviews(all, link.folder, isImage);
  }

  // done: the album was finished at its last check (`checked`), so the page needn't look at it again.
  app.get('/api/admin/maker/albums', requireAdmin, async (c) => {
    const [links, { results }] = await Promise.all([getLinks(c), c.env.DB.prepare('SELECT * FROM preview_done').all()]);
    const done = new Map(results.map((r) => [r.link_id, r]));
    return c.json(links.filter((l) => l.folder).map((l) => {
      const d = done.get(l.id), a = { id: l.id, alias: l.alias, date: l.date || '', folder: l.folder };
      return d && d.folder === l.folder ? { ...a, done: JSON.parse(d.folders), checked: d.checked } : a;
    }));
  });

  // May the Dropbox app save files? Opens and closes an upload that is never saved anywhere.
  app.get('/api/admin/maker/access', ...guard, wrap(async (c) => {
    await dbxContent(c.env, 'files/upload_session/start', { close: true }, { 'Content-Type': 'application/octet-stream' }, new Uint8Array(0));
    return c.json({ ok: true });
  }));

  // Looks at an album, and remembers it when nothing is left to do there (an empty one is looked at every time).
  app.get('/api/admin/maker/check', ...guard, wrap(async (c) => {
    const link = await linkById(c, c.req.query('id')), folders = await scan(c.env, link), checked = new Date().toISOString();
    const done = folders.length > 0 && folders.every((f) => !f.missing.length && !f.extra.length), db = c.env.DB;
    await (done ? db.prepare('INSERT OR REPLACE INTO preview_done (link_id, folder, folders, checked) VALUES (?1, ?2, ?3, ?4)').bind(link.id, link.folder, JSON.stringify(folders), checked)
      : db.prepare('DELETE FROM preview_done WHERE link_id = ?1').bind(link.id)).run();
    return c.json({ folders, checked });
  }));

  // A large copy to draw the watermark on: Dropbox's own, at least 2048 px on the longest side when the photo is that big.
  // Dropbox makes none for files over 20 MB; the browser can open a JPEG, PNG or WebP itself, so those are sent whole.
  // full=1: the original ("Prepare photo search" can look in those).
  app.get('/api/admin/maker/source', ...guard, wrap(async (c) => {
    const path = inFolder(await linkById(c, c.req.query('id')), photoPath(c.req.query('path')));
    let r;
    try {
      r = c.req.query('full') && /\.(jpe?g|png|webp)$/i.test(path) ? await dbxContent(c.env, 'files/download', { path }) : await dbxContent(c.env, 'files/get_thumbnail_v2', { resource: { '.tag': 'path', path }, format: 'jpeg', size: 'w2048h1536', mode: 'fitone_bestfit' });
    } catch (e) {
      if (e.upstream !== 409 || /not_found/.test(e.message)) throw e;
      if (!/\.(jpe?g|png|webp)$/i.test(path)) return c.json({ error: 'Dropbox can\'t open this picture.' }, 422);
      r = await dbxContent(c.env, 'files/download', { path });
    }
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store' };
    if (r.headers.get('content-length')) headers['Content-Length'] = r.headers.get('content-length');
    return new Response(r.body, { headers });
  }));

  // Pictures are first uploaded without a place (upload sessions), then saved many at once: Dropbox refuses separate
  // saves that come at the same time.
  app.post('/api/admin/maker/upload', ...guard, wrap(async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length < 100 || bytes.length > UPLOAD_MAX || bytes[0] !== 0xff || bytes[1] !== 0xd8) return c.json({ error: 'That is not a JPEG picture.' }, 400);
    const r = await (await dbxContent(c.env, 'files/upload_session/start', { close: true }, { 'Content-Type': 'application/octet-stream' }, bytes)).json();
    return c.json({ session: r.session_id, size: bytes.length });
  }));

  app.post('/api/admin/maker/save', ...guard, wrap(async (c) => {
    const b = await body(c), link = await linkById(c, b.id);
    const items = (Array.isArray(b.items) ? b.items : []).slice(0, 100).map((i) => ({ path: photoPath(i.path), session: String(i.session || ''), size: Number(i.size) || 0 }));
    if (!items.length) return c.json({ error: 'Nothing to save.' }, 400);
    const r = await dbxRpc(c.env, 'files/upload_session/finish_batch_v2', { entries: items.map((i) => ({
      cursor: { session_id: i.session, offset: i.size },
      commit: { path: inFolder(link, previewPath(i.path)), mode: 'overwrite', autorename: false, mute: true },
    })) });
    onChange();
    let failed = items.flatMap((i, n) => (r.entries?.[n]?.['.tag'] === 'success' ? [] : [{ ...i, why: JSON.stringify(r.entries?.[n]?.failure || {}) }]));
    // The same save may arrive again when its answer got lost on the way. Dropbox doesn't know the uploads any more then: look
    // whether the previews are there, saved a moment ago.
    const again = failed.filter((f) => /lookup_failed/.test(f.why)), there = new Set();
    for (let n = 0; n < again.length; n += 10) await Promise.all(again.slice(n, n + 10).map(async (f) => {
      const m = await dbxRpc(c.env, 'files/get_metadata', { path: inFolder(link, previewPath(f.path)) }).catch(() => null);
      if (m?.size === f.size && Date.now() - Date.parse(m.server_modified) < 15 * 60e3) there.add(f);
    }));
    failed = failed.filter((f) => !there.has(f));
    if (failed.some((f) => /insufficient_space/.test(f.why))) return c.json({ error: 'Your Dropbox is full.' }, 507);
    if (failed.length) console.warn('previews not saved', failed[0].why);
    return c.json({ saved: items.length - failed.length, failed: failed.map((f) => f.path) });
  }));

  // Deletes files from the album's preview folders that belong to no photo: only those the page showed (b.paths) that
  // are still extras right now. Dropbox keeps deleted files for a while (30 days or more).
  app.post('/api/admin/maker/clean', ...guard, wrap(async (c) => {
    const b = await body(c), link = await linkById(c, b.id);
    const asked = new Set((Array.isArray(b.paths) ? b.paths : []).map((p) => String(p).toLowerCase()));
    const gone = (await scan(c.env, link)).flatMap((f) => f.extra).filter((p) => asked.has(p.toLowerCase())).slice(0, 1000);
    if (!gone.length) return c.json({ deleted: 0 });
    let r = await dbxRpc(c.env, 'files/delete_batch', { entries: gone.map((p) => ({ path: inFolder(link, p) })) });
    const job = r.async_job_id;
    for (let i = 0; job && r['.tag'] !== 'complete' && r['.tag'] !== 'failed' && i < 40; i++) {
      await new Promise((ok) => setTimeout(ok, 700));
      r = await dbxRpc(c.env, 'files/delete_batch/check', { async_job_id: job });
    }
    onChange();
    return c.json({ deleted: (r.entries || []).filter((e) => e['.tag'] === 'success').length, asked: gone.length });
  }));
}

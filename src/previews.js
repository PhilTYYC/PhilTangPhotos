// Previews kept for good in R2 (binding THUMBS), so each one is made from Dropbox only once.
// Viewer-size previews carry the burned-in watermark; small grid thumbnails are stored plain (the page draws the
// watermark over them).
//
//  * Two limits, whichever is reached first:
//      - total size: THUMB_BYTES_CAP (default 9 GB, under R2's free 10 GB);
//      - count: THUMB_CAP (default 200,000).
//    A viewer-size preview is about 600 KB, a grid thumbnail about 50 KB, so the size limit is normally the one that counts.
//  * Every time a preview is served (edge cache, R2 or freshly made) its view count goes up.
//  * Over a limit: previews no longer used (see UNUSED) go first, then the least viewed; among equals, the one
//    unused longest. Previews made in the last day are left alone, so a new one isn't removed before it has had a chance.
//  * The hourly job also clears unused previews, a small batch at a time to go easy on D1's daily write allowance.
//  * The D1 tables `thumbs` and `thumb_stats` track this (migrations 0002 and 0010).

const DEFAULT_CAP = 200000;
const DEFAULT_BYTES_CAP = 9e9;
const GRACE_MS = 24 * 3600e3;     // new previews are safe for a day
// Previews nothing asks for any more, worked out from when they were made (no flag to write on 38,000 rows):
//  * everything from before the tiled watermark (2026-12-15 08:27 UTC);
//  * grid thumbnails with the old burned-in mark (under 300 KB; viewer-size ones are 350 KB and up), made before grid
//    thumbnails were stored plain (2026-12-17 17:42 UTC).
const UNUSED = '(created < 1797323220000 OR (size < 300000 AND created < 1797529320000))';
const objectKey = (key) => `previews/${key}.jpg`;
const capOf = (env) => {
  const n = Number(env.THUMB_CAP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CAP;
};
const bytesCapOf = (env) => {
  const n = Number(env.THUMB_BYTES_CAP);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BYTES_CAP;
};

export const storeEnabled = (env) => Boolean(env.THUMBS);

/** The stored preview's bytes, or null. */
export async function getStored(env, key) {
  if (!storeEnabled(env)) return null;
  const obj = await env.THUMBS.get(objectKey(key));
  return obj ? obj.arrayBuffer() : null;
}

/** Count one more view of a stored preview. Call through waitUntil. */
export function noteView(env, key) {
  if (!storeEnabled(env)) return Promise.resolve();
  return env.DB.prepare('UPDATE thumbs SET hits = hits + 1, last_used = ?2 WHERE key = ?1').bind(key, Date.now()).run()
    .catch((e) => console.warn('preview view count failed', e.message));
}

/** Keep a newly made preview, then make room if that put us over a limit. Call through waitUntil. */
export async function store(env, key, bytes) {
  if (!storeEnabled(env)) return;
  try {
    await env.THUMBS.put(objectKey(key), bytes, { httpMetadata: { contentType: 'image/jpeg' } });
    const now = Date.now();
    const db = env.DB;
    const ins = await db.prepare('INSERT OR IGNORE INTO thumbs (key, size, created, last_used, hits) VALUES (?1, ?2, ?3, ?3, 1)')
      .bind(key, bytes.byteLength, now).run();
    if (!ins.meta.changes) return; // another request stored it first
    const row = await db.prepare('UPDATE thumb_stats SET n = n + 1, bytes = bytes + ?1 WHERE id = 1 RETURNING n, bytes').bind(bytes.byteLength).first();
    const cap = capOf(env), bytesCap = bytesCapOf(env);
    const n = row?.n || 0, used = row?.bytes || 0;
    // Make a little extra room at once, so removal runs now and then, not on every new preview.
    if (n > cap || used > bytesCap) {
      await evict(env, { count: n > cap ? n - cap + Math.min(100, Math.ceil(cap / 100)) : 0, bytes: used > bytesCap ? used - bytesCap + bytesCap / 200 : 0 }, key);
    }
  } catch (e) {
    console.warn('storing preview failed', e.message);
  }
}

/** Delete these previews (R2 objects and rows) and update the totals. */
async function removeRows(env, rows) {
  if (!rows.length) return { count: 0, bytes: 0 };
  const db = env.DB;
  const keys = rows.map((r) => r.key);
  for (let i = 0; i < keys.length; i += 1000) await env.THUMBS.delete(keys.slice(i, i + 1000).map(objectKey)); // R2: up to 1000 per call
  let count = 0;
  for (let i = 0; i < keys.length; i += 90) { // D1 allows up to 100 bound values per statement
    const chunk = keys.slice(i, i + 90);
    const r = await db.prepare(`DELETE FROM thumbs WHERE key IN (${chunk.map((_, j) => `?${j + 1}`).join(',')})`).bind(...chunk).run();
    count += r.meta.changes || 0;
  }
  const bytes = rows.reduce((s, r) => s + (r.size || 0), 0);
  if (count) await db.prepare('UPDATE thumb_stats SET n = MAX(0, n - ?1), bytes = MAX(0, bytes - ?2) WHERE id = 1').bind(count, bytes).run();
  return { count, bytes };
}

/** Free at least `count` previews and `bytes` of space: unused first, then least viewed, then unused longest.
 *  `keepKey` (the one just stored) stays. */
export async function evict(env, { count = 0, bytes = 0 }, keepKey = '') {
  const db = env.DB;
  const graceStart = Date.now() - GRACE_MS;
  let freedN = 0, freedB = 0;
  for (let round = 0; round < 10 && (freedN < count || freedB < bytes); round++) {
    const want = Math.max(1, Math.min(1000, Math.max(count - freedN, Math.ceil((bytes - freedB) / 50000))));
    let { results } = await db.prepare(`SELECT key, size FROM thumbs WHERE (${UNUSED} OR created < ?1) AND key != ?3
        ORDER BY ${UNUSED} DESC, hits, last_used LIMIT ?2`).bind(graceStart, want, keepKey).all();
    if (!results.length) {
      // Everything is new (e.g. a big first browse): the same order without the grace period.
      ({ results } = await db.prepare(`SELECT key, size FROM thumbs WHERE key != ?2 ORDER BY ${UNUSED} DESC, hits, last_used LIMIT ?1`).bind(want, keepKey).all());
    }
    if (!results.length) break;
    // Only take as many as needed to reach the space target (the list is in removal order).
    let take = results;
    if (freedN >= count && bytes) {
      let acc = 0;
      const i = results.findIndex((r) => (acc += r.size) >= bytes - freedB);
      if (i >= 0) take = results.slice(0, i + 1);
    }
    const r = await removeRows(env, take);
    freedN += r.count; freedB += r.bytes;
    if (!r.count) break;
  }
  if (freedN) console.log(`Previews: removed ${freedN} (${Math.round(freedB / 1e6)} MB) to stay under ${capOf(env)} previews / ${(bytesCapOf(env) / 1e9).toFixed(1)} GB`);
  return freedN;
}

/** Hourly: clear up to `max` previews that are no longer used (about 4,800 a day: each removal is a couple of D1 writes). */
export async function purgeOrphans(env, max = 200) {
  if (!storeEnabled(env)) return 0;
  const { results } = await env.DB.prepare(`SELECT key, size FROM thumbs WHERE ${UNUSED} LIMIT ?1`).bind(max).all();
  const { count } = await removeRows(env, results);
  if (count) console.log(`Previews: cleared ${count} no longer used`);
  return count;
}

/** For the admin page: how many are stored, how much space they take, and the limits. */
export async function stats(env) {
  if (!storeEnabled(env)) return { enabled: false };
  const r = await env.DB.prepare('SELECT n, bytes FROM thumb_stats WHERE id = 1').first();
  return { enabled: true, count: r?.n || 0, bytes: r?.bytes || 0, cap: capOf(env), bytesCap: bytesCapOf(env) };
}

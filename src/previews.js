// Watermarked previews kept for good in R2 (binding THUMBS), so each one is made from Dropbox only once.
//
//  * At most THUMB_CAP previews are kept (default 100,000; a Worker variable can change it).
//  * Every time a preview is served (edge cache, R2 or freshly made) its view count goes up.
//  * Over the cap, the least-viewed previews are removed first; among equals, the one unused longest goes first.
//    Previews made in the last day are left alone, so a new one isn't removed before it has had a chance to be seen.
//  * The D1 tables `thumbs` and `thumb_stats` track this (migrations/0002_stored_previews.sql).

const DEFAULT_CAP = 100000;
const EVICT_EXTRA = 100;          // when over the cap, make this much room at once, so removal runs now and then, not every time
const GRACE_MS = 24 * 3600e3;     // new previews are safe for a day
const objectKey = (key) => `previews/${key}.jpg`;
const capOf = (env) => {
  const n = Number(env.THUMB_CAP);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CAP;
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

/** Keep a newly made preview, then make room if that put us over the cap. Call through waitUntil. */
export async function store(env, key, bytes) {
  if (!storeEnabled(env)) return;
  try {
    await env.THUMBS.put(objectKey(key), bytes, { httpMetadata: { contentType: 'image/jpeg' } });
    const now = Date.now();
    const db = env.DB;
    const ins = await db.prepare('INSERT OR IGNORE INTO thumbs (key, size, created, last_used, hits) VALUES (?1, ?2, ?3, ?3, 1)')
      .bind(key, bytes.byteLength, now).run();
    if (!ins.meta.changes) return; // another request stored it first
    const row = await db.prepare('UPDATE thumb_stats SET n = n + 1 WHERE id = 1 RETURNING n').first();
    const cap = capOf(env);
    if ((row?.n || 0) > cap) await evict(env, row.n - cap + Math.min(EVICT_EXTRA, Math.ceil(cap / 10)), key);
  } catch (e) {
    console.warn('storing preview failed', e.message);
  }
}

/** Remove `count` previews: least viewed first, then the one unused longest. `keepKey` (the one just stored) stays. */
export async function evict(env, count, keepKey = '') {
  const db = env.DB;
  const limit = Math.max(1, Math.min(count, 1000));
  const graceStart = Date.now() - GRACE_MS;
  let { results } = await db.prepare('SELECT key FROM thumbs WHERE created < ?1 AND key != ?3 ORDER BY hits, last_used LIMIT ?2').bind(graceStart, limit, keepKey).all();
  if (!results.length) {
    // Everything is new (e.g. a big first browse): fall back to the same order without the grace period.
    ({ results } = await db.prepare('SELECT key FROM thumbs WHERE key != ?2 ORDER BY hits, last_used LIMIT ?1').bind(limit, keepKey).all());
  }
  if (!results.length) return 0;
  const keys = results.map((r) => r.key);
  await env.THUMBS.delete(keys.map(objectKey));
  let removed = 0;
  for (let i = 0; i < keys.length; i += 90) { // D1 allows up to 100 bound values per statement
    const chunk = keys.slice(i, i + 90);
    const r = await db.prepare(`DELETE FROM thumbs WHERE key IN (${chunk.map((_, j) => `?${j + 1}`).join(',')})`).bind(...chunk).run();
    removed += r.meta.changes || 0;
  }
  if (removed) await db.prepare('UPDATE thumb_stats SET n = MAX(0, n - ?1) WHERE id = 1').bind(removed).run();
  console.log(`Previews: removed ${removed} least-viewed to stay under ${capOf(env)}`);
  return removed;
}

/** For the admin page: how many are stored and how much space they take. */
export async function stats(env) {
  if (!storeEnabled(env)) return { enabled: false };
  const r = await env.DB.prepare('SELECT (SELECT n FROM thumb_stats WHERE id = 1) AS n, (SELECT COALESCE(SUM(size), 0) FROM thumbs) AS bytes').first();
  return { enabled: true, count: r?.n || 0, bytes: r?.bytes || 0, cap: capOf(env) };
}

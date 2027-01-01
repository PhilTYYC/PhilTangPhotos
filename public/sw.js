// Service worker: a safety net for broken connections. Some antivirus HTTPS scanners (ESET seen) refuse every second
// request of an HTTP/2 connection: it fails with ERR_HTTP2_PROTOCOL_ERROR before the server saw it, and downloads that
// share the connection are cut off. A new connection works, so the request is sent again. Sent together, requests keep
// breaking each other's connection until the tries run out; so after a failure they go in small groups for a while, one
// group after the other, which gets through by the second try. Devices without the problem never notice any of this.
// Only this site's own GET/HEAD requests: page addresses, files, previews and data. Other POSTs are retried by the page,
// but Prepare photo search and Make previews send all the time next to their downloads, so their POSTs wait in line too. SAFE_TWICE: only addresses
// where the same request arriving twice does no harm.
// Nothing is cached except the large face and uniform search files, so they are downloaded once per device.
'use strict';

const LIBRARY = 'ptp-search-1'; // change the number whenever a file in LIBRARY_PATHS changes
const LIBRARY_PATHS = /^\/vendor\/(face-api|mediapipe)\//;
const SAFE_TWICE = /^\/api\/admin\/(faces\/(save|claim|beat|release|listed)|maker\/(upload|save|clean))$/;
const TRIES = 6, CAREFUL_FOR = 10 * 60 * 1000, SLOT = 15000, GROUP = 6;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('ptp-search-') && k !== LIBRARY) await caches.delete(k);
  await self.clients.claim();
})()));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let carefulUntil = 0;
const careful = () => Date.now() < carefulUntil;

// After a failure requests go in groups: those sent at the same moment share a new connection safely, but nothing may be
// added to it later. The refused ones of a group are sent again together, before the next group. A slow one (a big
// listing) holds the others up for 15 seconds at most.
const queue = [];
let sending = false;
const inLine = (request) => new Promise((ok, no) => { queue.push({ request, ok, no }); send(); });
async function send() {
  if (sending) return;
  sending = true;
  await wait(5); // the rest of the group usually comes right behind
  while (queue.length) await Promise.race([group(queue.splice(0, GROUP)), wait(SLOT)]);
  sending = false;
}
async function group(jobs) {
  for (let i = 0; jobs.length; i++) {
    const again = [];
    await Promise.all(jobs.map(async (j) => {
      if (j.request.signal?.aborted) return j.no(new DOMException('Aborted', 'AbortError'));
      try { j.ok(await whole(j.request)); } catch (err) { if (i >= 3) j.no(err); else again.push(j); }
    }));
    jobs = again;
  }
}

// Reads all of the answer, so that one cut off halfway is noticed here and can be asked for again.
async function whole(request) {
  const r = await fetch(request.clone());
  if (r.type !== 'basic' || r.redirected || !r.body) return r;
  return new Response(await r.arrayBuffer(), { status: r.status, statusText: r.statusText, headers: r.headers });
}

async function fetchWithRetry(request, { stream = false, full = false } = {}) {
  for (let i = 0; ; i++) {
    if (request.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      // Videos, downloads and pages are passed on as they arrive, and never wait in line.
      if (stream) return await fetch(request.clone());
      if (careful()) return await inLine(request);
      return await (full ? whole(request) : fetch(request.clone()));
    } catch (err) {
      if (i >= TRIES - 1 || request.signal?.aborted) throw err;
      carefulUntil = Date.now() + CAREFUL_FOR;
      await wait(i ? 250 * i * (0.75 + Math.random() / 2) : 20);
    }
  }
}

async function fromLibrary(request) {
  let store = null;
  try {
    store = await caches.open(LIBRARY);
    const have = await store.match(request.url);
    if (have) return have;
  } catch { /* storage is off or full: just download */ }
  const r = await fetchWithRetry(request, { full: true });
  if (store && r.status === 200) await store.put(request.url, r.clone()).catch(() => {});
  return r;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && !req.keepalive && SAFE_TWICE.test(url.pathname))) return;
  if (url.origin !== self.location.origin) return;
  if (req.method === 'GET' && LIBRARY_PATHS.test(url.pathname) && !req.headers.has('range')) return e.respondWith(fromLibrary(req));
  const stream = req.mode === 'navigate' || req.headers.has('range') || ['video', 'audio'].includes(req.destination) || url.pathname === '/api/dropbox/file';
  e.respondWith(fetchWithRetry(req, { stream }));
});

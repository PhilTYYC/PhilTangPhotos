// Service worker: no caching, only a safety net. Some antivirus HTTPS scanners (ESET seen) now and then drop the
// connection, and every request on it fails with ERR_HTTP2_PROTOCOL_ERROR before the server saw it, even opening
// another page of the site ("This site can't be reached"). A fresh connection works, so such a request is sent again,
// up to 3 times. Only this site's own GET/HEAD requests: page addresses, files, previews and data (POSTs are retried
// by the page itself).
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(request) {
  for (let i = 0; ; i++) {
    try {
      return await fetch(request.clone());
    } catch (err) {
      // A network error: try again unless the page gave up on the request or we've tried enough.
      if (i >= 3 || request.signal?.aborted) throw err;
      await wait(300 * (i + 1) * (0.75 + Math.random() / 2));
    }
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' && req.method !== 'HEAD') return;
  if (new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(fetchWithRetry(req));
});

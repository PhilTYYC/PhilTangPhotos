// "Prepare faces" (/prepare, admins only): finds the faces in the albums' photos ahead of time, in this browser, and saves a
// small picture of each clear one through /api/admin/faces/* (src/faceprep.js, which also says what a pack looks like).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const size = (n) => { let u = 0; while (n >= 1000 && u < 3) { n /= 1024; u++; } return `${n.toLocaleString(undefined, { maximumFractionDigits: n < 100 && u > 1 ? 1 : 0 })} ${['bytes', 'KB', 'MB', 'GB'][u]}`; };
  const PARTS = '?v=daf1deebb5'; // filled in at each deploy (scripts/stamp-assets.mjs)
  const PACK = 40, PACK_BYTES = 6 * 1024 * 1024, CHECKS = 4, WORKERS = 2; // two keep the graphics chip busy

  let albums = [], total = { photos: 0, faces: 0, bytes: 0 }, running = false, stopping = false;

  // ------------------------------------------------------------ talking to the site
  class Stop extends Error {}
  let calmUntil = 0; // Dropbox asked to slow down: everything waits then
  async function call(url, opts = {}, raw = null) {
    for (let i = 0; ; i++) {
      while (Date.now() < calmUntil) await wait(calmUntil - Date.now() + Math.random() * 500);
      let res = null;
      try {
        res = await fetch(url, opts);
        if (res.ok) return raw ? await raw(res) : await res.json();
      } catch {
        if (i >= 8) throw new Error('Could not reach the server.');
        await wait(400 * (i + 1) * (0.5 + Math.random()));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw Object.assign(new Stop('You were signed out. Sign in on the admin page, then start again.'), { status: 401 });
      if ((res.status === 503 || res.status >= 520) && i < 6) {
        const ms = (data.wait || 2) * 1000 * (1 + i / 2);
        if (data.wait) calmUntil = Math.max(calmUntil, Date.now() + ms); else await wait(ms);
        continue;
      }
      throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status });
    }
  }
  const q = (o) => '?' + new URLSearchParams(o);

  // ------------------------------------------------------------ the list
  const known = (a) => a.photos !== undefined;
  function stateHtml(a) {
    if (a.todo) return 'Checking…';
    if (a.error) return `<b class="bad">Could not check</b>${esc(a.error)}`;
    if (!known(a)) return '';
    if (!a.photos) return '<b>No photos</b>';
    const n = a.photos - a.missing;
    return !a.missing ? `<b class="done">✓ Prepared</b>${plural(a.photos, 'photo')}` : n ? `<b class="part">Incomplete</b>${a.missing.toLocaleString()} of ${plural(a.photos, 'photo')} to do` : `<b>Not prepared</b>${plural(a.photos, 'photo')}`;
  }
  function draw(a) {
    a.el.className = `mk-row${a.now ? ' now' : ''}`;
    a.el.innerHTML = `<label><input type="checkbox"${a.on ? ' checked' : ''}${running ? ' disabled' : ''}><span><b>${esc(a.alias)}</b><small>${esc(a.date)} · ${esc(a.folder)}</small></span><span class="mk-state">${stateHtml(a)}</span></label>`
      + (known(a) && a.missing < a.photos && !running ? `<button type="button" class="link-btn" data-remove title="Remove the prepared faces of ${esc(a.alias)}">Remove</button>` : '<span></span>');
  }
  function counts() {
    const n = albums.filter((a) => a.on).length, left = albums.filter((a) => a.todo).length;
    $('pfCount').textContent = `${n} of ${plural(albums.length, 'album')} selected${left ? ` · ${left} still to check` : ''}`;
    $('pfStart').disabled = running || !n;
    for (const id of ['pfAll', 'pfNew', 'pfNone', 'pfRecheck', 'pfFull']) $(id).disabled = running;
    $('pfPhotos').textContent = total.photos.toLocaleString(); $('pfFaces').textContent = total.faces.toLocaleString(); $('pfBytes').textContent = size(total.bytes);
  }
  const drawAll = () => { albums.forEach(draw); counts(); };
  // 'new' albums that are still to be checked are ticked once that shows photos to do.
  const pick = (fn) => { for (const a of albums) { a.on = fn(a); a.want = false; } drawAll(); };
  $('pfAll').addEventListener('click', () => pick(() => true));
  $('pfNone').addEventListener('click', () => pick(() => false));
  $('pfNew').addEventListener('click', () => { pick((a) => !a.todo && a.missing > 0); for (const a of albums) a.want = Boolean(a.todo); });
  $('pfList').addEventListener('change', (e) => { const a = albums.find((x) => x.el === e.target.closest('.mk-row')); if (a) { a.on = e.target.checked; a.want = false; counts(); } });
  $('pfList').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-remove]') && albums.find((x) => x.el === e.target.closest('.mk-row'));
    if (!a || running || !confirm(`Remove the prepared faces of ${a.alias}? Searches there are slow again until you prepare it once more. Albums that share its folders lose them too.`)) return;
    try { await call(`/api/admin/faces/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); await load(); } catch (err) { $('pfMsg').textContent = err.message; }
  });

  async function check(a) {
    try {
      const r = await call('/api/admin/faces/check' + q({ id: a.id }));
      a.photos = r.photos; a.missing = r.missing.length; a.error = '';
      if (a.want) a.on = a.missing > 0;
      return r.missing;
    } catch (e) {
      if (e instanceof Stop) throw e;
      a.error = e.status === 404 ? 'The folder is not in your Dropbox.' : e.message;
      return null;
    } finally { a.todo = a.want = false; draw(a); counts(); }
  }
  let checking = false;
  async function checkRest() {
    if (checking) return;
    checking = true;
    try {
      await Promise.all(Array.from({ length: CHECKS }, async () => {
        for (let a; !running && (a = albums.find((x) => x.todo && !x.busy));) { a.busy = true; try { await check(a); } finally { a.busy = false; } }
      }));
    } catch (e) { $('pfMsg').textContent = e.message; }
    checking = false;
    if (!running && albums.some((a) => a.todo && !$('pfMsg').textContent)) checkRest();
  }
  $('pfRecheck').addEventListener('click', () => { $('pfMsg').textContent = ''; for (const a of albums) { a.todo = true; a.error = ''; } drawAll(); checkRest(); });

  // ------------------------------------------------------------ keeping the computer awake
  let lock = null;
  async function stayAwake() {
    if (!running || document.hidden || lock) return;
    const say = (t) => { $('pfAwake').textContent = t; };
    try {
      const l = lock = await navigator.wakeLock.request('screen');
      l.addEventListener('release', () => { if (lock === l) lock = null; if (running) say('This computer may go to sleep while this page is hidden.'); });
      if (!running) return letSleep();
      say('Keeping this computer awake. Leave this page open and visible: not minimized or behind another tab.');
    } catch { lock = null; say("The browser can't keep the computer awake. Turn off sleep in your computer's settings while this runs."); }
  }
  const letSleep = () => { const l = lock; lock = null; l?.release().catch(() => {}); $('pfAwake').textContent = ''; };
  document.addEventListener('visibilitychange', stayAwake);
  window.addEventListener('beforeunload', (e) => { if (running) e.preventDefault(); });

  // ------------------------------------------------------------ finding the faces: the same background workers as the search
  let workers = [], lastId = 0;
  function newWorker() {
    const jobs = new Map(), on = new Worker('/find-worker.js' + PARTS), w = { jobs };
    const fail = (why) => { on.terminate(); workers = workers.filter((x) => x !== w); for (const j of jobs.values()) { clearTimeout(j.timer); j.no(new Error(why)); } jobs.clear(); };
    on.onmessage = ({ data }) => { const j = jobs.get(data.id); if (!j) return; jobs.delete(data.id); clearTimeout(j.timer); if (data.error) j.no(new Error(data.error)); else j.ok(data); };
    on.onerror = (e) => { e.preventDefault?.(); fail('This photo could not be looked at.'); };
    w.ask = (what) => new Promise((ok, no) => { const id = ++lastId; jobs.set(id, { ok, no, timer: setTimeout(() => fail('This photo took too long.'), 180000) }); on.postMessage({ ...what, id, mode: 'face', roomy: true }); });
    w.end = () => fail('Stopped.');
    workers.push(w);
    return w;
  }
  async function startWorkers() {
    let got = null;
    try { ({ got } = await newWorker().ask({})); } catch { /* below */ }
    if (got !== 'webgl') { endWorkers(); throw new Stop("This browser can't use the graphics chip here. Use an up-to-date Chrome or Edge on a computer, with hardware acceleration on."); }
    while (workers.length < WORKERS) newWorker();
  }
  const endWorkers = () => { for (const w of [...workers]) w.end(); };
  const find = (blob) => { while (workers.length < WORKERS) newWorker(); return workers.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a)).ask({ blob, close: true, keep: true }); };

  async function facesOf(a, p, full) {
    const get = (big) => call('/api/admin/maker/source' + q({ id: a.id, path: p.path, ...(big ? { full: 1 } : {}) }), {}, (r) => r.blob());
    let r;
    try {
      r = await find(await get(full));
      if (r.unreadable && full) r = await find(await get(false));
    } catch (e) { if (e.status === 422) r = { unreadable: true }; else throw e; }
    // A picture nothing can open: noted as one without faces, so it isn't tried again and again.
    if (r.unreadable) { problem(`${a.alias}${p.path}: this picture could not be opened, so it was skipped.`); return []; }
    return r.got.filter((x) => x.jpg).map((x) => new Uint8Array(x.jpg));
  }
  function pack(items) {
    const head = new TextEncoder().encode(JSON.stringify({ photos: items.map((x) => ({ n: x.name, v: x.rev, f: x.pics.map((y) => y.length) })) })), len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, head.length);
    return new Blob([len, head, ...items.flatMap((x) => x.pics)]);
  }

  // ------------------------------------------------------------ the run
  const problem = (text) => { $('pfLog').hidden = false; if ($('pfLog').children.length < 300) { const li = document.createElement('li'); li.textContent = text; $('pfLog').append(li); } };
  const bar = (id, pct) => { $(id).firstElementChild.style.width = pct + '%'; $(id).setAttribute('aria-valuenow', pct); };
  const span = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'less than a minute' : 'about ' + (m < 60 ? plural(m, 'minute') : `${plural(Math.floor(m / 60), 'hour')} ${m % 60} min`); };
  let all = 0, looked = 0, done = 0, failed = 0, faces = 0, t0 = 0;
  function progress(text) {
    if (text) $('pfHead').textContent = text;
    const pct = all ? Math.floor(looked / all * 100) : 0, ms = Date.now() - t0;
    bar('pfBar', pct);
    $('pfTime').textContent = all ? `${looked.toLocaleString()} of ${plural(all, 'photo')} · ${pct}%${running && looked >= 10 && looked < all ? ` · ${Math.round(looked / ms * 60000).toLocaleString()} a minute · ${span(ms / looked * (all - looked))} left` : ''}` : '';
  }
  async function make(jobs, full) {
    // Photos of one folder go in packs together; several are on their way at once, the workers take each as it arrives.
    const groups = new Map(); // folder -> { a, dir, ready, bytes, left }
    for (const j of jobs) {
      const cut = j.p.path.lastIndexOf('/'), dir = j.p.path.slice(0, cut), key = (j.a.folder + dir).toLowerCase();
      if (!groups.has(key)) groups.set(key, { a: j.a, dir, ready: [], bytes: 0, left: 0 });
      j.g = groups.get(key); j.g.left++;
    }
    let next = 0, fatal = null;
    const save = async (g) => {
      const items = g.ready; g.ready = []; g.bytes = 0;
      if (!items.length) return;
      try {
        const r = await call('/api/admin/faces/save' + q({ id: g.a.id, path: g.dir }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pack(items) });
        done += items.length; faces += r.faces; total.photos += r.photos; total.faces += r.faces; total.bytes += r.bytes;
        for (const x of items) x.a.missing--;
        draw(g.a); counts();
      } catch (e) { failed += items.length; problem(`${g.a.alias}${g.dir}: ${plural(items.length, 'photo')} not saved. ${e.message}`); if (e instanceof Stop) throw e; }
    };
    const lane = async () => {
      while (next < jobs.length && !stopping && !fatal) {
        const { a, p, g } = jobs[next++];
        if (!a.now) { a.now = true; draw(a); const box = $('pfList'); box.scrollTop += a.el.getBoundingClientRect().top - box.getBoundingClientRect().top; }
        try {
          const pics = await facesOf(a, p, full);
          g.ready.push({ a, name: p.lower.slice(p.lower.lastIndexOf('/') + 1), rev: p.rev, pics }); g.bytes += pics.reduce((s, x) => s + x.length, 0);
        } catch (e) { if (e instanceof Stop) { fatal = e; break; } if (stopping) break; failed++; problem(`${a.alias}${p.path}: ${e.message}`); }
        looked++; a.seen++; g.left--;
        try { if (g.ready.length >= PACK || g.bytes > PACK_BYTES || !g.left) await save(g); } catch (e) { fatal = e; }
        if (a.seen >= a.jobs) { a.now = false; draw(a); }
        $('pfAlbum').hidden = false;
        $('pfAlbumName').textContent = a.alias; $('pfAlbumTime').textContent = `${a.seen.toLocaleString()} of ${plural(a.jobs, 'photo')}`; bar('pfAlbumBar', Math.floor(a.seen / a.jobs * 100));
        progress();
      }
    };
    await Promise.all(Array.from({ length: full ? 6 : 12 }, lane));
    for (const g of groups.values()) await save(g).catch((e) => { fatal = fatal || e; }); // what is found is kept, also after Stop
    if (fatal) throw fatal;
  }
  $('pfStart').addEventListener('click', async () => {
    if (running) return;
    running = true; stopping = false; all = looked = done = failed = faces = 0;
    $('pfRun').hidden = false; $('pfAlbum').hidden = true; $('pfLog').hidden = true; $('pfLog').textContent = ''; $('pfMsg').textContent = '';
    $('pfStart').hidden = true; $('pfStop').hidden = false; $('pfStop').disabled = false;
    drawAll(); window.scrollTo({ top: 0 }); stayAwake();
    let end = '';
    try {
      progress('Checking the selected albums…');
      const list = albums.filter((a) => a.on), found = new Map(); let i = 0;
      await Promise.all(Array.from({ length: CHECKS }, async () => { while (i < list.length && !stopping) { const a = list[i++], m = await check(a); if (m) found.set(a, m); else problem(`${a.alias}: ${a.error}`); } }));
      // A folder inside two albums (a game in a club folder) is done once.
      const seen = new Set(), jobs = [];
      for (const a of list) { a.jobs = a.seen = 0; for (const p of found.get(a) || []) { const key = a.folder.toLowerCase() + p.lower; if (seen.has(key)) continue; seen.add(key); jobs.push({ a, p }); a.jobs++; } }
      all = jobs.length;
      if (all && !stopping) { progress('Starting…'); await startWorkers(); t0 = Date.now(); progress('Finding faces'); await make(jobs, $('pfFull').checked); }
      end = `${stopping ? 'Stopped' : 'Finished'}: ${plural(done, 'photo')} prepared, ${plural(faces, 'face')} found${failed ? `, ${failed} failed` : ''}.`;
      if (!all && !stopping) end = 'Nothing to do: the selected albums are already prepared.';
    } catch (e) { end = `Stopped: ${plural(done, 'photo')} prepared.`; $('pfMsg').textContent = e.message; } finally {
      running = false; endWorkers(); letSleep();
      for (const a of albums) a.now = false;
      $('pfStart').hidden = false; $('pfStop').hidden = true; $('pfAlbum').hidden = true;
      // The server looks once more: that also counts albums that share a folder, and remembers the outcome.
      if (done) for (const a of albums) if (a.on || known(a)) { const near = albums.some((b) => b.on && ((a.folder + '/').toLowerCase().startsWith((b.folder + '/').toLowerCase()) || (b.folder + '/').toLowerCase().startsWith((a.folder + '/').toLowerCase()))); if (near) a.todo = true; }
      drawAll(); progress(end); checkRest();
    }
  });
  $('pfStop').addEventListener('click', () => { stopping = true; $('pfStop').disabled = true; $('pfHead').textContent = 'Stopping after the photos in progress…'; });

  // ------------------------------------------------------------ start
  async function load() {
    const r = await call('/api/admin/faces/albums');
    const on = new Set(albums.filter((a) => a.on).map((a) => a.id));
    total = r.total; albums = r.albums;
    $('pfList').textContent = '';
    for (const a of albums) { a.on = on.has(a.id); a.todo = !known(a); a.el = document.createElement('div'); $('pfList').append(a.el); }
    if (!albums.length) $('pfList').innerHTML = '<p class="hint" style="padding:12px;margin:0">No albums yet.</p>';
    drawAll(); checkRest();
  }
  load().then(() => { $('pfMain').hidden = false; }, (e) => {
    if (e.status === 401) { $('pfLogin').hidden = false; return; }
    $('pfMain').hidden = false; $('pfMsg').textContent = e.message;
  });
})();

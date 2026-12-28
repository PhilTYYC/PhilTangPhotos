// "Make previews" (/previews, admins only): draws watermarked previews in this browser and saves them in each album's
// folders in Dropbox (a "preview" folder in each), through /api/admin/maker/* (src/maker.js).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const MAX_SIDE = 2000, QUALITY = 0.86, SAVE_EVERY = 15, SAVE_MAX = 100, CHECKS = 4;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  let albums = [], running = false, stopping = false, canWrite = false;
  // Folders with photos, by their full Dropbox path in lower case. One inside two albums (a game in a club folder that is
  // also an album itself) is one folder here: ticked, made and shown as done in both places.
  const folders = new Map();
  const picked = new Set(); // keys of `folders`
  const FRESH = 10 * 60 * 1000; // Start looks again at albums checked longer ago than this

  // ------------------------------------------------------------ talking to the site
  class Stop extends Error {}
  // Tries again after a dropped connection, or when Dropbox asks to slow down; everything waits then, not just this request.
  let calmUntil = 0, slowdowns = 0;
  async function call(url, opts = {}, { raw = false, tries = 7 } = {}) {
    for (let i = 0; ; i++) {
      while (Date.now() < calmUntil) await wait(calmUntil - Date.now() + Math.random() * 500);
      let res = null;
      try {
        res = await fetch(url, opts);
        if (res.ok) return raw ? await raw(res) : await res.json();
      } catch (e) {
        if (e instanceof Stop) throw e;
        if (i >= tries + 2) throw new Error('Could not reach the server.');
        await wait(400 * (i + 1) * (0.5 + Math.random())); // not all together again
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw Object.assign(new Stop('You were signed out. Sign in on the admin page, then start again.'), { status: 401 });
      if (data.needsWrite) { showWrite(true); throw new Stop('The site may not save files in your Dropbox yet. See the steps at the top.'); }
      if (res.status === 507) throw new Stop(data.error);
      if ((res.status === 503 || res.status >= 520) && i < tries - 1) {
        const ms = (data.wait || 2) * 1000 * (1 + i / 2);
        if (data.wait) { if (Date.now() >= calmUntil) slowdowns++; calmUntil = Math.max(calmUntil, Date.now() + ms); } else await wait(ms);
        continue;
      }
      throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status });
    }
  }
  const post = (url, b) => call(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const q = (o) => '?' + new URLSearchParams(o);

  // ------------------------------------------------------------ the list
  const size = (n) => { let u = 0; while (n >= 1000 && u < 4) { n /= 1024; u++; } return `${n.toLocaleString(undefined, { maximumFractionDigits: n < 100 && u > 1 ? 1 : 0 })} ${['bytes', 'KB', 'MB', 'GB', 'TB'][u]}`; };
  // One folder, or an album's folders together.
  function stateHtml(list) {
    const sum = (f) => list.reduce((n, x) => n + f(x), 0);
    const photos = sum((x) => x.photos), missing = sum((x) => x.missing.length), extra = sum((x) => x.extra.length);
    if (!photos && !extra) return '<b>No photos</b>';
    if (!list.some((x) => x.made)) return `<b>Not processed</b>${plural(photos, 'photo')}`;
    const bits = [];
    if (missing) bits.push(`${missing.toLocaleString()} of ${plural(photos, 'photo')} missing`);
    if (extra) bits.push(plural(extra, 'extra file'));
    return bits.length ? `<b class="part">Incomplete</b>${bits.join(', ')}` : `<b class="done">✓ Processed</b>${plural(photos, 'photo')} · ${size(sum((x) => x.bytes))}<br>Previews ${size(sum((x) => x.previewBytes))}`;
  }
  const albumState = (a) => (a.todo ? 'Checking…' : a.error ? `<b class="bad">${a.gone ? 'Folder not found' : 'Could not check'}</b>${a.gone ? 'Not in your Dropbox' : esc(a.error)}`
    : a.keys ? stateHtml(foldersOf(a)) : 'Checking…');
  const foldersOf = (a) => (a.keys || []).map((k) => folders.get(k));
  const isPicked = (a) => (a.keys ? a.keys.length > 0 && a.keys.every((k) => picked.has(k)) : a.want === true);
  function albumHtml(a) {
    const off = running || a.gone || (a.keys && !a.keys.length) ? ' disabled' : '';
    const subs = a.keys && (a.keys.length > 1 || a.paths[a.keys[0]]) ? foldersOf(a) : [];
    return `<div class="mk-line">${subs.length ? `<button type="button" class="mk-fold" aria-expanded="${!a.closed}" title="${a.closed ? 'Show' : 'Hide'} subfolders" aria-label="Subfolders of ${esc(a.alias)}">▸</button>` : '<span class="mk-fold"></span>'}
      <label class="mk-row${a.now ? ' now' : ''}"><input type="checkbox" data-album${isPicked(a) ? ' checked' : ''}${off}>
      <span><b>${esc(a.alias)}</b><small>${esc(a.date)} · ${esc(a.folder)}${subs.length ? ` · ${plural(subs.length, 'folder')}` : ''}</small></span><span class="mk-state">${albumState(a)}</span></label></div>`
      + (a.closed ? '' : subs.map((f) => `<div class="mk-line mk-sub"><span class="mk-fold"></span><label class="mk-row"><input type="checkbox" data-key="${esc(f.key)}"${picked.has(f.key) ? ' checked' : ''}${running ? ' disabled' : ''}>
        <span>${a.paths[f.key] ? esc(a.paths[f.key].slice(1).replaceAll('/', ' › ')) : '<i>Photos directly in this folder</i>'}</span><span class="mk-state">${stateHtml([f])}</span></label></div>`).join(''));
  }
  function drawAlbum(a) {
    if (!a.el) return;
    const at = document.activeElement?.closest?.('[data-id]') === a.el ? document.activeElement : null;
    const find = !at ? '' : at.dataset.key ? `[data-key="${CSS.escape(at.dataset.key)}"]` : 'album' in at.dataset ? '[data-album]' : 'button.mk-fold';
    a.el.innerHTML = albumHtml(a);
    const box = a.el.querySelector('[data-album]');
    box.indeterminate = !box.checked && (a.keys ? a.keys.some((k) => picked.has(k)) : a.want === 'new');
    if (find) a.el.querySelector(find)?.focus({ preventScroll: true });
  }
  // Every album showing one of these folders.
  const drawWith = (keys) => { const set = new Set(keys); albums.forEach((a) => { if (a.keys?.some((k) => set.has(k))) drawAlbum(a); }); };
  const drawAll = () => { albums.forEach(drawAlbum); counts(); };
  function drawList() {
    $('mkList').textContent = '';
    for (const a of albums) { a.el = document.createElement('div'); a.el.dataset.id = a.id; $('mkList').append(a.el); }
    if (!albums.length) $('mkList').innerHTML = '<p class="hint" style="padding:12px;margin:0">No albums yet.</p>';
    drawAll();
  }
  function counts() {
    const checked = albums.filter((a) => !a.todo).length, waiting = albums.filter((a) => a.want && a.todo).length;
    $('mkCount').textContent = `${picked.size} of ${plural(folders.size, 'folder')} selected${checked < albums.length ? ` · checking album ${checked + 1} of ${albums.length}` : ''}`;
    $('mkStart').disabled = running || !(picked.size || waiting) || !canWrite;
    $('mkAll').disabled = $('mkNew').disabled = $('mkNone').disabled = $('mkRecheck').disabled = running;
    // Each folder counts once, also when two albums share it.
    const all = [...folders.values()], sum = (k) => all.reduce((n, f) => n + f[k], 0);
    $('mkPhotos').textContent = `${sum('photos').toLocaleString()} · ${size(sum('bytes'))}`;
    $('mkPreviews').textContent = `${sum('previews').toLocaleString()} · ${size(sum('previewBytes'))}`;
    $('mkBoth').textContent = `${(sum('photos') + sum('previews')).toLocaleString()} · ${size(sum('bytes') + sum('previewBytes'))}`;
    const bad = albums.filter((a) => a.error).length;
    $('mkSoFar').textContent = [checked < albums.length ? 'So far: some albums are still being checked.' : '', bad ? `Without ${plural(bad, 'album')} that could not be checked.` : ''].filter(Boolean).join(' ');
  }
  const pick = (k, on) => { if (on) picked.add(k); else picked.delete(k); };
  $('mkList').addEventListener('change', (e) => {
    const a = albums.find((x) => x.el === e.target.closest('[data-id]')), on = e.target.checked;
    if (!a || running) return;
    if (!on) a.want = false;
    if (e.target.dataset.key) { pick(e.target.dataset.key, on); drawWith([e.target.dataset.key]); }
    else { a.want = on && !!a.todo; (a.keys || []).forEach((k) => pick(k, on)); drawAlbum(a); drawWith(a.keys || []); }
    counts();
  });
  $('mkList').addEventListener('click', (e) => {
    const a = e.target.closest('button.mk-fold') && albums.find((x) => x.el === e.target.closest('[data-id]'));
    if (a) { a.closed = !a.closed; drawAlbum(a); }
  });
  // `on`: true, false, or 'new' for only the folders with photos that have no preview yet. Albums still being checked
  // remember it in `want` and get their ticks once their folders are known.
  const wanted = (f, on) => (on === 'new' ? f.missing.length > 0 : on);
  const pickAll = (on) => { picked.clear(); for (const [k, f] of folders) if (wanted(f, on)) picked.add(k); albums.forEach((a) => { a.want = !!a.todo && on; }); drawAll(); };
  $('mkAll').addEventListener('click', () => pickAll(true));
  $('mkNew').addEventListener('click', () => pickAll('new'));
  $('mkNone').addEventListener('click', () => pickAll(false));

  function fill(a, list) {
    a.paths = {}; // each folder's path inside this album (a shared one has another path in the other album)
    a.keys = list.map((f) => {
      const key = (a.folder + f.path).toLowerCase();
      a.paths[key] = f.path;
      folders.set(key, { ...f, key, id: a.id });
      if (wanted(f, a.want)) picked.add(key); // the album was ticked before its folders were known
      return key;
    });
  }
  // a.todo: still to be looked at; a.at: when it was (0 for an album remembered as finished from an earlier visit).
  async function check(a) {
    const before = a.keys || [];
    try {
      const r = await call('/api/admin/maker/check' + q({ id: a.id }));
      fill(a, r.folders);
      a.error = ''; a.gone = false; a.at = Date.now();
    } catch (e) {
      if (e instanceof Stop) throw e;
      a.keys = null; a.error = e.message; a.gone = e.status === 404;
    }
    a.want = a.todo = false;
    // Folders no longer there.
    const used = new Set(albums.flatMap((x) => x.keys || []));
    for (const k of before) if (!used.has(k)) { folders.delete(k); picked.delete(k); }
    drawAlbum(a); drawWith(a.keys || []); counts();
  }
  // Several at a time; stops handing out more after an error or when `until` says so.
  async function pool(items, n, fn, until = () => false) {
    let i = 0, failed = null;
    await Promise.all(Array.from({ length: n }, async (_, lane) => {
      while (i < items.length && !failed && !until()) {
        const item = items[i++];
        try { await fn(item, lane); } catch (e) { failed = failed || e; }
      }
    }));
    if (failed) throw failed;
  }

  // ------------------------------------------------------------ keeping the computer awake
  // The browser lets go of this by itself when the page is hidden, so it is asked for again on coming back.
  let lock = null;
  async function stayAwake() {
    if (!running || document.hidden || lock) return;
    const say = (t) => { $('mkAwake').textContent = t; };
    if (!navigator.wakeLock) return say("This browser can't keep the computer awake. Turn off sleep in your computer's settings while this runs.");
    try {
      const l = lock = await navigator.wakeLock.request('screen');
      l.addEventListener('release', () => { if (lock === l) lock = null; if (running) say('This computer may go to sleep while this page is hidden.'); });
      if (!running) return letSleep();
      say('Keeping this computer awake. Leave this page open and visible: not minimized or behind another tab.');
    } catch {
      lock = null;
      say("The browser didn't allow this page to keep the computer awake (battery saver can cause this). Turn off sleep in your computer's settings while this runs.");
    }
  }
  const letSleep = () => { const l = lock; lock = null; l?.release().catch(() => {}); $('mkAwake').textContent = ''; };
  document.addEventListener('visibilitychange', stayAwake);
  window.addEventListener('beforeunload', (e) => { if (running) e.preventDefault(); });

  // ------------------------------------------------------------ making one preview
  const marks = new Map(); // angle -> watermark picture
  function markFor(angle) {
    if (!marks.has(angle)) {
      const p = call(`/wm/tile/${angle}.png`, {}, { raw: async (r) => createImageBitmap(await r.blob()) });
      marks.set(angle, p);
      p.catch(() => marks.delete(angle));
    }
    return marks.get(angle);
  }
  // The same look as src/watermark.js: the drawing made for this photo's shape, over all of it.
  async function draw(blob) {
    const pic = await createImageBitmap(blob);
    try {
      const k = Math.min(1, MAX_SIDE / Math.max(pic.width, pic.height));
      const W = Math.max(1, Math.round(pic.width * k)), H = Math.max(1, Math.round(pic.height * k));
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const g = canvas.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); // under see-through pictures
      g.imageSmoothingQuality = 'high';
      g.drawImage(pic, 0, 0, W, H);
      const mark = await markFor(Math.min(89, Math.max(1, Math.round(Math.atan2(H, W) * 180 / Math.PI))));
      const m = Math.max(W / mark.width, H / mark.height);
      g.drawImage(mark, (W - mark.width * m) / 2, (H - mark.height * m) / 2, mark.width * m, mark.height * m);
      return canvas;
    } finally { pic.close(); }
  }
  const toJpeg = (canvas) => new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error('The picture could not be saved as a JPEG.'))), 'image/jpeg', QUALITY));

  async function makeOne(a, path, lane) {
    lane.name(path); lane.step(2, 'Getting the photo');
    const blob = await call('/api/admin/maker/source' + q({ id: a.id, path }), {}, { raw: async (r) => {
      const size = Number(r.headers.get('content-length')) || 0, parts = [], reader = r.body.getReader();
      for (let got = 0; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value); got += value.length;
        if (size) lane.step(2 + 48 * Math.min(1, got / size), 'Getting the photo');
      }
      return new Blob(parts);
    } });
    lane.step(55, 'Drawing the watermark');
    let canvas;
    try { canvas = await draw(blob); } catch (e) { if (e instanceof Stop) throw e; throw new Error('The browser could not open this picture.'); }
    lane.show(canvas);
    const jpeg = await toJpeg(canvas);
    canvas.width = canvas.height = 0; // gives its memory back at once
    lane.step(70, 'Saving to Dropbox');
    const up = await call('/api/admin/maker/upload', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg });
    lane.step(100, 'Done');
    return { path, session: up.session, size: up.size };
  }

  // ------------------------------------------------------------ progress
  // One tile for each photo in progress; as many as chosen in "At the same time", also during a run.
  const lanes = [];
  function addLane() {
    const el = document.createElement('div');
    el.className = 'mk-lane';
    el.innerHTML = '<div class="mk-pic"></div><p></p><div class="mk-prog"><i></i></div><small></small>';
    $('mkLanes').append(el);
    const [pic, name, bar, step] = [el.querySelector('.mk-pic'), el.querySelector('p'), el.querySelector('i'), el.querySelector('small')];
    lanes.push({
      el,
      name: (t) => { name.textContent = t.split('/').pop(); name.title = t; },
      step: (pct, t) => { bar.style.width = pct + '%'; step.textContent = t; },
      show: (c) => { // a small copy
        const k = Math.min(1, 400 / Math.max(c.width, c.height)), s = document.createElement('canvas');
        s.width = Math.max(1, c.width * k); s.height = Math.max(1, c.height * k);
        s.getContext('2d').drawImage(c, 0, 0, s.width, s.height);
        pic.replaceChildren(s);
      },
      idle: () => { bar.style.width = '0'; step.textContent = ''; name.textContent = ''; },
    });
  }
  const atOnce = () => Number($('mkLanesN').value);
  function drawLanes() {
    while (lanes.length < atOnce()) addLane();
    lanes.forEach((l, i) => { l.el.hidden = i >= atOnce() && !l.busy; });
  }
  try { const n = localStorage.getItem('ptp_mk_lanes'); if ([...$('mkLanesN').options].some((o) => o.value === n)) $('mkLanesN').value = n; } catch { /* storage off */ }
  let addWorkers = () => {}; // during a run
  $('mkLanesN').addEventListener('change', () => {
    try { localStorage.setItem('ptp_mk_lanes', $('mkLanesN').value); } catch { /* storage off */ }
    drawLanes(); addWorkers();
  });
  drawLanes();
  const span = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'less than a minute' : 'about ' + (m < 60 ? plural(m, 'minute') : `${plural(Math.floor(m / 60), 'hour')} ${m % 60} min`); };
  let total = 0, done = 0, failed = 0, made = 0, t0 = 0, runs = []; // made: drawn and uploaded, waiting to be saved with the next batch
  function progress(text) {
    const n = done + failed + made, pct = total ? Math.floor(n / total * 100) : 0;
    $('mkBar').firstElementChild.style.width = pct + '%';
    $('mkBar').setAttribute('aria-valuenow', pct);
    if (text) $('mkHead').textContent = text;
    const ms = Date.now() - t0, going = running && n >= 10 && n < total;
    $('mkTime').textContent = total ? `${n.toLocaleString()} of ${plural(total, 'photo')} · ${pct}%${going ? ` · ${Math.round(n / ms * 60000).toLocaleString()} a minute · ${span(ms / n * (total - n))} left` : ''}` : '';
    $('mkSlow').textContent = slowdowns ? `Dropbox asked to slow down ${plural(slowdowns, 'time')}. If this keeps going up, fewer photos at the same time may be just as fast.` : '';
    // The album being worked on: the first in the list that isn't finished.
    const at = runs.findIndex((r) => r.done < r.total), r = runs[at];
    $('mkAlbum').hidden = !r || !running;
    if (r && running) {
      const p = Math.floor((r.done + r.made) / r.total * 100);
      $('mkAlbumName').textContent = `Album ${at + 1} of ${runs.length}: ${r.a.alias}`;
      $('mkAlbumTime').textContent = `${(r.done + r.made).toLocaleString()} of ${plural(r.total, 'photo')} · ${p}%`;
      $('mkAlbumBar').firstElementChild.style.width = p + '%';
      $('mkAlbumBar').setAttribute('aria-valuenow', p);
    }
  }
  function problem(text) {
    $('mkLog').hidden = false;
    if ($('mkLog').children.length < 300) { const li = document.createElement('li'); li.textContent = text; $('mkLog').append(li); }
  }

  // ------------------------------------------------------------ the run
  const albumOf = (f) => albums.find((a) => a.id === f.id);
  const titleOf = (f) => `${albumOf(f).alias}${f.path.replaceAll('/', ' › ')}`;
  function askExtras(list) {
    const n = list.reduce((s, f) => s + f.extra.length, 0), dlg = $('mkAsk');
    $('mkAskTitle').textContent = `Delete ${plural(n, 'extra file')} in ${plural(list.length, 'folder')}?`;
    $('mkAskList').innerHTML = list.map((f) => `<li><b>${esc(titleOf(f))}</b>: ${f.extra.slice(0, 20).map((p) => esc(p.slice(f.path.length + 1))).join(', ')}${f.extra.length > 20 ? ` and ${f.extra.length - 20} more` : ''}</li>`).join('');
    return new Promise((ok) => {
      const finish = (v) => { dlg.onclick = dlg.oncancel = null; dlg.close(); ok(v); };
      dlg.onclick = (e) => { const b = e.target.closest('button'); if (b) finish(b.value); };
      dlg.oncancel = (e) => { e.preventDefault(); finish(''); };
      dlg.showModal();
    });
  }

  // Scrolls the list only, so the progress stays in view.
  const showRow = (el) => { const box = $('mkList'); box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top; };
  // Makes everything in `runs`: one item per album, { a, list: its folders, total, old: extras to delete }. Photos of
  // different folders and albums are worked on together, so small folders don't hold things up. Dropbox takes only one
  // change at a time, so saving and deleting wait for each other in one line; the longer the line, the more go in each save.
  async function make() {
    const jobs = runs.flatMap((r) => r.list.flatMap((f) => f.missing.map((path) => ({ r, f, path }))));
    let next = 0, fatal = null, deleted = 0, line = Promise.resolve(), checks = [];
    const halt = (e) => { fatal = fatal || e; };
    const inLine = (fn) => { line = line.then(fn).catch((e) => { if (e instanceof Stop) halt(e); else problem(e.message); }); return line; };
    // Looks at the album again once it is finished, which also remembers it.
    const finish = (r) => {
      if (r.over || r.cleaning || r.done < r.total) return;
      r.over = true;
      checks.push(check(r.a).catch(halt).finally(() => { r.a.now = false; drawAlbum(r.a); }));
    };
    const save = (r) => inLine(async () => {
      const items = r.ready.splice(0, SAVE_MAX);
      if (!items.length) return;
      let left = items.map((x) => x.path), why = '';
      const send = async () => { left = (await post('/api/admin/maker/save', { id: r.a.id, items: items.filter((x) => left.includes(x.path)).map(({ f, ...x }) => x) })).failed || []; };
      try {
        await send();
        for (let i = 0; left.length && i < 4; i++) { await wait(1000 * (i + 1)); await send(); } // e.g. Dropbox was busy with another change
      } catch (e) { why = e.message; if (e instanceof Stop) halt(e); }
      const lost = new Set(left), touched = new Set();
      for (const x of items) {
        r.made--; r.done++; made--;
        if (lost.has(x.path)) { failed++; problem(`${r.a.alias}${x.path}: ${why || 'Dropbox did not save the preview.'}`); continue; }
        done++; touched.add(x.f);
        x.f.missing = x.f.missing.filter((p) => p !== x.path); x.f.made = true; x.f.previews++; x.f.previewBytes += x.size;
      }
      for (const f of touched) if (folders.has(f.key)) folders.set(f.key, f); // (looking at an album that shares it made a new one)
      drawWith([...touched].map((f) => f.key));
      finish(r); progress(); counts();
      if (r.ready.length && (r.ready.length >= SAVE_EVERY || r.done + r.made >= r.total)) save(r);
    });
    for (const r of runs) {
      Object.assign(r, { ready: [], cleaning: r.old.length > 0 });
      if (r.old.length) inLine(async () => {
        r.cleaning = false;
        if (stopping || fatal) return;
        try { for (let i = 0; i < r.old.length; i += 1000) deleted += (await post('/api/admin/maker/clean', { id: r.a.id, paths: r.old.slice(i, i + 1000) })).deleted; }
        catch (e) { if (e instanceof Stop) throw e; problem(`${r.a.alias}: the extra files were not deleted. ${e.message}`); }
        finish(r);
      });
    }
    const worker = async (lane, n) => {
      lane.busy = true;
      while (next < jobs.length && !stopping && !fatal && n < atOnce()) {
        const { r, f, path } = jobs[next++];
        if (!r.a.now) { r.a.now = true; drawAlbum(r.a); showRow(r.a.el); }
        try {
          r.ready.push({ ...await makeOne(r.a, path, lane), f }); r.made++; made++;
        } catch (e) {
          if (e instanceof Stop) { halt(e); break; }
          failed++; r.done++; problem(`${r.a.alias}${path}: ${e.message}`);
        }
        progress();
        const all = r.done + r.made >= r.total;
        if (r.ready.length && (all || r.ready.length % SAVE_EVERY === 0)) save(r); else if (all) finish(r);
        if (made > 4 * SAVE_MAX) await line; // saving can't keep up
      }
      lane.busy = false; lane.idle();
    };
    await new Promise((ok) => {
      let active = 0;
      addWorkers = () => {
        for (let n = 0; n < atOnce(); n++) {
          if (lanes[n].busy) continue;
          active++;
          worker(lanes[n], n).catch(halt).finally(() => { lanes[n].busy = false; drawLanes(); if (!--active) ok(); });
        }
      };
      addWorkers();
    });
    addWorkers = () => {};
    // What is already made is kept, also after Stop.
    for (const r of runs) while (r.ready.length) await save(r);
    await line;
    for (const r of runs) if (!r.over && r.a.now) { r.over = true; checks.push(check(r.a).catch(halt).finally(() => { r.a.now = false; drawAlbum(r.a); })); }
    await Promise.all(checks);
    return { deleted, fatal };
  }

  $('mkStart').addEventListener('click', async () => {
    if (running) return;
    running = true; stopping = false; total = done = failed = made = slowdowns = 0; runs = [];
    $('mkRun').hidden = false; $('mkLog').hidden = true; $('mkLog').textContent = ''; $('mkMsg').textContent = '';
    $('mkStart').hidden = true; $('mkStop').hidden = false; $('mkStop').disabled = false;
    drawAll(); lanes.forEach((l) => l.idle());
    window.scrollTo({ top: 0 });
    stayAwake();
    let end = '';
    try {
      progress('Checking the selected folders…');
      const ids = new Set([...picked].map((k) => folders.get(k).id));
      const look = albums.filter((a) => (a.want && a.todo) || (ids.has(a.id) && Date.now() - a.at > FRESH));
      await pool(look, CHECKS, check, () => stopping);
      look.filter((a) => a.error).forEach((a) => problem(`${a.alias}: ${a.gone ? 'the folder is not in your Dropbox.' : a.error}`));
      const list = [...picked].map((k) => folders.get(k));
      const extras = stopping ? [] : list.filter((f) => f.extra.length);
      const answer = extras.length ? await askExtras(extras) : 'keep';
      if (!answer) { end = 'Cancelled. Nothing was changed.'; return; }
      const todo = list.filter((f) => f.missing.length || (answer === 'delete' && f.extra.length));
      total = todo.reduce((s, f) => s + f.missing.length, 0);
      t0 = Date.now();
      runs = albums.map((a) => {
        const list = todo.filter((f) => f.id === a.id).sort((x, y) => (a.keys || []).indexOf(x.key) - (a.keys || []).indexOf(y.key));
        return { a, list, done: 0, made: 0, total: list.reduce((s, f) => s + f.missing.length, 0), old: answer === 'delete' ? list.flatMap((f) => f.extra) : [] };
      }).filter((r) => r.list.length);
      progress('Making previews');
      const { deleted, fatal } = await make();
      if (fatal) $('mkMsg').textContent = fatal.message;
      const bits = [`${plural(done, 'preview')} made`];
      if (deleted) bits.push(`${plural(deleted, 'extra file')} deleted`);
      if (failed) bits.push(`${failed} failed`);
      end = `${stopping || fatal ? 'Stopped' : 'Finished'}: ${bits.join(', ')}.`;
    } catch (e) {
      end = `Stopped: ${plural(done, 'preview')} made.`;
      $('mkMsg').textContent = e.message;
    } finally {
      running = false; made = 0;
      letSleep();
      lanes.forEach((l) => l.idle());
      $('mkStart').hidden = false; $('mkStop').hidden = true;
      drawAll();
      progress(end);
      checkRest();
    }
  });
  $('mkStop').addEventListener('click', () => { stopping = true; $('mkStop').disabled = true; $('mkHead').textContent = 'Stopping after the photos in progress…'; });


  // ------------------------------------------------------------ start
  const showWrite = (on) => { canWrite = !on; $('mkWrite').hidden = !on; counts(); };
  async function access() {
    $('mkAgain').disabled = true;
    try { await call('/api/admin/maker/access'); showWrite(false); $('mkMsg').textContent = ''; }
    catch (e) { if (!(e instanceof Stop)) $('mkMsg').textContent = e.message; }
    finally { $('mkAgain').disabled = false; }
  }
  $('mkAgain').addEventListener('click', access);
  // Looks at every album not known to be finished; Start interrupts it, and it carries on afterwards.
  let checkers = 0;
  function checkRest() {
    for (let n = CHECKS - checkers; n > 0; n--) {
      checkers++;
      (async () => {
        try {
          for (let a; !running && (a = albums.find((x) => x.todo && !x.busy));) {
            a.busy = true;
            try { await check(a); } finally { a.busy = false; }
          }
        } catch (e) { $('mkMsg').textContent = e.message; }
        checkers--;
      })();
    }
  }
  $('mkRecheck').addEventListener('click', () => {
    if (running) return;
    $('mkMsg').textContent = '';
    albums.forEach((a) => { a.todo = true; a.error = ''; a.gone = false; });
    drawAll(); checkRest();
  });
  (async () => {
    try { albums = await call('/api/admin/maker/albums'); }
    catch (e) {
      if (e.status === 401) { $('mkLogin').hidden = false; return; }
      $('mkMain').hidden = false; $('mkMsg').textContent = e.message; return;
    }
    $('mkMain').hidden = false;
    for (const a of albums) { a.todo = !a.done; a.at = 0; if (a.done) fill(a, a.done); }
    drawList();
    await access();
    checkRest();
  })();
})();

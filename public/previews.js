// "Make previews" (/previews, admins only): draws watermarked previews in this browser and saves them in each album's
// folders in Dropbox (a "preview" folder in each), through /api/admin/maker/* (src/maker.js).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const MAX_SIDE = 2000, QUALITY = 0.86, LANES = 3, SAVE_EVERY = 15;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  let albums = [], running = false, stopping = false, canWrite = false;
  // Folders with photos, by their full Dropbox path in lower case. One inside two albums (a game in a club folder that is
  // also an album itself) is one folder here: ticked, made and shown as done in both places.
  const folders = new Map();
  const picked = new Set(); // keys of `folders`
  const FRESH = 10 * 60 * 1000; // Start looks again at albums checked longer ago than this

  // ------------------------------------------------------------ talking to the site
  class Stop extends Error {}
  // Tries again after a dropped connection, or when Dropbox asks to slow down.
  async function call(url, opts = {}, { raw = false, tries = 7 } = {}) {
    for (let i = 0; ; i++) {
      let res = null;
      try {
        res = await fetch(url, opts);
        if (res.ok) return raw ? await raw(res) : await res.json();
      } catch (e) {
        if (e instanceof Stop) throw e;
        if (i >= tries - 1) throw new Error('Could not reach the server.');
        await wait(400 * (i + 1));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw Object.assign(new Stop('You were signed out. Sign in on the admin page, then start again.'), { status: 401 });
      if (data.needsWrite) { showWrite(true); throw new Stop('The site may not save files in your Dropbox yet. See the steps at the top.'); }
      if (res.status === 507) throw new Stop(data.error);
      if ((res.status === 503 || res.status >= 520) && i < tries - 1) { await wait((data.wait || 2) * 1000 * (1 + i / 2)); continue; }
      throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { status: res.status });
    }
  }
  const post = (url, b) => call(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  const q = (o) => '?' + new URLSearchParams(o);

  // ------------------------------------------------------------ the list
  // One folder, or an album's folders together.
  function stateHtml(list) {
    const sum = (f) => list.reduce((n, x) => n + f(x), 0);
    const photos = sum((x) => x.photos), missing = sum((x) => x.missing.length), extra = sum((x) => x.extra.length);
    if (!photos && !extra) return '<b>No photos</b>';
    if (!list.some((x) => x.made)) return `<b>Not processed</b>${plural(photos, 'photo')}`;
    const bits = [];
    if (missing) bits.push(`${missing.toLocaleString()} of ${plural(photos, 'photo')} missing`);
    if (extra) bits.push(plural(extra, 'extra file'));
    return bits.length ? `<b class="part">Incomplete</b>${bits.join(', ')}` : `<b class="done">✓ Processed</b>${plural(photos, 'photo')}`;
  }
  const albumState = (a) => (a.error ? `<b class="bad">${a.gone ? 'Folder not found' : 'Could not check'}</b>${a.gone ? 'Not in your Dropbox' : esc(a.error)}`
    : a.keys ? stateHtml(foldersOf(a)) : 'Checking…');
  const foldersOf = (a) => (a.keys || []).map((k) => folders.get(k));
  const isPicked = (a) => (a.keys ? a.keys.length > 0 && a.keys.every((k) => picked.has(k)) : a.want === true);
  function albumHtml(a) {
    const off = running || a.gone || (a.keys && !a.keys.length) ? ' disabled' : '';
    const subs = a.keys && (a.keys.length > 1 || a.paths[a.keys[0]]) ? foldersOf(a) : [];
    return `<div class="mk-line">${subs.length ? `<button type="button" class="mk-fold" aria-expanded="${!a.closed}" title="${a.closed ? 'Show' : 'Hide'} subfolders" aria-label="Subfolders of ${esc(a.alias)}">▸</button>` : '<span class="mk-fold"></span>'}
      <label class="mk-row${a.now && !subs.length ? ' now' : ''}"><input type="checkbox" data-album${isPicked(a) ? ' checked' : ''}${off}>
      <span><b>${esc(a.alias)}</b><small>${esc(a.date)} · ${esc(a.folder)}${subs.length ? ` · ${plural(subs.length, 'folder')}` : ''}</small></span><span class="mk-state">${albumState(a)}</span></label></div>`
      + (a.closed ? '' : subs.map((f) => `<div class="mk-line mk-sub"><span class="mk-fold"></span><label class="mk-row${f.now ? ' now' : ''}"><input type="checkbox" data-key="${esc(f.key)}"${picked.has(f.key) ? ' checked' : ''}${running ? ' disabled' : ''}>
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
    const checked = albums.filter((a) => a.keys || a.error).length, waiting = albums.filter((a) => a.want && !a.keys && !a.error).length;
    $('mkCount').textContent = `${picked.size} of ${plural(folders.size, 'folder')} selected${checked < albums.length ? ` · checking album ${checked + 1} of ${albums.length}` : ''}`;
    $('mkStart').disabled = running || !(picked.size || waiting) || !canWrite;
    $('mkAll').disabled = $('mkNew').disabled = $('mkNone').disabled = running;
  }
  const pick = (k, on) => { if (on) picked.add(k); else picked.delete(k); };
  $('mkList').addEventListener('change', (e) => {
    const a = albums.find((x) => x.el === e.target.closest('[data-id]')), on = e.target.checked;
    if (!a || running) return;
    if (e.target.dataset.key) { pick(e.target.dataset.key, on); drawWith([e.target.dataset.key]); }
    else { a.want = on; (a.keys || []).forEach((k) => pick(k, on)); drawAlbum(a); drawWith(a.keys || []); }
    counts();
  });
  $('mkList').addEventListener('click', (e) => {
    const a = e.target.closest('button.mk-fold') && albums.find((x) => x.el === e.target.closest('[data-id]'));
    if (a) { a.closed = !a.closed; drawAlbum(a); }
  });
  // `on`: true, false, or 'new' for only the folders with photos that have no preview yet. Albums still being checked
  // remember it in `want` and get their ticks once their folders are known.
  const wanted = (f, on) => (on === 'new' ? f.missing.length > 0 : on);
  const pickAll = (on) => { picked.clear(); for (const [k, f] of folders) if (wanted(f, on)) picked.add(k); albums.forEach((a) => { a.want = !a.gone && !a.keys && on; }); drawAll(); };
  $('mkAll').addEventListener('click', () => pickAll(true));
  $('mkNew').addEventListener('click', () => pickAll('new'));
  $('mkNone').addEventListener('click', () => pickAll(false));

  async function check(a) {
    const before = a.keys || [];
    try {
      const r = await call('/api/admin/maker/check' + q({ id: a.id }));
      a.paths = {}; // each folder's path inside this album (a shared one has another path in the other album)
      a.keys = r.folders.map((f) => {
        const key = (a.folder + f.path).toLowerCase();
        a.paths[key] = f.path;
        folders.set(key, { ...f, key, id: a.id, now: folders.get(key)?.now });
        if (wanted(f, a.want)) picked.add(key); // the album was ticked before its folders were known
        return key;
      });
      a.want = false; a.error = ''; a.gone = false; a.at = Date.now();
    } catch (e) {
      if (e instanceof Stop) throw e;
      a.keys = null; a.want = false; a.error = e.message; a.gone = e.status === 404;
    }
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
    lane.step(70, 'Saving to Dropbox');
    const up = await call('/api/admin/maker/upload', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg });
    lane.step(100, 'Done');
    return { path, session: up.session, size: up.size };
  }

  // ------------------------------------------------------------ progress
  const lanes = Array.from({ length: LANES }, () => {
    const el = document.createElement('div');
    el.className = 'mk-lane';
    el.innerHTML = '<div class="mk-pic"></div><p></p><div class="mk-prog"><i></i></div><small></small>';
    $('mkLanes').append(el);
    const [pic, name, bar, step] = [el.querySelector('.mk-pic'), el.querySelector('p'), el.querySelector('i'), el.querySelector('small')];
    return {
      name: (t) => { name.textContent = t.replace(/^\//, ''); name.title = t; },
      step: (pct, t) => { bar.style.width = pct + '%'; step.textContent = t; },
      show: (c) => pic.replaceChildren(c),
      idle: () => { bar.style.width = '0'; step.textContent = ''; name.textContent = ''; },
    };
  });
  const span = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'less than a minute' : m < 60 ? plural(m, 'minute') : `${plural(Math.floor(m / 60), 'hour')} ${m % 60} min`; };
  let total = 0, done = 0, failed = 0, made = 0, t0 = 0; // made: drawn and uploaded, waiting to be saved with the next batch
  function progress(text) {
    const n = done + failed + made, pct = total ? Math.floor(n / total * 100) : 0;
    $('mkBar').firstElementChild.style.width = pct + '%';
    $('mkBar').setAttribute('aria-valuenow', pct);
    if (text) $('mkHead').textContent = text;
    $('mkTime').textContent = total ? `${n.toLocaleString()} of ${plural(total, 'photo')} · ${pct}%${running && n >= 10 && n < total ? ` · about ${span((Date.now() - t0) / n * (total - n))} left` : ''}` : '';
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

  // Everything missing in one folder.
  async function folder(a, f) {
    let ready = [], saving = Promise.resolve();
    // One save at a time per album, many pictures in each.
    const save = () => {
      const items = ready.splice(0);
      if (!items.length) return saving;
      saving = saving.then(async () => {
        const r = await post('/api/admin/maker/save', { id: a.id, items });
        let left = r.failed || [];
        for (let i = 0; left.length && i < 4; i++) { // e.g. Dropbox was busy with another change
          await wait(1000 * (i + 1));
          left = (await post('/api/admin/maker/save', { id: a.id, items: items.filter((x) => left.includes(x.path)) })).failed || [];
        }
        made -= items.length; done += items.length - left.length; failed += left.length;
        const lost = new Set([...left, ...f.missing.filter((p) => !items.some((x) => x.path === p))]);
        f.missing = f.missing.filter((p) => lost.has(p));
        if (left.length < items.length) f.made = true;
        drawWith([f.key]);
        left.forEach((p) => problem(`${a.alias}${p}: Dropbox did not save the preview.`));
        progress();
      });
      saving.catch(() => {}); // reported by whoever waits for it
      return saving;
    };
    let err = null;
    try {
      await pool([...f.missing], LANES, async (path, n) => {
        try { ready.push(await makeOne(a, path, lanes[n])); made++; progress(); }
        catch (e) {
          if (e instanceof Stop) throw e;
          failed++; problem(`${a.alias}${path}: ${e.message}`); progress();
        }
        if (ready.length >= SAVE_EVERY) await save();
      }, () => stopping);
    } catch (e) { err = e; }
    try { await save(); } catch (e) { err = err || e; } // what is already made is kept, also after Stop
    if (err) throw err;
  }

  $('mkStart').addEventListener('click', async () => {
    if (running) return;
    running = true; stopping = false; total = done = failed = made = 0;
    $('mkRun').hidden = false; $('mkLog').hidden = true; $('mkLog').textContent = ''; $('mkMsg').textContent = '';
    $('mkStart').hidden = true; $('mkStop').hidden = false; $('mkStop').disabled = false;
    drawAll(); lanes.forEach((l) => l.idle());
    stayAwake();
    let end = '';
    try {
      progress('Checking the selected folders…');
      const ids = new Set([...picked].map((k) => folders.get(k).id));
      const look = albums.filter((a) => (a.want && !a.keys && !a.error) || (ids.has(a.id) && Date.now() - a.at > FRESH));
      await pool(look, LANES + 1, check, () => stopping);
      look.filter((a) => a.error).forEach((a) => problem(`${a.alias}: ${a.gone ? 'the folder is not in your Dropbox.' : a.error}`));
      const list = [...picked].map((k) => folders.get(k));
      const extras = stopping ? [] : list.filter((f) => f.extra.length);
      const answer = extras.length ? await askExtras(extras) : 'keep';
      if (!answer) { end = 'Cancelled. Nothing was changed.'; return; }
      const todo = list.filter((f) => f.missing.length || (answer === 'delete' && f.extra.length));
      total = todo.reduce((s, f) => s + f.missing.length, 0);
      t0 = Date.now();
      let deleted = 0, n = 0;
      // Album by album, in the order of the list; each is looked at again when it's done.
      for (const a of albums) {
        const mine = todo.filter((f) => f.id === a.id).sort((x, y) => a.keys.indexOf(x.key) - a.keys.indexOf(y.key));
        if (!mine.length) continue;
        if (stopping) break;
        a.now = true; drawAlbum(a);
        try {
          const old = answer === 'delete' ? mine.flatMap((f) => f.extra) : [];
          try {
            for (let i = 0; i < old.length; i += 1000) deleted += (await post('/api/admin/maker/clean', { id: a.id, paths: old.slice(i, i + 1000) })).deleted;
          } catch (e) { if (e instanceof Stop) throw e; problem(`${a.alias}: the extra files were not deleted. ${e.message}`); }
          for (const f of mine) {
            n++;
            if (stopping || !f.missing.length) continue;
            progress(`Folder ${n} of ${todo.length}: ${titleOf(f)}`);
            folders.set(f.key, f); f.now = true; drawWith([f.key]); // (looking at an album that shares it made a new one)
            a.el.querySelector('.now')?.scrollIntoView({ block: 'nearest' });
            try { await folder(a, f); } catch (e) { if (e instanceof Stop) throw e; problem(`${titleOf(f)}: ${e.message}`); }
            finally { f.now = false; drawWith([f.key]); }
          }
          await check(a);
        } finally { a.now = false; drawAlbum(a); }
      }
      const bits = [`${plural(done, 'preview')} made`];
      if (deleted) bits.push(`${plural(deleted, 'extra file')} deleted`);
      if (failed) bits.push(`${failed} failed`);
      end = `${stopping ? 'Stopped' : 'Finished'}: ${bits.join(', ')}.`;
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
  // The first look at every album; Start interrupts it, and it carries on afterwards.
  async function checkRest() {
    try { await pool(albums.filter((a) => !a.keys && !a.error), 4, check, () => running); } catch (e) { $('mkMsg').textContent = e.message; }
  }
  (async () => {
    try { albums = await call('/api/admin/maker/albums'); }
    catch (e) {
      if (e.status === 401) { $('mkLogin').hidden = false; return; }
      $('mkMain').hidden = false; $('mkMsg').textContent = e.message; return;
    }
    $('mkMain').hidden = false;
    drawList();
    await access();
    checkRest();
  })();
})();

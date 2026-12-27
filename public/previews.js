// "Make previews" (/previews, admins only): draws watermarked previews in this browser and saves them in each album's
// "preview" folder in Dropbox, through /api/admin/maker/* (src/maker.js).
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const MAX_SIDE = 2000, QUALITY = 0.86, LANES = 3, SAVE_EVERY = 15;
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  let albums = [], running = false, stopping = false, canWrite = false;
  const picked = new Set();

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
  function stateHtml(a) {
    const s = a.scan;
    if (a.error) return `<b class="bad">${a.gone ? 'Folder not found' : 'Could not check'}</b>${a.gone ? 'Not in your Dropbox' : esc(a.error)}`;
    if (!s) return 'Checking…';
    const bits = [];
    if (s.missing.length && s.folder) bits.push(`${s.missing.length.toLocaleString()} of ${plural(s.photos, 'photo')} missing`);
    if (s.extra.length) bits.push(`${plural(s.extra.length, 'extra file')}`);
    if (!s.photos && !s.extra.length) return '<b>No photos</b>';
    if (!s.folder) return `<b>Not processed</b>${plural(s.photos, 'photo')}`;
    return bits.length ? `<b class="part">Incomplete</b>${bits.join(', ')}` : `<b class="done">✓ Processed</b>${plural(s.photos, 'photo')}`;
  }
  function drawList() {
    $('mkList').innerHTML = albums.map((a) => `<label class="mk-row" data-id="${esc(a.id)}"><input type="checkbox"${picked.has(a.id) ? ' checked' : ''}>
      <span><b>${esc(a.alias)}</b><small>${esc(a.date)} · ${esc(a.folder)}</small></span><span class="mk-state">${stateHtml(a)}</span></label>`).join('') || '<p class="hint" style="padding:12px;margin:0">No albums yet.</p>';
    counts();
  }
  const rowOf = (a) => $('mkList').querySelector(`[data-id="${CSS.escape(a.id)}"]`);
  function drawRow(a) {
    const row = rowOf(a);
    if (!row) return;
    row.querySelector('.mk-state').innerHTML = stateHtml(a);
    if (a.gone) picked.delete(a.id);
    const box = row.querySelector('input');
    box.checked = picked.has(a.id);
    box.disabled = running || Boolean(a.gone);
    counts();
  }
  function counts() {
    const checked = albums.filter((a) => a.scan || a.error).length;
    $('mkCount').textContent = `${picked.size} of ${plural(albums.length, 'album')} selected${checked < albums.length ? ` · checking ${checked} of ${albums.length}` : ''}`;
    $('mkStart').disabled = running || !picked.size || !canWrite;
    $('mkAll').disabled = $('mkNone').disabled = running;
  }
  $('mkList').addEventListener('change', (e) => {
    const id = e.target.closest('.mk-row')?.dataset.id;
    if (!id) return;
    if (e.target.checked) picked.add(id); else picked.delete(id);
    counts();
  });
  const pickAll = (on) => { picked.clear(); if (on) for (const a of albums) if (!a.gone) picked.add(a.id); albums.forEach(drawRow); counts(); };
  $('mkAll').addEventListener('click', () => pickAll(true));
  $('mkNone').addEventListener('click', () => pickAll(false));

  async function check(a) {
    try {
      a.scan = await call('/api/admin/maker/check' + q({ id: a.id }));
      a.error = ''; a.gone = false;
    } catch (e) {
      if (e instanceof Stop) throw e;
      a.scan = null; a.error = e.message; a.gone = e.status === 404;
    }
    drawRow(a);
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
  function askExtras(list) {
    const n = list.reduce((s, a) => s + a.scan.extra.length, 0), dlg = $('mkAsk');
    $('mkAskTitle').textContent = `Delete ${plural(n, 'extra file')} in ${plural(list.length, 'album')}?`;
    $('mkAskList').innerHTML = list.map((a) => `<li><b>${esc(a.alias)}</b>: ${a.scan.extra.slice(0, 20).map(esc).join(', ')}${a.scan.extra.length > 20 ? ` and ${a.scan.extra.length - 20} more` : ''}</li>`).join('');
    return new Promise((ok) => {
      const finish = (v) => { dlg.onclick = dlg.oncancel = null; dlg.close(); ok(v); };
      dlg.onclick = (e) => { const b = e.target.closest('button'); if (b) finish(b.value); };
      dlg.oncancel = (e) => { e.preventDefault(); finish(''); };
      dlg.showModal();
    });
  }

  async function album(a) {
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
        left.forEach((p) => problem(`${a.alias}${p}: Dropbox did not save the preview.`));
        progress();
      });
      saving.catch(() => {}); // reported by whoever waits for it
      return saving;
    };
    let err = null;
    try {
      await pool([...a.scan.missing], LANES, async (path, n) => {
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
    const list = albums.filter((a) => picked.has(a.id));
    running = true; stopping = false; total = done = failed = made = 0;
    $('mkRun').hidden = false; $('mkLog').hidden = true; $('mkLog').textContent = ''; $('mkMsg').textContent = '';
    $('mkStart').hidden = true; $('mkStop').hidden = false; $('mkStop').disabled = false;
    albums.forEach(drawRow); lanes.forEach((l) => l.idle());
    stayAwake();
    let end = '';
    try {
      progress('Checking the selected albums…');
      await pool(list, LANES, check, () => stopping);
      const todo = list.filter((a) => a.scan);
      list.filter((a) => a.error).forEach((a) => problem(`${a.alias}: ${a.gone ? 'the folder is not in your Dropbox.' : a.error}`));
      const extras = stopping ? [] : todo.filter((a) => a.scan.extra.length);
      const answer = extras.length ? await askExtras(extras) : 'keep';
      if (!answer) { end = 'Cancelled. Nothing was changed.'; return; }
      total = todo.reduce((s, a) => s + a.scan.missing.length, 0);
      t0 = Date.now();
      let deleted = 0;
      for (const [i, a] of todo.entries()) {
        if (stopping) break;
        if (!a.scan.missing.length && !(answer === 'delete' && a.scan.extra.length)) continue;
        progress(`Album ${i + 1} of ${todo.length}: ${a.alias}`);
        rowOf(a)?.classList.add('now'); rowOf(a)?.scrollIntoView({ block: 'nearest' });
        try {
          try {
            for (let left = answer === 'delete' ? a.scan.extra : []; left.length; left = left.slice(1000)) deleted += (await post('/api/admin/maker/clean', { id: a.id, paths: left.slice(0, 1000) })).deleted;
          } catch (e) { if (e instanceof Stop) throw e; problem(`${a.alias}: the extra files were not deleted. ${e.message}`); }
          try { await album(a); } catch (e) { if (e instanceof Stop) throw e; problem(`${a.alias}: ${e.message}`); }
          await check(a);
        } finally { rowOf(a)?.classList.remove('now'); }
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
      albums.forEach(drawRow); counts();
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
    try { await pool(albums.filter((a) => !a.scan && !a.error), 4, check, () => running); } catch (e) { $('mkMsg').textContent = e.message; }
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

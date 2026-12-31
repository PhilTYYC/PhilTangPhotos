// "Prepare photo search" (/prepare, admins only): finds the faces and uniforms in the albums' photos ahead of time, in this
// browser, and saves a small picture of each clear face, and the colours of each uniform, through /api/admin/faces/*
// (src/faceprep.js, which also says what a pack looks like). A photo that has one already only gets the other.
// Several computers can do this at once: each claims an album before it starts, and passes over those in use elsewhere.
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const plural = (n, one, many = one + 's') => `${n.toLocaleString()} ${n === 1 ? one : many}`;
  const size = (n) => { let u = 0; while (n >= 1000 && u < 3) { n /= 1024; u++; } return `${n.toLocaleString(undefined, { maximumFractionDigits: n < 100 && u > 1 ? 1 : 0 })} ${['bytes', 'KB', 'MB', 'GB'][u]}`; };
  const PARTS = '?v=dd1b4fd0ad'; // filled in at each deploy (scripts/stamp-assets.mjs)
  const FACE_RULE = 2; // goes up when isClear in face-core.js keeps other faces: photos done before that can be done again
  const UNIFORM_RULE = 2; // goes up when uniforms.js describes uniforms in another way: those done before that are done again (until then they are compared the old way)
  const PACK = 40, PACK_BYTES = 6 * 1024 * 1024, CHECKS = 4;
  // Workers: two for faces keep the graphics chip busy; uniforms are found by the processor.
  const WORKERS = { face: 2, uniform: Math.max(2, Math.min(6, Math.floor((navigator.hardwareConcurrency || 4) / 3))) };
  const KINDS = { face: { pics: (got) => got.map((x) => x.jpg && new Uint8Array(x.jpg)).filter(Boolean), left: 'missing' }, uniform: { pics: (got) => got.map((x) => x.top), left: 'bare' } }; // left: the album's count of photos without

  const RUN = crypto.randomUUID(), MINE = RUN.slice(0, 8); // this page, in the claims
  let albums = [], total = { photos: 0, faces: 0, bytes: 0 }, uniforms = { photos: 0, faces: 0, bytes: 0 }, running = false, stopping = false;

  // ------------------------------------------------------------ talking to the site
  class Stop extends Error {}
  let calmUntil = 0; // Dropbox asked to slow down: everything waits then
  const PATIENCE = 5 * 60 * 1000; // during a run a lost connection may take this long to come back
  let lost = 0; // requests waiting for that now
  const showLost = () => { $('pfLost').hidden = !lost; };
  async function call(url, opts = {}, raw = null) {
    const since = Date.now();
    let counted = false;
    try { return await tryCall(url, opts, raw, since, () => { if (!counted) { counted = true; lost++; showLost(); } }); } finally { if (counted) { lost--; showLost(); } }
  }
  async function tryCall(url, opts, raw, since, isLost) {
    for (let i = 0; ; i++) {
      while (Date.now() < calmUntil) await wait(calmUntil - Date.now() + Math.random() * 500);
      let res = null;
      try {
        res = await fetch(url, opts);
        if (res.ok) return raw ? await raw(res) : await res.json();
      } catch {
        if (i >= 8 && (!running || stopping || Date.now() - since > PATIENCE)) throw new Error('Could not reach the server.');
        if (i >= 3) isLost();
        await wait(Math.min(5000, 400 * (i + 1)) * (0.5 + Math.random()));
        continue;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw Object.assign(new Stop('You were signed out. Sign in on the admin page, then start again.'), { status: 401 });
      // 502: something behind the site failed for a moment. Safe to send again: a pack keeps its id, so it is only kept once.
      if (res.status === 502) tripped(data.detail || data.error || 'no reason given');
      if ((res.status === 503 || res.status >= 520 || res.status === 502) && i < (res.status === 502 && !opts.method ? 3 : 6)) {
        const ms = (data.wait || 2) * 1000 * (1 + i / 2);
        if (data.wait) calmUntil = Math.max(calmUntil, Date.now() + ms); else await wait(ms);
        continue;
      }
      throw Object.assign(new Error([data.error || `Request failed (${res.status}).`, data.detail].filter(Boolean).join(' ')), { status: res.status, taken: data.taken });
    }
  }
  const post = (what, b) => call(`/api/admin/faces/${what}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: RUN, ...b }) });
  const q = (o) => '?' + new URLSearchParams(o);

  // ------------------------------------------------------------ the list
  const known = (a) => a.photos !== undefined, todo = (a) => Math.max(a.missing || 0, a.bare || 0); // photos lacking faces, uniforms or both
  function stateHtml(a) {
    if (a.now) return `<b class="part">Working on it here</b>${a.jobs ? `${a.seen.toLocaleString()} of ${plural(a.jobs, 'photo')}` : 'Checking…'}`;
    if (a.used) return a.used.id === a.id ? `<b class="part">In use on ${esc(a.used.label)}</b>${a.used.total ? `${a.used.done.toLocaleString()} of ${plural(a.used.total, 'photo')}` : 'Checking…'}` : `<b class="part">Has to wait</b>shares folders with an album in use on ${esc(a.used.label)}`;
    if (a.todo) return 'Checking…';
    if (a.error) return `<b class="bad">Could not check</b>${esc(a.error)}`;
    if (!known(a)) return '';
    if (!a.photos) return '<b>No photos</b>';
    const n = todo(a);
    if (!a.missing && a.bare === a.photos) return `<b class="part">Faces only</b>uniforms to do in ${plural(a.photos, 'photo')}`;
    return !n ? `<b class="done">✓ Prepared</b>${plural(a.photos, 'photo')}` : n < a.photos || a.missing < a.photos ? `<b class="part">Incomplete</b>${n.toLocaleString()} of ${plural(a.photos, 'photo')} to do` : `<b>Not prepared</b>${plural(a.photos, 'photo')}`;
  }
  function draw(a) {
    a.el.className = `mk-row${a.now ? ' now' : ''}`;
    a.el.innerHTML = `<label><input type="checkbox"${a.on ? ' checked' : ''}${running ? ' disabled' : ''}><span><b>${esc(a.alias)}</b><small>${esc(a.date)} · ${esc(a.folder)}</small></span><span class="mk-state">${stateHtml(a)}</span></label>`
      + (known(a) && Math.min(a.missing, a.bare) < a.photos && !running && !a.used ? `<button type="button" class="link-btn" data-remove title="Remove the faces and uniforms prepared for ${esc(a.alias)}">Remove</button>` : '<span></span>');
  }
  function counts() {
    const n = albums.filter((a) => a.on).length, left = albums.filter((a) => a.todo).length;
    $('pfCount').textContent = `${n} of ${plural(albums.length, 'album')} selected${left ? ` · ${left} still to check` : ''}`;
    $('pfStart').disabled = running || !n;
    for (const id of ['pfAll', 'pfNew', 'pfNone', 'pfRecheck', 'pfFull', 'pfRedo', 'pfName']) $(id).disabled = running;
    const found = (id, t) => { $(id).textContent = t.faces.toLocaleString(); $(id + 'In').textContent = `in ${plural(t.photos, 'photo')}`; };
    found('pfFaces', total); found('pfUniforms', uniforms); $('pfBytes').textContent = size(total.bytes + uniforms.bytes);
  }
  const drawAll = () => { albums.forEach(draw); counts(); };

  // ------------------------------------------------------------ other computers
  const inside = (x, y) => (x.toLowerCase() + '/').startsWith(y.toLowerCase() + '/'), shares = (x, y) => inside(x, y) || inside(y, x);
  // What the server says now: the totals, each album's last look, and which albums are in use on other computers.
  function take(st) {
    total = st.total; uniforms = st.uniforms;
    const claims = st.claims.filter((x) => x.run !== MINE), looks = new Map((st.checks || []).map((x) => [x.link_id, x]));
    for (const a of albums) {
      const used = claims.find((x) => x.id === a.id) || claims.find((x) => shares(x.folder, a.folder)) || null, k = looks.get(a.id);
      const was = a.el.dataset.sig;
      a.used = used;
      if (k && k.folder === a.folder && !a.now && !a.busy && (!a.todo || !known(a))) { a.photos = k.photos; a.missing = k.missing; a.bare = k.bare; a.todo = false; }
      const sig = JSON.stringify([used, a.photos, a.missing, a.bare]);
      if (sig !== was) { a.el.dataset.sig = sig; if (!a.el.contains(document.activeElement)) draw(a); }
    }
    const names = [...new Set(claims.map((x) => `${x.run}|${x.label}`))].map((x) => x.split('|').slice(1).join('|'));
    $('pfOthers').textContent = names.length ? `Also running now: ${names.join(', ')}.` : '';
    counts();
  }
  // While running this also keeps this computer's claims alive.
  let beating = false;
  async function beat() {
    if (beating || !albums.length || (!running && document.hidden)) return;
    beating = true;
    try { take(running ? await post('beat', { items: albums.filter((a) => a.now).map((a) => ({ id: a.id, done: a.seen || 0, total: a.jobs || 0 })) }) : await call('/api/admin/faces/state')); } catch { /* next time */ } finally { beating = false; }
  }
  setInterval(beat, 20000);
  window.addEventListener('pagehide', () => { if (running) navigator.sendBeacon('/api/admin/faces/release', new Blob([JSON.stringify({ run: RUN })], { type: 'application/json' })); });
  const KIND = /Windows/.test(navigator.userAgent) ? 'Windows' : /Mac/.test(navigator.userAgent) ? 'Mac' : 'Computer';
  try { $('pfName').value = localStorage.getItem('ptp_pf_name') || ''; } catch { /* storage off */ }
  if (!$('pfName').value) { $('pfName').value = `${KIND} ${100 + Math.floor(Math.random() * 900)}`; keepName(); }
  function keepName() { try { localStorage.setItem('ptp_pf_name', $('pfName').value.trim()); } catch { /* storage off */ } }
  $('pfName').addEventListener('change', keepName);
  // 'new' albums that are still to be checked are ticked once that shows photos to do.
  const pick = (fn) => { for (const a of albums) { a.on = fn(a); a.want = false; } drawAll(); };
  $('pfAll').addEventListener('click', () => pick(() => true));
  $('pfNone').addEventListener('click', () => pick(() => false));
  $('pfNew').addEventListener('click', () => { pick((a) => !a.todo && todo(a) > 0); for (const a of albums) a.want = Boolean(a.todo); });
  $('pfList').addEventListener('change', (e) => { const a = albums.find((x) => x.el === e.target.closest('.mk-row')); if (a) { a.on = e.target.checked; a.want = false; counts(); } });
  $('pfList').addEventListener('click', async (e) => {
    const a = e.target.closest('[data-remove]') && albums.find((x) => x.el === e.target.closest('.mk-row'));
    if (!a || running || !confirm(`Remove the faces and uniforms prepared for ${a.alias}? Searches there are slow again until you prepare it once more. Albums that share its folders lose them too.`)) return;
    try { await call(`/api/admin/faces/${encodeURIComponent(a.id)}`, { method: 'DELETE' }); await load(); } catch (err) { $('pfMsg').textContent = err.message; }
  });

  async function check(a, redo = false) {
    try {
      // In steps of up to 2,000 files, so a lost connection never costs more than one step.
      const seen = new Map(), work = new Map();
      for (let cursor = ''; ;) {
        const r = await call('/api/admin/faces/list' + q({ id: a.id, uniforms: UNIFORM_RULE, ...(redo ? { redo: FACE_RULE } : {}), ...(cursor ? { cursor } : {}) }));
        for (const x of r.all) { seen.set(x[0], x); work.delete(x[0]); }
        for (const p of r.todo) work.set(p.lower, p);
        if (!(cursor = r.cursor)) break;
      }
      const all = [...seen.values()], n = (ok) => all.filter(ok).length;
      const found = { id: a.id, photos: all.length, faceless: n((x) => !x[2]), bare: n((x) => x[3] < UNIFORM_RULE), kept: [n((x) => x[2]), n((x) => x[3])] };
      if ((await post('listed', found)).send) await post('listed', { ...found, seen: all.map((x) => [x[0], x[1]]) });
      a.photos = found.photos; a.missing = found.faceless; a.bare = found.bare; a.error = '';
      if (a.want) a.on = todo(a) > 0;
      const jobs = [...work.values()], again = (p) => p.old && !p.u; // those that have faces already, last
      return [...jobs.filter((p) => !again(p)), ...jobs.filter(again)]; // { path, lower, rev, f, u: needs faces, uniforms; old: has faces, to be done again }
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

  // ------------------------------------------------------------ finding the faces and uniforms: the same background workers as the search
  let workers = [], lastId = 0;
  function newWorker(mode) {
    const jobs = new Map(), on = new Worker('/find-worker.js' + PARTS), w = { jobs, mode };
    const fail = (why) => { on.terminate(); workers = workers.filter((x) => x !== w); for (const j of jobs.values()) { clearTimeout(j.timer); j.no(new Error(why)); } jobs.clear(); };
    on.onmessage = ({ data }) => { const j = jobs.get(data.id); if (!j) return; jobs.delete(data.id); clearTimeout(j.timer); if (data.error) j.no(new Error(data.error)); else j.ok(data); };
    on.onerror = (e) => { e.preventDefault?.(); fail('This photo could not be looked at.'); };
    w.ask = (what) => new Promise((ok, no) => { const id = ++lastId; jobs.set(id, { ok, no, timer: setTimeout(() => fail('This photo took too long.'), 180000) }); on.postMessage({ ...what, id, mode, roomy: true }); });
    w.end = () => fail('Stopped.');
    workers.push(w);
    return w;
  }
  async function startWorkers() {
    let got = null;
    try { ({ got } = await newWorker('face').ask({})); } catch { /* below */ }
    if (got !== 'webgl') { endWorkers(); throw new Stop("This browser can't use the graphics chip here. Use an up-to-date Chrome or Edge on a computer, with hardware acceleration on."); }
  }
  const endWorkers = () => { for (const w of [...workers]) w.end(); };
  // Uniforms are looked for as a search does it without "Look closer": the parts enlarged further mostly add people far away.
  function find(mode, blob) {
    let own = workers.filter((w) => w.mode === mode);
    while (own.length < WORKERS[mode]) own = [...own, newWorker(mode)];
    return own.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a)).ask({ blob, close: mode === 'face', keep: true });
  }

  // ------------------------------------------------------------ the live view: some of the photos just done, and the latest faces
  // One photo a second at most, small, and only from what is in memory already, so the looking never waits for it.
  const EVERY = 1000, FACES = 18;
  let showing = true, painting = false, painted = 0, latest = []; // latest: small JPEGs
  try { showing = localStorage.getItem('ptp_pf_show') !== '0'; } catch { /* storage off */ }
  $('pfShow').checked = showing;
  function clearView() {
    $('pfView').hidden = true; latest = []; $('pfPic').width = $('pfPic').height = 1; $('pfPicName').textContent = '';
    for (const i of [...$('pfFacesNow').children]) { URL.revokeObjectURL(i.src); i.remove(); }
  }
  $('pfShow').addEventListener('change', (e) => {
    showing = e.target.checked;
    try { localStorage.setItem('ptp_pf_show', showing ? '1' : '0'); } catch { /* storage off */ }
    if (!showing) clearView();
  });
  async function show(a, p, blob, { face, uniform }) {
    if (!showing || !running || document.hidden) return;
    const got = face || [];
    for (const x of got) if (x.jpg) latest.unshift(x.jpg);
    latest.length = Math.min(latest.length, FACES);
    if (painting || performance.now() - painted < EVERY) return;
    painting = true; painted = performance.now();
    let pic = null;
    try {
      pic = await createImageBitmap(blob, { resizeHeight: 640, resizeQuality: 'low' });
      if (!showing || !running) return;
      const c = $('pfPic'), g = c.getContext('2d'), W = c.width = pic.width, H = c.height = pic.height;
      g.drawImage(pic, 0, 0);
      g.lineWidth = 2; g.strokeStyle = '#6cf';
      for (const x of uniform || []) g.strokeRect(x.x * W, x.y * H, x.w * W, x.h * H);
      for (const x of got) { // drawn on a dark line too, to stand out on any photo
        const r = [x.x * W, x.y * H, x.w * W, x.h * H];
        g.setLineDash([]); g.lineWidth = 5; g.strokeStyle = 'rgba(0,0,0,.6)'; g.strokeRect(...r);
        g.setLineDash(x.jpg ? [] : [6, 5]); g.lineWidth = x.jpg ? 3 : 2; g.strokeStyle = x.jpg ? '#ffb84d' : '#ddd'; g.strokeRect(...r);
      }
      const n = got.filter((x) => x.jpg).length;
      $('pfPicName').textContent = `${a.alias} › ${p.path.replace(/^\//, '')} · ${[face && (n ? plural(n, 'face') : 'no clear faces'), uniform && plural(uniform.length, 'uniform')].filter(Boolean).join(', ')}`;
      const box = $('pfFacesNow');
      for (const i of [...box.children]) URL.revokeObjectURL(i.src);
      box.replaceChildren(...latest.map((x) => Object.assign(new Image(), { alt: '', src: URL.createObjectURL(new Blob([x], { type: 'image/jpeg' })) })));
      $('pfView').hidden = false;
    } catch { /* only a view: the next photo comes in a second */ } finally { pic?.close(); painting = false; }
  }

  // Gives { face, uniform }: what was found, for the kinds this photo still needs.
  async function look(a, p, full) {
    const kinds = [p.f && 'face', p.u && 'uniform'].filter(Boolean);
    const get = (big) => call('/api/admin/maker/source' + q({ id: a.id, path: p.path, ...(big ? { full: 1 } : {}) }), {}, (r) => r.blob());
    const both = async (pic) => { const r = await Promise.all(kinds.map((k) => find(k, pic))); return r.some((x) => x.unreadable) ? null : Object.fromEntries(kinds.map((k, i) => [k, r[i].got])); };
    let r, blob;
    try {
      r = await both(blob = await get(full && p.f));
      if (!r && full && p.f) r = await both(blob = await get(false));
    } catch (e) { if (e.status === 422) r = null; else throw e; }
    // A picture nothing can open: noted as one with nobody in it, so it isn't tried again and again.
    if (!r) { problem(`${a.alias}${p.path}: this picture could not be opened, so it was skipped.`); return Object.fromEntries(kinds.map((k) => [k, []])); }
    show(a, p, blob, r);
    return Object.fromEntries(kinds.map((k) => [k, KINDS[k].pics(r[k])]));
  }
  function pack(items) {
    const head = new TextEncoder().encode(JSON.stringify({ photos: items.map((x) => ({ n: x.name, v: x.rev, f: x.pics.map((y) => y.length) })) })), len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, head.length);
    return new Blob([len, head, ...items.flatMap((x) => x.pics)]);
  }

  // ------------------------------------------------------------ the run
  const problem = (text) => { $('pfLog').hidden = false; if ($('pfLog').children.length < 300) { const li = document.createElement('li'); li.textContent = text; $('pfLog').append(li); } };
  // What the server said each time it failed, also when the next try worked: one line for each reason, with how often.
  const trips = new Map();
  function tripped(why) {
    if (!running) return;
    let t = trips.get(why);
    if (!t) {
      if (trips.size >= 20) return;
      trips.set(why, t = { n: 0, li: document.createElement('li') });
      $('pfLog').hidden = false; $('pfLog').prepend(t.li);
    }
    t.n++; t.li.textContent = `The server had a problem ${t.n === 1 ? 'once' : `${t.n} times`} (last at ${new Date().toLocaleTimeString()}): ${why}`;
  }
  const bar = (id, pct) => { $(id).firstElementChild.style.width = pct + '%'; $(id).setAttribute('aria-valuenow', pct); };
  const span = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'less than a minute' : 'about ' + (m < 60 ? plural(m, 'minute') : `${plural(Math.floor(m / 60), 'hour')} ${m % 60} min`); };
  let looked = 0, failed = 0, faces = 0, t0 = 0, done = new Set(); // done: photos something was saved for
  // Photos still to do in the ticked albums: this computer's share gets smaller as others finish theirs.
  function progress(text) {
    if (text) $('pfHead').textContent = text;
    const mine = albums.filter((a) => a.on && !a.over), unsure = mine.filter((a) => (!known(a) || ($('pfRedo').checked && !a.now)) && !a.used).length;
    const left = mine.reduce((n, a) => n + (a.now && a.jobs ? a.jobs - a.seen : a.used ? 0 : todo(a)), 0), all = looked + left, pct = all ? Math.floor(looked / all * 100) : 0, ms = Date.now() - t0;
    bar('pfBar', !all && !running ? 100 : pct);
    $('pfTime').textContent = [`${looked.toLocaleString()} of ${unsure ? 'at least ' : ''}${plural(all, 'photo')}`, `${pct}%`,
      ...(running && looked >= 10 && left ? [`${Math.round(looked / ms * 60000).toLocaleString()} a minute here`, `${span(ms / looked * left)} left`] : [])].join(' · ');
    const now = albums.filter((a) => a.now && a.jobs), n = now.reduce((x, a) => x + a.seen, 0), of = now.reduce((x, a) => x + a.jobs, 0);
    $('pfAlbum').hidden = !now.length;
    if (now.length) { $('pfAlbumName').textContent = now.map((a) => a.alias).join(', '); $('pfAlbumTime').textContent = `${n.toLocaleString()} of ${plural(of, 'photo')}`; bar('pfAlbumBar', Math.floor(n / of * 100)); }
  }
  const FINDING = 'Finding faces and uniforms';
  class Taken extends Error {}
  // Takes the ticked albums one after the other: claims it, looks what is missing, finds the faces, gives it back. An album
  // in use on another computer is passed over and tried again at the end, in case that computer stopped halfway.
  async function make(full, redo) {
    const queue = []; // photos of the albums claimed here
    let pending = albums.filter((a) => a.on), later = [], looking = 0, empty = 0, fatal = null, waitUntil = 0;
    const halt = (e) => { fatal = fatal || e; };
    const finish = async (a) => { // every photo of it has been looked at, or it was given up
      if (!a.now || a.ending) return;
      a.ending = true;
      try { if (!a.lost) await post('release', { id: a.id, ...(known(a) && !a.error ? { missing: a.missing, bare: a.bare } : {}) }); } catch (e) { if (e instanceof Stop) halt(e); } // runs out by itself otherwise
      a.now = a.ending = false; a.over = !a.lost;
      draw(a); counts(); progress();
    };
    const next = async () => {
      const a = pending.shift();
      looking++;
      try {
        const got = await post('claim', { id: a.id, label: $('pfName').value });
        if (!got.ok) { later.push(a); if (!got.mine) a.used ||= { id: got.same ? a.id : '', label: got.by, done: 0, total: 0 }; draw(a); return; }
        Object.assign(a, { now: true, used: null, lost: false, over: false, seen: 0, jobs: 0 }); draw(a);
        const box = $('pfList'); box.scrollTop += a.el.getBoundingClientRect().top - box.getBoundingClientRect().top;
        const missing = await check(a, redo);
        if (!missing) problem(`${a.alias}: ${a.error}`);
        if (!missing?.length || stopping) { empty++; await finish(a); return; }
        empty = 0; a.jobs = missing.length;
        const groups = new Map(); // folder -> { a, dir, face and uniform: { ready, bytes }, left }: photos of one folder go in packs together
        for (const p of missing) {
          const dir = p.path.slice(0, p.path.lastIndexOf('/')), key = dir.toLowerCase();
          if (!groups.has(key)) groups.set(key, { a, dir, face: { ready: [], bytes: 0 }, uniform: { ready: [], bytes: 0 }, left: 0 });
          const g = groups.get(key); g.left++; queue.push({ a, p, g });
        }
        a.groups = [...groups.values()];
        draw(a); progress(waiting() || FINDING);
      } catch (e) { if (e instanceof Stop) halt(e); else { problem(`${a.alias}: ${e.message}`); a.over = true; await finish(a); } } finally { looking--; }
    };
    const save = async (g, kind) => {
      const items = g[kind].ready, a = g.a; g[kind] = { ready: [], bytes: 0 };
      if (!items.length) return;
      const body = pack(items), one = crypto.randomUUID(), send = () => call('/api/admin/faces/save' + q({ id: a.id, path: g.dir, run: RUN, pack: one, kind, rule: kind === 'face' ? FACE_RULE : UNIFORM_RULE }), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body });
      try {
        let r;
        try { r = await send(); } catch (e) {
          // The claim ran out, for example because this computer was asleep. Fine if nobody else took the album since.
          if (!e.taken) throw e;
          if (!(await post('claim', { id: a.id, label: $('pfName').value })).ok) throw new Taken();
          r = await send();
        }
        const t = kind === 'face' ? total : uniforms;
        for (const x of items) done.add(`${a.id}|${g.dir}/${x.name}`);
        if (kind === 'face') faces += r.faces;
        a[KINDS[kind].left] -= items.filter((x) => kind !== 'face' || !x.old).length;
        t.photos += r.photos; t.faces += r.faces; t.bytes += r.bytes; // until the server's own count comes in (take)
        draw(a); counts();
      } catch (e) {
        if (e instanceof Taken || e.taken) {
          if (!a.lost) problem(`${a.alias}: another computer took over this album, so this one left it.`);
          a.lost = true;
          for (let i = queue.length - 1; i >= 0; i--) if (queue[i].a === a) queue.splice(i, 1);
          return finish(a);
        }
        failed += items.length; problem(`${a.alias}${g.dir}: ${kind === 'face' ? 'faces' : 'uniforms'} of ${plural(items.length, 'photo')} not saved. ${e.message}`);
        if (e instanceof Stop) throw e;
      }
    };
    const waiting = () => (!queue.length && !looking && !pending.length && later.length && !albums.some((a) => a.now) ? `Waiting for ${plural(later.length, 'album')} in use on another computer` : '');
    const lane = async () => {
      while (!stopping && !fatal) {
        const job = queue.shift();
        if (!job) {
          // Several at a time only while going through albums with nothing to do: an album claimed is one others can't have.
          if (pending.length && looking < (empty ? 4 : 1)) { await next(); continue; }
          if (!pending.length && !looking && later.length && Date.now() > waitUntil) {
            // (Not while an album is claimed here: that can be what holds the others up.)
            if (!albums.some((a) => a.now)) { waitUntil = Date.now() + 15000; pending = later; later = []; }
          }
          if (!pending.length && !later.length && !looking) return;
          const text = waiting(); if (text) progress(text);
          await wait(300);
          continue;
        }
        const { a, p, g } = job;
        if (a.lost) continue;
        try {
          for (const [kind, pics] of Object.entries(await look(a, p, full))) {
            g[kind].ready.push({ name: p.lower.slice(p.lower.lastIndexOf('/') + 1), rev: p.rev, old: p.old, pics }); g[kind].bytes += pics.reduce((n, x) => n + x.length, 0);
          }
        } catch (e) { if (e instanceof Stop) { halt(e); break; } if (stopping) break; failed++; problem(`${a.alias}${p.path}: ${e.message}`); }
        if (a.lost) continue;
        looked++; g.left--;
        try { await Promise.all(Object.keys(KINDS).filter((k) => g[k].ready.length >= PACK || g[k].bytes > PACK_BYTES || !g.left).map((k) => save(g, k))); } catch (e) { halt(e); }
        if (++a.seen >= a.jobs) await finish(a); else if (a.seen % 10 === 0) draw(a);
        progress(waiting() || FINDING);
      }
    };
    await Promise.all(Array.from({ length: full ? 6 : 12 }, lane));
    // What is found is kept, also after Stop; then others can have the albums.
    for (const a of albums.filter((x) => x.now)) { for (const g of a.groups || []) for (const k of Object.keys(KINDS)) await save(g, k).catch(halt); await finish(a); }
    if (fatal) throw fatal;
  }
  $('pfStart').addEventListener('click', async () => {
    if (running) return;
    running = true; stopping = false; looked = failed = faces = 0; done = new Set();
    for (const a of albums) a.over = false;
    $('pfRun').hidden = false; $('pfAlbum').hidden = true; $('pfLog').hidden = true; $('pfLog').textContent = ''; trips.clear(); $('pfMsg').textContent = '';
    $('pfStart').hidden = true; $('pfStop').hidden = false; $('pfStop').disabled = false;
    drawAll(); window.scrollTo({ top: 0 }); stayAwake();
    let end = '';
    try {
      progress('Starting…'); await startWorkers(); t0 = Date.now();
      await make($('pfFull').checked, $('pfRedo').checked);
      end = `${stopping ? 'Stopped' : 'Finished'}: ${plural(done.size, 'photo')} prepared here, ${plural(faces, 'face')} found${failed ? `, ${failed} failed` : ''}.`;
      if (!done.size && !failed && !stopping) end = 'Nothing left to do: the selected albums are prepared.';
    } catch (e) { end = `Stopped: ${plural(done.size, 'photo')} prepared here.`; $('pfMsg').textContent = e.message; } finally {
      running = false; endWorkers(); letSleep(); clearView();
      post('release', {}).catch(() => {});
      const here = albums.filter((a) => a.over && a.jobs);
      for (const a of albums) a.now = false;
      $('pfStart').hidden = false; $('pfStop').hidden = true;
      // Albums around or inside the ones done here have changed too.
      for (const a of albums) if (known(a) && here.some((b) => b !== a && shares(a.folder, b.folder))) a.todo = true;
      drawAll(); progress(end); beat(); checkRest();
    }
  });
  $('pfStop').addEventListener('click', () => { stopping = true; $('pfStop').disabled = true; $('pfHead').textContent = 'Stopping after the photos in progress…'; });

  // ------------------------------------------------------------ start
  async function load() {
    const r = await call('/api/admin/faces/albums');
    const on = new Set(albums.filter((a) => a.on).map((a) => a.id));
    albums = r.albums;
    $('pfList').textContent = '';
    for (const a of albums) { a.on = on.has(a.id); a.todo = !known(a); a.el = document.createElement('div'); $('pfList').append(a.el); }
    if (!albums.length) $('pfList').innerHTML = '<p class="hint" style="padding:12px;margin:0">No albums yet.</p>';
    drawAll(); take(r); checkRest();
  }
  load().then(() => { $('pfMain').hidden = false; }, (e) => {
    if (e.status === 401) { $('pfLogin').hidden = false; return; }
    $('pfMain').hidden = false; $('pfMsg').textContent = e.message;
  });
})();

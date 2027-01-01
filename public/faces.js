// Admins, power users and premium visitors: "Find a person or team" on an open photo or album, by face or by uniform (uniforms.js),
// in one album at a time, or in the albums of an event: the visitor's picks or all of them. Everything is compared inside this browser (public/vendor, face-core.js); nothing about a face is sent
// anywhere. Faces and uniforms someone chooses to save stay in this browser's storage; everything else is forgotten with the page.
// Visitors confirm that a face search is for themselves or their child (the server
// records it); only staff can tag what they find.
(() => {
  'use strict';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const PARTS = '?v=dd1b4fd0ad'; // filled in at each deploy (scripts/stamp-assets.mjs): new workers and their files get a new address
  // A computer has the memory and the connection for full-size photos and many at once; phones and tablets go easier.
  const roomy = matchMedia('(any-pointer: fine)').matches && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && !(/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) && (navigator.deviceMemory || 8) >= 8;
  const AT_ONCE = roomy ? 25 : 6; // photos on their way or being looked at

  // ---- pictures. `scan`: a copy without watermark for the search only: not shown, not stored, not counted as a view.
  // Dropbox makes it from the original (about 2,000 pixels). full: the original itself.
  const STOPPED = 'Stopped.';
  async function getPicture(f, alive, full = false, signal = undefined) {
    const url = '/api/dropbox/thumb?' + new URLSearchParams({ id: f.linkId, path: f.path, size: 'w2048h1536', v: f.rev || '', scan: full ? 'full' : '1' });
    for (let n = 0; ; n++) {
      let r = null;
      try { r = await fetch(url, { signal }); if (r.ok) return await r.blob(); } catch { /* cut off: once more */ }
      if (!alive()) throw new Error(STOPPED);
      if (n >= 5 || (r && [401, 402, 403, 404].includes(r.status))) throw new Error('This photo could not be loaded.');
      await wait((r?.status === 429 ? 4000 : 1200) * (n + 1) * (0.7 + Math.random() * 0.6)); // Dropbox turns away bursts
    }
  }

  // ---- faces and uniforms found ahead of time by the site's owner (src/faceprep.js), in packs: small pictures of the faces,
  // only to be compared, and the colours of the uniforms.
  async function getPack(q, alive, signal) {
    for (let n = 0; ; n++) {
      try {
        const r = await fetch('/api/premium/faces/pack?' + new URLSearchParams(q), { signal });
        if (r.ok) {
          const buf = await r.arrayBuffer(), len = new DataView(buf).getUint32(0), { photos } = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, len)));
          let at = 4 + len;
          return photos.map((p) => ({ name: p.n, rev: p.v, pics: p.f.map((size) => buf.slice(at, at += size)) }));
        }
        if (r.status < 500) return [];
      } catch { /* cut off: once more */ }
      if (n >= 4 || !alive()) return []; // those photos are searched the slow way
      await wait(800 * (n + 1));
    }
  }

  // The colours of one uniform, as uniforms.js squeezed them (its `squeeze`): 0 is followed by how many zeros there are.
  function expand(buf) {
    const x = new Uint8Array(buf), all = new Uint8Array(4 * 845);
    let at = 0;
    for (let i = 0; i < x.length && at < all.length;) if (x[i]) all[at++] = x[i++]; else { at += x[i + 1]; i += 2; }
    return [0, 845, 1690, 2535].filter((from) => from < at).map((from) => all.subarray(from, from + 845)); // three when prepared before there were `clothes`
  }

  // ---- looking: done by a few background workers (find-worker.js), so the page stays quick. Faces are found by the graphics
  // chip, which two keep busy (a third makes it no faster); uniforms by the processor.
  const TOOLS = { face: 'PtpFaces', uniform: 'PtpUniforms' };
  const script = (src) => new Promise((ok, no) => { const x = document.createElement('script'); x.src = src; x.onload = ok; x.onerror = () => { x.remove(); no(new Error('The search could not be loaded. Please try again.')); }; document.head.append(x); });
  const pools = {}, jobs = new Map(); let lastId = 0;
  function newWorker(p) {
    const w = { on: new Worker('/find-worker.js' + PARTS), busy: new Set() };
    w.on.onmessage = ({ data }) => { const j = jobs.get(data.id); if (!j) return; settle(w, j); if (data.error) j.no(new Error(data.error)); else j.ok(data);
      if (/graphics memory/.test(data.error || '')) return w.fail(); // the device took its graphics chip away: a new worker gets it back
      next(p); };
    // It broke, or gave no answer for very long: another takes its place.
    w.fail = () => { w.on.terminate(); p.workers = p.workers.filter((x) => x !== w); for (const j of [...w.busy]) { settle(w, j); j.no(new Error('This photo could not be looked at.')); } if (p.closed) return;
      if (++p.broken <= 5) { p.workers.push(newWorker(p)); return next(p); }
      if (p.workers.length) return; // the others carry on
      p.closed = true; delete pools[p.mode]; // the next search starts afresh
      for (const j of p.line.splice(0)) j.no(new Error('This photo could not be looked at.')); };
    w.on.onerror = (e) => { e.preventDefault?.(); w.fail(); };
    return w;
  }
  function settle(w, j) { clearTimeout(j.timer); w.busy.delete(j); jobs.delete(j.id); }
  function next(p) {
    // Two each: one is opened while the other is looked at. More would fill the memory with opened photos.
    for (const w of [...p.workers].sort((a, b) => a.busy.size - b.busy.size)) {
      if (w.busy.size < (roomy ? 2 : 1) && p.line.length) {
        const j = p.line.shift();
        w.busy.add(j); jobs.set(j.id, j); j.timer = setTimeout(w.fail, 120000);
        w.on.postMessage({ ...j.what, id: j.id, mode: p.mode, roomy });
        if (p.line.length) return next(p);
      }
    }
  }
  const ask = (p, what) => new Promise((ok, no) => { if (p.closed) return no(new Error('This photo could not be looked at.')); p.line.push({ id: ++lastId, what, ok, no }); next(p); });
  function pool(mode) {
    return (pools[mode] ||= (async () => {
      const p = { mode, workers: [], line: [], closed: false, broken: 0 };
      const drop = () => { p.closed = true; for (const w of p.workers) w.on.terminate(); };
      if (window.Worker && window.OffscreenCanvas) try {
        const w = newWorker(p); p.workers.push(w);
        const first = ask(p, {}); // starts the libraries
        const { got } = await Promise.race([first, new Promise((_, no) => { w.on.onerror = () => no(new Error('no worker')); })]);
        w.on.onerror = () => w.fail();
        if (mode === 'face' && got !== 'webgl') throw new Error('no graphics in workers');
        for (let n = !roomy ? 1 : mode === 'face' ? 2 : Math.max(2, Math.min(6, Math.floor((navigator.hardwareConcurrency || 4) / 2))); p.workers.length < n;) p.workers.push(newWorker(p));
        return { how: got, drop, clear: () => { for (const j of p.line.splice(0)) j.no(new Error(STOPPED)); }, look: (blob, close) => { p.used = true; return ask(p, { blob, close }); }, describe: (faces) => ask(p, { faces }),
          // Phones: what looking for faces left in the graphics memory would slow the comparing down, so a new worker does that.
          fresh() { if (roomy || !p.used || p.closed || p.workers.some((x) => x.busy.size)) return; p.used = false; for (const x of p.workers) x.on.terminate(); p.workers = p.workers.map(() => newWorker(p)); } };
      } catch { drop(); }
      // Older browsers: one photo after the other, in the page itself.
      if (!window.PtpFaces?.find) await script('/face-core.js' + PARTS);
      if (mode === 'uniform' && !window.PtpUniforms) await script('/uniforms.js' + PARTS);
      const core = window.PtpFaces, tool = window[TOOLS[mode]], f = await tool.load(roomy); let line = Promise.resolve();
      return { how: mode === 'face' ? core.graphics() : '', drop() {}, clear() {}, fresh() {}, describe: (x) => (line = line.catch(() => {}).then(async () => ({ got: await core.describe(f, x) }))), look: (blob, close) => (line = line.catch(() => {}).then(async () => {
        const pic = await createImageBitmap(blob).catch(() => null);
        if (!pic) return { unreadable: true };
        try { return { got: await tool.find(f, pic, core.parts(pic, close)) }; } finally { pic.close(); await wait(0); }
      })) };
    })().catch((e) => { delete pools[mode]; throw e; }));
  }
  let resting = 0;
  function rest() { clearTimeout(resting); resting = setTimeout(() => { for (const k of Object.keys(pools)) { pools[k].then((p) => p.drop(), () => {}); delete pools[k]; } }, 60000); } // gives the memory back
  const faceDistance = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s); };

  // Uniforms: 0 = the same colours in the same places, 1 = nothing in common. The numbers are square roots of how much there
  // is of each colour; their root is taken once more, so that a little of a colour (white or red trim) counts too, and not
  // only the main one. Measured on 300 players: of a team with other trim 4 to 13 in 100 still match, of one in another shade 6.
  const root = Float32Array.from({ length: 256 }, (_, i) => Math.sqrt(i));
  // Half of it is the top as it is in the photo (whole, upper and lower half), half only the clothes, cut out from what is
  // around them: that keeps wrestlers apart, who are half mat and skin. Uniforms saved or prepared before that go by the first half.
  const apart = (x, y) => { let s = 0, p = 0, q = 0; for (let i = 0; i < x.length; i++) { p += x[i]; q += y[i]; s += root[x[i]] * root[y[i]]; } return Math.sqrt(Math.max(0, 1 - s / (Math.sqrt(p * q) || 1))); };
  const EVEN = 0.55; // makes both ways give about the same numbers
  function uniformDistance(a, b) {
    const top = 0.6 * apart(a[0], b[0]) + 0.2 * apart(a[1], b[1]) + 0.2 * apart(a[2], b[2]);
    return a[3] && b[3] ? EVEN * (top + apart(a[3], b[3])) : top;
  }

  // The two ways to search. near: the lowest, highest and starting distance allowed (hundredths). The slider runs the other way: right is more alike.
  // byCount: where it starts with one, two, and three or more examples (more of them find more by themselves).
  const MODES = {
    face: { distance: faceDistance, near: [35, 65, 44], log: 'faces',
      looking: 'Looking for faces in this photo…', none: 'No face was found in this photo that is clear enough to compare. Try one where the face is larger and facing the camera.',
      note: 'Results are suggestions and can be wrong, so check them. Faces that are blurry or turned away are skipped. Faces are compared on this device only, and never sent anywhere. Saved faces stay on this device.' },
    uniform: { distance: uniformDistance, near: [14, 40, 28], byCount: [28, 26, 24], log: 'uniforms',
      looking: 'Looking for people in this photo…', none: 'No one was found in this photo. Try one where the players are larger.',
      note: 'This compares jersey colours, their shades and the trim, but teams that look alike, referees and fans can still match, so check the results. Everything is compared on this device only, and saved uniforms stay on it.' },
  };

  function create(app) {
    const { esc } = app;
    const t = document.createElement('template');
    t.innerHTML = `<div class="gate buy show-dlg studio-dlg wide faces" role="dialog" aria-modal="true" aria-label="Find a person or team" hidden><div class="gate-card">
      <button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2>Find a person or team</h2>
      <div class="st-body">
        <div class="fc-mode" role="group" aria-label="Search by"><button type="button" class="btn" data-mode="face">By face</button><button type="button" class="btn" data-mode="uniform">By uniform</button></div>
        <div class="fc-pick"><p data-hint></p><div class="fc-photo"><img alt="" draggable="false"><div class="fc-boxes"></div></div>
          <p class="fc-unclear" role="status" hidden></p></div>
        <div class="fc-albums" hidden><div class="fc-mode" role="group" aria-label="Teams and albums to choose from"></div><details><summary></summary><div class="cs-tools"><button type="button" class="link-btn" data-every>Tick all</button><button type="button" class="link-btn" data-noalbum>Clear ticks</button></div><div class="cs-list"></div></details></div>
        <div class="fc-saved"></div>
        <p class="fc-where"><span data-what></span> <b data-where></b></p>
        <label class="check fc-close" hidden><input type="checkbox" data-deep> <span data-inside></span></label>
        <label class="check fc-close"><input type="checkbox" data-close> <span data-small></span></label>
        <label class="check fc-agree" hidden><input type="checkbox" data-agree> <span>I confirm that I am the person I'm searching for, or their parent or guardian. This is recorded.</span></label>
        <div class="fc-res" hidden><div class="fc-tools"><label class="ed-slider"><span>Somewhat alike</span><span>Very alike</span><input type="range" step="1" data-near aria-label="How alike they must be, further right is more alike"></label><label class="fc-row">Per row <select data-row aria-label="Photos per row"></select></label>
          <button type="button" class="link-btn" data-all>Tick all</button><button type="button" class="link-btn" data-none>Clear ticks</button></div>
          <div class="fc-grid"></div>
          <div class="fc-act"><span data-n></span><button type="button" class="btn" data-favs title="Add the ticked photos to Favorites">★ <span><i>Add to </i>Favorites</span></button><button type="button" class="btn" data-list title="Add the ticked photos to a collection, or start a new one"><span><i>Add to </i>Collection…</span></button><select data-team aria-label="Team" data-staff></select><button type="button" class="btn" data-tag data-staff>Tag with team</button></div></div>
        <p class="hint" data-note></p>
      </div><div class="error" data-err role="alert"></div>
      <div class="so-foot"><span class="hint" data-say role="status"></span><button class="btn primary" type="button" data-go>Search</button></div></div></div>`;
    const d = t.content.firstElementChild, q = (s) => d.querySelector(s);
    document.body.append(d);
    let run = 0, item = null, faces = [], marks = new Map(), found = [], ticked = new Set(), busy = false, seen = 0, cancel = null;
    // marks: which of the people in the photo were clicked: true = look for them, false = the other team (uniforms only).
    // looked: people already found per photo, so that changing the examples doesn't mean going through the photos again.
    // Until the page is closed.
    let mode = 'face', folder = '', listing = null, packs = {}, left = 1, deep = false, picture = null, saved = [], using = new Map(); // saved: faces, or uniforms per team, kept on this device; using: the ones picked for this search (same true and false as marks)
    let lists = new Map(), ticks = new Set(), only = null; // of an event: the photos of the albums listed so far, the albums to search, and the teams to choose from (null: any)
    const originals = () => app.staff() || app.clean(); // Premium alone: always the copies (the server sees to it too)
    const looked = new Map(), M = () => MODES[mode];
    try { if (localStorage.getItem('ptp_find_by') === 'uniform') mode = 'uniform'; } catch { /* private mode */ }
    const say = (x) => { q('[data-say]').textContent = x; }, err = (x) => { q('[data-err]').textContent = x; };
    const start = () => { const mine = ++run; return () => mine === run && !d.hidden; };
    const halt = () => { cancel?.abort(); cancel = null; for (const p of Object.values(pools)) p.then((x) => x.clear(), () => {}); };
    function close() { d.hidden = true; run++; busy = false; halt(); rest(); lock(false); faces = []; found = []; ticked.clear(); marks.clear(); using.clear(); picture = null; q('.fc-grid').replaceChildren(); q('.fc-boxes').replaceChildren(); }
    q('[data-x]').addEventListener('click', close);
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
    d.addEventListener('contextmenu', (e) => { if (e.target.closest('img')) e.preventDefault(); });
    addEventListener('popstate', () => { if (!d.hidden) close(); });
    // Keys stay in this window, not the photo viewer underneath. (On window, so it comes before the other windows' keys.)
    addEventListener('keydown', (e) => {
      if (d.hidden || document.querySelector('.ms-pop')) return;
      if (e.key === 'Escape') { e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopImmediatePropagation();
    }, true);

    async function open(it) {
      close(); item = it; d.hidden = false; clearTimeout(resting);
      for (const x of d.querySelectorAll('[data-staff]')) x.hidden = !app.staff();
      // Only the folder that is open (or that the photo is in); the folders inside it when ticked.
      folder = it.folder ?? it.path.slice(0, Math.max(0, it.path.lastIndexOf('/')));
      lists = new Map(); chooseSet(it.at || 0); q('.fc-where').hidden = Boolean(it.albums);
      q('[data-what]').textContent = folder ? 'Searches this folder:' : 'Searches this album:';
      q('[data-where]').textContent = [app.links().find((l) => l.id === it.linkId)?.alias || '', ...folder.split('/').filter(Boolean)].join(' › ');
      q('.fc-photo').hidden = !it.path; // opened from an album: no photo, only saved faces and uniforms
      q('[data-team]').innerHTML = `<option value="">Pick a team…</option>${app.teams().map((x) => `<option>${esc(x)}</option>`).join('')}`;
      q('[data-list]').hidden = !app.canList();
      const img = q('.fc-photo img'), stage = document.querySelector('#lbStage img');
      img.src = stage?.src || '';
      listing = null; packs = {}; left = 1; q('[data-deep]').closest('label').hidden = true; q('[data-deep]').checked = false;
      if (!it.albums) listPhotos().catch(() => {}); // a search tries again
      await setMode(mode);
    }
    // Of an event, sets: [[name, album ids (the newest first), teams], …], for the visitor's picks and for all of it. The one
    // chosen decides which albums can be ticked and which teams' uniforms are offered: the teams picked, or else those that play in its albums.
    function chooseSet(at) {
      const box = q('.fc-albums');
      box.hidden = !item.sets; only = null; ticks = new Set();
      if (!item.sets) return;
      const [, ids, picked] = item.sets[at], all = ids.map((id) => app.links().find((l) => l.id === id)).filter(Boolean);
      item.albums = ids;
      if (picked?.length) only = picked;
      else if (all.every((l) => app.albumRealTeams(l).length === (l.teams || []).length)) only = all.flatMap(app.albumRealTeams); // otherwise some are for every team
      for (const l of all.slice(0, roomy ? 10 : 5)) ticks.add(l.id); // a few on a phone, as each has its own faces to load
      box.querySelector('.fc-mode').innerHTML = item.sets.map(([name], i) => `<button type="button" class="btn" data-set="${i}" aria-pressed="${i === at}">${esc(name)}</button>`).join('');
      box.querySelector('.cs-list').innerHTML = all.map((l) => `<label class="cs-row"><input type="checkbox" data-album="${esc(l.id)}"><span class="cs-name">${esc(l.alias)}</span><span class="cs-meta">${esc([l.date && new Date(`${l.date}T12:00:00`).toLocaleDateString('en-CA', { year: 'numeric', month: 'short', day: 'numeric' }), l.location].filter(Boolean).join(' · '))}</span></label>`).join('');
      paintTicks();
    }
    function paintTicks() {
      for (const b of q('.fc-albums').querySelectorAll('[data-album]')) b.checked = ticks.has(b.dataset.album);
      q('.fc-albums summary').innerHTML = `Albums to search: <b>${ticks.size} of ${item.albums.length}</b>${item.albums.length > 1 ? ' <small>press to choose; more take longer</small>' : ''}`;
    }
    const offered = (x) => !item.sets || mode === 'face' || ((!x.sport || same(x.sport, item.title)) && (!only || only.some((t) => same(t, x.name))));
    q('.fc-albums').addEventListener('change', (e) => { const id = e.target.dataset.album; if (!id) return; if (e.target.checked) ticks.add(id); else ticks.delete(id); paintTicks(); paintScope(); });
    q('.fc-albums').addEventListener('click', (e) => {
      const set = e.target.closest('[data-set]'), all = e.target.closest('[data-every]');
      if (busy) return;
      if (set) {
        chooseSet(Number(set.dataset.set));
        for (const i of [...using.keys()]) if (!offered(saved[i])) using.delete(i);
        if (using.size) drawBoxes(); else { q('[data-hint]').textContent = pickHint(); drawSaved(); paintScope(); }
        q(`[data-set="${set.dataset.set}"]`).focus();
      } else if (all || e.target.closest('[data-noalbum]')) { ticks = new Set(all ? item.albums : []); paintTicks(); paintScope(); }
    });
    // Without a photo: what there is to choose.
    function pickHint() {
      if (saved.some(offered)) return mode === 'uniform' ? 'Pick one or more saved uniforms to look for.' : 'Pick one or more saved faces to look for.';
      if (saved.length) return `None of your saved uniforms are for the teams in ${item.sets[item.albums === item.sets[0][1] ? 0 : 1][0]}. Open a photo of the team, press Find there, click one or more of its players and save their uniform.`;
      return mode === 'uniform' ? 'You have no saved uniforms yet. Open a photo of the team, press Find there, click one or more of its players and save their uniform.' : 'You have no saved faces yet. Open a photo of the person, press Find there, click their face and save it.';
    }
    // The photos of an album and its folders, each with what was found ahead of time (ready).
    async function listAlbum(id, inFolder = '', kinds = ['face', 'uniform']) {
      const l = app.links().find((x) => x.id === id), at = inFolder.toLowerCase(), query = new URLSearchParams({ id, path: inFolder }), ready = {};
      const prepared = async (kind) => { ready[kind] = await fetch(`/api/premium/faces?kind=${kind}&${query}`).then((x) => (x.ok ? x.json() : []), () => []); };
      const [r] = await Promise.all([fetch('/api/premium/media?' + query), ...kinds.map(prepared)]);
      if (!r.ok) throw new Error('Could not list the photos.');
      const all = (await r.json()).filter((x) => x.kind === 'image').map((x) => ({ ...x, linkId: id, album: l?.alias || '', albumDate: l?.date || '',
        inside: x.path.slice(0, Math.max(0, x.path.lastIndexOf('/'))).toLowerCase() !== at, ready: {} }));
      for (const kind of kinds) {
        const done = new Map(ready[kind].flatMap((p) => p.photos.map(([name, rev]) => [`${p.path}/${name}`, rev])));
        for (const x of all) x.ready[kind] = Boolean(x.rev) && done.get(x.path.toLowerCase()) === x.rev;
      }
      return { files: all, packs: ready };
    }
    // Every photo in the folder and the folders inside it, listed once per opening. Also shows the checkbox for the folders
    // inside: ticked as it was last time, and always when the folder has no photos of its own.
    function listPhotos() {
      const it = item;
      return (listing ||= (async () => {
        const { files: all, packs: ready } = await listAlbum(it.linkId, folder);
        if (item === it) {
          packs = ready; left = all.filter((x) => !x.ready.face).length; paintClose();
          const n = all.filter((x) => x.inside).length, own = all.length - n, box = q('[data-deep]');
          box.closest('label').hidden = !n; box.checked = n > 0 && (deep || !own);
          q('[data-inside]').textContent = `Include all the folders inside it (${n.toLocaleString()} more photo${n === 1 ? '' : 's'})`;
        }
        return all;
      })().catch((e) => { if (item === it) listing = null; throw e; }));
    }
    // No use where every photo's faces were found ahead of time (left: photos where they weren't).
    const paintClose = () => { q('[data-close]').closest('label').hidden = Boolean(item.albums) || (mode === 'face' && !left && !(roomy && originals())); };
    q('[data-deep]').addEventListener('change', (e) => { deep = e.target.checked; });
    async function setMode(to) {
      mode = to;
      try { localStorage.setItem('ptp_find_by', mode); } catch { /* private mode */ }
      const alive = start(), m = M(), near = q('[data-near]');
      saved = readSaved(); editing = null;
      busy = false; lock(false); faces = []; found = []; ticked.clear(); marks.clear(); err(''); ask();
      for (const b of d.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      [near.min, near.max] = m.near; near.value = m.near[0] + m.near[1] - m.near[2]; moved = false;
      q('[data-small]').textContent = `Look closer${roomy && originals() ? ', in the full-size originals' : ''} (slower${roomy && originals() ? ' and downloads much more' : ''}, finds smaller ${mode === 'face' ? 'faces' : 'players'})`; q('[data-note]').textContent = m.note; paintClose();
      q('.fc-res').hidden = true; q('.fc-unclear').hidden = true; q('.fc-boxes').replaceChildren(); using.clear(); q('.fc-saved').replaceChildren(); drawSaved();
      q('[data-go]').disabled = true; q('[data-go]').textContent = 'Search';
      if (!item.path) {
        say(''); paintScope();
        q('[data-hint]').textContent = pickHint();
        return;
      }
      q('[data-hint]').textContent = m.looking; say('Loading the search…');
      try {
        if (!picture) { const it = item, b = getPicture(item, () => !d.hidden && it === item), p = b.then((x) => createImageBitmap(x)); p.blob = b; picture = p; p.catch(() => { if (picture === p) picture = null; }); }
        const [f, pic, blob] = await Promise.all([pool(mode), picture, picture.blob]);
        if (!alive()) return;
        const { got } = await f.look(blob, true);
        if (!alive()) return;
        faces = got; say('');
        if (!faces.length && !using.size) { q('[data-hint]').textContent = m.none + (app.staff() && mode === 'face' ? ` (For the site owner: ${pic.width}×${pic.height}, ${f.how}.)` : ''); return; }
        faces.sort((a, b) => a.x - b.x);
        if (faces.length === 1 && !using.size) marks.set(0, true);
        drawBoxes();
      } catch (e) { if (alive()) { q('[data-hint]').textContent = ''; say(''); err(e.message); } }
    }
    // Visitors confirm each person they look for by face; picking another photo or person asks again.
    // A saved face was confirmed when it was saved.
    const mustAgree = () => mode === 'face' && !app.staff() && marks.size > 0;
    function ask() { q('[data-agree]').checked = false; q('.fc-agree').hidden = !mustAgree(); }
    q('[data-agree]').addEventListener('change', () => { paintScope(); drawSaved(); });

    // ---- saved faces and uniforms: { name, pic (a small picture), d: [several views] }, in this browser, per visitor.
    // A uniform's name is its team, and sport the event type (a school wears something else in each sport; ones saved before
    // that was asked have none). Its views (home, away, front, back) are packed as text to take less room.
    const KEY = () => `ptp_${mode === 'face' ? 'faces' : 'uniforms'}_${app.who()}`, MOST = { face: 30, uniform: 50 }, VIEWS = { face: 8, uniform: 12 };
    // p: a small picture of each view, in the same order; '' for views saved before pictures were kept (the first is the profile picture).
    const pics = (x) => x.d.map((_, i) => (x.p ? x.p[i] || '' : !i && x.d.length < VIEWS[mode] ? x.pic : ''));
    function snap(f, pic) {
      const c = document.createElement('canvas'), W = pic.width, H = pic.height, face = mode === 'face'; c.width = c.height = 72;
      const side = face ? Math.min(Math.max(f.w * W, f.h * H) * 1.4, W, H) : Math.min(f.w * W * 1.1, f.h * H, W, H), top = face ? (f.y + f.h / 2) * H - side / 2 : f.y * H;
      c.getContext('2d').drawImage(pic, Math.max(0, Math.min(W - side, (f.x + f.w / 2) * W - side / 2)), Math.max(0, Math.min(H - side, top)), side, side, 0, 0, 72, 72);
      return c.toDataURL('image/jpeg', 0.8);
    }
    // ---- the images of one saved face or team: take out, or choose the profile picture.
    let editing = null;
    const PEN = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM13 7l4 4"/></svg>';
    const chipEnd = (i, name, forget) => `<button type="button" data-edit="${i}" aria-expanded="${editing === saved[i]}" aria-label="Edit the images of ${name}" title="Edit images">${PEN}</button><button type="button" data-forget="${i}" aria-label="Forget ${name}" title="${forget}">×</button>`;
    function editor() {
      const x = editing;
      if (!x || !saved.includes(x)) return '';
      const name = esc(label(x)), what = mode === 'face' ? 'face' : 'uniform', list = pics(x), main = list.indexOf(x.pic);
      return `<div class="fc-edit" role="group" aria-label="Images of ${name}"><div class="fc-edit-top"><b>Images of ${name}</b><button type="button" class="btn" data-done>Done</button></div>
        <div class="fc-views">${list.map((p, i) => `<span class="fc-view${i === main ? ' main' : ''}"><button type="button" data-main="${i}"${p ? '' : ' disabled'} aria-pressed="${i === main}" aria-label="Use image ${i + 1} as the profile picture" title="${p ? 'Use as the profile picture' : 'Saved before pictures were kept'}">${p ? `<img alt="" src="${esc(p)}">` : `<i>${i + 1}<small>No picture</small></i>`}</button>${list.length > 1 ? `<button type="button" data-drop="${i}" aria-label="Remove image ${i + 1}" title="Remove this image">×</button>` : ''}</span>`).join('')}</div>
        <p class="hint">Press an image to make it the profile picture. Press × to remove one that is blurry or wrong, as searches compare with all of them. To add more, open another photo, press the ${what === 'face' ? "person's face" : 'player'} and save it to ${name}.</p>
        <button type="button" class="link-btn" data-own>Use a picture from this device as the profile picture</button><input type="file" accept="image/*" data-ownfile hidden></div>`;
    }
    function keepEdit(text, focus) {
      if (!writeSaved()) { saved = readSaved(); editing = null; using.clear(); return drawBoxes(); }
      err(''); drawSaved(); q(focus)?.focus(); app.notice(text);
    }
    async function ownPicture(file) {
      const x = editing, pic = await createImageBitmap(file).catch(() => null);
      if (!pic) return err('This picture can\'t be opened. Try a JPEG or PNG.');
      if (editing !== x || d.hidden) return pic.close();
      x.p = pics(x); x.pic = snap({ x: 0, y: 0, w: 1, h: 1 }, pic); pic.close();
      keepEdit('Profile picture changed.', '[data-own]');
    }
    q('.fc-saved').addEventListener('change', (e) => { const f = e.target.matches('[data-ownfile]') && e.target.files[0]; if (f && editing && !busy) ownPicture(f); });
    q('.fc-saved').addEventListener('click', (e) => {
      const b = e.target.closest('[data-edit], [data-done], [data-main], [data-drop], [data-own]');
      if (!b || busy) return;
      const s = b.dataset, x = editing;
      if ('edit' in s) { editing = editing === saved[s.edit] ? null : saved[s.edit]; drawSaved(); q(editing ? '[data-done]' : `[data-edit="${s.edit}"]`)?.focus(); return; }
      if (!x) return;
      if ('done' in s) { const i = saved.indexOf(x); editing = null; drawSaved(); q(`[data-edit="${i}"]`)?.focus(); return; }
      if ('own' in s) return q('[data-ownfile]').click();
      x.p = pics(x);
      if ('main' in s) { x.pic = x.p[s.main]; return keepEdit('Profile picture changed.', `[data-main="${s.main}"]`); }
      const i = Number(s.drop);
      if (x.d.length < 2 || !confirm(`Remove this image of ${label(x)}? Searches will no longer use it.`)) return;
      const [gone] = x.p.splice(i, 1); x.d.splice(i, 1);
      if (gone && gone === x.pic) x.pic = x.p.find(Boolean) || gone;
      keepEdit('Image removed.', '[data-done]');
    });
    const readSaved = () => { try { return JSON.parse(localStorage.getItem(KEY())) || []; } catch { return []; } };
    const packed = (d) => d.map((part) => btoa(String.fromCharCode(...part))), unpacked = (d) => d.map((part) => Uint8Array.from(atob(part), (x) => x.charCodeAt(0)));
    // The teams a uniform can be saved for: the album's own, or every team when the album has all of them (or none listed).
    function albumTeams() {
      if (item.albums) return app.teams();
      const l = app.links().find((x) => x.id === item.linkId), own = app.albumRealTeams(l), every = (l?.teams || []).length > own.length;
      return own.length && !every ? [...own].sort((a, b) => a.localeCompare(b)) : app.teams();
    }
    const same = (a, b) => (a || '').trim().toLowerCase() === (b || '').trim().toLowerCase();
    const savedFor = (name, sport) => saved.find((x) => same(x.name, name) && same(x.sport, sport));
    const label = (x) => (x.sport ? `${x.name} · ${x.sport}` : x.name);
    const albumSport = () => (item.albums ? item.title : app.links().find((x) => x.id === item.linkId)?.eventType || '').trim();
    // Every event type on the site, once each, however it was typed.
    const sports = () => [...new Map([...app.links().map((l) => (l.eventType || '').trim()), albumSport()].filter(Boolean).map((t) => [t.toLowerCase(), t])).values()].sort((a, b) => a.localeCompare(b));
    function writeSaved() { try { localStorage.setItem(KEY(), JSON.stringify(saved)); return true; } catch { err('This browser would not store it (private browsing, or its storage is full).'); return false; } }
    function drawSaved() {
      if (d.hidden) return;
      if (mode === 'uniform') return drawUniforms();
      const box = q('.fc-saved'), typed = q('[data-name]')?.value || '', to = saved.some((x) => x.name === q('[data-person]')?.value) ? q('[data-person]').value : '', can = marks.size && (app.staff() || q('[data-agree]').checked);
      box.hidden = !(saved.length || marks.size);
      box.innerHTML = (saved.length ? `<span class="fc-lab">Saved faces</span>${saved.map((x, i) => `<span class="fc-face${using.has(i) ? ' on' : ''}"><button type="button" data-use="${i}" aria-pressed="${using.has(i)}" title="Look for ${esc(x.name)}"><img alt="" src="${esc(x.pic)}">${esc(x.name)} <small title="Faces saved for ${esc(x.name)}">${x.d.length}</small></button>${chipEnd(i, esc(x.name), 'Forget this face')}</span>`).join('')}${editor()}` : '')
        + (marks.size ? `<form class="fc-new">${saved.length ? `<select data-person aria-label="Save this face to"><option value="">New person…</option>${saved.map((x) => `<option value="${esc(x.name)}"${x.name === to ? ' selected' : ''}>Add to ${esc(x.name)}</option>`).join('')}</select>` : ''}<input type="text" data-name maxlength="40" placeholder="Name of this person" aria-label="Name of this person" value="${esc(typed)}"${to ? ' hidden' : ''}><button type="submit" class="btn"${can ? '' : ' disabled title="Tick the confirmation first"'}>Save face</button></form>` : '');
      for (const x of box.querySelectorAll('button, input, select')) if (busy) x.disabled = true;
    }
    // The teams of the open album come first. Clicking one: look for it, then the other team (red), then neither.
    function drawUniforms() {
      const box = q('.fc-saved'), teams = albumTeams(), was = q('[data-for]')?.value || '', any = [...marks.values()].includes(true);
      // The album's own event type, unless another was picked in this album.
      const old = q('[data-sport]'), sport = old && old.dataset.sport === item.linkId ? old.value : albumSport();
      const here = (x) => (teams.some((n) => same(n, x.name)) ? (same(x.sport, albumSport()) ? 2 : 1) : 0);
      const to = teams.includes(was) ? was : teams.length === 1 ? teams[0] : '';
      const list = saved.map((x, i) => [x, i]).filter(([x]) => offered(x));
      box.hidden = !(list.length || any);
      box.innerHTML = (list.length ? `<span class="fc-lab">Saved uniforms</span>${list.sort((a, b) => here(b[0]) - here(a[0]) || label(a[0]).localeCompare(label(b[0]))).map(([x, i]) => { const v = using.get(i), name = esc(label(x));
        return `<span class="fc-face${v ? ' on' : v === false ? ' on other' : ''}"><button type="button" data-use="${i}" aria-pressed="${using.has(i)}" aria-label="${name}${v === false ? ', other team' : ''}" title="${v ? 'Click again to mark it as the other team' : v === false ? 'The other team: click to clear' : `Look for ${name}`}"><img alt="" src="${esc(x.pic)}">${name} <small title="Uniforms saved for ${name}">${x.d.length}</small></button>${chipEnd(i, name, 'Forget these uniforms')}</span>`; }).join('')}${list.some(([x]) => x === editing) ? editor() : ''}` : '')
        + (any ? `<form class="fc-new"><select data-for aria-label="Team this uniform belongs to"><option value="">Pick the team…</option>${teams.map((x) => { const n = savedFor(x, sport)?.d.length; return `<option value="${esc(x)}"${x === to ? ' selected' : ''}>${esc(x)}${n ? ` (${n} saved)` : ''}</option>`; }).join('')}</select><select data-sport="${esc(item.linkId)}" aria-label="Event type this uniform is for"><option value="">Pick the event type…</option>${sports().map((x) => `<option value="${esc(x)}"${same(x, sport) ? ' selected' : ''}>${esc(x)}</option>`).join('')}</select><button type="submit" class="btn"${to && sport ? '' : ' disabled'}>Save uniform${[...marks.values()].filter(Boolean).length > 1 ? 's' : ''}</button></form>` : '');
      for (const x of box.querySelectorAll('button, select')) if (busy) x.disabled = true;
    }
    async function saveUniforms() {
      const team = q('[data-for]').value, sport = q('[data-sport]').value, picks = [...marks].filter(([, yes]) => yes).map(([i]) => faces[i]), alive = () => !d.hidden && mode === 'uniform', it = item;
      if (busy || !team || !sport || !picks.length || !picture) return;
      let x = savedFor(team, sport);
      if (!x && saved.length >= MOST.uniform) return err(`You can save up to ${MOST.uniform} teams, counting each event type. Forget one first.`);
      err('');
      const pic = await picture.catch(() => null);
      if (!pic || !alive() || it !== item) return;
      if (!x) {
        saved.push(x = { name: team, sport, pic: snap(picks[0], pic), d: [], p: [] });
      }
      const all = [...x.d.map((v) => JSON.stringify(v))], small = pics(x); let n = 0;
      for (const f of picks) { const v = JSON.stringify(packed(f.d)); if (!all.includes(v)) { all.push(v); small.push(snap(f, pic)); n++; } } // the same player saved twice counts once
      x.d = all.slice(-VIEWS.uniform).map((v) => JSON.parse(v)); x.p = small.slice(-VIEWS.uniform);
      if (!writeSaved()) { saved = readSaved(); using.clear(); return drawBoxes(); }
      drawSaved();
      app.notice(n ? `${label(x)}: ${x.d.length} uniform${x.d.length === 1 ? '' : 's'} saved on this device. Add the front, side and back, and the away uniform, from other photos.` : `Already saved for ${label(x)}.`);
    }
    q('.fc-saved').addEventListener('click', (e) => {
      const use = e.target.closest('[data-use]'), forget = e.target.closest('[data-forget]');
      if (busy || !(use || forget)) return;
      if (forget) {
        const i = Number(forget.dataset.forget);
        if (!confirm(mode === 'uniform' ? `Forget every uniform saved for ${label(saved[i])} on this device?` : `Forget ${saved[i].name} and every face saved for them on this device?`)) return;
        saved.splice(i, 1); editing = null; using.clear(); writeSaved();
      } else if (mode === 'uniform') { const i = Number(use.dataset.use); if (!using.has(i)) using.set(i, true); else if (using.get(i)) using.set(i, false); else using.delete(i);
      } else { const i = Number(use.dataset.use); if (using.has(i)) using.delete(i); else using.set(i, true); marks.clear(); ask(); }
      drawBoxes(); if (use) q(`[data-use="${use.dataset.use}"]`)?.focus();
    });
    q('.fc-saved').addEventListener('change', (e) => { if (e.target.matches('[data-for], [data-sport]')) { const which = e.target.matches('[data-for]') ? '[data-for]' : '[data-sport]'; drawSaved(); q(which)?.focus(); } else if (e.target.matches('[data-person]')) { drawSaved(); q(e.target.value ? '[data-person]' : '[data-name]')?.focus(); } });
    q('.fc-saved').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (mode === 'uniform') return saveUniforms();
      const name = q('[data-person]')?.value || q('[data-name]').value.trim(), i = [...marks.keys()][0], f = faces[i], alive = () => !d.hidden && marks.has(i);
      if (busy || !f || !picture) return;
      if (!name) return q('[data-name]').focus();
      const must = mustAgree(), old = saved.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (must && !q('[data-agree]').checked) return;
      if (f.clear === false && !confirm("This face is blurry or turned away. Saving it would make searches for this person find more wrong people. Save it anyway?")) return;
      if (old && Math.min(...old.d.map((x) => faceDistance(x, f.d))) > 0.6 && !confirm(`This face doesn't look much like the ones saved for ${old.name}. Add it anyway?`)) return;
      if (!old && saved.length >= MOST.face) return err(`You can save up to ${MOST.face} people. Forget one first.`);
      err('');
      try { await app.sendJson('/api/premium/log', 'POST', { kind: 'face_saved', id: item.linkId, path: item.path, ...(must ? { confirmed: true } : {}) }); } catch (x) { if (must) return err(x.message); }
      const pic = await picture.catch(() => null);
      if (!pic || !alive()) return;
      const view = Array.from(f.d, (v) => Math.round(v * 1e4) / 1e4);
      const small = snap(f, pic);
      if (old) { old.p = [...pics(old), small].slice(-VIEWS.face); old.d = [...old.d, view].slice(-VIEWS.face); } else saved.push({ name, pic: small, d: [view], p: [small] });
      if (!writeSaved()) { saved = readSaved(); editing = null; using.clear(); return drawSaved(); }
      q('[data-name]').value = ''; drawSaved();
      app.notice(old ? `Added to ${old.name}: ${old.d.length} face${old.d.length === 1 ? '' : 's'} saved. A few different angles make the search more reliable.` : `${name} is saved on this device. You can look for them in any album, and add more of their faces from other photos.`);
    });
    function paintScope() {
      q('.fc-agree').hidden = !mustAgree();
      q('[data-go]').disabled = !busy && (!ready() || (item.sets && !ticks.size) || (mustAgree() && !q('[data-agree]').checked));
    }

    // The face picked is a poor one to search with: it would match all sorts of people.
    const UNCLEAR = "This face is blurry or turned away, so the search may find the wrong people. A photo where it's sharper and facing the camera works better.";
    const pickedUnclear = () => mode === 'face' && [...marks.keys()].some((i) => faces[i]?.clear === false);
    function drawBoxes() {
      const any = [...marks.values()].includes(true), names = [...using].filter(([, yes]) => yes).map(([i]) => label(saved[i]));
      q('[data-hint]').textContent = mode === 'uniform' ? (any ? `Looking for ${names.length ? `${names.join(' or ')}, and ` : ''}the uniforms marked. Click more players on the team to improve it, or click one twice to mark the other team (red).` : names.length ? `Looking for ${names.join(' or ')}. Click a saved uniform twice to mark it as the other team (red).` : item.path ? 'Click one or more players on the team to look for.' : 'Pick one or more saved uniforms to look for.')
        : names.length ? `Looking for ${names.join(' or ')}.` : !item.path ? 'Pick one or more saved faces to look for.' : !any ? 'Click the person to look for.' : faces.length > 1 ? 'Looking for the person marked. Click another to change.' : 'Looking for this person.';
      q('.fc-boxes').innerHTML = [...faces.keys()].sort((a, b) => faces[b].w * faces[b].h - faces[a].w * faces[a].h).map((i) => [faces[i], i]) // the smallest on top, so each can be clicked
        .map(([f, i]) => `<button type="button" data-face="${i}"${marks.get(i) === false ? ' class="other"' : ''} aria-pressed="${marks.has(i)}" aria-label="Person ${i + 1} from the left${marks.get(i) === false ? ', other team' : ''}" style="left:${f.x * 100}%;top:${f.y * 100}%;width:${f.w * 100}%;height:${f.h * 100}%"></button>`).join('');
      q('.fc-unclear').hidden = !pickedUnclear(); q('.fc-unclear').textContent = UNCLEAR;
      drawSaved(); paintScope();
    }
    q('.fc-boxes').addEventListener('click', (e) => { const b = e.target.closest('[data-face]'); if (!b || busy) return;
      const i = Number(b.dataset.face);
      if (mode === 'face') { const other = !marks.has(i); marks.clear(); marks.set(i, true); using.clear(); if (other) ask(); } else if (!marks.has(i)) marks.set(i, true); else if (marks.get(i)) marks.set(i, false); else marks.delete(i);
      drawBoxes(); q(`[data-face="${i}"]`)?.focus();
    });
    q('.fc-mode').addEventListener('click', (e) => { const to = e.target.closest('[data-mode]')?.dataset.mode; if (to && to !== mode) setMode(to); });
    // What to look for: { d, yes }.
    const examples = () => [...marks].map(([i, yes]) => ({ d: faces[i].d, yes })).concat([...using].flatMap(([i, yes]) => saved[i].d.map((x) => ({ d: mode === 'uniform' ? unpacked(x) : x, yes }))));
    const ready = () => examples().some((x) => x.yes);
    q('[data-go]').addEventListener('click', () => { if (busy) stop('Stopped. '); else search(); });
    function stop(text) { run++; busy = false; halt(); q('[data-go]').textContent = 'Search again'; say(`${text}${total()}`); lock(false); }
    const total = () => `${shown().length} photo${shown().length === 1 ? '' : 's'} found in ${seen.toLocaleString()} looked at.`;
    const lock = (on) => { for (const x of d.querySelectorAll('[data-close], [data-deep], [data-agree], [data-set], [data-album]')) x.disabled = on; drawSaved(); };
    async function search() {
      const alive = start(), m = M(), want = examples(), look = !item.albums && q('[data-close]').checked;
      if (m.byCount && !moved) q('[data-near]').value = m.near[0] + m.near[1] - m.byCount[Math.min(m.byCount.length, want.filter((x) => x.yes).length) - 1];
      q('.fc-albums details').open = false; // room for the results
      busy = true; seen = 0; found = []; ticked.clear(); err(''); lock(true);
      q('[data-go]').textContent = 'Stop'; q('.fc-res').hidden = false; drawResults(); say('Listing the photos…');
      const must = mode === 'face' && !app.staff(), log = app.sendJson('/api/premium/log', 'POST', { kind: m.log, ...(item.albums ? { event: item.title, albums: ticks.size } : { id: item.linkId, path: item.path || folder }), ...(using.size ? { saved: true } : {}), ...(mode === 'face' && !app.staff() ? { confirmed: using.size > 0 || q('[data-agree]').checked } : {}) });
      try { await log; } catch (e) { if (must) { if (alive()) { stop(''); err(e.message); } return; } } // no search without the confirmation on record
      if (!alive()) return;
      let failed = 0;
      try {
        let f = mode === 'face' ? await pool(mode) : null; // uniforms: only when there are photos to look at
        if (!alive()) return;
        const { signal } = cancel = new AbortController();
        const memo = (x, close = look) => `${m.log}|${x.linkId}|${x.path}|${x.rev}|${close}`;
        const known = (x) => looked.get(memo(x, true)) || (look ? null : looked.get(memo(x)));
        // One album (or folder) with everything in it, or the albums of an event, one after the other: there only the
        // photos prepared ahead of time, as the slow way would take hours.
        const queue = item.albums ? item.albums.filter((id) => ticks.has(id)) : [null], many = item.albums ? queue.length : 0;
        const get = (id) => { const k = `${mode}|${id}`; if (!lists.has(k)) { const p = listAlbum(id, '', [mode]); lists.set(k, p); p.catch(() => lists.delete(k)); } return lists.get(k); };
        let skipped = 0, lost = 0;
        for (const [nth, id] of queue.entries()) {
        const lead = many ? `Album ${nth + 1} of ${many} · ` : '';
        let files, packsNow = packs;
        if (id) {
          say(`${lead}listing the photos…`);
          const mine = get(id); if (queue[nth + 1]) get(queue[nth + 1]).catch(() => {}); // the next one meanwhile
          const got = await mine.catch(() => null);
          if (!alive()) return;
          if (!got) { lost++; continue; }
          if (many > 20) lists.delete(`${mode}|${id}`); // not tens of thousands of photos in memory
          packsNow = got.packs; files = got.files.filter((x) => x.ready[mode] || known(x)); skipped += got.files.length - files.length;
        } else { files = (await listPhotos()).filter((x) => !x.inside || q('[data-deep]').checked); packsNow = packs; }
        if (!alive()) return;
        let i = 0, done = 0, fresh = 0;
        // How close the closest one in a photo is, leaving out those that look more like the other team.
        const judge = (x, got) => {
          seen++;
          let far = 9;
          for (const o of got) {
            if (o.clear === false) continue; // too unclear to compare
            const to = (yes) => Math.min(9, ...want.filter((w) => w.yes === yes).map((w) => m.distance(w.d, o.d))), v = to(true);
            if (v < far && v < to(false)) far = v;
          }
          if (far <= m.near[1] / 100) { found.push({ ...x, far, key: `${x.linkId}|${x.path}` }); return true; }
          return false;
        };
        const remember = (x, got) => { if (looked.size >= 4000) looked.delete(looked.keys().next().value); looked.set(memo(x), got); };
        // Photos whose faces or uniforms were found ahead of time go first: only the comparing is left. (Not when asked to look
        // closer, if that finds more: faces were looked for that way already, but not in the originals.)
        let slow = files;
        if (mode === 'face' ? !(look && roomy && originals()) : !look) {
          const by = new Map(files.filter((x) => x.ready[mode] && !known(x)).map((x) => [x.path.toLowerCase(), x])), line = (packsNow[mode] || []).filter((p) => p.photos.some(([n]) => by.has(`${p.path}/${n}`)));
          const after = new Set(), total = by.size;
          const compare = async (group) => {
            const pics = group.flatMap((g) => g.pics);
            let d;
            for (let n = 0; !d; n++) try { d = !pics.length ? [] : f ? (await f.describe(pics)).got : pics.map(expand); } catch { if (n >= 2 || !alive()) return; } // searched the slow way
            if (!alive()) return;
            let n = 0, any = false;
            for (const { x, pics: own } of group) { const got = own.map(() => ({ d: d[n++], clear: true })); remember(x, got); after.add(x); any = judge(x, got) || any; done++; }
            if (any) drawResults();
            say(`${lead}${done.toLocaleString()} of ${files.length.toLocaleString()} photos searched`);
          };
          if (total) f?.fresh();
          if (total) say(`${lead}0 of ${files.length.toLocaleString()} photos searched`);
          const jobs = [];
          await Promise.all(Array.from({ length: 3 }, async () => {
            while (line.length && alive()) {
              const p = line.shift(), got = await getPack({ id: id || item.linkId, path: p.path, pack: p.id, kind: mode }, alive, signal);
              let group = [], n = 0;
              for (const g of got) {
                const x = by.get(`${p.path}/${g.name}`);
                if (!x || x.rev !== g.rev) continue;
                group.push({ x, pics: g.pics }); n += g.pics.length;
                if (n >= 24) { jobs.push(compare(group)); group = []; n = 0; }
              }
              if (group.length) jobs.push(compare(group));
              if (jobs.length > 8) await Promise.all(jobs.splice(0, 4)); // not every pack in memory at once
            }
          }));
          await Promise.all(jobs);
          if (!alive()) return;
          slow = files.filter((x) => !after.has(x));
          if (id) { const n = slow.length; slow = slow.filter((x) => known(x)); skipped += n - slow.length; done += n - slow.length; }
        }
        if (!f && slow.some((x) => !known(x))) f = await pool(mode);
        if (!alive()) return;
        const t0 = Date.now(), tell = () => {
          const secs = (Date.now() - t0) / 1000 / Math.max(1, fresh) * (files.length - done);
          say(`${lead}${done.toLocaleString()} of ${files.length.toLocaleString()} photos searched${fresh > 9 && done < files.length ? ` (${secs > 90 ? `about ${Math.round(secs / 60)} min` : `${Math.ceil(secs)} s`} left)` : ''}`);
        };
        tell();
        // Many photos are on their way at once; the workers take each as it arrives.
        const lane = async () => {
          while (i < slow.length && alive()) {
            const x = slow[i++];
            try {
              let got = known(x);
              if (!got) {
                const full = roomy && look && originals();
                let r = await f.look(await getPicture(x, alive, full, signal), look);
                if (r.unreadable && full) r = await f.look(await getPicture(x, alive, false, signal), look); // a kind of file browsers can't open
                if (!alive()) return;
                if (!r.got) throw new Error('unreadable');
                got = r.got.map((o) => ({ d: o.d, clear: o.clear }));
                remember(x, got); fresh++;
              } else if (done % 20 === 0) await wait(0); // lets the page breathe
              if (!alive()) return;
              if (judge(x, got)) drawResults();
            } catch { if (!alive()) return; failed++; }
            done++; tell();
          }
        };
        await Promise.all(Array.from({ length: AT_ONCE }, lane));
        if (!alive()) return;
        }
        stop(`Done${failed ? `; ${failed} could not be loaded` : ''}${lost ? `; ${lost} album${lost === 1 ? '' : 's'} could not be opened` : ''}${skipped ? `; ${skipped.toLocaleString()} photo${skipped === 1 ? ' isn\'t' : 's aren\'t'} ready for quick search yet, so search ${skipped === 1 ? 'its' : 'their'} album by itself` : ''}. `);
      } catch (e) { if (alive()) { stop(''); err(e.message); } }
    }
    let moved = false; // the slider, by hand
    const limit = () => (M().near[0] + M().near[1] - Number(q('[data-near]').value)) / 100;
    const shown = () => found.filter((x) => x.far <= limit()).sort((a, b) => a.far - b.far);
    const picked = () => shown().filter((x) => ticked.has(x.key));
    // Photos per row: 1–5, or 1–3 on a narrow screen, remembered on this device. One or two per row are big enough to need
    // the viewer's preview, which comes with the watermark in it; the small one gets it drawn over it here.
    const narrow = matchMedia('(max-width: 760px)'), most = () => (narrow.matches ? 3 : 5);
    let row = 0;
    try { const n = Number(localStorage.getItem('ptp_find_row')); if (n >= 1 && n <= 5) row = n; } catch { /* private mode */ }
    const perRow = () => Math.min(row || (narrow.matches ? 2 : 5), most());
    function setPic(n, x) {
      const big = perRow() <= 2, size = big ? 'w1024h768' : 'w256h256', img = n.querySelector('.thumb img');
      if (img.dataset.size === size) return;
      img.dataset.size = size;
      n.querySelector('.thumb').classList.toggle('wm', !big && !app.clean());
      img.src = '/api/dropbox/thumb?' + new URLSearchParams({ id: x.linkId, path: x.path, size, v: x.rev || '', ...(!big ? { p: '1' } : app.clean() ? { u: '1' } : {}) });
    }
    function drawRow() {
      const grid = q('.fc-grid'), body = q('.st-body'), pick = q('[data-row]'), top = body.getBoundingClientRect().top;
      const first = [...grid.children].find((n) => n.getBoundingClientRect().bottom > top), was = first?.getBoundingClientRect().top; // the photo at the top stays there
      pick.innerHTML = Array.from({ length: most() }, (_, i) => `<option>${i + 1}</option>`).join('');
      pick.value = String(perRow());
      grid.style.setProperty('--row', perRow());
      grid.classList.toggle('one', perRow() === 1);
      for (const n of grid.children) { const x = found.find((y) => y.key === n.dataset.key); if (x) setPic(n, x); }
      if (first && was < top) body.scrollTop += first.getBoundingClientRect().top - top;
    }
    q('[data-row]').addEventListener('change', (e) => {
      row = Number(e.target.value);
      try { localStorage.setItem('ptp_find_row', String(row)); } catch { /* private mode */ }
      drawRow();
    });
    narrow.addEventListener('change', drawRow);
    drawRow();
    function drawResults() {
      const list = shown(), grid = q('.fc-grid');
      const have = new Map([...grid.children].map((n) => [n.dataset.key, n]));
      for (const n of [...grid.children]) if (!list.some((x) => x.key === n.dataset.key)) n.remove();
      list.forEach((x, i) => {
        let n = have.get(x.key);
        if (!n) {
          const folder = x.path.slice(0, x.path.lastIndexOf('/')), h = new URLSearchParams({ a: x.linkId, ...(folder ? { p: folder } : {}), f: x.path });
          n = document.createElement('div'); n.className = 'fc-tile'; n.dataset.key = x.key;
          n.innerHTML = `<label><span class="thumb"><img alt="" loading="lazy" draggable="false"></span><input type="checkbox" aria-label="Select ${esc(x.name)}"></label>
            <a href="${location.pathname === '/classic' ? '/classic' : '/view'}#${esc(h.toString())}" target="_blank" rel="noopener" title="${esc(`${x.album} · ${x.name}`)}">Open ↗</a><small>${item.albums ? `${esc(x.album)}<br>` : ''}${esc(x.name)}</small>${app.starBtn(x.key, x.name, 'tile-fav')}`;
          setPic(n, x);
        }
        n.querySelector('input').checked = ticked.has(x.key);
        if (grid.children[i] !== n) grid.insertBefore(n, grid.children[i] || null);
      });
      paintPicked();
    }
    function paintPicked() { const n = picked().length; q('[data-n]').textContent = `${n} ticked`; q('[data-tag]').disabled = !n || !q('[data-team]').value; q('[data-list]').disabled = q('[data-favs]').disabled = !n; }
    q('.fc-grid').addEventListener('change', (e) => { const k = e.target.closest('.fc-tile')?.dataset.key; if (!k) return; if (e.target.checked) ticked.add(k); else ticked.delete(k); paintPicked(); });
    q('[data-near]').addEventListener('input', () => { moved = true; drawResults(); if (!busy) say(total()); });
    q('[data-all]').addEventListener('click', () => { for (const x of shown()) ticked.add(x.key); drawResults(); });
    q('[data-none]').addEventListener('click', () => { ticked.clear(); drawResults(); });
    q('[data-team]').addEventListener('change', paintPicked);
    q('.fc-grid').addEventListener('click', (e) => {
      const star = e.target.closest('[data-fav]'), x = star && found.find((y) => y.key === star.dataset.fav);
      if (x) app.toggleFav(x.key, x);
    });
    q('[data-favs]').addEventListener('click', async () => {
      const items = picked(), btn = q('[data-favs]'), many = (n) => `${n} photo${n === 1 ? '' : 's'}`;
      if (!items.length) return;
      btn.disabled = true; err('');
      try {
        const n = await app.addFavs(items), had = items.length - n;
        app.notice(n ? `Added ${many(n)} to Favorites.${had ? ` ${had} already there.` : ''}` : `Already in Favorites: ${many(had)}.`);
      } catch (e) { if (!d.hidden) err(e.message); }
      if (!d.hidden) paintPicked();
    });
    q('[data-list]').addEventListener('click', (e) => app.pickLists(e.currentTarget, picked(), [])); // the list also offers “New collection…”
    q('[data-tag]').addEventListener('click', async () => {
      const team = q('[data-team]').value, items = picked(), btn = q('[data-tag]'), alive = () => !d.hidden, by = new Map();
      if (!team || !items.length) return;
      for (const x of items) { if (!by.has(x.linkId)) by.set(x.linkId, []); by.get(x.linkId).push(x); }
      btn.disabled = true; err('');
      let n = 0, already = 0; const bad = [];
      for (const [id, files] of by) {
        const teams = app.albumRealTeams(app.links().find((l) => l.id === id));
        if (teams.length && teams.length <= 2) { already += files.length; continue; } // every photo there counts as tagged
        for (let i = 0; i < files.length; i += 200) try {
          n += (await app.sendJson('/api/admin/tags/bulk', 'POST', { id, team, on: true, files: files.slice(i, i + 200).map((x) => ({ path: x.path, name: x.name, size: x.size, rev: x.rev })) })).changed || 0;
        } catch (e) { bad.push(e.message); }
      }
      app.tagged();
      if (!alive()) return;
      app.notice(`Tagged ${n} photo${n === 1 ? '' : 's'} with ${team}.${already ? ` ${already} skipped: their albums have only one or two teams, which already cover every photo.` : ''}`);
      if (bad.length) err(bad[0]);
      paintPicked();
    });
    return { open };
  }
  window.PtpFaces = { create };
})();

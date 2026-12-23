// Admins, power users and premium visitors: "Find a person or team" on an open photo, by face or by uniform (uniforms.js).
// Everything is compared inside this browser (public/vendor); nothing about a face is sent anywhere or saved, and it is
// all forgotten when the window closes. Visitors confirm that a face search is for themselves or their child (the server
// records it); only staff can tag what they find.
(() => {
  'use strict';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const MODELS = '/vendor/face-api';
  let engine = null;
  function loadEngine() {
    return (engine ||= (async () => {
      if (!window.faceapi) await new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = `${MODELS}/face-api.js`; s.onload = ok; s.onerror = () => { s.remove(); no(new Error('The face search could not be loaded. Please try again.')); };
        document.head.append(s);
      });
      const f = window.faceapi;
      try { await f.tf.setBackend('webgl'); } catch { await f.tf.setBackend('cpu'); }
      await f.tf.ready();
      await Promise.all([f.nets.ssdMobilenetv1.loadFromUri(MODELS), f.nets.faceLandmark68Net.loadFromUri(MODELS), f.nets.faceRecognitionNet.loadFromUri(MODELS)]);
      return f;
    })().catch((e) => { engine = null; throw e; }));
  }
  // `scan`: a plain copy for this only, for staff and Unlimited visitors: not shown, not stored. Premium alone compares the
  // same watermarked previews the viewer shows (`pre`). Neither counts as a view.
  let plain = false;
  const scanUrl = (f) => '/api/dropbox/thumb?' + new URLSearchParams({ id: f.linkId, path: f.path, size: 'w2048h1536', v: f.rev || '', ...(plain ? { scan: '1' } : { pre: '1' }) });
  async function getPicture(f, alive) {
    for (let n = 0; ; n++) {
      const r = await fetch(scanUrl(f)).catch(() => null);
      if (r?.ok) return createImageBitmap(await r.blob());
      if (n >= 3 || !alive()) throw new Error('This photo could not be loaded.');
      await wait((r?.status === 429 ? 4000 : 1200) * (n + 1)); // Dropbox turns away bursts
    }
  }
  const overlap = (a, b) => {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? w * h / Math.min(a.w * a.h, b.w * b.h) : 0;
  };
  // Every face in a picture: { x, y, w, h (fractions of the picture), d (what it is compared by) }. The whole picture is
  // looked at, then (close) its parts, enlarged: that finds the small faces in team and game photos.
  function parts(pic, close) {
    const W = pic.width, H = pic.height, side = Math.min(W, H), areas = [[0, 0, W, H]];
    if (close) {
      const s = Math.round(side * 0.66), xs = Math.max(2, Math.ceil(W / s)), ys = Math.max(2, Math.ceil(H / s));
      for (let j = 0; j < ys; j++) for (let i = 0; i < xs; i++) areas.push([Math.round((W - s) * i / (xs - 1)), Math.round((H - s) * j / (ys - 1)), s, s]);
    }
    return areas;
  }
  async function findFaces(f, pic, areas) {
    const W = pic.width, H = pic.height;
    const out = [], opts = new f.SsdMobilenetv1Options({ minConfidence: 0.45, maxResults: 60 });
    for (const [x, y, w, h] of areas) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(pic, x, y, w, h, 0, 0, w, h);
      for (const r of await f.detectAllFaces(c, opts).withFaceLandmarks().withFaceDescriptors()) {
        const b = r.detection.box, face = { x: (x + b.x) / W, y: (y + b.y) / H, w: b.width / W, h: b.height / H, d: r.descriptor };
        if (w < W && b.width > w * 0.6) continue; // in an enlarged part: such a big face shows in the whole picture, so this is an empty wall or floor
        if (b.width < 18 || out.some((o) => overlap(o, face) > 0.5)) continue; // too small to compare, or found already
        out.push(face);
      }
      c.width = c.height = 1;
    }
    return out;
  }
  const faceDistance = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s); };

  // The two ways to search. near: the slider's lowest, highest and starting value (hundredths), and where its words change.
  const MODES = {
    face: { load: loadEngine, find: findFaces, distance: faceDistance, near: [35, 65, 50, 44, 53], log: 'faces',
      looking: 'Looking for faces in this photo…', none: 'No face was found in this photo that is clear enough to compare. Try one where the face is larger and facing the camera.',
      note: 'Results are suggestions and can be wrong, so check them. Faces are compared on this device only, and nothing about them is saved.' },
    uniform: { load: () => window.PtpUniforms.load(), find: (...a) => window.PtpUniforms.find(...a), distance: (a, b) => window.PtpUniforms.distance(a, b), near: [15, 70, 42, 32, 48], log: 'uniforms',
      looking: 'Looking for people in this photo…', none: 'No one was found in this photo. Try one where the players are larger.',
      note: 'This compares jersey colours, so teams in similar colours, referees and fans can match too, so check the results. It works best one event at a time. Everything is compared on this device only.' },
  };

  function create(app) {
    const { esc } = app;
    const t = document.createElement('template');
    t.innerHTML = `<div class="gate buy show-dlg studio-dlg wide faces" role="dialog" aria-modal="true" aria-label="Find a person or team" hidden><div class="gate-card">
      <button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2>Find a person or team</h2>
      <div class="st-body">
        <div class="fc-mode" role="group" aria-label="Search by"><button type="button" class="btn" data-mode="face">By face</button><button type="button" class="btn" data-mode="uniform">By uniform</button></div>
        <div class="fc-pick"><p data-hint></p><div class="fc-photo"><img alt="" draggable="false"><div class="fc-boxes"></div></div>
          <div class="fc-kept"></div></div>
        <div class="so-row fc-opts"><label class="so-order">Look in<select data-scope></select></label><label class="check"><input type="checkbox" data-close checked> <span data-small></span></label></div>
        <div class="fc-filters" hidden><div class="cs-filters"></div><div class="cs-tools"><span data-count></span><button type="button" class="link-btn" data-nofilter>Clear filters</button></div></div>
        <label class="check fc-agree" hidden><input type="checkbox" data-agree> <span>I confirm that I am the person I'm searching for, or their parent or guardian. This is recorded with my search.</span></label>
        <div class="fc-res" hidden><div class="fc-tools"><label class="ed-slider"><span>How alike</span><output></output><input type="range" step="1" data-near aria-label="How alike they must be"></label>
          <button type="button" class="link-btn" data-all>Tick all</button><button type="button" class="link-btn" data-none>Clear ticks</button></div>
          <div class="fc-grid"></div>
          <div class="fc-act"><span data-n></span><select data-team aria-label="Team" data-staff></select><button type="button" class="btn" data-tag data-staff>Tag with team</button><button type="button" class="btn" data-list>Collection…</button></div></div>
        <p class="hint" data-note></p>
      </div><div class="error" data-err role="alert"></div>
      <div class="so-foot"><span class="hint" data-say role="status"></span><button class="btn primary" type="button" data-go>Search</button></div></div></div>`;
    const d = t.content.firstElementChild, q = (s) => d.querySelector(s);
    document.body.append(d);
    let run = 0, item = null, faces = [], marks = new Map(), found = [], ticked = new Set(), busy = false, seen = 0;
    // marks: which of the people in the photo were clicked: true = look for them, false = the other team (uniforms only).
    // kept: uniforms picked in other photos, { d, yes, colours, from }. looked: people already found per photo, so that
    // changing the examples doesn't mean going through the photos again. Uniforms only; faces are never kept.
    let mode = 'face', kept = [], picture = null;
    const looked = new Map(), M = () => MODES[mode];
    try { if (localStorage.getItem('ptp_find_by') === 'uniform') mode = 'uniform'; } catch { /* private mode */ }
    const say = (x) => { q('[data-say]').textContent = x; }, err = (x) => { q('[data-err]').textContent = x; };
    const start = () => { const mine = ++run; return () => mine === run && !d.hidden; };
    function close() { d.hidden = true; run++; busy = false; lock(false); faces = []; found = []; ticked.clear(); marks.clear(); picture = null; q('.fc-grid').replaceChildren(); q('.fc-boxes').replaceChildren(); }
    q('[data-x]').addEventListener('click', close);
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
    d.addEventListener('contextmenu', (e) => { if (e.target.closest('img')) e.preventDefault(); });
    addEventListener('popstate', () => { if (!d.hidden) close(); });
    // Keys stay in this window, not the photo viewer underneath. (On window, so it comes before the other windows' keys.)
    addEventListener('keydown', (e) => {
      if (d.hidden || document.querySelector('.ms-pop')) return;
      if (e.key === 'Escape') { e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopImmediatePropagation();
    }, true);

    const open1 = (l) => !(l.locked && !l.unlocked);
    async function open(it) {
      close(); item = it; d.hidden = false; plain = app.staff() || app.clean();
      for (const x of d.querySelectorAll('[data-staff]')) x.hidden = !app.staff();
      const links = app.links(), here = links.find((l) => l.id === it.linkId);
      q('[data-scope]').innerHTML = `<option value="here">This album: ${esc(here?.alias || '')}</option><option value="filter">Albums I pick with filters</option>`;
      cf = app.pageFilters(); // starts as the page is filtered; changing it here leaves the page alone
      if (Object.values(cf).some(app.isSet)) q('[data-scope]').value = 'filter';
      drawFilters();
      q('[data-team]').innerHTML = `<option value="">Pick a team…</option>${app.teams().map((x) => `<option>${esc(x)}</option>`).join('')}`;
      q('[data-list]').hidden = !app.canList();
      const img = q('.fc-photo img'), stage = document.querySelector('#lbStage img');
      img.src = stage?.src || '';
      await setMode(mode);
    }
    async function setMode(to) {
      mode = to;
      try { localStorage.setItem('ptp_find_by', mode); } catch { /* private mode */ }
      const alive = start(), m = M(), near = q('[data-near]');
      busy = false; lock(false); faces = []; found = []; ticked.clear(); marks.clear(); err(''); ask();
      for (const b of d.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      [near.min, near.max, near.value] = m.near;
      q('[data-small]').textContent = `Look closer (slower, finds small ${mode === 'face' ? 'faces' : 'players'})`; q('[data-note]').textContent = m.note;
      q('.fc-res').hidden = true; q('.fc-boxes').replaceChildren(); drawKept();
      q('[data-go]').disabled = true; q('[data-go]').textContent = 'Search';
      q('[data-hint]').textContent = m.looking; say('Loading the search…');
      try {
        if (!picture) { const p = getPicture(item, () => !d.hidden); picture = p; p.catch(() => { if (picture === p) picture = null; }); }
        const [f, pic] = await Promise.all([m.load(), picture]);
        if (!alive()) return;
        const got = await m.find(f, pic, parts(pic, true));
        if (!alive()) return;
        faces = got; say('');
        if (!faces.length && !kept.length) { q('[data-hint]').textContent = m.none; return; }
        faces.sort((a, b) => a.x - b.x);
        if (faces.length === 1) marks.set(0, true);
        drawBoxes();
      } catch (e) { if (alive()) { q('[data-hint]').textContent = ''; say(''); err(e.message); } }
    }
    // Visitors confirm each person they look for by face; picking another photo or person asks again.
    const mustAgree = () => mode === 'face' && !app.staff();
    function ask() { q('[data-agree]').checked = false; q('.fc-agree').hidden = !mustAgree(); }
    q('[data-agree]').addEventListener('change', () => paintScope());
    // ---- the page's filters, as a copy of its own
    let cf = {}, options = {};
    const TITLES = { eventType: 'Event type', eventSubType: 'Event category', league: 'League', team: 'Team', location: 'Location', city: 'City' };
    const titleOf = (k) => TITLES[k] || 'File type';
    function drawFilters() {
      const all = app.links().filter(open1), months = [...new Set(all.map((l) => (l.date || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
      const month = (k, blank) => `<select data-cf="${k}" aria-label="${k === 'from' ? 'From month' : 'To month'}"><option value="">${blank}</option>${months.map((m) => `<option value="${m}"${cf[k] === m ? ' selected' : ''}>${esc(app.monthLabel(m))}</option>`).join('')}</select>`;
      let html = `<label class="cs-wide">Search<input type="text" data-cf="q" value="${esc(cf.q)}" placeholder="Name, place, event…"></label>
        <div class="cs-wide cs-dates"><span>Date range</span><div class="month-range">${month('from', 'Earliest')}<span>to</span>${month('to', 'Latest')}</div></div>`;
      options = {};
      for (const [k, title] of Object.entries(TITLES)) {
        const n = new Map();
        for (const l of all) if (app.matches(l, k, cf)) for (const v of app.valuesOf(l, k)) n.set(v, (n.get(v) || 0) + 1);
        for (const v of [cf[k]].flat()) if (v && !n.has(v)) n.set(v, 0);
        if (!n.size) continue;
        const names = [...n.keys()].sort((a, b) => a.localeCompare(b));
        if (app.MULTI.has(k)) { options[k] = names.map((v) => ({ value: v, note: n.get(v) })); html += `<label>${title}<button type="button" class="ms-btn" data-ms="${k}"></button></label>`; } else html += `<label>${title}<select data-cf="${k}"><option value="">${app.FACETS[k].all}</option>${names.map((v) => `<option value="${esc(v)}"${cf[k] === v ? ' selected' : ''}>${esc(v)} (${n.get(v)})</option>`).join('')}</select></label>`;
      }
      options.fileType = app.typeNames().map((value) => ({ value }));
      q('.cs-filters').innerHTML = html + '<label>File type<button type="button" class="ms-btn" data-ms="fileType"></button></label>';
      for (const b of d.querySelectorAll('[data-ms]')) app.paintMulti(b, titleOf(b.dataset.ms), cf[b.dataset.ms], app.FACETS[b.dataset.ms]?.all || 'All file types');
      paintScope();
    }
    function paintScope() {
      const on = q('[data-scope]').value === 'filter', n = on ? albums().length : 1;
      q('.fc-filters').hidden = !on;
      q('[data-count]').textContent = `${n} album${n === 1 ? '' : 's'} to search${n > 20 ? '. This can take a long time: narrow it by team or date if you can.' : ''}`;
      q('[data-nofilter]').hidden = !Object.values(cf).some(app.isSet);
      q('[data-go]').disabled = !busy && (!ready() || !n || (mustAgree() && !q('[data-agree]').checked));
    }
    q('.fc-filters').addEventListener('change', (e) => { const k = e.target.dataset.cf; if (k && k !== 'q') { cf[k] = e.target.value; drawFilters(); q(`[data-cf="${k}"]`)?.focus(); } });
    q('.fc-filters').addEventListener('input', (e) => { if (e.target.dataset.cf === 'q') { cf.q = e.target.value.trim(); paintScope(); } });
    q('.fc-filters').addEventListener('click', (e) => {
      if (e.target.closest('[data-nofilter]')) { for (const k of Object.keys(cf)) cf[k] = app.noFilter(k); return drawFilters(); }
      const k = e.target.closest('[data-ms]')?.dataset.ms;
      if (k) app.openMulti({ anchor: () => q(`[data-ms="${k}"]`), title: titleOf(k), options: options[k], values: cf[k], onChange: (v) => { cf[k] = v; drawFilters(); } });
    });
    q('[data-scope]').addEventListener('change', paintScope);

    function drawBoxes() {
      const any = [...marks.values()].includes(true);
      q('[data-hint]').textContent = mode === 'uniform' ? (any ? 'Looking for the uniforms marked. Click more players on the team to improve it, or click one twice to mark the other team (red).' : 'Click one or more players on the team to look for.')
        : !any ? 'Click the person to look for.' : faces.length > 1 ? 'Looking for the person marked. Click another to change.' : 'Looking for this person.';
      q('.fc-boxes').innerHTML = [...faces.keys()].sort((a, b) => faces[b].w * faces[b].h - faces[a].w * faces[a].h).map((i) => [faces[i], i]) // the smallest on top, so each can be clicked
        .map(([f, i]) => `<button type="button" data-face="${i}"${marks.get(i) === false ? ' class="other"' : ''} aria-pressed="${marks.has(i)}" aria-label="Person ${i + 1} from the left${marks.get(i) === false ? ', other team' : ''}" style="left:${f.x * 100}%;top:${f.y * 100}%;width:${f.w * 100}%;height:${f.h * 100}%"></button>`).join('');
      drawKept(); paintScope();
    }
    q('.fc-boxes').addEventListener('click', (e) => { const b = e.target.closest('[data-face]'); if (!b || busy) return;
      const i = Number(b.dataset.face);
      if (mode === 'face') { if (!marks.has(i)) ask(); marks.clear(); marks.set(i, true); } else if (!marks.has(i)) marks.set(i, true); else if (marks.get(i)) marks.set(i, false); else marks.delete(i);
      drawBoxes(); q(`[data-face="${i}"]`)?.focus();
    });
    q('.fc-mode').addEventListener('click', (e) => { const to = e.target.closest('[data-mode]')?.dataset.mode; if (to && to !== mode) setMode(to); });
    // What to look for: { d, yes }. Uniforms picked in other photos count too.
    const examples = () => [...marks].map(([i, yes]) => ({ d: faces[i].d, colours: faces[i].colours, yes })).concat(mode === 'uniform' ? kept : []);
    const ready = () => examples().some((x) => x.yes);
    function drawKept() {
      const swatch = (x) => x.colours.map((c) => `<i style="background:${c}"></i>`).join('');
      q('.fc-kept').innerHTML = mode !== 'uniform' ? '' : kept.map((x, i) => `<span class="fc-ex${x.yes ? '' : ' other'}">${swatch(x)} ${x.yes ? 'Also' : 'Other team'}: ${esc(x.from)} <button type="button" data-unkeep="${i}" aria-label="Remove this example" title="Remove">×</button></span>`).join('')
        + (marks.size ? '<button type="button" class="link-btn" data-keep title="For example the away jersey, or the back of it">+ Add another example from a different photo</button>' : '');
    }
    q('.fc-kept').addEventListener('click', (e) => {
      if (busy) return;
      const u = e.target.closest('[data-unkeep]');
      if (u) { kept.splice(Number(u.dataset.unkeep), 1); drawKept(); return paintScope(); }
      if (!e.target.closest('[data-keep]')) return;
      for (const [i, yes] of marks) kept.push({ d: faces[i].d, yes, colours: faces[i].colours, from: item.name });
      close(); app.notice('Uniform kept. Open another photo and press Find again to add to it.');
    });

    function albums() {
      const list = app.links().filter((l) => open1(l) && (q('[data-scope]').value === 'here' ? l.id === item.linkId : app.matches(l, undefined, cf)));
      return list.sort((a, b) => (b.id === item.linkId) - (a.id === item.linkId) || (b.date || '').localeCompare(a.date || '')); // this one first, then the newest
    }
    q('[data-go]').addEventListener('click', () => { if (busy) stop('Stopped. '); else search(); });
    function stop(text) { run++; busy = false; q('[data-go]').textContent = 'Search again'; say(`${text}${total()}`); lock(false); }
    const total = () => `${shown().length} photo${shown().length === 1 ? '' : 's'} found in ${seen.toLocaleString()} looked at.`;
    const lock = (on) => { for (const x of d.querySelectorAll('[data-scope], [data-close], [data-agree], .fc-filters :is(input, select, button)')) x.disabled = on; };
    async function search() {
      const alive = start(), m = M(), want = examples(), list = albums(), types = q('[data-scope]').value === 'filter' ? cf.fileType : [], look = q('[data-close]').checked, t0 = Date.now();
      busy = true; seen = 0; found = []; ticked.clear(); err(''); lock(true);
      q('[data-go]').textContent = 'Stop'; q('.fc-res').hidden = false; drawResults(); say('Listing the photos…');
      const must = mustAgree(), log = app.sendJson('/api/premium/log', 'POST', { kind: m.log, id: item.linkId, path: item.path, count: list.length, ...(must ? { confirmed: q('[data-agree]').checked } : {}) });
      try { await log; } catch (e) { if (must) { if (alive()) { stop(''); err(e.message); } return; } } // no search without the confirmation on record
      if (!alive()) return;
      let failed = 0;
      try {
        const f = await m.load(), memo = (x) => `${x.linkId}|${x.path}|${x.rev}|${look}`;
        for (let a = 0; a < list.length && alive(); a++) {
          const l = list[a];
          let files;
          try {
            const r = await fetch('/api/premium/media?' + new URLSearchParams({ id: l.id, path: '' }));
            if (!r.ok) throw new Error();
            files = (await r.json()).filter((x) => x.kind === 'image' && (!types.length || types.includes(app.typeOf(x)))).map((x) => ({ ...x, linkId: l.id, album: l.alias, albumDate: l.date || '' }));
          } catch { failed++; continue; }
          // Three pictures are fetched ahead while one is looked at.
          const ahead = new Map(), get = (i) => { if (i < files.length && !ahead.has(i) && !(m === MODES.uniform && looked.has(memo(files[i])))) { const p = getPicture(files[i], alive); p.catch(() => {}); ahead.set(i, p); } return ahead.get(i); };
          for (let i = 0; i < files.length && alive(); i++) {
            for (let k = 0; k < 4; k++) get(i + k);
            const secs = (Date.now() - t0) / 1000 / Math.max(1, seen) * (files.length - i);
            say(`${list.length > 1 ? `Album ${a + 1} of ${list.length}, p` : 'P'}hoto ${i + 1} of ${files.length}${seen > 4 ? ` (${secs > 90 ? `about ${Math.round(secs / 60)} min` : `${Math.ceil(secs)} s`} left${list.length > 1 ? ' in this album' : ''})` : ''}`);
            try {
              let got = m === MODES.uniform ? looked.get(memo(files[i])) : null;
              if (!got) {
                const pic = await get(i); ahead.delete(i);
                if (!alive()) { pic.close(); break; }
                got = (await m.find(f, pic, parts(pic, look))).map((x) => ({ d: x.d })); pic.close();
                if (!alive()) break;
                if (m === MODES.uniform) { if (looked.size >= 4000) looked.delete(looked.keys().next().value); looked.set(memo(files[i]), got); }
              }
              seen++;
              // How close the closest one is, leaving out those that look more like the other team.
              let far = 9;
              for (const x of got) {
                const to = (yes) => Math.min(9, ...want.filter((w) => w.yes === yes).map((w) => m.distance(w.d, x.d))), v = to(true);
                if (v < far && v < to(false)) far = v;
              }
              if (far <= m.near[1] / 100) { found.push({ ...files[i], far, key: `${files[i].linkId}|${files[i].path}` }); drawResults(); }
            } catch { ahead.delete(i); failed++; }
            if (ahead.size || i % 20 === 0) await wait(0); // lets the page breathe
          }
          for (const p of ahead.values()) p.then((b) => b.close(), () => {});
        }
        if (alive()) stop(failed ? `Done; ${failed} could not be loaded. ` : 'Done. ');
      } catch (e) { if (alive()) { stop(''); err(e.message); } }
    }
    const limit = () => Number(q('[data-near]').value) / 100;
    const shown = () => found.filter((x) => x.far <= limit()).sort((a, b) => a.far - b.far);
    const picked = () => shown().filter((x) => ticked.has(x.key));
    function drawResults() {
      const list = shown(), grid = q('.fc-grid');
      q('.fc-tools output').textContent = limit() * 100 <= M().near[3] ? 'Very alike' : limit() * 100 <= M().near[4] ? 'Alike' : 'Somewhat alike';
      const have = new Map([...grid.children].map((n) => [n.dataset.key, n]));
      for (const n of [...grid.children]) if (!list.some((x) => x.key === n.dataset.key)) n.remove();
      list.forEach((x, i) => {
        let n = have.get(x.key);
        if (!n) {
          const folder = x.path.slice(0, x.path.lastIndexOf('/')), h = new URLSearchParams({ a: x.linkId, ...(folder ? { p: folder } : {}), f: x.path });
          n = document.createElement('div'); n.className = 'fc-tile'; n.dataset.key = x.key;
          n.innerHTML = `<label><span class="thumb${app.clean() ? '' : ' wm'}"><img alt="" loading="lazy" draggable="false" src="${esc('/api/dropbox/thumb?' + new URLSearchParams({ id: x.linkId, path: x.path, size: 'w256h256', v: x.rev || '', p: '1' }))}"></span><input type="checkbox" aria-label="Select ${esc(x.name)}"></label>
            <a href="/#${esc(h.toString())}" target="_blank" rel="noopener" title="${esc(`${x.album} · ${x.name}`)}">Open ↗</a><small>${esc(x.album)}</small>`;
        }
        n.querySelector('input').checked = ticked.has(x.key);
        if (grid.children[i] !== n) grid.insertBefore(n, grid.children[i] || null);
      });
      paintPicked();
    }
    function paintPicked() { const n = picked().length; q('[data-n]').textContent = `${n} ticked`; q('[data-tag]').disabled = !n || !q('[data-team]').value; q('[data-list]').disabled = !n; }
    q('.fc-grid').addEventListener('change', (e) => { const k = e.target.closest('.fc-tile')?.dataset.key; if (!k) return; if (e.target.checked) ticked.add(k); else ticked.delete(k); paintPicked(); });
    q('[data-near]').addEventListener('input', () => { drawResults(); if (!busy) say(total()); });
    q('[data-all]').addEventListener('click', () => { for (const x of shown()) ticked.add(x.key); drawResults(); });
    q('[data-none]').addEventListener('click', () => { ticked.clear(); drawResults(); });
    q('[data-team]').addEventListener('change', paintPicked);
    q('[data-list]').addEventListener('click', (e) => app.pickLists(e.currentTarget, picked(), []));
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

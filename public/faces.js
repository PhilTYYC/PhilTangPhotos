// Admins, power users and premium visitors: "Find a person or team" on an open photo or album, by face or by uniform (uniforms.js),
// in one album at a time. Everything is compared inside this browser (public/vendor); nothing about a face is sent
// anywhere. Faces and uniforms someone chooses to save stay in this browser's storage; everything else is forgotten with the page.
// Visitors confirm that a face search is for themselves or their child (the server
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
      // Give graphics memory back above this much, instead of keeping it all for later: phones run out.
      f.tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', 96 * 1024 * 1024);
      await begin(f);
      return f;
    })().catch((e) => { engine = null; throw e; }));
  }
  const nets = (f) => [f.nets.ssdMobilenetv1, f.nets.faceLandmark68Net, f.nets.faceRecognitionNet];
  // A phone or tablet can take the graphics chip away (short of memory, another app opened). Nothing fails then: every
  // photo just seems to have no faces until the page is reloaded. So that is noticed, and the engine started again.
  let gone = false, chip = null;
  const lost = () => gone || Boolean(chip?.isContextLost());
  async function begin(f) {
    try { await f.tf.setBackend('webgl'); } catch { await f.tf.setBackend('cpu'); }
    await f.tf.ready();
    gone = false; chip = f.tf.getBackend() === 'webgl' ? f.tf.backend().gpgpu.gl : null;
    const mine = chip;
    mine?.canvas.addEventListener('webglcontextlost', () => { if (chip === mine) gone = true; });
    await Promise.all(nets(f).map((n) => n.loadFromUri(MODELS)));
  }
  async function restart(f) {
    const { factory, priority } = f.tf.engine().registryFactory.webgl;
    for (const n of nets(f)) try { n.dispose(false); } catch { /* it went with the chip */ }
    try { f.tf.removeBackend('webgl'); } catch { /* same */ }
    if (!f.tf.engine().registryFactory.webgl) f.tf.registerBackend('webgl', factory, priority);
    await begin(f);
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
    const W = pic.width, H = pic.height, side = Math.min(W, H), areas = [[0, 0, W, H]], n = Math.ceil(Math.max(W, H) / side - 0.05);
    // Squares of the full height (or width): they show everyone larger, and a watermark hides large players in the whole picture.
    for (let i = 0; n > 1 && i < n; i++) { const at = Math.round((Math.max(W, H) - side) * i / (n - 1)); areas.push(W > H ? [at, 0, side, side] : [0, at, side, side]); }
    if (close) {
      const s = Math.round(side * 0.66), xs = Math.max(2, Math.ceil(W / s)), ys = Math.max(2, Math.ceil(H / s));
      for (let j = 0; j < ys; j++) for (let i = 0; i < xs; i++) areas.push([Math.round((W - s) * i / (xs - 1)), Math.round((H - s) * j / (ys - 1)), s, s]);
    }
    return areas;
  }
  async function findFaces(f, pic, areas) {
    for (let n = 0; ; n++) {
      if (lost()) await restart(f);
      let out = null, bad = null, done = false;
      // Taken away halfway, the answer never comes: stop waiting for it.
      const untilLost = async () => { while (!done && !lost()) await wait(250); };
      try { out = await Promise.race([facesIn(f, pic, areas), untilLost()]); } catch (e) { bad = e; }
      done = true;
      if (!lost()) { if (bad) throw bad; return out; }
      if (n >= 2) throw new Error('This device ran out of graphics memory. Close other apps or tabs, reload the page and try again.');
      await wait(400);
    }
  }
  // Is a face clear enough to compare? Blurry people in the background, ears, hair and helmets count as faces to the finder,
  // and all look alike to the comparison: that made most of the wrong matches (measured on 352 of the site's photos, a
  // third of the pairs of different people; 3% among clear faces). The face is turned upright at a set size; then its
  // edges must be sharp enough, and its eyes far enough apart (they aren't on an ear, or on a face turned far away).
  const eyes = document.createElement('canvas'); eyes.width = eyes.height = 112;
  const eg = eyes.getContext('2d', { willReadFrequently: true });
  const PLACES = [[38.3, 51.7], [73.5, 51.5], [56, 71.7], [41.5, 92.4], [70.7, 92.2]]; // eyes, nose, corners of the mouth
  function isClear(from, box, marks) {
    const mean = (a, z) => { let x = 0, y = 0; for (let i = a; i < z; i++) { x += marks[i].x; y += marks[i].y; } return [x / (z - a), y / (z - a)]; };
    const at = [mean(36, 42), mean(42, 48), mean(30, 31), mean(48, 49), mean(54, 55)];
    if (Math.hypot(at[1][0] - at[0][0], at[1][1] - at[0][1]) <= box.width * 0.25) return false;
    const mid = (l, k) => l.reduce((s, p) => s + p[k] / 5, 0), sx = mid(at, 0), sy = mid(at, 1), dx = mid(PLACES, 0), dy = mid(PLACES, 1);
    let a = 0, b = 0, s = 0;
    at.forEach(([x, y], i) => { const X = x - sx, Y = y - sy, U = PLACES[i][0] - dx, V = PLACES[i][1] - dy; a += X * U + Y * V; b += X * V - Y * U; s += X * X + Y * Y; });
    if (!s) return false;
    a /= s; b /= s;
    eg.setTransform(1, 0, 0, 1, 0, 0); eg.fillStyle = '#000'; eg.fillRect(0, 0, 112, 112);
    eg.setTransform(a, b, -b, a, dx - a * sx + b * sy, dy - b * sx - a * sy); eg.imageSmoothingQuality = 'high'; eg.drawImage(from, 0, 0);
    const p = eg.getImageData(0, 0, 112, 112).data, g = new Float32Array(12544);
    for (let i = 0; i < 12544; i++) g[i] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2];
    let n = 0, sum = 0, sq = 0;
    for (let y = 1; y < 111; y++) for (let x = 1; x < 111; x++) { const i = y * 112 + x, v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - 112] - g[i + 112]; n++; sum += v; sq += v * v; }
    return sq / n - (sum / n) ** 2 > 40;
  }
  async function facesIn(f, pic, areas) {
    const W = pic.width, H = pic.height;
    const out = [], opts = new f.SsdMobilenetv1Options({ minConfidence: 0.45, maxResults: 60 });
    for (const [x, y, w, h] of areas) {
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(pic, x, y, w, h, 0, 0, w, h);
      for (const r of await f.detectAllFaces(c, opts).withFaceLandmarks().withFaceDescriptors()) {
        const b = r.detection.box, face = { x: (x + b.x) / W, y: (y + b.y) / H, w: b.width / W, h: b.height / H, d: r.descriptor };
        if (w < W && b.width > w * 0.6) continue; // in an enlarged part: such a big face shows in the whole picture, so this is an empty wall or floor
        if (b.width < 18 || out.some((o) => overlap(o, face) > 0.5)) continue; // too small to compare, or found already
        face.clear = isClear(c, b, r.landmarks.positions);
        out.push(face);
      }
      c.width = c.height = 1;
    }
    return out;
  }
  const faceDistance = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s); };

  // The two ways to search. near: the slider's lowest, highest and starting value (hundredths), and where its words change.
  const MODES = {
    face: { load: loadEngine, find: findFaces, distance: faceDistance, near: [35, 65, 44, 44, 53], log: 'faces',
      looking: 'Looking for faces in this photo…', none: 'No face was found in this photo that is clear enough to compare. Try one where the face is larger and facing the camera.',
      note: 'Results are suggestions and can be wrong, so check them. Faces that are blurry or turned away are skipped. Faces are compared on this device only, and never sent anywhere. Saved faces stay on this device.' },
    uniform: { load: () => window.PtpUniforms.load(), find: (...a) => window.PtpUniforms.find(...a), distance: (a, b) => window.PtpUniforms.distance(a, b), near: [15, 70, 42, 32, 48], log: 'uniforms',
      looking: 'Looking for people in this photo…', none: 'No one was found in this photo. Try one where the players are larger.',
      note: 'This compares jersey colours, so teams in similar colours, referees and fans can match too, so check the results. Everything is compared on this device only, and saved uniforms stay on it.' },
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
        <div class="fc-saved"></div>
        <p class="fc-where"><span data-what></span> <b data-where></b></p>
        <label class="check fc-close" hidden><input type="checkbox" data-deep> <span data-inside></span></label>
        <label class="check fc-close"><input type="checkbox" data-close> <span data-small></span></label>
        <label class="check fc-agree" hidden><input type="checkbox" data-agree> <span>I confirm that I am the person I'm searching for, or their parent or guardian. This is recorded.</span></label>
        <div class="fc-res" hidden><div class="fc-tools"><label class="ed-slider"><span>How alike</span><output></output><input type="range" step="1" data-near aria-label="How alike they must be"></label><label class="fc-row">Per row <select data-row aria-label="Photos per row"></select></label>
          <button type="button" class="link-btn" data-all>Tick all</button><button type="button" class="link-btn" data-none>Clear ticks</button></div>
          <div class="fc-grid"></div>
          <div class="fc-act"><span data-n></span><button type="button" class="btn" data-favs title="Add the ticked photos to Favorites">★ <span><i>Add to </i>Favorites</span></button><button type="button" class="btn" data-list title="Add the ticked photos to a collection, or start a new one"><span><i>Add to </i>Collection…</span></button><select data-team aria-label="Team" data-staff></select><button type="button" class="btn" data-tag data-staff>Tag with team</button></div></div>
        <p class="hint" data-note></p>
      </div><div class="error" data-err role="alert"></div>
      <div class="so-foot"><span class="hint" data-say role="status"></span><button class="btn primary" type="button" data-go>Search</button></div></div></div>`;
    const d = t.content.firstElementChild, q = (s) => d.querySelector(s);
    document.body.append(d);
    let run = 0, item = null, faces = [], marks = new Map(), found = [], ticked = new Set(), busy = false, seen = 0;
    // marks: which of the people in the photo were clicked: true = look for them, false = the other team (uniforms only).
    // looked: people already found per photo, so that changing the examples doesn't mean going through the photos again.
    // Until the page is closed.
    let mode = 'face', folder = '', listing = null, deep = false, picture = null, saved = [], using = new Map(); // saved: faces, or uniforms per team, kept on this device; using: the ones picked for this search (same true and false as marks)
    const looked = new Map(), M = () => MODES[mode];
    try { if (localStorage.getItem('ptp_find_by') === 'uniform') mode = 'uniform'; } catch { /* private mode */ }
    const say = (x) => { q('[data-say]').textContent = x; }, err = (x) => { q('[data-err]').textContent = x; };
    const start = () => { const mine = ++run; return () => mine === run && !d.hidden; };
    function close() { d.hidden = true; run++; busy = false; lock(false); faces = []; found = []; ticked.clear(); marks.clear(); using.clear(); picture = null; q('.fc-grid').replaceChildren(); q('.fc-boxes').replaceChildren(); }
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
      close(); item = it; d.hidden = false; plain = app.staff() || app.clean();
      for (const x of d.querySelectorAll('[data-staff]')) x.hidden = !app.staff();
      // Only the folder that is open (or that the photo is in); the folders inside it when ticked.
      folder = it.folder ?? it.path.slice(0, Math.max(0, it.path.lastIndexOf('/')));
      q('[data-what]').textContent = folder ? 'Searches this folder:' : 'Searches this album:';
      q('[data-where]').textContent = [app.links().find((l) => l.id === it.linkId)?.alias || '', ...folder.split('/').filter(Boolean)].join(' › ');
      q('.fc-photo').hidden = !it.path; // opened from an album: no photo, only saved faces and uniforms
      q('[data-team]').innerHTML = `<option value="">Pick a team…</option>${app.teams().map((x) => `<option>${esc(x)}</option>`).join('')}`;
      q('[data-list]').hidden = !app.canList();
      const img = q('.fc-photo img'), stage = document.querySelector('#lbStage img');
      img.src = stage?.src || '';
      listing = null; q('[data-deep]').closest('label').hidden = true; q('[data-deep]').checked = false;
      listPhotos().catch(() => {}); // a search tries again
      await setMode(mode);
    }
    // Every photo in the folder and the folders inside it, listed once per opening. Also shows the checkbox for the folders
    // inside: ticked as it was last time, and always when the folder has no photos of its own.
    function listPhotos() {
      const l = app.links().find((x) => x.id === item.linkId), it = item, at = folder.toLowerCase();
      return (listing ||= (async () => {
        const r = await fetch('/api/premium/media?' + new URLSearchParams({ id: it.linkId, path: folder }));
        if (!r.ok) throw new Error('Could not list the photos.');
        const all = (await r.json()).filter((x) => x.kind === 'image').map((x) => ({ ...x, linkId: it.linkId, album: l?.alias || '', albumDate: l?.date || '',
          inside: x.path.slice(0, Math.max(0, x.path.lastIndexOf('/'))).toLowerCase() !== at }));
        if (item === it) {
          const n = all.filter((x) => x.inside).length, own = all.length - n, box = q('[data-deep]');
          box.closest('label').hidden = !n; box.checked = n > 0 && (deep || !own);
          q('[data-inside]').textContent = `Include all the folders inside it (${n.toLocaleString()} more photo${n === 1 ? '' : 's'})`;
        }
        return all;
      })().catch((e) => { if (item === it) listing = null; throw e; }));
    }
    q('[data-deep]').addEventListener('change', (e) => { deep = e.target.checked; });
    async function setMode(to) {
      mode = to;
      try { localStorage.setItem('ptp_find_by', mode); } catch { /* private mode */ }
      const alive = start(), m = M(), near = q('[data-near]');
      saved = readSaved();
      busy = false; lock(false); faces = []; found = []; ticked.clear(); marks.clear(); err(''); ask();
      for (const b of d.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
      [near.min, near.max, near.value] = m.near;
      q('[data-small]').textContent = `Look closer (slower, finds smaller ${mode === 'face' ? 'faces' : 'players'})`; q('[data-note]').textContent = m.note;
      q('.fc-res').hidden = true; q('.fc-unclear').hidden = true; q('.fc-boxes').replaceChildren(); using.clear(); q('.fc-saved').replaceChildren(); drawSaved();
      q('[data-go]').disabled = true; q('[data-go]').textContent = 'Search';
      if (!item.path) {
        say(''); paintScope();
        q('[data-hint]').textContent = mode === 'uniform' ? (saved.length ? 'Pick one or more saved uniforms to look for.' : 'You have no saved uniforms yet. Open a photo of the team, press Find there, click one or more of its players and save their uniform.')
          : saved.length ? 'Pick one or more saved faces to look for.' : 'You have no saved faces yet. Open a photo of the person, press Find there, click their face and save it.';
        return;
      }
      q('[data-hint]').textContent = m.looking; say('Loading the search…');
      try {
        if (!picture) { const p = getPicture(item, () => !d.hidden); picture = p; p.catch(() => { if (picture === p) picture = null; }); }
        const [f, pic] = await Promise.all([m.load(), picture]);
        if (!alive()) return;
        const got = await m.find(f, pic, parts(pic, true));
        if (!alive()) return;
        faces = got; say('');
        if (!faces.length && !using.size) { q('[data-hint]').textContent = m.none + (app.staff() && mode === 'face' ? ` (For the site owner: ${pic.width}×${pic.height}, ${f.tf.getBackend()}, ${plain ? 'plain' : 'marked'} copy.)` : ''); return; }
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
    // A uniform's name is its team; its views (home, away, front, back) are packed as text to take less room.
    const KEY = () => `ptp_${mode === 'face' ? 'faces' : 'uniforms'}_${app.who()}`, MOST = 30, VIEWS = { face: 8, uniform: 12 };
    const readSaved = () => { try { return JSON.parse(localStorage.getItem(KEY())) || []; } catch { return []; } };
    const packed = (d) => d.map((part) => btoa(String.fromCharCode(...part))), unpacked = (d) => d.map((part) => Uint8Array.from(atob(part), (x) => x.charCodeAt(0)));
    // The teams a uniform can be saved for: the album's own, or every team when the album has all of them (or none listed).
    function albumTeams() {
      const l = app.links().find((x) => x.id === item.linkId), own = app.albumRealTeams(l), every = (l?.teams || []).length > own.length;
      return own.length && !every ? [...own].sort((a, b) => a.localeCompare(b)) : app.teams();
    }
    const savedFor = (name) => saved.find((x) => x.name.toLowerCase() === name.toLowerCase());
    function writeSaved() { try { localStorage.setItem(KEY(), JSON.stringify(saved)); return true; } catch { err('This browser would not store it (private browsing, or its storage is full).'); return false; } }
    function drawSaved() {
      if (d.hidden) return;
      if (mode === 'uniform') return drawUniforms();
      const box = q('.fc-saved'), typed = q('[data-name]')?.value || '', to = saved.some((x) => x.name === q('[data-person]')?.value) ? q('[data-person]').value : '', can = marks.size && (app.staff() || q('[data-agree]').checked);
      box.hidden = !(saved.length || marks.size);
      box.innerHTML = (saved.length ? `<span class="fc-lab">Saved faces</span>${saved.map((x, i) => `<span class="fc-face${using.has(i) ? ' on' : ''}"><button type="button" data-use="${i}" aria-pressed="${using.has(i)}" title="Look for ${esc(x.name)}"><img alt="" src="${esc(x.pic)}">${esc(x.name)} <small title="Faces saved for ${esc(x.name)}">${x.d.length}</small></button><button type="button" data-forget="${i}" aria-label="Forget ${esc(x.name)}" title="Forget this face">×</button></span>`).join('')}` : '')
        + (marks.size ? `<form class="fc-new">${saved.length ? `<select data-person aria-label="Save this face to"><option value="">New person…</option>${saved.map((x) => `<option value="${esc(x.name)}"${x.name === to ? ' selected' : ''}>Add to ${esc(x.name)}</option>`).join('')}</select>` : ''}<input type="text" data-name maxlength="40" placeholder="Name of this person" aria-label="Name of this person" value="${esc(typed)}"${to ? ' hidden' : ''}><button type="submit" class="btn"${can ? '' : ' disabled title="Tick the confirmation first"'}>Save face</button></form>` : '');
      for (const x of box.querySelectorAll('button, input, select')) if (busy) x.disabled = true;
    }
    // The teams of the open album come first. Clicking one: look for it, then the other team (red), then neither.
    function drawUniforms() {
      const box = q('.fc-saved'), teams = albumTeams(), was = q('[data-for]')?.value || '', any = [...marks.values()].includes(true), here = (x) => teams.some((n) => n.toLowerCase() === x.name.toLowerCase());
      const to = teams.includes(was) ? was : teams.length === 1 ? teams[0] : '';
      box.hidden = !(saved.length || any);
      box.innerHTML = (saved.length ? `<span class="fc-lab">Saved uniforms</span>${saved.map((x, i) => [x, i]).sort((a, b) => here(b[0]) - here(a[0]) || a[0].name.localeCompare(b[0].name)).map(([x, i]) => { const v = using.get(i);
        return `<span class="fc-face${v ? ' on' : v === false ? ' on other' : ''}"><button type="button" data-use="${i}" aria-pressed="${using.has(i)}" aria-label="${esc(x.name)}${v === false ? ', other team' : ''}" title="${v ? 'Click again to mark it as the other team' : v === false ? 'The other team: click to clear' : `Look for ${esc(x.name)}`}"><img alt="" src="${esc(x.pic)}">${esc(x.name)} <small title="Uniforms saved for ${esc(x.name)}">${x.d.length}</small></button><button type="button" data-forget="${i}" aria-label="Forget ${esc(x.name)}" title="Forget these uniforms">×</button></span>`; }).join('')}` : '')
        + (any ? `<form class="fc-new"><select data-for aria-label="Team this uniform belongs to"><option value="">Pick the team…</option>${teams.map((x) => { const n = savedFor(x)?.d.length; return `<option value="${esc(x)}"${x === to ? ' selected' : ''}>${esc(x)}${n ? ` (${n} saved)` : ''}</option>`; }).join('')}</select><button type="submit" class="btn"${to ? '' : ' disabled'}>Save uniform${[...marks.values()].filter(Boolean).length > 1 ? 's' : ''}</button></form>` : '');
      for (const x of box.querySelectorAll('button, select')) if (busy) x.disabled = true;
    }
    async function saveUniforms() {
      const team = q('[data-for]').value, picks = [...marks].filter(([, yes]) => yes).map(([i]) => faces[i]), alive = () => !d.hidden && mode === 'uniform', it = item;
      if (busy || !team || !picks.length || !picture) return;
      let x = savedFor(team);
      if (!x && saved.length >= MOST) return err(`You can save uniforms for up to ${MOST} teams. Forget one first.`);
      err('');
      const pic = await picture.catch(() => null);
      if (!pic || !alive() || it !== item) return;
      if (!x) {
        const f = picks[0], c = document.createElement('canvas'), W = pic.width, H = pic.height, side = Math.min(f.w * W * 1.1, f.h * H, W, H); c.width = c.height = 72;
        c.getContext('2d').drawImage(pic, Math.max(0, Math.min(W - side, (f.x + f.w / 2) * W - side / 2)), Math.max(0, Math.min(H - side, f.y * H)), side, side, 0, 0, 72, 72);
        saved.push(x = { name: team, pic: c.toDataURL('image/jpeg', 0.8), d: [] });
      }
      const all = [...x.d.map((v) => JSON.stringify(v))]; let n = 0;
      for (const f of picks) { const v = JSON.stringify(packed(f.d)); if (!all.includes(v)) { all.push(v); n++; } } // the same player saved twice counts once
      x.d = all.slice(-VIEWS.uniform).map((v) => JSON.parse(v));
      if (!writeSaved()) { saved = readSaved(); using.clear(); return drawBoxes(); }
      drawSaved();
      app.notice(n ? `${team}: ${x.d.length} uniform${x.d.length === 1 ? '' : 's'} saved on this device. Add the away jersey, and the back of each, from other photos.` : `Already saved for ${team}.`);
    }
    q('.fc-saved').addEventListener('click', (e) => {
      const use = e.target.closest('[data-use]'), forget = e.target.closest('[data-forget]');
      if (busy || !(use || forget)) return;
      if (forget) {
        const i = Number(forget.dataset.forget);
        if (!confirm(mode === 'uniform' ? `Forget every uniform saved for ${saved[i].name} on this device?` : `Forget ${saved[i].name} and every face saved for them on this device?`)) return;
        saved.splice(i, 1); using.clear(); writeSaved();
      } else if (mode === 'uniform') { const i = Number(use.dataset.use); if (!using.has(i)) using.set(i, true); else if (using.get(i)) using.set(i, false); else using.delete(i);
      } else { const i = Number(use.dataset.use); if (using.has(i)) using.delete(i); else using.set(i, true); marks.clear(); ask(); }
      drawBoxes(); if (use) q(`[data-use="${use.dataset.use}"]`)?.focus();
    });
    q('.fc-saved').addEventListener('change', (e) => { if (e.target.matches('[data-for]')) { drawSaved(); q('[data-for]')?.focus(); } else if (e.target.matches('[data-person]')) { drawSaved(); q(e.target.value ? '[data-person]' : '[data-name]')?.focus(); } });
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
      if (!old && saved.length >= MOST) return err(`You can save up to ${MOST} people. Forget one first.`);
      err('');
      try { await app.sendJson('/api/premium/log', 'POST', { kind: 'face_saved', id: item.linkId, path: item.path, ...(must ? { confirmed: true } : {}) }); } catch (x) { if (must) return err(x.message); }
      const pic = await picture.catch(() => null);
      if (!pic || !alive()) return;
      const view = Array.from(f.d, (v) => Math.round(v * 1e4) / 1e4);
      if (old) old.d = [...old.d, view].slice(-VIEWS.face);
      else {
        const c = document.createElement('canvas'), W = pic.width, H = pic.height, side = Math.min(Math.max(f.w * W, f.h * H) * 1.4, W, H); c.width = c.height = 72;
        c.getContext('2d').drawImage(pic, Math.max(0, Math.min(W - side, (f.x + f.w / 2) * W - side / 2)), Math.max(0, Math.min(H - side, (f.y + f.h / 2) * H - side / 2)), side, side, 0, 0, 72, 72);
        saved.push({ name, pic: c.toDataURL('image/jpeg', 0.8), d: [view] });
      }
      if (!writeSaved()) { saved = readSaved(); return drawSaved(); }
      q('[data-name]').value = ''; drawSaved();
      app.notice(old ? `Added to ${old.name}: ${old.d.length} face${old.d.length === 1 ? '' : 's'} saved. A few different angles make the search more reliable.` : `${name} is saved on this device. You can look for them in any album, and add more of their faces from other photos.`);
    });
    function paintScope() {
      q('.fc-agree').hidden = !mustAgree();
      q('[data-go]').disabled = !busy && (!ready() || (mustAgree() && !q('[data-agree]').checked));
    }

    // The face picked is a poor one to search with: it would match all sorts of people.
    const UNCLEAR = "This face is blurry or turned away, so the search may find the wrong people. A photo where it's sharper and facing the camera works better.";
    const pickedUnclear = () => mode === 'face' && [...marks.keys()].some((i) => faces[i]?.clear === false);
    function drawBoxes() {
      const any = [...marks.values()].includes(true), names = [...using].filter(([, yes]) => yes).map(([i]) => saved[i].name);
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
    function stop(text) { run++; busy = false; q('[data-go]').textContent = 'Search again'; say(`${text}${total()}`); lock(false); }
    const total = () => `${shown().length} photo${shown().length === 1 ? '' : 's'} found in ${seen.toLocaleString()} looked at.`;
    const lock = (on) => { for (const x of d.querySelectorAll('[data-close], [data-deep], [data-agree]')) x.disabled = on; drawSaved(); };
    async function search() {
      const alive = start(), m = M(), want = examples(), list = app.links().filter((l) => l.id === item.linkId), look = q('[data-close]').checked, t0 = Date.now();
      busy = true; seen = 0; found = []; ticked.clear(); err(''); lock(true);
      q('[data-go]').textContent = 'Stop'; q('.fc-res').hidden = false; drawResults(); say('Listing the photos…');
      const must = mode === 'face' && !app.staff(), log = app.sendJson('/api/premium/log', 'POST', { kind: m.log, id: item.linkId, path: item.path || folder, ...(using.size ? { saved: true } : {}), ...(mode === 'face' && !app.staff() ? { confirmed: using.size > 0 || q('[data-agree]').checked } : {}) });
      try { await log; } catch (e) { if (must) { if (alive()) { stop(''); err(e.message); } return; } } // no search without the confirmation on record
      if (!alive()) return;
      let failed = 0;
      try {
        const f = await m.load(), memo = (x, close = look) => `${m.log}|${x.linkId}|${x.path}|${x.rev}|${close}`;
        const known = (x) => looked.get(memo(x, true)) || (look ? null : looked.get(memo(x)));
        for (let a = 0; a < list.length && alive(); a++) {
          let files;
          try {
            const all = await listPhotos();
            files = all.filter((x) => !x.inside || q('[data-deep]').checked);
          } catch { failed++; continue; }
          // Three pictures are fetched ahead while one is looked at.
          const ahead = new Map(), get = (i) => { if (i < files.length && !ahead.has(i) && !known(files[i])) { const p = getPicture(files[i], alive); p.catch(() => {}); ahead.set(i, p); } return ahead.get(i); };
          for (let i = 0; i < files.length && alive(); i++) {
            for (let k = 0; k < 4; k++) get(i + k);
            const secs = (Date.now() - t0) / 1000 / Math.max(1, seen) * (files.length - i);
            say(`${list.length > 1 ? `Album ${a + 1} of ${list.length}, p` : 'P'}hoto ${i + 1} of ${files.length}${seen > 4 ? ` (${secs > 90 ? `about ${Math.round(secs / 60)} min` : `${Math.ceil(secs)} s`} left${list.length > 1 ? ' in this album' : ''})` : ''}`);
            try {
              let got = known(files[i]);
              if (!got) {
                const pic = await get(i); ahead.delete(i);
                if (!alive()) { pic.close(); break; }
                got = (await m.find(f, pic, parts(pic, look))).map((x) => ({ d: x.d, clear: x.clear })); pic.close();
                if (!alive()) break;
                if (looked.size >= 4000) looked.delete(looked.keys().next().value);
                looked.set(memo(files[i]), got);
              }
              seen++;
              // How close the closest one is, leaving out those that look more like the other team.
              let far = 9;
              for (const x of got) {
                if (x.clear === false) continue; // too unclear to compare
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
      q('.fc-tools output').textContent = limit() * 100 <= M().near[3] ? 'Very alike' : limit() * 100 <= M().near[4] ? 'Alike' : 'Somewhat alike';
      const have = new Map([...grid.children].map((n) => [n.dataset.key, n]));
      for (const n of [...grid.children]) if (!list.some((x) => x.key === n.dataset.key)) n.remove();
      list.forEach((x, i) => {
        let n = have.get(x.key);
        if (!n) {
          const folder = x.path.slice(0, x.path.lastIndexOf('/')), h = new URLSearchParams({ a: x.linkId, ...(folder ? { p: folder } : {}), f: x.path });
          n = document.createElement('div'); n.className = 'fc-tile'; n.dataset.key = x.key;
          n.innerHTML = `<label><span class="thumb"><img alt="" loading="lazy" draggable="false"></span><input type="checkbox" aria-label="Select ${esc(x.name)}"></label>
            <a href="/#${esc(h.toString())}" target="_blank" rel="noopener" title="${esc(`${x.album} · ${x.name}`)}">Open ↗</a><small>${esc(x.name)}</small>${app.starBtn(x.key, x.name, 'tile-fav')}`;
          setPic(n, x);
        }
        n.querySelector('input').checked = ticked.has(x.key);
        if (grid.children[i] !== n) grid.insertBefore(n, grid.children[i] || null);
      });
      paintPicked();
    }
    function paintPicked() { const n = picked().length; q('[data-n]').textContent = `${n} ticked`; q('[data-tag]').disabled = !n || !q('[data-team]').value; q('[data-list]').disabled = q('[data-favs]').disabled = !n; }
    q('.fc-grid').addEventListener('change', (e) => { const k = e.target.closest('.fc-tile')?.dataset.key; if (!k) return; if (e.target.checked) ticked.add(k); else ticked.delete(k); paintPicked(); });
    q('[data-near]').addEventListener('input', () => { drawResults(); if (!busy) say(total()); });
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

// More for premium visitors, on top of premium.js (which creates this and passes its helpers in): season recaps, one look
// on many photos, video clips and frames, phone wallpapers and printable calendars. Everything is made in the browser.
// What is saved from an original counts as a download of that file, as it does in the photo editor.
(() => {
  'use strict';
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
  const base = (name) => name.replace(/\.[^.]+$/, '');
  const sizeOf = (p) => [p.naturalWidth || p.videoWidth || p.width, p.naturalHeight || p.videoHeight || p.height];

  function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  async function toJpeg(canvas, q = 0.95) {
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', q));
    if (!blob) throw new Error('This device ran out of memory for a picture this large.');
    return blob;
  }

  function create(app, kit) {
    const { esc, notice } = app;
    const { el, newCanvas, loadImage, previewUrl, fileUrl, openLayer, closeLayer } = kit;
    const noMarks = () => Boolean(app.unmarked().u);

    // A small window. Closing it (×, Esc, a click outside) stops whatever it was doing: `alive()` turns false.
    function dialog(title, body, foot, wide) {
      const d = el(`<div class="gate buy show-dlg studio-dlg${wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}" hidden><div class="gate-card">
        <button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2>${esc(title)}</h2>
        <div class="st-body">${body}</div><div class="error" data-err role="alert"></div>
        <div class="so-foot"><span class="hint" data-say role="status"></span>${foot}</div></div></div>`);
      document.body.append(d);
      let run = 0;
      const q = (s) => d.querySelector(s);
      const close = () => { d.hidden = true; run++; };
      q('[data-x]').addEventListener('click', close);
      d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
      return { d, q, close, say: (t) => { q('[data-say]').textContent = t; }, err: (t) => { q('[data-err]').textContent = t; },
        open() { run++; q('[data-err]').textContent = ''; q('[data-say]').textContent = ''; d.hidden = false; },
        start() { const mine = ++run; return () => mine === run && !d.hidden; } };
    }

    // ================================================================ season recap
    let recap = null;
    // Photos spread evenly over the season: every album gets a share, favorites come first, and shots of the same moment
    // (taken within a few seconds, or next to each other where the time isn't known) are not repeated.
    function pickHighlights(files, want, favs) {
      const albums = new Map();
      for (const f of [...files].sort(kit.byDate)) { if (!albums.has(f.linkId)) albums.set(f.linkId, []); albums.get(f.linkId).push(f); }
      const all = [...albums.values()], share = all.map(() => 0);
      let left = Math.min(want, files.length);
      while (left > 0) { // round by round, the albums with the most photos per slot first
        const order = all.map((a, i) => i).filter((i) => share[i] < all[i].length).sort((a, b) => all[b].length / (share[b] + 1) ** 2 - all[a].length / (share[a] + 1) ** 2);
        if (!order.length) break;
        share[order[0]]++; left--;
      }
      const out = [];
      all.forEach((list, a) => {
        const n = share[a];
        if (!n) return;
        const time = (f) => (f.modified ? Date.parse(f.modified) / 1000 : NaN), got = [];
        const near = (f) => got.some((g) => Math.abs(time(f) - time(g)) < 8);
        for (let i = 0; i < n; i++) {
          const part = list.slice(Math.floor(i * list.length / n), Math.max(Math.floor((i + 1) * list.length / n), Math.floor(i * list.length / n) + 1)).filter((f) => !got.includes(f));
          const ranked = part.sort((x, y) => favs.has(`${y.linkId}|${y.path}`) - favs.has(`${x.linkId}|${x.path}`) || Math.random() - 0.5);
          const f = ranked.find((x) => !near(x)) || ranked[0];
          if (f) got.push(f);
        }
        out.push(...got);
      });
      return out.sort(kit.byDate);
    }
    // fits(link): the album is in the chosen months, event type and categories. -> { files, albums: how many albums fit }
    async function recapFiles(src, fits, want, say) {
      let files = [], failed = 0, all = 0;
      const load = async (albums) => {
        const queue = [...albums]; let done = 0;
        await Promise.all([0, 1, 2].map(async () => {
          while (queue.length) {
            const l = queue.shift();
            try { files.push(...(await kit.media(l.id)).map((f) => ({ ...f, linkId: l.id, album: l.alias, albumDate: l.date || '' }))); } catch { failed++; }
            say(`Loading ${++done} of ${plural(albums.length, 'album')}…`);
          }
        }));
      };
      const open = app.links().filter((l) => fits(l) && !(l.locked && !l.unlocked));
      if (src === 'fav') files = app.favorites();
      else if (src.startsWith('list:')) files = await app.listFiles(src.slice(5));
      else if (src === 'all') { // could be hundreds of albums: as many as the show can use, spread over the season
        const byDate = open.sort((a, b) => (a.date || '').localeCompare(b.date || '')), n = Math.min(byDate.length, Math.round(want / 2));
        all = byDate.length;
        await load(Array.from({ length: n }, (_, i) => byDate[Math.floor((i + 0.5) * byDate.length / n)]));
      } else {
        const team = src.slice(5), low = team.toLowerCase();
        files = await app.teamFiles(team).catch(() => { failed++; return []; });
        // Albums of one or two teams have no tags: every photo in them counts as this team's.
        await load(open.filter((l) => { const t = app.albumRealTeams(l); return t.length && t.length <= 2 && t.some((x) => x.toLowerCase() === low); }));
      }
      if (failed) notice('Some albums could not be loaded and are left out of the recap.');
      const once = new Map(), byId = new Map(app.links().map((l) => [l.id, l]));
      for (const f of files) if (!f.locked && fits(byId.get(f.linkId) || { date: f.albumDate })) { const k = `${f.linkId}|${f.path.toLowerCase()}`; if (!once.has(k) || f.modified) once.set(k, f); }
      return { files: [...once.values()], all };
    }
    const inRange = (date, from, to) => { const m = (date || '').slice(0, 7); return (!from || (m && m >= from)) && (!to || (m && m <= to)); };
    function openRecap() {
      recap ||= (() => {
        const w = dialog('Season recap', `<p>A highlight show made for you: photos from across the season, in order, with titles.</p>
          <div class="st-grid"><label class="st-full">Photos of<select data-src></select></label>
          <label>Event type<select data-type></select></label><label>Category<button type="button" class="ms-btn" data-cat></button></label>
          <label>From<select data-from></select></label><label>To<select data-to></select></label>
          <label>Length<select data-n><option value="20">Short (20 photos)</option><option value="40" selected>Medium (40 photos)</option><option value="80">Long (80 photos)</option></select></label>
          <label>Seconds per photo<input type="number" min="1" max="120" data-secs></label>
          <label class="st-full">Title<input type="text" maxlength="80" data-title></label></div>
          <label class="check"><input type="checkbox" data-vid> Include a few videos (they play to the end)</label>`,
        '<button class="btn primary" type="button" data-go>Play recap</button>');
        w.titled = false; w.cats = [];
        w.q('[data-title]').addEventListener('input', () => { w.titled = Boolean(w.q('[data-title]').value.trim()); });
        w.q('[data-src]').addEventListener('change', () => { suggest(w); narrow(w); });
        for (const k of ['from', 'to']) w.q(`[data-${k}]`).addEventListener('change', () => suggest(w));
        w.q('[data-type]').addEventListener('change', () => { drawCats(w); suggest(w); });
        w.q('[data-cat]').addEventListener('click', () => app.openMulti({ anchor: () => w.q('[data-cat]'), title: 'Category', options: catOptions(w), values: w.cats, onChange: (v) => { w.cats = v; drawCats(w); suggest(w); } }));
        w.q('[data-go]').addEventListener('click', () => playRecap(w));
        return w;
      })();
      const w = recap, teams = new Map();
      for (const t of [...app.teamNames(), ...app.links().flatMap(app.albumRealTeams)]) if (!teams.has(t.toLowerCase())) teams.set(t.toLowerCase(), t);
      const keep = w.q('[data-src]').value, page = app.pageFilters();
      w.q('[data-src]').innerHTML = `<option value="all">All teams</option><option value="fav">★ Favorites</option>${app.lists().map((l) => `<option value="list:${esc(l.id)}">☰ ${esc(l.full)}</option>`).join('')}
        <optgroup label="Teams">${[...teams.values()].sort(app.collator.compare).map((t) => `<option value="team:${esc(t)}">${esc(t)}</option>`).join('')}</optgroup>`;
      const first = page.team?.length ? [...w.q('[data-src]').options].find((o) => o.value.toLowerCase() === `team:${page.team[0]}`.toLowerCase())?.value : '';
      w.q('[data-src]').value = first || keep || (app.favorites().length ? 'fav' : 'all');
      if (w.q('[data-src]').selectedIndex < 0) w.q('[data-src]').value = 'fav';
      const months = [...new Set(app.links().map((l) => (l.date || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
      for (const [k, blank] of [['from', 'Earliest'], ['to', 'Latest']]) { const s = w.q(`[data-${k}]`), v = s.value; s.innerHTML = `<option value="">${blank}</option>${months.map((m) => `<option value="${m}">${esc(app.monthLabel(m))}</option>`).join('')}`; s.value = months.includes(v) ? v : ''; }
      if (page.eventSubType?.length) w.cats = [...page.eventSubType];
      w.q('[data-secs]').value = kit.prefs.secs;
      w.q('[data-go]').disabled = false; w.q('[data-go]').textContent = 'Play recap';
      suggest(w); w.open();
      w.pools = new Map(); // may have changed since the last time
      narrow(w, page.eventType);
    }
    // The albums what is chosen under "Photos of" has photos in: the same ones recapFiles would use.
    async function poolOf(src) {
      const open = app.links().filter((l) => !(l.locked && !l.unlocked)), ids = new Set();
      if (src === 'all') return open;
      const files = src === 'fav' ? app.favorites() : src.startsWith('list:') ? await app.listFiles(src.slice(5)) : await app.teamFiles(src.slice(5));
      for (const f of files) if (!f.locked) ids.add(f.linkId);
      const low = src.startsWith('team:') ? src.slice(5).toLowerCase() : '';
      return open.filter((l) => { if (ids.has(l.id)) return true; const t = low ? app.albumRealTeams(l) : []; return t.length <= 2 && t.some((x) => x.toLowerCase() === low); });
    }
    // Event types and categories: only those of these albums. A team's tags and a collection's files are asked for first.
    function narrow(w, want) {
      const src = w.q('[data-src]').value, type = w.q('[data-type]');
      const keep = want || type.value || w.wantType || '';
      w.wantType = keep; // choosing something else meanwhile doesn't lose it
      type.disabled = w.q('[data-cat]').disabled = true;
      if (!w.pools.has(src)) w.pools.set(src, poolOf(src).catch(() => { w.pools.delete(src); return app.links(); })); // not known: offer everything
      const ready = w.ready = w.pools.get(src).then((links) => {
        if (w.ready !== ready) return;
        w.pool = links; w.wantType = '';
        const types = countOf(links, 'eventType');
        type.innerHTML = `<option value="">All event types</option>${types.map((o) => `<option value="${esc(o.value)}">${esc(o.value)} (${o.note})</option>`).join('')}`;
        type.value = types.some((o) => o.value === keep) ? keep : '';
        type.disabled = !types.length;
        drawCats(w); suggest(w);
      });
    }
    // An event type's or category's albums: [{ value, note: how many }]
    function countOf(links, key) {
      const n = new Map();
      for (const l of links) for (const v of app.valuesOf(l, key)) n.set(v, (n.get(v) || 0) + 1);
      return [...n.keys()].sort(app.collator.compare).map((value) => ({ value, note: n.get(value) }));
    }
    const catOptions = (w) => { const type = w.q('[data-type]').value; return countOf((w.pool || []).filter((l) => !type || l.eventType === type), 'eventSubType'); };
    function drawCats(w) { // only what the event type has
      const has = catOptions(w);
      w.cats = w.cats.filter((v) => has.some((o) => o.value === v));
      app.paintMulti(w.q('[data-cat]'), 'Category', w.cats, 'All categories');
      w.q('[data-cat]').disabled = !has.length;
    }
    function suggest(w) {
      if (w.titled) return;
      const s = w.q('[data-src]').selectedOptions[0], name = s.value === 'all' ? '' : s.value === 'fav' ? 'My season' : s.textContent.replace(/^☰ /, '');
      w.q('[data-title]').value = [name, w.q('[data-type]').value, w.cats.join(', ')].filter(Boolean).join(' · ').slice(0, 80) || 'Season recap';
    }
    async function playRecap(w) {
      while (w.ready !== w.settled) { const r = w.ready; await r; w.settled = r; } // the choices for a team or collection picked just now
      const src = w.q('[data-src]').value, from = w.q('[data-from]').value, to = w.q('[data-to]').value, type = w.q('[data-type]').value, cats = [...w.cats], go = w.q('[data-go]');
      const alive = w.start(), title = w.q('[data-title]').value.trim() || 'Season recap', want = Number(w.q('[data-n]').value), vids = w.q('[data-vid]').checked;
      kit.prefs.secs = kit.goodSecs(w.q('[data-secs]').value); kit.savePrefs();
      if (from && to && from > to) return w.err('The first month is after the last one.');
      go.disabled = true; go.textContent = 'Making it…'; w.err('');
      try {
        const fits = (l) => inRange(l.date, from, to) && (!type || l.eventType === type) && (!cats.length || cats.includes(l.eventSubType));
        const { files, all } = await recapFiles(src, fits, want, (t) => { if (alive()) w.say(t); });
        if (!alive()) return;
        const favs = new Set(app.favorites().map((f) => `${f.linkId}|${f.path}`));
        const photos = pickHighlights(files.filter((f) => f.kind === 'image'), want, favs);
        const clips = vids ? pickHighlights(files.filter((f) => f.kind === 'video'), Math.max(1, Math.round(want / 10)), favs) : [];
        const show = [...photos, ...clips].sort(kit.byDate);
        if (!show.length) throw new Error('There are no photos for this choice.');
        const nice = (d) => (d ? app.monthLabel(d.slice(0, 7)) : ''), dates = show.map((f) => f.albumDate).filter(Boolean).sort(), span = [...new Set([nice(dates[0]), nice(dates.at(-1))])].filter(Boolean).join(' – ');
        const albums = new Set(show.map((f) => f.linkId)), slides = [{ kind: 'card', title, text: span }];
        // A title per album, or per month when there are many albums.
        const by = albums.size <= 10 ? (f) => f.linkId : (f) => (f.albumDate || '').slice(0, 7), months = new Set(show.map(by));
        let last = null;
        for (const f of show) {
          const k = by(f);
          if (k !== last && months.size > 1 && months.size <= 14) slides.push(albums.size <= 10 ? { kind: 'card', title: f.album, text: f.albumDate ? app.fmtDate(f.albumDate) : '' } : { kind: 'card', title: nice(f.albumDate) || 'More', text: '' });
          last = k; slides.push(f);
        }
        slides.push({ kind: 'card', title: 'What a season!', text: all > albums.size ? plural(all, 'album') : `${plural(albums.size, 'album')} · ${plural(files.length, 'photo and video').replace('photo and videos', 'photos and videos')}` });
        w.close();
        kit.play(title, slides, {}, true);
      } catch (e) { if (alive()) w.err(e.message); } finally { if (go.isConnected) { go.disabled = false; go.textContent = 'Play recap'; w.say(''); } }
    }

    // ================================================================ one look on many photos
    const BATCH_MAX = 100;
    let batch = null, batchItems = [], batchLooks = [], batchPic = null;
    async function openBatch(items) {
      batchItems = items.filter((f) => f.kind === 'image');
      if (!batchItems.length) return notice('Select one or more photos first.');
      if (batchItems.length > BATCH_MAX) return notice(`Please select up to ${BATCH_MAX} photos at a time.`);
      batch ||= (() => {
        const w = dialog('Apply a look', `<p data-intro></p><div class="st-two"><canvas class="st-prev" width="10" height="10" aria-label="Preview"></canvas>
          <div><label>Look<select data-look></select></label><p class="hint" data-cost></p></div></div>`, '<button class="btn primary" type="button" data-go>Save photos</button>');
        w.d.addEventListener('contextmenu', (e) => { if (e.target.closest('canvas')) e.preventDefault(); });
        w.q('[data-look]').addEventListener('change', () => drawBatch());
        w.q('[data-go]').addEventListener('click', () => runBatch(w));
        return w;
      })();
      const w = batch;
      w.q('[data-intro]').textContent = `Uses one look on ${plural(batchItems.length, 'photo')} and saves each as a new JPEG at full size. The first one is shown here.`;
      w.q('[data-cost]').textContent = `${app.paysPerDownload() ? `Each photo counts as one download (up to ${batchItems.length}); photos you already downloaded are free. ` : ''}Your browser may ask to allow several downloads.`;
      w.q('[data-go]').disabled = false; w.q('[data-go]').textContent = `Save ${plural(batchItems.length, 'photo')}`;
      batchPic = null; w.open();
      const alive = w.start();
      const keep = w.q('[data-look]').value;
      batchLooks = await kit.loadLooks();
      w.q('[data-look]').innerHTML = `${batchLooks.length ? `<optgroup label="My looks">${batchLooks.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('')}</optgroup>` : ''}
        <optgroup label="Filters">${kit.FILTERS.filter(([k]) => k !== 'none').map(([k, n]) => `<option value="f:${k}">${esc(n)}</option>`).join('')}</optgroup>`;
      if ([...w.q('[data-look]').options].some((o) => o.value === keep)) w.q('[data-look]').value = keep;
      try { const pic = await loadImage(previewUrl(batchItems[0]), 3, alive); if (alive()) { batchPic = pic; drawBatch(); } } catch (e) { if (alive()) w.err(e.message); }
    }
    function chosenRecipe() {
      const v = batch.q('[data-look]').value, l = batchLooks.find((x) => x.id === v);
      return l ? kit.recipe(l.adj || {}, l.filter, l.strength) : kit.recipe({}, v.slice(2), 100);
    }
    function paint(g, w, h, r) { const d = g.getImageData(0, 0, w, h); kit.applyRecipe(d.data, d.data, r); g.putImageData(d, 0, 0); }
    function drawBatch() {
      if (!batchPic) return;
      const c = batch.q('.st-prev'), [w, h] = sizeOf(batchPic), k = 420 / Math.max(w, h), g = c.getContext('2d', { willReadFrequently: true });
      c.width = Math.round(w * k); c.height = Math.round(h * k);
      g.imageSmoothingQuality = 'high'; g.drawImage(batchPic, 0, 0, c.width, c.height);
      paint(g, c.width, c.height, chosenRecipe());
    }
    async function runBatch(w) {
      if (!(await app.mayDownload())) return;
      const alive = w.start(), r = chosenRecipe(), items = batchItems, go = w.q('[data-go]'), n = items.length;
      go.disabled = true; w.err('');
      let saved = 0, small = 0; const bad = [];
      for (let i = 0; i < n; i++) {
        const it = items[i], at = `Photo ${i + 1} of ${n}`;
        w.say(`${at}…`);
        try {
          await window.PtpSignature?.load();
          const got = await kit.fullSize(it, alive, (t) => { if (alive()) w.say(`${at}: ${t}`); });
          if (!alive()) break;
          const [pw, ph] = sizeOf(got.pic), k = kit.smallCanvas ? Math.min(1, Math.sqrt(16.7e6 / (pw * ph))) : 1, c = newCanvas(pw * k, ph * k), g = c.getContext('2d', { willReadFrequently: true });
          g.drawImage(got.pic, 0, 0, c.width, c.height);
          const mark = window.PtpSignature?.check(g, got.pic, new DOMMatrix().scaleSelf(c.width / pw, c.height / ph)); // Phil's text in the corner, added if it isn't there
          got.pic.close?.();
          for (let y = 0; y < c.height; y += 256) {
            const d = g.getImageData(0, y, c.width, Math.min(256, c.height - y));
            kit.applyRecipe(d.data, d.data, r); g.putImageData(d, 0, y);
            if (y % 1024 === 768) await wait(0);
          }
          window.PtpSignature?.put(g, mark);
          saveBlob(await toJpeg(c), `${base(it.name)} (edited).jpg`);
          c.width = c.height = 1; saved++; if (got.small) small++;
          await wait(400); // browsers drop downloads that start too close together
        } catch (e) {
          bad.push(it.name);
          if (/no downloads left/i.test(e.message)) { if (alive()) w.err(e.message); break; }
        }
        if (!alive()) break;
      }
      app.downloaded();
      if (!alive()) { if (saved) notice(`Stopped. ${plural(saved, 'photo')} saved.`); return; }
      go.disabled = false;
      w.say(`Saved ${plural(saved, 'photo')}.${small ? ` ${small} at preview size${noMarks() ? '' : ', with the watermark'} (RAW files can't be edited at full size).` : ''}${bad.length ? ` Not saved: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? '…' : ''}.` : ''}`);
    }

    // ================================================================ video: trim, slow down, save a frame
    const stamp = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
    const RATES = [1, 0.5, 0.25];
    let vd = null, V = null; // V: { it, box, avi, dur, a, b, rate, busy, token }
    let vToken = 0;
    function buildVideo() {
      vd = el(`<div class="ed st-video" role="dialog" aria-modal="true" aria-label="Video tools" hidden>
        <div class="ed-bar"><span class="ed-name"></span><button class="btn icon-btn" type="button" data-v="close" aria-label="Close" title="Close">${kit.icons.close}</button></div>
        <div class="ed-stage"></div>
        <div class="ed-side">
          <section><h3>Position</h3><div class="ed-croprow"><button class="btn" type="button" data-v="play">Play part</button><button class="btn" type="button" data-v="back" title="One frame back">‹ Frame</button><button class="btn" type="button" data-v="fwd" title="One frame on">Frame ›</button></div>
            <label class="ed-slider"><span>Now</span><output data-o="now"></output><input type="range" min="0" step="0.01" data-t="now" aria-label="Position"></label></section>
          <section><h3>Trim</h3><label class="ed-slider"><span>Start</span><output data-o="a"></output><input type="range" min="0" step="0.01" data-t="a" aria-label="Start of the clip"></label>
            <label class="ed-slider"><span>End</span><output data-o="b"></output><input type="range" min="0" step="0.01" data-t="b" aria-label="End of the clip"></label>
            <div class="ed-croprow st-gap"><button class="btn" type="button" data-v="seta">Start here</button><button class="btn" type="button" data-v="setb">End here</button></div></section>
          <section><h3>Speed</h3><div class="ed-croprow">${RATES.map((r) => `<button class="btn" type="button" data-rate="${r}" aria-pressed="false">${r === 1 ? 'Normal' : r === 0.5 ? '½ speed' : '¼ speed'}</button>`).join('')}</div>
            <p class="hint" data-o="len"></p></section>
          <section class="st-save"><button class="btn primary" type="button" data-v="clip">Save clip</button><button class="btn" type="button" data-v="frame">Save this frame as a photo</button><p class="hint" data-o="cost"></p></section>
        </div><div class="ed-status" role="status" hidden></div></div>`);
      document.body.append(vd);
      vd.addEventListener('contextmenu', (e) => { if (e.target.closest('.ed-stage')) e.preventDefault(); });
      vd.addEventListener('click', (e) => {
        const b = e.target.closest('button'); if (!b || !V) return;
        const a = b.dataset.v;
        if (a === 'close') return leaveVideo();
        if (V.busy || !V.dur) return;
        if (b.dataset.rate) { V.rate = Number(b.dataset.rate); if (V.playing) V.box.playbackRate = V.rate; paintVideo(); }
        else if (a === 'play') { if (V.playing) stopPart(); else playPart(); }
        else if (a === 'back' || a === 'fwd') { stopPart(); seek(now() + (a === 'fwd' ? 1 : -1) * V.frame); }
        else if (a === 'seta') { V.a = clamp(now(), 0, Math.max(0, V.dur - 0.2)); if (V.b < V.a + 0.2) V.b = V.dur; paintVideo(); }
        else if (a === 'setb') { V.b = Math.max(now(), 0.2); if (V.a > V.b - 0.2) V.a = 0; paintVideo(); }
        else if (a === 'frame') saveFrame(); else if (a === 'clip') saveClip();
      });
      vd.addEventListener('input', (e) => {
        const k = e.target.dataset.t, v = Number(e.target.value);
        if (!k || !V?.dur || V.busy) return;
        stopPart();
        if (k === 'a') V.a = Math.min(v, V.b - 0.2); else if (k === 'b') V.b = Math.max(v, V.a + 0.2);
        seek(k === 'now' ? v : V[k]); paintVideo();
      });
    }
    const vq = (s) => vd.querySelector(s);
    const vsay = (t, bad) => { const s = vq('.ed-status'); s.textContent = t; s.hidden = !t; s.classList.toggle('bad', Boolean(bad)); };
    const now = () => (V.at !== undefined && Math.abs(V.at - realNow()) < 0.05 ? V.at : realNow());
    const realNow = () => (V.avi ? V.box.aviState().time : V.box.currentTime);
    const picture = () => (V.avi ? V.box.picture : V.box);
    function seek(t) { t = clamp(t, 0, Math.max(0, V.dur - 0.01)); V.at = t; if (V.avi) V.box.seekTo(t); else V.box.currentTime = t; paintVideo(); }
    // Waits until the picture on screen is the one asked for.
    async function seekDone(t) {
      if (V.avi) { // its pictures are decoded one at a time, so ask again if an earlier one was still on its way
      const me = V, s = me.box.aviState(), want = Math.min(Math.floor(t / s.frameDur + 1e-6), s.frames - 1);
      for (let i = 0; i < 60 && V === me && me.box.aviState().shown !== want; i++) { if (i % 6 === 0) me.box.seekTo(t); await wait(25); }
      return;
    }
      if (Math.abs(V.box.currentTime - t) < 0.001 && !V.box.seeking) return;
      await new Promise((r) => { const done = () => { V?.box.removeEventListener('seeked', done); r(); }; V.box.addEventListener('seeked', done); setTimeout(done, 8000); V.box.currentTime = t; });
    }
    function paintVideo() {
      const t = now();
      for (const [k, v] of [['now', t], ['a', V.a], ['b', V.b]]) { const i = vq(`[data-t="${k}"]`); i.max = V.dur || 1; if (document.activeElement !== i || k !== 'now') i.value = v; vq(`[data-o="${k}"]`).textContent = stamp(v); }
      vd.querySelectorAll('[data-rate]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.rate) === V.rate)));
      vq('[data-v="play"]').textContent = V.playing ? 'Pause' : 'Play part';
      vq('[data-o="len"]').textContent = V.dur ? `The clip will be ${stamp((V.b - V.a) / V.rate)} long.` : '';
      vq('[data-v="clip"]').textContent = V.busy === 'clip' ? 'Saving…' : 'Save clip';
      vd.querySelectorAll('.ed-side button, .ed-side input').forEach((b) => { b.disabled = Boolean(V.busy) || !V.dur; });
    }
    let vRaf = 0;
    function playPart() {
      let t = now(); if (t < V.a || t > V.b - 0.1) t = V.a;
      const me = V; V.playing = true;
      if (V.avi) { V.from = t; V.t0 = performance.now(); }
      else { V.box.currentTime = t; V.box.playbackRate = V.rate; V.box.play().catch(() => { if (V === me) stopPart(); }); }
      V.at = undefined;
      const tick = () => {
        if (V !== me || !V.playing) return;
        if (V.avi) V.box.seekTo(Math.min(V.b, V.from + (performance.now() - V.t0) / 1000 * V.rate));
        if (realNow() >= V.b - 0.02 || V.box.ended) { stopPart(); return seek(V.a); }
        paintVideo(); vRaf = requestAnimationFrame(tick);
      };
      vRaf = requestAnimationFrame(tick); paintVideo();
    }
    function stopPart() { if (!V) return; cancelAnimationFrame(vRaf); V.playing = false; V.at = undefined; V.box.pause(); paintVideo(); }
    function openVideo(it) {
      if (!vd) buildVideo();
      document.querySelectorAll('#lbStage video, #lbStage .avi-player').forEach((v) => v.pause());
      const mine = ++vToken, avi = /\.avi$/i.test(it.name) && window.AviPlayer;
      const box = avi ? window.AviPlayer.create(fileUrl(it), { autoplay: false }) : document.createElement('video');
      V = { it, box, avi: Boolean(avi), dur: 0, a: 0, b: 0, rate: 1, frame: 1 / 30, busy: '', playing: false, at: undefined };
      vq('.ed-name').textContent = it.name;
      vq('[data-o="cost"]').textContent = `${app.paysPerDownload() ? 'Saving counts as one download of this video, however many clips and frames you make. ' : ''}A clip is recorded as it plays, so it takes as long as the clip. Keep this page in front.`;
      vq('.ed-stage').replaceChildren(box);
      vd.hidden = false; openLayer(shutVideo, videoKey); vsay('Loading the video…'); paintVideo();
      const ready = (dur) => { V.dur = V.b = dur; vsay(''); paintVideo(); };
      const failed = () => { if (mine === vToken) vsay('This video could not be opened.', true); };
      if (avi) {
        box.addEventListener('failed', failed);
        (async () => { while (mine === vToken) { const s = box.aviState(); if (s.done && s.frames) { V.frame = s.frameDur; box.pause(); return ready(s.frames * s.frameDur); } if (s.total) vsay(`Loading the video… ${Math.round(s.got / s.total * 100)}%`); await wait(250); } })();
      } else {
        box.playsInline = true; box.preload = 'auto'; box.disablePictureInPicture = true;
        box.addEventListener('loadedmetadata', () => { if (mine === vToken) { if (Number.isFinite(box.duration) && box.videoWidth) ready(box.duration); else failed(); } });
        box.addEventListener('error', failed); box.src = fileUrl(it);
      }
      vq('[data-v="close"]').focus();
    }
    function shutVideo() {
      vToken++; cancelAnimationFrame(vRaf); vd.hidden = true;
      const v = V; V = null;
      if (!v) return;
      v.stop?.();
      if (v.avi) v.box.destroy(); else { v.box.pause(); v.box.removeAttribute('src'); v.box.load(); }
      v.box.remove(); v.sound?.ctx.close().catch(() => {});
    }
    function leaveVideo() { if (V?.busy === 'clip' && !confirm('Stop saving this clip?')) return; closeLayer(); }
    function videoKey(e) {
      if (e.key === 'Escape') return leaveVideo();
      if (!V?.dur || V.busy || e.target.closest?.('input, button')) return;
      if (e.key === ' ') { e.preventDefault(); if (V.playing) stopPart(); else playPart(); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { stopPart(); seek(now() + (e.key === 'ArrowRight' ? 1 : -1) * V.frame); }
    }
    // Counts the download (asking for one byte is enough; the server charges a file once and never again).
    async function countDownload(it) {
      const r = await fetch(fileUrl(it, { download: '1', edited: '1' }), { headers: { Range: 'bytes=0-0' } });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'The video could not be saved. Please try again.'); }
      r.body?.cancel().catch(() => {});
      app.downloaded();
    }
    async function saveFrame() {
      if (!(await app.mayDownload()) || !V || V.busy) return;
      const mine = vToken, alive = () => mine === vToken, t = now();
      stopPart(); V.busy = 'frame'; paintVideo(); vsay('Saving the frame…');
      try {
        await seekDone(t); if (!alive()) return;
        const p = picture(), [w, h] = sizeOf(p), c = newCanvas(w, h);
        c.getContext('2d').drawImage(p, 0, 0, w, h);
        await countDownload(V.it); if (!alive()) return;
        saveBlob(await toJpeg(c), `${base(V.it.name)} ${stamp(t).replace(':', '-')}.jpg`);
        if (alive()) vsay(`Saved a ${w} × ${h} photo to your downloads.`);
      } catch (e) { if (alive()) vsay(e.message, true); } finally { if (alive()) { V.busy = ''; paintVideo(); } }
    }
    const clipType = () => ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => window.MediaRecorder?.isTypeSupported(t));
    async function saveClip() {
      if (!(await app.mayDownload()) || !V || V.busy) return;
      const mine = vToken, alive = () => mine === vToken, me = V, type = clipType();
      if (!type || !HTMLCanvasElement.prototype.captureStream) return vsay('This browser can’t save clips. Please try a newer Chrome, Edge, Firefox or Safari.', true);
      stopPart(); V.busy = 'clip'; paintVideo(); vsay('Getting ready…');
      let rec = null, hidden = false;
      const onHide = () => { if (document.hidden) hidden = true; };
      document.addEventListener('visibilitychange', onHide);
      try {
        // The sound goes through Web Audio, so it is in the clip. Set up on the click: browsers allow it only then.
        if (!me.avi && !me.sound) try {
          const ctx = new AudioContext(), src = ctx.createMediaElementSource(me.box), out = ctx.createMediaStreamDestination();
          src.connect(ctx.destination); src.connect(out); me.sound = { ctx, out };
        } catch { me.sound = null; }
        await me.sound?.ctx.resume();
        await countDownload(me.it); if (!alive()) return;
        await seekDone(me.a); if (!alive()) return;
        const p = picture(), [w0, h0] = sizeOf(p), k = Math.min(1, 1920 / Math.max(w0, h0)), c = newCanvas(Math.round(w0 * k / 2) * 2, Math.round(h0 * k / 2) * 2), g = c.getContext('2d', { alpha: false });
        g.drawImage(p, 0, 0, c.width, c.height);
        const stream = c.captureStream(60), parts = [];
        if (me.sound) for (const t of me.sound.out.stream.getAudioTracks()) stream.addTrack(t);
        rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: clamp(c.width * c.height * 6, 4e6, 16e6) });
        rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
        const stopped = new Promise((r, no) => { rec.onstop = r; rec.onerror = () => no(new Error('The clip could not be recorded.')); });
        me.stop = () => { if (rec.state !== 'inactive') rec.stop(); };
        rec.start(1000);
        const len = me.b - me.a;
        await new Promise((done, no) => {
          const t0 = performance.now();
          if (!me.avi) { me.box.muted = false; me.box.playbackRate = me.rate; me.box.play().catch(() => no(new Error('The video could not be played.'))); }
          let lastT = -1, stuck = performance.now();
          const tick = () => {
            if (!alive() || hidden) return done();
            let t;
            if (me.avi) { t = Math.min(me.b, me.a + (performance.now() - t0) / 1000 * me.rate); me.box.seekTo(t); } else t = me.box.currentTime;
            g.drawImage(p, 0, 0, c.width, c.height);
            if (t !== lastT) { lastT = t; stuck = performance.now(); }
            else if (performance.now() - stuck > 20000) return no(new Error('The video stopped loading. Please try again.'));
            vsay(`Recording the clip… ${Math.round(clamp((t - me.a) / len, 0, 1) * 100)}%`);
            if (t >= me.b - 0.01 || me.box.ended) return done();
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        me.box.pause();
        if (!alive()) return;
        if (rec.state !== 'inactive') rec.stop();
        await stopped; if (!alive()) return;
        if (hidden) throw new Error('The clip was stopped because the page was no longer in front. Please try again.');
        const ext = /mp4/.test(type) ? 'mp4' : 'webm', blob = new Blob(parts, { type: type.split(';')[0] });
        saveBlob(blob, `${base(me.it.name)} (clip).${ext}`);
        vsay(`Saved a ${stamp(len / me.rate)} clip to your downloads.${me.avi ? ' Clips from AVI files have no sound.' : ''}`);
      } catch (e) { if (alive()) vsay(e.message, true); } finally {
        document.removeEventListener('visibilitychange', onHide);
        if (rec && rec.state !== 'inactive') rec.stop();
        me.stop = null;
        if (alive()) { me.box.pause(); V.busy = ''; V.at = undefined; paintVideo(); }
      }
    }

    // ================================================================ phone wallpaper
    const PHONES = [['1320x2868', 'iPhone Pro Max'], ['1206x2622', 'iPhone Pro / iPhone 17'], ['1179x2556', 'iPhone 14 Pro – 16'], ['1170x2532', 'iPhone 12 – 14'], ['750x1334', 'iPhone SE'],
      ['1440x3120', 'Samsung Galaxy Ultra / Plus'], ['1080x2340', 'Samsung Galaxy'], ['1080x2400', 'Google Pixel and most Android phones']];
    let wp = null, W = null, wToken = 0; // W: { it, pic, x, y (middle of the view, 0–1), zoom }
    function buildWall() {
      const k = devicePixelRatio || 1, own = [Math.round(Math.min(screen.width, screen.height) * k), Math.round(Math.max(screen.width, screen.height) * k)];
      const mobile = matchMedia('(pointer: coarse)').matches && own[0] / own[1] < 0.7;
      wp = el(`<div class="ed st-wall" role="dialog" aria-modal="true" aria-label="Phone wallpaper" hidden>
        <div class="ed-bar"><span class="ed-name"></span><button class="btn primary" type="button" data-w="save">Save wallpaper</button><button class="btn icon-btn" type="button" data-w="close" aria-label="Close" title="Close">${kit.icons.close}</button></div>
        <div class="ed-stage"><div class="st-phone"><canvas></canvas><span class="st-clock" aria-hidden="true"><small></small><b>9:41</b></span></div></div>
        <div class="ed-side"><section><h3>Phone</h3><div class="ed-croprow"><select data-w="size" aria-label="Phone">${mobile ? `<option value="${own[0]}x${own[1]}">This phone</option>` : ''}${PHONES.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}</select></div></section>
          <section><h3>Position</h3><label class="ed-slider"><span>Zoom</span><output></output><input type="range" min="1" max="4" step="0.01" value="1" data-w="zoom" aria-label="Zoom"></label><p class="hint">Drag the photo to move it. The clock shows where the lock screen puts it, and is not saved.</p></section>
          <section><h3>Look</h3><div class="ed-croprow"><select data-w="look" aria-label="Look"></select></div></section><p class="hint" data-cost></p></div>
        <div class="ed-status" role="status" hidden></div></div>`);
      document.body.append(wp);
      wq('small').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
      const c = wq('canvas'), pts = new Map(); let pinch = 0;
      c.addEventListener('contextmenu', (e) => e.preventDefault());
      c.addEventListener('pointerdown', (e) => { if (!W?.pic || W.busy) return; e.preventDefault(); c.setPointerCapture(e.pointerId); pts.set(e.pointerId, e); pinch = 0; });
      c.addEventListener('pointermove', (e) => {
        const p = pts.get(e.pointerId); if (!p || !W?.pic) return;
        const f = c.getBoundingClientRect(), v = view(W.pic, f.width, f.height), [pw, ph] = sizeOf(W.pic), n = pts.size;
        W.x -= (e.clientX - p.clientX) / n * v.sw / f.width / pw; W.y -= (e.clientY - p.clientY) / n * v.sh / f.height / ph;
        pts.set(e.pointerId, e);
        if (n === 2) { const [a, b] = [...pts.values()], d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); if (pinch) W.zoom = clamp(W.zoom * d / pinch, 1, 4); pinch = d; }
        drawWall();
      });
      for (const t of ['pointerup', 'pointercancel']) c.addEventListener(t, (e) => { pts.delete(e.pointerId); pinch = 0; });
      c.addEventListener('wheel', (e) => { if (!W?.pic || W.busy) return; e.preventDefault(); W.zoom = clamp(W.zoom * Math.exp(-e.deltaY / 800), 1, 4); drawWall(); }, { passive: false });
      wp.addEventListener('input', (e) => { const k2 = e.target.dataset.w; if (!W) return; if (k2 === 'zoom') W.zoom = Number(e.target.value); if (k2) drawWall(); });
      wp.addEventListener('click', (e) => { const a = e.target.closest('button')?.dataset.w; if (a === 'close') closeLayer(); else if (a === 'save') saveWall(); });
      addEventListener('resize', () => { if (!wp.hidden) drawWall(); });
    }
    const wq = (s) => wp.querySelector(s);
    const wsay = (t, bad) => { const s = wq('.ed-status'); s.textContent = t; s.hidden = !t; s.classList.toggle('bad', Boolean(bad)); };
    const wallSize = () => wq('[data-w="size"]').value.split('x').map(Number);
    // The part of the picture that fills a w×h screen; also keeps the view inside the picture.
    function view(pic, w, h) {
      const [pw, ph] = sizeOf(pic), k = Math.max(w / pw, h / ph) * W.zoom, sw = w / k, sh = h / k;
      W.x = clamp(W.x, sw / 2 / pw, 1 - sw / 2 / pw); W.y = clamp(W.y, sh / 2 / ph, 1 - sh / 2 / ph);
      return { sx: W.x * pw - sw / 2, sy: W.y * ph - sh / 2, sw, sh };
    }
    let wRaf = 0, wLooks = [];
    function wallRecipe() { const v = wq('[data-w="look"]').value, l = wLooks.find((x) => x.id === v); return l ? kit.recipe(l.adj || {}, l.filter, l.strength) : v.startsWith('f:') ? kit.recipe({}, v.slice(2), 100) : null; }
    function renderWall(c, pic, w, h) {
      c.width = w; c.height = h;
      const g = c.getContext('2d', { willReadFrequently: true }), v = view(pic, w, h);
      g.imageSmoothingQuality = 'high'; g.drawImage(pic, v.sx, v.sy, v.sw, v.sh, 0, 0, w, h);
      const r = wallRecipe(); if (r) paint(g, w, h, r);
    }
    function drawWall() {
      cancelAnimationFrame(wRaf);
      wRaf = requestAnimationFrame(() => {
        if (!W?.pic) return;
        const [w, h] = wallSize(), s = wq('.ed-stage'), cs = getComputedStyle(s), box = wq('.st-phone');
        const k = Math.min((s.clientWidth - parseFloat(cs.paddingLeft) * 2 - 16) / w, (s.clientHeight - parseFloat(cs.paddingTop) * 2 - 16) / h), dpr = Math.min(2, devicePixelRatio || 1);
        box.style.width = `${w * k}px`; box.style.height = `${h * k}px`; box.style.fontSize = `${w * k / 10}px`;
        renderWall(wq('canvas'), W.pic, Math.max(1, Math.round(w * k * dpr)), Math.max(1, Math.round(h * k * dpr)));
        wq('[data-w="zoom"]').value = W.zoom; wq('output').textContent = `${W.zoom.toFixed(1)}×`;
      });
    }
    async function openWallpaper(it) {
      if (!wp) buildWall();
      const mine = ++wToken;
      W = { it, pic: null, x: 0.5, y: 0.5, zoom: 1, busy: false };
      wq('.ed-name').textContent = it.name; wq('[data-w="save"]').disabled = true;
      wq('[data-cost]').textContent = app.paysPerDownload() ? 'Saving counts as one download of this photo.' : '';
      const c = wq('canvas'); c.width = c.height = 1;
      wp.hidden = false; openLayer(() => { wToken++; W = null; wp.hidden = true; }, (e) => { if (e.key === 'Escape') closeLayer(); });
      wsay('Loading the photo…');
      try {
        const [pic, looks] = await Promise.all([loadImage(previewUrl(it), 3, () => mine === wToken), kit.loadLooks()]);
        if (mine !== wToken) return;
        wLooks = looks;
        wq('[data-w="look"]').innerHTML = `<option value="">None</option>${looks.length ? `<optgroup label="My looks">${looks.map((l) => `<option value="${esc(l.id)}">${esc(l.name)}</option>`).join('')}</optgroup>` : ''}<optgroup label="Filters">${kit.FILTERS.filter(([k]) => k !== 'none').map(([k, n]) => `<option value="f:${k}">${esc(n)}</option>`).join('')}</optgroup>`;
        W.pic = pic; wsay(''); wq('[data-w="save"]').disabled = false; drawWall();
      } catch (e) { if (mine === wToken) wsay(e.message, true); }
    }
    async function saveWall() {
      if (!(await app.mayDownload())) return;
      if (!W?.pic || W.busy) return;
      const mine = wToken, alive = () => mine === wToken, btn = wq('[data-w="save"]'), it = W.it;
      W.busy = true; btn.disabled = true;
      try {
        const got = await kit.fullSize(it, alive, (t) => { if (alive()) wsay(t); });
        if (!alive()) return;
        const [w, h] = wallSize(), c = newCanvas(w, h);
        renderWall(c, got.pic, w, h); got.pic.close?.();
        saveBlob(await toJpeg(c), `${base(it.name)} wallpaper ${w}x${h}.jpg`);
        if (alive()) wsay(`Saved a ${w} × ${h} wallpaper to your downloads.${got.small ? ` It was made from the preview${noMarks() ? '' : ', with the watermark'}, as this kind of file can't be opened at full size.` : ''}`);
        app.downloaded();
      } catch (e) { if (alive()) wsay(e.message, true); } finally { if (alive()) { W.busy = false; btn.disabled = false; } }
    }

    // ================================================================ printable calendar
    let cal = null, calPics = [];
    const MONTHS = Array.from({ length: 12 }, (_, m) => new Date(2024, m, 1).toLocaleDateString(undefined, { month: 'long' }));
    const DAYS = Array.from({ length: 7 }, (_, d) => new Date(2024, 8, 1 + d).toLocaleDateString(undefined, { weekday: 'short' }));
    function openCalendar(items) {
      calPics = items.filter((f) => f.kind === 'image').slice(0, 12);
      if (!calPics.length) return notice('Select one or more photos first (up to 12, one for each month).');
      if (items.filter((f) => f.kind === 'image').length > 12) notice('A calendar has 12 months, so only the first 12 photos are used.');
      cal ||= (() => {
        const y = new Date().getFullYear();
        const w = dialog('Printable calendar', `<div class="st-grid"><label>Make<select data-n><option value="12">A whole year (12 pages)</option><option value="1">One month (1 page)</option></select></label>
          <label>First month<select data-m>${MONTHS.map((m, i) => `<option value="${i}">${esc(m)}</option>`).join('')}</select></label>
          <label>Year<input type="number" min="2000" max="2100" data-y value="${y + (new Date().getMonth() > 8 ? 1 : 0)}"></label>
          <label>Paper<select data-p><option value="letter portrait">Letter, upright</option><option value="letter landscape">Letter, sideways</option><option value="A4 portrait">A4, upright</option><option value="A4 landscape">A4, sideways</option></select></label>
          <label class="st-full">Title on every page (optional)<input type="text" maxlength="60" data-title placeholder="For example: Grandma’s 2027"></label>
          <label class="st-full">Photo quality<select data-q></select></label></div>
          <p class="hint">Use the arrows to change which photo goes with which month.</p><div class="st-months"></div>`, '<button class="btn primary" type="button" data-go>Print or save as PDF</button>', true);
        w.d.addEventListener('change', (e) => { if (e.target.closest('[data-n], [data-m]')) drawMonths(w); });
        w.d.addEventListener('contextmenu', (e) => { if (e.target.closest('img')) e.preventDefault(); });
        w.q('.st-months').addEventListener('click', (e) => {
          const b = e.target.closest('[data-mv]'); if (!b) return;
          const i = Number(b.dataset.i), j = i + Number(b.dataset.mv);
          [calPics[i], calPics[j]] = [calPics[j], calPics[i]]; drawMonths(w);
          w.q(`[data-i="${j}"][data-mv="${b.dataset.mv}"]`)?.focus();
        });
        w.q('[data-go]').addEventListener('click', () => printCalendar(w));
        return w;
      })();
      const w = cal;
      w.q('[data-q]').innerHTML = `<option value="full">Best: full-size photos${app.paysPerDownload() ? ' (each counts as one download)' : ''}</option><option value="prev">Preview size${noMarks() ? '' : ', with the watermark'}${app.paysPerDownload() ? ' (uses no downloads)' : ''}</option>`;
      if (app.paysPerDownload()) w.q('[data-q]').value = 'prev';
      w.q('[data-go]').disabled = false;
      drawMonths(w); w.open();
    }
    function drawMonths(w) {
      const n = Number(w.q('[data-n]').value), m0 = Number(w.q('[data-m]').value), used = n === 1 ? 1 : calPics.length;
      w.q('.st-months').innerHTML = calPics.map((f, i) => `<figure class="${i >= used ? 'off' : ''}"><img alt="" draggable="false" src="${esc(previewUrl(f))}"><figcaption>${n === 1 ? (i ? 'Not used' : esc(MONTHS[m0])) : esc(Array.from({ length: 12 }, (_, k) => k).filter((k) => k % calPics.length === i).map((k) => MONTHS[(m0 + k) % 12].slice(0, 3)).join(', '))}</figcaption>
        <span><button type="button" class="btn mini" data-mv="-1" data-i="${i}" aria-label="Earlier"${i ? '' : ' disabled'}>‹</button><button type="button" class="btn mini" data-mv="1" data-i="${i}" aria-label="Later"${i < calPics.length - 1 ? '' : ' disabled'}>›</button></span></figure>`).join('');
    }
    async function printCalendar(w) {
      if (!(await app.mayDownload())) return;
      const alive = w.start(), n = Number(w.q('[data-n]').value), m0 = Number(w.q('[data-m]').value), y0 = Math.round(Number(w.q('[data-y]').value)), paper = w.q('[data-p]').value, full = w.q('[data-q]').value === 'full', title = w.q('[data-title]').value.trim(), go = w.q('[data-go]');
      w.err('');
      if (!(y0 >= 2000 && y0 <= 2100)) return w.err('Type a year between 2000 and 2100.');
      go.disabled = true;
      const urls = [], use = calPics.slice(0, n), across = /landscape/.test(paper);
      try {
        for (let i = 0; i < use.length; i++) {
          const at = `Photo ${i + 1} of ${use.length}`; w.say(`${at}…`);
          if (!full) { await loadImage(previewUrl(use[i]), 3, alive); urls.push(previewUrl(use[i])); if (!alive()) return; continue; }
          const got = await kit.fullSize(use[i], alive, (t) => { if (alive()) w.say(`${at}: ${t}`); });
          if (!alive()) return;
          const [pw, ph] = sizeOf(got.pic), k = Math.min(1, 3000 / Math.max(pw, ph)), c = newCanvas(pw * k, ph * k), g = c.getContext('2d');
          g.imageSmoothingQuality = 'high'; g.drawImage(got.pic, 0, 0, c.width, c.height); got.pic.close?.();
          urls.push(URL.createObjectURL(await toJpeg(c, 0.92))); c.width = c.height = 1;
        }
        if (!alive()) return;
        document.getElementById('calPrint')?.remove();
        const out = el(`<div id="calPrint" class="${across ? 'across' : ''}"><style>@page { size: ${paper}; margin: 10mm; }</style>${Array.from({ length: n }, (_, i) => monthPage(new Date(y0, m0 + i, 1), urls[i % urls.length], title)).join('')}</div>`);
        document.body.append(out);
        await Promise.all([...out.querySelectorAll('img')].map((im) => im.decode().catch(() => {})));
        if (!alive()) return out.remove();
        w.say('Opening the print window. Choose “Save as PDF” there to keep a file.');
        document.body.classList.add('printing-cal');
        const done = () => { document.body.classList.remove('printing-cal'); out.remove(); for (const u of urls) if (u.startsWith('blob:')) URL.revokeObjectURL(u); };
        // Phones report the end of printing while the page is still needed, so it is cleaned up a little later.
        addEventListener('afterprint', () => setTimeout(done, 1500), { once: true });
        window.print();
      } catch (e) { if (alive()) w.err(e.message); } finally { go.disabled = false; if (full) app.downloaded(); }
    }
    function monthPage(first, url, title) {
      const y = first.getFullYear(), m = first.getMonth(), lead = first.getDay(), days = new Date(y, m + 1, 0).getDate(), rows = Math.ceil((lead + days) / 7);
      const cells = Array.from({ length: rows * 7 }, (_, i) => { const d = i - lead + 1; return `<td>${d > 0 && d <= days ? d : ''}</td>`; });
      return `<section><div class="cp-pic"><img alt="" src="${esc(url)}"></div><div class="cp-cal"><h2>${esc(MONTHS[m])} ${y}${title ? `<small>${esc(title)}</small>` : ''}</h2>
        <table><thead><tr>${DAYS.map((d) => `<th>${esc(d)}</th>`).join('')}</tr></thead><tbody>${Array.from({ length: rows }, (_, r) => `<tr>${cells.slice(r * 7, r * 7 + 7).join('')}</tr>`).join('')}</tbody></table></div></section>`;
    }

    return { openRecap, openBatch, openVideo, openWallpaper, openCalendar };
  }
  window.PtpStudio = { create };
})();

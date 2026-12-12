'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);

  let config = { dropboxApi: false, embedderKey: '' };
  let links = [];
  // Dropdown filters. `of` gives an album's value(s) for it; Team matches the home or the away team.
  const FACETS = {
    eventType:    { sel: $('fEventType'),    all: 'All event types', of: (l) => [l.eventType] },
    eventSubType: { sel: $('fEventSubType'), all: 'All categories',  of: (l) => [l.eventSubType] },
    league:       { sel: $('fLeague'),       all: 'All leagues',     of: (l) => [l.league] },
    team:         { sel: $('fTeam'),         all: 'All teams',       of: (l) => l.teams || [] },
    location:     { sel: $('fLocation'),     all: 'All locations',   of: (l) => [l.location] },
    city:         { sel: $('fCity'),         all: 'All cities',      of: (l) => [l.city] },
  };
  const valuesOf = (l, key) => [...new Set(FACETS[key].of(l).filter(Boolean))];
  const filters = { q: '', from: '', to: '', ...Object.fromEntries(Object.keys(FACETS).map((k) => [k, ''])) };
  const selects = Object.fromEntries(Object.entries(FACETS).map(([k, f]) => [k, f.sel]));
  let current = null;     // { link, path }
  let mediaItems = [];    // image/video entries in current folder, for the lightbox
  let lbIndex = -1;
  let loadToken = 0;

  // ------------------------------------------------------------ filtering
  function matches(l, skip) {
    if (filters.q) {
      const hay = [l.alias, l.location, l.city, l.eventType, l.eventSubType, l.league, ...(l.teams || [])].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(filters.q.toLowerCase())) return false;
    }
    if (filters.from || filters.to) {
      const m = (l.date || '').slice(0, 7);
      const [lo, hi] = filters.from && filters.to && filters.from > filters.to ? [filters.to, filters.from] : [filters.from, filters.to];
      if (!m || (lo && m < lo) || (hi && m > hi)) return false;
    }
    for (const k of Object.keys(selects)) {
      if (k !== skip && filters[k] && !valuesOf(l, k).includes(filters[k])) return false;
    }
    return true;
  }

  // Each dropdown shows values available given the *other* filters, with counts.
  function renderSelects() {
    for (const [key, sel] of Object.entries(selects)) {
      // Hide filters no album uses yet (e.g. League before any league has been entered).
      sel.closest('.row').hidden = !filters[key] && !links.some((l) => valuesOf(l, key).length);
      const counts = new Map();
      for (const l of links) if (matches(l, key)) for (const v of valuesOf(l, key)) counts.set(v, (counts.get(v) || 0) + 1);
      if (filters[key] && !counts.has(filters[key])) counts.set(filters[key], 0);
      const values = [...counts.keys()].sort((a, b) => a.localeCompare(b));
      sel.innerHTML = `<option value="">${FACETS[key].all}</option>` +
        values.map((v) => `<option value="${esc(v)}">${esc(v)} (${counts.get(v)})</option>`).join('');
      sel.value = filters[key];
    }
  }

  // Tree: Year › Event type › albums. `userOpen` remembers what the user expanded/collapsed.
  const userOpen = new Map();
  const groupBy = (arr, fn) => arr.reduce((m, x) => { const k = fn(x); (m.get(k) || m.set(k, []).get(k)).push(x); return m; }, new Map());

  function renderList() {
    const shown = links.filter((l) => matches(l));
    const filtering = Object.values(filters).some(Boolean);
    $('count').textContent = `${shown.length} of ${links.length} album${links.length === 1 ? '' : 's'}`;
    $('clearFilters').disabled = !filtering;
    const active = Object.values(filters).filter(Boolean).length - (filters.from && filters.to ? 1 : 0); // a date range counts once
    $('filterCount').textContent = active ? String(active) : '';
    const list = $('linkList');
    if (!shown.length) {
      list.innerHTML = `<li class="empty">${links.length ? 'No albums match these filters.' : 'No albums yet.'}</li>`;
      return;
    }

    const years = groupBy(shown, (l) => (l.date ? l.date.slice(0, 4) : 'Undated'));
    const yearKeys = [...years.keys()].sort((a, b) => (a === 'Undated') - (b === 'Undated') || b.localeCompare(a));
    const cur = current?.link;
    const curKeys = cur ? (() => {
      const y = cur.date ? cur.date.slice(0, 4) : 'Undated', t = cur.eventType || 'Other';
      return new Set([`y:${y}`, `t:${y}|${t}`]);
    })() : new Set();
    // Default: newest year open when browsing; everything open when filtering; always open the path to the selected album.
    const isOpen = (key, defaultOpen) => (userOpen.has(key) ? userOpen.get(key) : defaultOpen || filtering || curKeys.has(key));
    const node = (key, open, label, count, cls, inner) => `
      <li><details class="${cls}" data-key="${esc(key)}"${open ? ' open' : ''}>
        <summary><span class="caret" aria-hidden="true"></span><span class="node-label">${label}</span><span class="node-count">${count}</span></summary>
        <ul>${inner}</ul></details></li>`;

    list.innerHTML = yearKeys.map((y, yi) => {
      const types = groupBy(years.get(y), (l) => l.eventType || 'Other');
      const typeKeys = [...types.keys()].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
      const yKey = `y:${y}`;
      return node(yKey, isOpen(yKey, yi === 0), esc(y), years.get(y).length, 'n-year', typeKeys.map((t) => {
        const albums = types.get(t).sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.alias.localeCompare(b.alias));
        const tKey = `t:${y}|${t}`;
        return node(tKey, isOpen(tKey, false), esc(t), albums.length, 'n-type', albums.map((l) => `
          <li><button type="button" class="album" data-id="${esc(l.id)}" aria-current="${cur?.id === l.id}">
            <div class="alias">${lockIcon(l)}${esc(l.alias)}</div>
            ${l.date || l.location || l.eventSubType ? `<div class="meta">
              ${l.eventSubType ? `<span>🏷️ ${esc(l.eventSubType)}</span>` : ''}
              ${l.date ? `<span>📅 ${esc(fmtDate(l.date))}</span>` : ''}
              ${l.location ? `<span>📍 ${esc(l.location)}</span>` : ''}
            </div>` : ''}
          </button></li>`).join(''));
      }).join(''));
    }).join('');
  }

  // Remember the user's own expand/collapse choices (click fires before the details element toggles).
  $('linkList').addEventListener('click', (e) => {
    const summary = e.target.closest('summary');
    if (!summary) return;
    const node = summary.parentElement;
    const opening = !node.open;
    userOpen.set(node.dataset.key, opening);
    // Accordion: opening a node closes the other nodes at the same level.
    if (opening) {
      for (const li of node.parentElement.parentElement.children) {
        const sib = li.firstElementChild;
        if (sib !== node && sib?.tagName === 'DETAILS' && sib.open) {
          sib.open = false;
          userOpen.set(sib.dataset.key, false);
        }
      }
    }
  });

  // Small padlock for password-protected albums: closed until this device has unlocked it, open after.
  function lockIcon(l) {
    if (!l.locked && !l.password) return ''; // visitors get "locked"; the admin gets the password itself
    const open = Boolean(l.locked && l.unlocked);
    const label = open ? 'Password protected (unlocked)' : 'Password protected';
    return `<span class="lock${open ? ' unlocked' : ''}" title="${label}" role="img" aria-label="${label}"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="${open ? 'M8 11V7a4 4 0 0 1 7.5-2' : 'M8 11V7a4 4 0 0 1 8 0v4'}"/></svg></span>`;
  }

  const refresh = () => { userOpen.clear(); renderSelects(); renderList(); };

  // ------------------------------------------------------------ viewer
  // The address holds the album (a), the folder in it (p) and the open photo/video (f),
  // so whatever is on screen can be shared as a link.
  // push = a new step in the browser history, so Back returns to what was on screen before the click.
  function setHash(link, path, file, push = false) {
    const p = new URLSearchParams({ a: link.id });
    if (path) p.set('p', path);
    if (file) p.set('f', file);
    const hash = '#' + p.toString();
    if (location.hash === hash) return;
    if (push) history.pushState(null, '', hash);
    else history.replaceState(null, '', hash);
  }
  let lbPushed = false; // the open photo added a history step (so closing it = going Back)
  let pendingFile = ''; // file to open once its folder has loaded (from a shared link)

  function openLink(link, path = '', file = '', push = false) {
    current = { link, path };
    pendingFile = file;
    setHash(link, path, '', push);
    renderList();
    $('viewerBar').hidden = false;
    $('viewerTitle').innerHTML = lockIcon(link) + esc(link.alias);
    if (config.dropboxApi) loadFolder();
    else renderFallback(link);
    updatePaneBar();
    setFiltersOpen(false, false); // fold the filters away once an album is picked (doesn't change the saved preference)
    // On phones, tuck the pane away once an album is picked so the photos get the screen.
    if (isPhone.matches) { setPaneCollapsed(true); scrollToViewer(); }
  }

  // ------------------------------------------------------------ phone: collapsible filters/list pane
  const isPhone = matchMedia('(max-width: 760px)');
  const leftPane = $('leftPane');

  function updatePaneBar() {
    const l = current?.link;
    $('paneBarText').textContent = l ? `${l.alias}${l.date ? ' · ' + fmtDate(l.date) : ''}` : '';
    $('hidePane').hidden = !l; // the pane can only be hidden once an album is selected
    if (!l) setPaneCollapsed(false);
  }
  function setPaneCollapsed(on) {
    if (on && !current) return;
    leftPane.classList.toggle('collapsed', on);
    $('paneBar').setAttribute('aria-expanded', String(!on));
    $('hidePane').setAttribute('aria-expanded', String(!on));
  }
  function scrollToViewer() {
    // Put the top of the photos just under the pinned header + bar.
    const header = document.querySelector('.site-header');
    const pinnedHeader = getComputedStyle(header).position === 'sticky' ? header.offsetHeight : 0;
    const top = document.querySelector('.right').getBoundingClientRect().top + scrollY - leftPane.offsetHeight - pinnedHeader;
    scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }
  $('paneBar').addEventListener('click', () => setPaneCollapsed(false));
  $('hidePane').addEventListener('click', () => setPaneCollapsed(true));

  function renderCrumbs() {
    const crumbs = $('crumbs');
    const parts = current.path.split('/').filter(Boolean);
    if (!parts.length) { crumbs.hidden = true; return; }
    crumbs.hidden = false;
    let html = `<button type="button" data-path="">${esc(current.link.alias)}</button>`;
    let acc = '';
    parts.forEach((part, i) => {
      acc += '/' + part;
      html += '<span class="sep">/</span>' + (i === parts.length - 1 ? `<span>${esc(part)}</span>` : `<button type="button" data-path="${esc(acc)}">${esc(part)}</button>`);
    });
    crumbs.innerHTML = html;
  }

  const apiUrl = (kind, extra) => `/api/dropbox/${kind}?` + new URLSearchParams({ id: current.link.id, ...extra });
  const checkUrl = (p) => '/api/credits/check?' + new URLSearchParams({ id: current.link.id, path: p });

  async function loadFolder() {
    const token = ++loadToken;
    const viewer = $('viewer');
    renderCrumbs();
    viewer.innerHTML = '<div class="spinner"></div>';
    try {
      const res = await fetch(apiUrl('list', { path: current.path }));
      const data = await res.json();
      if (token !== loadToken) return;
      if (res.status === 401) { viewer.innerHTML = ''; return showGate(); }
      if (res.status === 403 && data.blocked) { viewer.innerHTML = ''; return showBlocked(data); }
      if (res.status === 403 && data.locked) return renderLocked();
      if (!res.ok) throw new Error(data.error || 'Could not load this album.');
      renderEntries(data.entries);
      if (pendingFile) {
        const want = pendingFile.toLowerCase();
        pendingFile = '';
        const i = mediaItems.findIndex((m) => m.path.toLowerCase() === want);
        if (i >= 0) openLightbox(i);
        else {
          const tile = [...viewer.querySelectorAll('[data-file]')].find((t) => t.dataset.file.toLowerCase() === want);
          if (tile) { tile.scrollIntoView({ block: 'center' }); tile.classList.add('flash'); }
        }
      }
    } catch (err) {
      if (token !== loadToken) return;
      viewer.innerHTML = `<div class="notice"><p>${esc(err.message)}</p>
</div>`;
    }
  }

  // Album with a password: ask for it, then load the album (and any photo a shared link pointed to).
  function renderLocked() {
    const link = current.link;
    $('crumbs').innerHTML = '';
    $('viewer').innerHTML = `<form class="unlock" id="unlockForm" autocomplete="off">
        <div class="unlock-icon" aria-hidden="true">🔒</div>
        <h3>${esc(link.alias)} is password protected</h3>
        <p>Enter the album password to see the photos. You'll only need to do this once on this device.</p>
        <div class="unlock-row">
          <input type="password" id="unlockPw" placeholder="Album password" aria-label="Album password" required maxlength="200" autocomplete="off">
          <button class="btn primary" type="submit" id="unlockBtn">Unlock</button>
        </div>
        <p class="unlock-error" id="unlockError" role="alert"></p>
      </form>`;
    const pw = $('unlockPw');
    if (!isPhone.matches) pw.focus();
    $('unlockForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('unlockBtn').disabled = true;
      $('unlockError').textContent = '';
      try {
        const res = await fetch(`/api/links/${encodeURIComponent(link.id)}/unlock`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw.value }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) return showGate();
        if (res.status === 403 && data.blocked) return showBlocked(data);
        if (!res.ok) throw new Error(data.error || 'Could not unlock this album.');
        link.unlocked = true;
        renderList();
        $('viewerTitle').innerHTML = lockIcon(link) + esc(link.alias);
        loadFolder();
      } catch (err) {
        $('unlockError').textContent = err.message;
        pw.select();
      } finally {
        if ($('unlockBtn')) $('unlockBtn').disabled = false;
      }
    });
  }

  function renderEntries(entries) {
    const viewer = $('viewer');
    const folders = entries.filter((e) => e.type === 'folder');
    const files = entries.filter((e) => e.type === 'file');
    mediaItems = files.filter((f) => f.kind === 'image' || f.kind === 'video');
    if (!entries.length) {
      viewer.innerHTML = '<div class="notice"><p>This folder is empty.</p></div>';
      return;
    }
    const icon = { video: '🎬', file: '📄' };
    let html = '';
    if (folders.length) {
      html += `<div class="section-title">Folders · ${folders.length}</div><div class="grid">` +
        folders.map((f) => `<button type="button" class="tile folder" data-folder="${esc(f.path)}">
          <div class="thumb"><span class="icon">📁</span></div><div class="name">${esc(f.name)}</div></button>`).join('') + '</div>';
    }
    if (files.length) {
      html += `<div class="section-title">Files · ${files.length}</div><div class="grid">` +
        files.map((f) => {
          const thumb = f.kind === 'image' || f.kind === 'video'
            ? `<img loading="lazy" alt="" draggable="false" src="${esc(apiUrl('thumb', { path: f.path, size: 'w480h320', v: f.rev || '' }))}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'icon',textContent:'${f.kind === 'video' ? '🎬' : '🖼'}'}))">`
            : `<span class="icon">${icon.file}</span>`;
          // A div, not a <button>: it holds its own download button.
          return `<div role="button" tabindex="0" class="tile" data-file="${esc(f.path)}" title="${esc(f.name)} · ${esc(fmtSize(f.size))}">
            <div class="thumb">${thumb}</div>
            ${f.kind === 'video' ? '<span class="badge">▶ video</span>' : ''}
            <button type="button" class="tile-dl" data-download="${esc(f.path)}" aria-label="Download ${esc(f.name)}" title="Download">${DL_ICON}</button>
            <div class="name">${esc(f.name)}</div></div>`;
        }).join('') + '</div>';
    }
    viewer.innerHTML = html;
  }

  // Without API credentials: Dropbox Embedder (needs an app key + allowed domain), else a link card.
  let embedderLoading = null;
  function loadEmbedder() {
    if (window.Dropbox?.embed) return Promise.resolve();
    embedderLoading ??= new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://www.dropbox.com/static/api/2/dropins.js';
      s.id = 'dropboxjs';
      s.dataset.appKey = config.embedderKey;
      s.onload = resolve; s.onerror = reject;
      document.head.appendChild(s);
    });
    return embedderLoading;
  }

  async function renderFallback(link) {
    $('crumbs').hidden = true;
    const viewer = $('viewer');
    const card = `<div class="notice"><p>Open this album in Dropbox to browse it.</p>
      <a class="btn primary" href="${esc(link.url)}" target="_blank" rel="noopener">Open in Dropbox ↗</a></div>`;
    if (!link.url || !config.embedderKey) { viewer.innerHTML = '<div class="notice"><p>This album isn\'t available right now.</p></div>'; return; }
    viewer.innerHTML = '<div class="embed-host" id="embedHost"></div>';
    try {
      await loadEmbedder();
      window.Dropbox.embed({ link: link.url, file: { zoom: 'best' }, folder: { view: 'grid', headerSize: 'small' } }, $('embedHost'));
    } catch {
      viewer.innerHTML = card;
    }
  }

  // ------------------------------------------------------------ discourage saving previews
  // Not foolproof (screenshots, developer tools), but stops right-click "Save image", long-press save and drag-out.
  const DL_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';
  const protectedMedia = (t) => t instanceof Element && t.closest('#viewer img, #lbStage img, #lbStage video');
  document.addEventListener('contextmenu', (e) => { if (protectedMedia(e.target)) e.preventDefault(); });
  document.addEventListener('dragstart', (e) => { if (protectedMedia(e.target)) e.preventDefault(); });

  // ------------------------------------------------------------ lightbox
  function openLightbox(i, push = false) {
    const wasOpen = $('lightbox').classList.contains('open');
    lbIndex = i;
    const item = mediaItems[i];
    const stage = $('lbStage');
    stage.querySelectorAll('img, video').forEach((el) => el.remove());
    let el;
    if (item.kind === 'video') {
      el = document.createElement('video');
      el.controls = true; el.autoplay = true; el.playsInline = true;
      el.setAttribute('controlslist', 'nodownload noplaybackrate'); el.disablePictureInPicture = true;
      el.src = apiUrl('file', { path: item.path });
    } else {
      // Large rendered preview works for RAW/HEIC too; the Download button gets the original.
      el = document.createElement('img');
      el.alt = item.name;
      el.draggable = false;
      el.src = apiUrl('thumb', { path: item.path, size: 'w2048h1536', v: item.rev || '' });
    }
    stage.prepend(el);
    $('lbName').textContent = item.name;
    $('lbName').title = item.name;
    $('lbPos').textContent = `${i + 1} / ${mediaItems.length}`;
    $('lbSize').textContent = item.size != null ? `  ·  ${fmtSize(item.size)}` : '';
    $('lbDownload').href = apiUrl('file', { path: item.path, download: '1' });
    updateDownloadHint(item.path);
    $('lbPrev').hidden = mediaItems.length < 2;
    $('lbNext').hidden = mediaItems.length < 2;
    $('lightbox').classList.add('open');
    if (current) {
      const addStep = push && !wasOpen; // Next/Previous replace the step instead of adding one per photo
      setHash(current.link, current.path, item.path, addStep);
      if (addStep) lbPushed = true;
    }
    // Warm the next image.
    const next = mediaItems[(i + 1) % mediaItems.length];
    if (next && next.kind === 'image') new Image().src = apiUrl('thumb', { path: next.path, size: 'w2048h1536', v: next.rev || '', pre: '1' }); // warms the server cache; not counted as a view
  }
  // Closing by ×, Esc or clicking outside: if opening the photo added a history step, go Back to remove it.
  function userCloseLightbox() {
    if (lbPushed) { lbPushed = false; history.back(); return; } // popstate closes it
    closeLightbox();
  }
  function closeLightbox() {
    lbPushed = false;
    $('lightbox').classList.remove('open');
    $('lbStage').querySelectorAll('img, video').forEach((el) => el.remove());
    lbIndex = -1;
    if (current) setHash(current.link, current.path);
  }

  // Share the link to the photo on screen: the phone's share sheet where there is one, otherwise copy it.
  let toastTimer = null;
  function toast(text) {
    const t = $('lbToast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
  }
  $('lbShare').addEventListener('click', async () => {
    const item = mediaItems[lbIndex];
    const url = location.href;
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: item ? item.name : document.title, url }); } catch { /* cancelled */ }
      return;
    }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch { prompt('Copy this link:', url); }
  });
  const step = (d) => openLightbox((lbIndex + d + mediaItems.length) % mediaItems.length);

  // Swipe left / right on touch screens. The photo follows the finger, then slides out or snaps back.
  (() => {
    const stage = $('lbStage');
    let x0 = 0, y0 = 0, dx = 0, t0 = 0, tracking = false, horizontal = null;
    const media = () => stage.querySelector('img, video');
    const setX = (x, animate) => {
      const m = media();
      if (!m) return;
      m.style.transition = animate ? 'transform .18s ease-out, opacity .18s ease-out' : 'none';
      m.style.transform = x ? `translateX(${x}px)` : '';
      m.style.opacity = x ? String(Math.max(0.35, 1 - Math.abs(x) / innerWidth)) : '';
    };
    stage.addEventListener('touchstart', (e) => {
      // Ignore pinch-zoom and swipes while the page is zoomed in.
      if (e.touches.length !== 1 || mediaItems.length < 2 || (visualViewport && visualViewport.scale > 1.01)) { tracking = false; return; }
      if (e.target.closest('.lb-nav')) { tracking = false; return; }
      x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0; t0 = Date.now();
      tracking = true; horizontal = null;
    }, { passive: true });
    stage.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
      if (horizontal === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) horizontal = Math.abs(mx) > Math.abs(my);
      if (!horizontal) return;
      e.preventDefault(); // keep the page from scrolling sideways
      dx = mx;
      setX(dx, false);
    }, { passive: false });
    const end = () => {
      if (!tracking) return;
      tracking = false;
      if (!horizontal) return;
      const fast = Math.abs(dx) > 30 && Date.now() - t0 < 250; // a quick flick counts too
      if (Math.abs(dx) > innerWidth * 0.2 || fast) {
        const dir = dx < 0 ? 1 : -1; // swipe left = next
        setX(-dir * innerWidth, true);
        setTimeout(() => step(dir), 150);
      } else {
        setX(0, true);
      }
    };
    stage.addEventListener('touchend', end);
    stage.addEventListener('touchcancel', () => { tracking = false; setX(0, true); });
  })();

  // ------------------------------------------------------------ events
  $('linkList').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const link = links.find((l) => l.id === btn.dataset.id);
    if (link) openLink(link, '', '', true);
  });

  // Download straight from a preview tile (uses a credit when paid downloads are on).
  async function downloadFile(p) {
    if (!(await guardDownload(p))) return;
    location.href = apiUrl('file', { path: p, download: '1' });
    setTimeout(refreshCredits, 2500);
  }
  $('viewer').addEventListener('keydown', (e) => {
    const tile = e.target.closest('div.tile[data-file]');
    if (tile && e.target === tile && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); tile.click(); }
  });
  $('viewer').addEventListener('click', (e) => {
    const dl = e.target.closest('[data-download]');
    if (dl) { e.stopPropagation(); downloadFile(dl.dataset.download); return; }
    const folder = e.target.closest('[data-folder]');
    if (folder) { current.path = folder.dataset.folder; setHash(current.link, current.path, '', true); loadFolder(); return; }
    const file = e.target.closest('[data-file]');
    if (!file) return;
    const i = mediaItems.findIndex((m) => m.path === file.dataset.file);
    if (i >= 0) openLightbox(i, true);
    else guardDownload(file.dataset.file).then((ok) => { if (ok) { window.open(apiUrl('file', { path: file.dataset.file }), '_blank', 'noopener'); setTimeout(refreshCredits, 2500); } });
  });

  $('crumbs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-path]');
    if (!b) return;
    current.path = b.dataset.path; setHash(current.link, current.path, '', true); loadFolder();
  });

  $('lbClose').addEventListener('click', userCloseLightbox);
  $('lbPrev').addEventListener('click', () => step(-1));
  $('lbNext').addEventListener('click', () => step(1));
  $('lightbox').addEventListener('click', (e) => { if (e.target.id === 'lbStage') userCloseLightbox(); });
  document.addEventListener('keydown', (e) => {
    if (lbIndex < 0) return;
    if (e.key === 'Escape') userCloseLightbox();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  });

  for (const [key, sel] of Object.entries(selects)) {
    sel.addEventListener('change', () => { filters[key] = sel.value; refresh(); });
  }
  $('fSearch').addEventListener('input', (e) => { filters.q = e.target.value.trim(); refresh(); });

  // Date range: "from" and "to" month lists, holding only the months that have albums (newest first).
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
  function fillMonths() {
    const months = [...new Set(links.map((l) => (l.date || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
    const opts = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
    $('fFrom').innerHTML = `<option value="">Earliest</option>${opts}`;
    $('fTo').innerHTML = `<option value="">Latest</option>${opts}`;
    $('fFrom').value = filters.from;
    $('fTo').value = filters.to;
  }
  $('fFrom').addEventListener('change', (e) => { filters.from = e.target.value; refresh(); });
  $('fTo').addEventListener('change', (e) => { filters.to = e.target.value; refresh(); });

  // Collapsible filter panel. Remembers your choice; starts closed on phones, open elsewhere.
  function setFiltersOpen(open, remember) {
    $('filtersPanel').classList.toggle('closed', !open);
    $('filtersToggle').setAttribute('aria-expanded', String(open));
    if (remember) try { localStorage.setItem('ptp.filtersOpen', open ? '1' : '0'); } catch { /* private mode */ }
  }
  {
    let saved = null;
    try { saved = localStorage.getItem('ptp.filtersOpen'); } catch { /* ignore */ }
    setFiltersOpen(saved === null ? !matchMedia('(max-width: 760px)').matches : saved === '1', false);
  }
  $('filtersToggle').addEventListener('click', () => setFiltersOpen($('filtersPanel').classList.contains('closed'), true));

  $('clearFilters').addEventListener('click', () => {
    Object.keys(filters).forEach((k) => { filters[k] = ''; });
    $('fSearch').value = '';
    $('fFrom').value = ''; $('fTo').value = '';
    refresh();
  });

  // ------------------------------------------------------------ boot
  async function loadSite() {
    try {
      const [cfgRes, linksRes] = await Promise.all([fetch('/api/config'), fetch('/api/links')]);
      if (linksRes.status === 401) return showGate();
      if (linksRes.status === 403) return showBlocked(await linksRes.json().catch(() => ({})));
      config = await cfgRes.json();
      links = await linksRes.json();
    } catch {
      $('linkList').innerHTML = '<li class="empty">Could not load albums.</li>';
      return;
    }
    fillMonths();
    refresh();
    openFromHash();
    await refreshCredits();
    finishPayReturn();
  }

  // Show whatever the address describes (page load, Back/Forward, or a link pasted into the tab).
  function openFromHash() {
    const h = new URLSearchParams(location.hash.slice(1));
    const link = links.find((l) => l.id === h.get('a'));
    if (!link) return showHome();
    const path = h.get('p') || '', file = h.get('f') || '';
    const sameFolder = current && current.link.id === link.id && current.path === path;
    if (sameFolder && file && mediaItems.length) {
      const i = mediaItems.findIndex((m) => m.path.toLowerCase() === file.toLowerCase());
      if (i >= 0) return openLightbox(i);
    }
    if (lbIndex >= 0) closeLightbox();
    if (sameFolder && !file) return; // just closed the photo: the folder is already showing
    openLink(link, path, file);
  }
  // Back to the start: no album picked.
  const homeHtml = $('viewer').innerHTML;
  function showHome() {
    if (lbIndex >= 0) closeLightbox();
    if (!current) return;
    current = null;
    loadToken++; // ignore a folder still loading
    pendingFile = '';
    mediaItems = [];
    renderList();
    $('viewerBar').hidden = true;
    $('viewer').innerHTML = homeHtml;
    updatePaneBar();
  }
  window.addEventListener('popstate', () => { if (links.length) openFromHash(); });

  // ------------------------------------------------------------ email gate
  const gate = $('gate');
  let gateEmail = '';
  let resendTimer = null;

  function showGate() {
    gate.hidden = false;
    document.body.classList.add('gated');
    gateStep('email');
  }
  // Blocked by the admin: no way forward from here except "Not you?" in the header.
  // `info` is the server's reply: { error or message, contact }.
  function showBlocked(info = {}) {
    gate.hidden = false;
    document.body.classList.add('gated');
    $('gateEmailStep').hidden = true;
    $('gateCodeStep').hidden = true;
    $('gateBlockedStep').hidden = false;
    const msg = info.message || info.error || 'Access to the photos has been turned off for this email.';
    const who = $('visitorEmail').textContent || gateEmail || '';
    const mail = info.contact
      ? `mailto:${info.contact}?subject=${encodeURIComponent('Access to Phil Tang Photos')}&body=${encodeURIComponent(`Hi,\n\nMy access to Phil Tang Photos has been turned off${who ? ` (${who})` : ''}. Could you take a look?\n\nThanks`)}`
      : '';
    $('gateBlockedMsg').innerHTML = esc(msg) + (mail
      ? ` If you think this is a mistake, email <a href="${esc(mail)}">${esc(info.contact)}</a>.`
      : ' If you think this is a mistake, please get in touch.');
    $('gateError').textContent = '';
  }
  function gateStep(step) {
    $('gateBlockedStep').hidden = true;
    $('gateEmailStep').hidden = step !== 'email';
    $('gateCodeStep').hidden = step !== 'code';
    $('gateError').textContent = '';
    setTimeout(() => (step === 'email' ? $('gateEmail') : $('gateCode')).focus(), 0);
  }
  function gateBusy(btn, busy, label) { btn.disabled = busy; btn.textContent = label; }
  function startResendCountdown(sec) {
    clearInterval(resendTimer);
    const b = $('gateResend');
    let left = Math.ceil(sec);
    const tick = () => {
      b.disabled = left > 0;
      b.textContent = left > 0 ? `Resend code (${left}s)` : 'Resend code';
      if (left-- <= 0) clearInterval(resendTimer);
    };
    tick();
    resendTimer = setInterval(tick, 1000);
  }

  async function requestCode() {
    const res = await fetch('/api/visitor/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: gateEmail }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (data.blocked) { showBlocked(data); throw Object.assign(new Error(''), { handled: true }); }
      if (data.retryAfter) startResendCountdown(data.retryAfter);
      throw new Error(data.error || 'Could not send the code.');
    }
    startResendCountdown(data.resendAfter || 45);
  }

  $('gateEmailForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('gateSend');
    gateEmail = $('gateEmail').value.trim();
    $('gateError').textContent = '';
    gateBusy(btn, true, 'Sending…');
    try {
      await requestCode();
      $('gateSentTo').textContent = gateEmail;
      $('gateCode').value = '';
      gateStep('code');
    } catch (err) {
      $('gateError').textContent = err.message;
    } finally {
      gateBusy(btn, false, 'Send code');
    }
  });

  $('gateCodeForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('gateVerify');
    $('gateError').textContent = '';
    gateBusy(btn, true, 'Checking…');
    try {
      const res = await fetch('/api/visitor/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: gateEmail, code: $('gateCode').value }) });
      const data = await res.json().catch(() => ({}));
      if (data.blocked) return showBlocked(data);
      if (!res.ok) throw new Error(data.error || 'That code is not right.');
      gate.hidden = true;
      document.body.classList.remove('gated');
      setVisitor(data.email);
      loadSite();
    } catch (err) {
      $('gateError').textContent = err.message;
      $('gateCode').select();
    } finally {
      gateBusy(btn, false, 'View photos');
    }
  });
  // Submit automatically once 6 digits are typed or pasted.
  $('gateCode').addEventListener('input', (e) => {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
    if (e.target.value.length === 6) $('gateCodeForm').requestSubmit();
  });
  $('gateResend').addEventListener('click', async () => {
    $('gateError').textContent = '';
    try { await requestCode(); $('gateError').innerHTML = '<span class="ok">A new code is on its way.</span>'; }
    catch (err) { $('gateError').textContent = err.message; }
  });
  $('gateChange').addEventListener('click', () => gateStep('email'));

  // ------------------------------------------------------------ paid downloads
  let credits = { mode: 'off' };
  let toastT = null;
  function notice(text) {
    const t = $('noticeToast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toastT);
    toastT = setTimeout(() => t.classList.remove('show'), 4500);
  }
  async function refreshCredits() {
    try { const r = await fetch('/api/credits/me'); if (r.ok) credits = await r.json(); } catch { /* keep the last known */ }
    const chip = $('creditsChip');
    const m = credits.mode;
    chip.hidden = !['credits', 'unlimited', 'domain'].includes(m);
    chip.classList.toggle('free', m !== 'credits');
    chip.classList.toggle('empty', m === 'credits' && !credits.balance);
    chip.textContent = m === 'unlimited' ? 'Unlimited downloads'
      : m === 'domain' ? 'Free downloads'
      : `${credits.balance} download${credits.balance === 1 ? '' : 's'} left`;
    chip.title = m === 'credits' ? 'Buy more downloads' : m === 'domain' ? `Free for @${credits.domain} emails` : '';
    if (lbIndex >= 0) updateDownloadHint(mediaItems[lbIndex].path);
  }
  // Ask the server whether this file would use a credit; if none left, offer to buy.
  async function guardDownload(p) {
    if (credits.mode !== 'credits') return true;
    try {
      const r = await fetch(checkUrl(p));
      const c = await r.json();
      if (c.allowed) return true;
    } catch { return true; } // let the server decide
    openBuy('You have no downloads left. Buy a pack to download this file.');
    return false;
  }
  async function updateDownloadHint(p) {
    const b = $('lbDownload');
    if (credits.mode !== 'credits') { b.title = 'Download'; b.classList.remove('costs'); return; }
    try {
      const c = await (await fetch(checkUrl(p))).json();
      b.title = c.owned ? 'Download (already yours — free)' : c.allowed ? `Download (uses 1 of your ${c.balance} downloads)` : 'Download (buy downloads first)';
      b.classList.toggle('costs', !c.owned);
    } catch { b.title = 'Download'; }
  }
  $('lbDownload').addEventListener('click', async (e) => {
    if (credits.mode !== 'credits') return; // free: just let the link download
    e.preventDefault();
    const href = $('lbDownload').href;
    if (await guardDownload(mediaItems[lbIndex].path)) {
      location.href = href;
      setTimeout(refreshCredits, 2500);
    }
  });

  function openBuy(reason) {
    $('buyError').textContent = '';
    $('buyIntro').textContent = (reason ? reason + ' ' : '') + 'Each download is the full-resolution original. Downloading a file you already have again is free.';
    const packs = credits.packs || [];
    $('buyPacks').innerHTML = credits.canBuy && packs.length
      ? packs.map((p) => `<button class="buy-pack" type="button" data-pack="${esc(p.id)}"><b>${p.credits}</b> downloads<span>${esc(p.price)}</span></button>`).join('')
      : '';
    $('buyNote').innerHTML = credits.canBuy && packs.length
      ? 'Secure payment by card, Apple Pay or Google Pay through Stripe.'
      : `Buying downloads online isn't available yet.${credits.contact ? ` Email <a href="mailto:${esc(credits.contact)}?subject=${encodeURIComponent('Downloads – Phil Tang Photos')}">${esc(credits.contact)}</a> to arrange some.` : ''}`;
    $('buyModal').hidden = false;
  }
  const closeBuy = () => { $('buyModal').hidden = true; };
  $('buyClose').addEventListener('click', closeBuy);
  $('buyModal').addEventListener('click', (e) => { if (e.target === $('buyModal')) closeBuy(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('buyModal').hidden) closeBuy(); });
  $('creditsChip').addEventListener('click', () => { if (credits.mode === 'credits') openBuy(''); });
  $('buyPacks').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pack]');
    if (!b) return;
    $('buyPacks').querySelectorAll('button').forEach((x) => { x.disabled = true; });
    b.classList.add('busy');
    try {
      const r = await fetch('/api/credits/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId: b.dataset.pack, returnTo: location.hash }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.url) throw new Error(d.error || 'Could not start the payment.');
      location.href = d.url; // Stripe's payment page
    } catch (err) {
      $('buyError').textContent = err.message;
      $('buyPacks').querySelectorAll('button').forEach((x) => { x.disabled = false; });
      b.classList.remove('busy');
    }
  });

  // Back from Stripe: /?paid=<session id>&r=<where they were>
  const payReturn = (() => {
    const sp = new URLSearchParams(location.search);
    if (!sp.has('paid')) return null;
    const out = { id: sp.get('paid') };
    history.replaceState(null, '', '/' + (sp.get('r') || location.hash || ''));
    return out;
  })();
  async function finishPayReturn() {
    if (!payReturn) return;
    if (payReturn.id === 'cancel') return notice('Payment cancelled — nothing was charged.');
    try {
      const r = await fetch('/api/credits/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: payReturn.id }) });
      const d = await r.json().catch(() => ({}));
      if (d.ok) notice(`Thank you! ${d.credits} downloads ${d.already ? 'are' : 'have been'} added.`);
      else if (d.pending) notice('Your payment is still processing. Your downloads will appear shortly.');
      else notice(d.error || 'We could not confirm that payment. If you were charged, please get in touch.');
    } catch { notice('We could not confirm that payment yet. Refresh in a moment.'); }
    refreshCredits();
  }

  function setVisitor(email) {
    $('visitorEmail').textContent = email || '';
    $('visitorBox').hidden = !email;
  }
  $('visitorLogout').addEventListener('click', async () => {
    await fetch('/api/visitor/logout', { method: 'POST' });
    location.hash = '';
    location.reload();
  });

  // ------------------------------------------------------------ boot
  (async () => {
    let me = { verified: false };
    try { me = await fetch('/api/visitor/me').then((r) => r.json()); } catch { /* treat as not verified */ }
    if (me.blocked) { setVisitor(me.email); return showBlocked(me); }
    if (!me.verified) return showGate();
    setVisitor(me.email);
    loadSite();
  })();
})();

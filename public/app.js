'use strict';
(() => {
  // Some antivirus HTTPS scanners (ESET seen) now and then drop the connection: the request fails with a network error
  // (ERR_HTTP2_PROTOCOL_ERROR) before the server saw it. Try it again on a fresh connection, up to 3 times.
  const rawFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    for (let i = 0; ; i++) {
      try { return await rawFetch(input, init); }
      catch (err) {
        if (i >= 3 || err?.name === 'AbortError' || init?.signal?.aborted) throw err;
        await new Promise((r) => setTimeout(r, 300 * (i + 1) * (0.75 + Math.random() / 2)));
      }
    }
  };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const fmtSize = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`);

  let config = { dropboxApi: false };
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
  // fileType doesn't pick albums: it narrows the files shown in the album (or Favorites) that is open.
  // Filters in MULTI hold a list and match any of the values ticked; the others hold one value.
  const MULTI = new Set(['eventSubType', 'team', 'location', 'fileType']);
  const noFilter = (k) => (MULTI.has(k) ? [] : '');
  const isSet = (v) => (Array.isArray(v) ? v.length > 0 : Boolean(v));
  const filters = Object.fromEntries(['q', 'from', 'to', 'fileType', ...Object.keys(FACETS)].map((k) => [k, noFilter(k)]));
  const selects = Object.fromEntries(Object.entries(FACETS).map(([k, f]) => [k, f.sel]));
  let current = null;     // { link, path }
  // This page is at three addresses. /view: albums and pages opened from the start page (new.js), without the filters and list
  // beside them; the button bar and the breadcrumbs, which lead back to the start page, stay at the top. /classic: the older
  // site, all in one page. And / for those who haven't signed in: once they have, the start page is there instead (src/index.js).
  const HOME = location.pathname === '/', newUi = location.pathname === '/view', PAGE = newUi ? '/view' : HOME ? '/' : '/classic';
  try { if (PAGE === '/classic') sessionStorage.setItem('ptp_ui', 'classic'); else if (newUi) sessionStorage.removeItem('ptp_ui'); } catch { /* private mode */ } // where to come back to after paying
  document.querySelector('.site-header h1 a').href = newUi ? '/' : PAGE;
  if (newUi) {
    document.documentElement.classList.add('from-new');
    const top = document.createElement('div');
    top.className = 'new-top'; $('viewerBar').before(top); top.append($('viewerBar'), $('crumbs'));
    $('helpOpen').remove(); // Help is in the bar at the bottom
    const gear = $('settingsLink'); gear.href = '/#settings'; gear.title = 'Settings'; gear.setAttribute('aria-label', 'Settings');
  }
  let aboutOpen = false;  // one of the pages (About me, FAQ) is showing
  let pageKey = '';       // which one
  const PAGES = {
    about: { title: 'About me', icon: '👤', placeholder: 'Write about yourself…' },
    faq: { title: 'Help', icon: '❓', placeholder: 'Write your questions and answers…' },
    howto: { title: 'Help',  placeholder: 'Write how to use the site…' },
    contact: { title: 'Help', paint: () => paintHelp('', helpCard()) },
    market: { title: 'Marketplace', icon: '🛒', paint: () => paintMarket() }, // drawn from the prices in the settings, not written by hand
    partners: { title: 'Partners', icon: '🤝', paint: () => paintSponsors() }, // in the list once an admin has added one
    premium: { title: 'Premium', paint: () => paintPremium() }, // /classic has its parts in the list instead
    terms: { title: 'Terms of use', icon: '📄', placeholder: 'Write the terms of use…' }, // visitors see it once it is switched on
  };
  const HELP_TABS = { faq: 'FAQ', howto: 'How to', contact: 'Send a message' }; // the tabs of the Help page, in alphabetical order
  let termsState = { on: false, needed: false };
  const pageFromHash = () => { const k = location.hash.slice(1).replace(/^sponsors$/, 'partners'); return k === 'help' ? 'faq' : /^(slideshow|recap|eventshow|eventfind)$/.test(k) ? 'premium' : PAGES[k] ? k : ''; };
  let isAdmin = false;
  let premium = false;    // Premium or Unlimited ticked (or an admin): slide shows and the photo editor
  let clean = false;      // Unlimited ticked (or an admin): no watermarks. Premium alone keeps them.
  let canTagUser = false; // power users and admins tag teams; visitors see the teams only
  let mediaItems = [];    // image/video entries in current folder, for the lightbox
  // Favorites: starred files from any album, shown together under the Favorites node. Keys are "albumId|path".
  const FAV_ID = 'favorites'; // stands for Favorites among the collections' ids: the built-in one, which can't be renamed or deleted
  const FAV_LINK = { id: '', alias: 'Favorites', fav: true };
  const inFav = () => Boolean(current?.link?.fav);
  let favList = [];        // [{ linkId, album, albumDate, path, name, kind, size, rev, added, locked? }]
  let favs = new Set();    // keys of the starred files
  let favRef = new Map();  // in the Favorites view: tile key -> its favorite
  let favDirty = false;    // a favorite (or, in a team's view, that team's tag) was removed in the viewer: redraw when it closes
  // Team tags: the team list with tagged-file counts, the open team's tagged files, and the viewer file's teams.
  let teamsInfo = { teams: [], counts: {}, maxTeams: 10 };
  let teamList = [];
  let fileTags = null;     // { key, item, implied, tags, albumTeams, maxTeams, canAddTeams } | { key, loading } | { key, error }
  const inTeamView = () => Boolean(current?.link?.team);
  // Collections, named lists shown like Favorites ({ id, name, n, parent, full }). parent: the collection it is inside (two levels at most), or ''.
  let lists = [], listNow = [], listsReady = Promise.resolve();
  const inList = () => Boolean(current?.link?.list);
  const plainFav = () => inFav() && !inTeamView() && !inList();
  const taggedCount = (team) => { const k = Object.keys(teamsInfo.counts).find((t) => t.toLowerCase() === String(team).toLowerCase()); return k ? teamsInfo.counts[k] : 0; };
  let lbIndex = -1;
  let loadToken = 0;

  // ------------------------------------------------------------ filtering
  function matches(l, skip, f = filters) { // f: other filters than the page's own (the custom slide show has its own)
    const filters = f;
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
      if (k === skip || !isSet(filters[k])) continue;
      const wanted = [filters[k]].flat();
      if (!valuesOf(l, k).some((v) => wanted.includes(v))) return false;
    }
    return true;
  }

  // ---- Multi-select dropdown: a button that looks like the other dropdowns and opens a list of checkboxes.
  // One popup serves every button (the filter panel and the custom slide show window).
  const msText = (values, all) => (values.length ? `<span class="ms-text">${esc(values.join(', '))}</span>${values.length > 1 ? `<span class="ms-n">${values.length}</span>` : ''}` : `<span class="ms-text">${esc(all)}</span>`);
  function paintMulti(btn, title, values, all) {
    btn.innerHTML = msText(values, all);
    btn.classList.toggle('on', values.length > 0);
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-label', `${title}: ${values.length ? values.join(', ') : all}`);
  }
  let multi = null; // { anchor(), pop, close(refocus) } while the list is open
  function openMulti({ anchor, title, options, values, onChange, extra, selectAll }) { // options: [{ value, label (if not the value), note }]; extra: { label, run }, one more button; selectAll: a Select all button (onChange's second value: everything was ticked with it)
    const again = multi && multi.anchor() === anchor();
    multi?.close(again);
    if (again) return; // a second click on the button closes it
    const picked = new Set(values);
    const pop = document.createElement('div');
    pop.className = 'ms-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', title);
    pop.innerHTML = `${options.length > 10 ? `<input type="text" class="ms-find" placeholder="Find…" aria-label="Find in ${esc(title)}">` : ''}
      <div class="ms-list">${options.map((o) => `<label class="ms-row"><input type="checkbox" value="${esc(o.value)}"${picked.has(o.value) ? ' checked' : ''}><span>${esc(o.label ?? o.value)}</span>${o.note === undefined ? '' : `<span class="ms-note">${esc(String(o.note))}</span>`}</label>`).join('')}<p class="ms-none" hidden>Nothing matches.</p></div>
      <div class="ms-foot">${selectAll ? '<button type="button" class="link-btn" data-tickall>Select all</button>' : ''}<button type="button" class="link-btn" data-clear>Clear</button>${extra ? `<button type="button" class="link-btn" data-extra>${esc(extra.label)}</button>` : ''}<button type="button" class="link-btn" data-done>Done</button></div>`;
    document.body.appendChild(pop);
    const clearBtn = pop.querySelector('[data-clear]');
    const place = () => {
      const a = anchor(); if (!a) return;
      const r = a.getBoundingClientRect(), gap = 4, edge = 8;
      const w = Math.min(Math.max(r.width, 240), innerWidth - edge * 2);
      const below = innerHeight - r.bottom - gap - edge, above = r.top - gap - edge;
      const up = below < 260 && above > below;
      pop.style.width = `${w}px`;
      pop.style.left = `${Math.max(edge, Math.min(r.left, innerWidth - w - edge))}px`;
      pop.style.maxHeight = `${Math.max(160, Math.min(380, up ? above : below))}px`;
      pop.style.top = up ? 'auto' : `${r.bottom + gap}px`;
      pop.style.bottom = up ? `${innerHeight - r.top + gap}px` : 'auto';
    };
    const send = (all = false) => { clearBtn.disabled = !picked.size; onChange(options.map((o) => o.value).filter((v) => picked.has(v)), all); anchor()?.setAttribute('aria-expanded', 'true'); place(); };
    const outside = (e) => { if (!pop.contains(e.target) && !anchor()?.contains(e.target)) close(false); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(true); } };
    function close(refocus) {
      if (!multi || multi.pop !== pop) return;
      multi = null; pop.remove();
      document.removeEventListener('pointerdown', outside, true);
      removeEventListener('keydown', key, true);
      removeEventListener('resize', place); removeEventListener('scroll', place, true);
      anchor()?.setAttribute('aria-expanded', 'false');
      if (refocus) anchor()?.focus();
    }
    multi = { anchor, pop, close };
    pop.addEventListener('change', (e) => {
      if (e.target.type !== 'checkbox') return;
      if (e.target.checked) picked.add(e.target.value); else picked.delete(e.target.value);
      send();
    });
    pop.addEventListener('input', (e) => {
      if (!e.target.matches('.ms-find')) return;
      const q = e.target.value.trim().toLowerCase(); let n = 0;
      for (const row of pop.querySelectorAll('.ms-row')) { row.hidden = !row.children[1].textContent.toLowerCase().includes(q); if (!row.hidden) n++; }
      pop.querySelector('.ms-none').hidden = n > 0;
    });
    pop.addEventListener('click', (e) => {
      if (e.target.closest('[data-done]')) close(true);
      else if (e.target.closest('[data-extra]')) { close(true); extra.run(); }
      else if (e.target.closest('[data-tickall]')) { // only those listed, when the Find box narrows them
        for (const row of pop.querySelectorAll('.ms-row:not([hidden])')) { const b = row.querySelector('input'); b.checked = true; picked.add(b.value); }
        send(options.every((o) => picked.has(o.value)));
      } else if (e.target.closest('[data-clear]')) { picked.clear(); for (const b of pop.querySelectorAll('.ms-row input')) b.checked = false; send(); }
    });
    pop.addEventListener('keydown', (e) => e.stopPropagation()); // arrows in here don't change the photo underneath
    pop.addEventListener('focusout', (e) => { if (e.relatedTarget && !pop.contains(e.relatedTarget) && !anchor()?.contains(e.relatedTarget)) close(false); }); // the button closes it itself
    document.addEventListener('pointerdown', outside, true);
    addEventListener('keydown', key, true); // before the windows' own Escape
    addEventListener('resize', place); addEventListener('scroll', place, true);
    clearBtn.disabled = !picked.size;
    anchor().setAttribute('aria-expanded', 'true');
    place();
    // Not the Find box: on a phone that would bring up the keyboard straight away.
    (pop.querySelector('.ms-row input') || clearBtn).focus({ preventScroll: true });
  }

  // Each dropdown shows values available given the *other* filters, with counts.
  const multiOptions = {}; // the choices in each multi-select filter
  function renderSelects() {
    for (const [key, sel] of Object.entries(selects)) {
      // Hide filters no album uses yet (e.g. League before any league has been entered).
      sel.closest('.row').hidden = !isSet(filters[key]) && !links.some((l) => valuesOf(l, key).length);
      const counts = new Map();
      for (const l of links) if (matches(l, key)) for (const v of valuesOf(l, key)) counts.set(v, (counts.get(v) || 0) + 1);
      for (const v of [filters[key]].flat()) if (v && !counts.has(v)) counts.set(v, 0);
      // Teams that only have tagged photos (no album lists them) can be picked too.
      const tagOnly = new Set();
      if (key === 'team') for (const t of Object.keys(teamsInfo.counts)) {
        if (teamsInfo.counts[t] > 0 && ![...counts.keys()].some((v) => v.toLowerCase() === t.toLowerCase())) { counts.set(t, 0); tagOnly.add(t); }
      }
      const values = [...counts.keys()].sort((a, b) => a.localeCompare(b));
      const note = (v) => (key === 'team' && !counts.get(v) && taggedCount(v) ? 'tagged photos' : counts.get(v));
      if (MULTI.has(key)) {
        multiOptions[key] = values.map((v) => ({ value: v, note: note(v) }));
        paintMulti(sel, FILTER_LABELS[key], filters[key], FACETS[key].all);
        continue;
      }
      sel.innerHTML = `<option value="">${FACETS[key].all}</option>` + values.map((v) => `<option value="${esc(v)}">${esc(v)} (${note(v)})</option>`).join('');
      sel.value = filters[key];
    }
  }

  // Tree: Year › Event type › "League - Event category" › albums.
  // Albums with neither a league nor a category sit right under the event type.
  const groupLabel = (l) => [l.league, l.eventSubType].map((v) => (v || '').trim()).filter(Boolean).join(' - ');
  // `userOpen` remembers what the user expanded/collapsed.
  const userOpen = new Map();
  const groupBy = (arr, fn) => arr.reduce((m, x) => { const k = fn(x); (m.get(k) || m.set(k, []).get(k)).push(x); return m; }, new Map());

  function renderList() {
    const shown = links.filter((l) => matches(l));
    const filtering = Object.values(filters).some(isSet);
    $('count').textContent = `${shown.length} of ${links.length} album${links.length === 1 ? '' : 's'}`;
    $('clearFilters').disabled = !filtering;
    const active = Object.values(filters).filter(isSet).length - (filters.from && filters.to ? 1 : 0); // a date range counts once
    $('filterCount').textContent = active ? String(active) : '';
    const list = $('linkList');
    // The About me and FAQ pages: always the last nodes of the tree.
    const aboutNode = Object.entries(PAGES).filter(([k]) => (k === 'faq' || !HELP_TABS[k]) && k !== 'premium' && (k !== 'terms' || termsState.on || isAdmin) && (k !== 'partners' || config.sponsors?.length)).map(([k, p], i) => `<li class="${i ? 'page-node' : 'about-node page-node'}"><button type="button" class="album about-link" data-page="${k}" aria-current="${aboutOpen && (pageKey === k || (k === 'faq' && Boolean(HELP_TABS[pageKey])))}">
        <div class="alias"><span aria-hidden="true">${p.icon}</span> ${esc(p.title)}</div></button></li>`).join('');
    // Visitors without Premium: what it is. (With it, its own entries are there instead.)
    const premNode = premium ? '' : '<li class="page-node"><button type="button" class="album" data-premium-info><div class="alias"><span aria-hidden="true">💎</span> Premium</div></button></li>';
    // Instagram / Facebook (set in admin): icon and name, linking to the account, below the pages.
    const socialNode = premNode + (config.social || []).map((x, i) => `<li class="social-node${i ? '' : ' first'}"><a class="album social-link" href="${esc(x.url)}" target="_blank" rel="noopener">
        <div class="alias"><span class="social-ico ${x.kind === 'instagram' ? 'ig' : 'fb'}">${SOCIAL_ICONS[x.kind] || ''}</span> ${esc(x.name)}</div></a></li>`).join('');
    const showNode = lists.map((l) => `<li class="fav-node list-node${['', ' list-sub', ' list-sub deep'][levelOf(l)]}"><button type="button" class="album fav-link" data-list-open="${esc(l.id)}" aria-current="${inList() && current.link.list === l.id && !aboutOpen}">
        <div class="alias"><span class="list-ico" aria-hidden="true">☰</span> ${esc(l.name)} <span class="node-count">${withSubs(l)}</span></div></button></li>`).join('')
      + `<li class="fav-node list-node"><button type="button" class="album list-new" data-list-new><div class="alias"><span class="list-ico" aria-hidden="true">＋</span> New collection</div></button></li>` + (premiumUi ? `
      <li class="page-node custom-show"><button type="button" class="album" data-custom-show>
        <div class="alias"><span aria-hidden="true">▶</span> Custom slide show</div></button></li>
      <li class="page-node custom-show"><button type="button" class="album" data-recap>
        <div class="alias"><span aria-hidden="true">✦</span> Season recap</div></button></li>` : '');
    // Favorites: right under the album tree.
    const favNode = filters.team.map((team) => `<li class="fav-node team-node"><button type="button" class="album fav-link" data-team-open="${esc(team)}" aria-current="${inTeamView() && current.link.team === team && !aboutOpen}">
        <div class="alias"><span class="team-ico" aria-hidden="true">${TAG_ICON}</span> Tagged photos · ${esc(team)} <span class="node-count">${taggedCount(team)}</span></div></button></li>`).join('')
      + `<li class="fav-node"><button type="button" class="album fav-link" data-fav-open title="Your built-in collection" aria-current="${plainFav() && !aboutOpen}">
        <div class="alias"><span class="fav-star" aria-hidden="true">${STAR_ON}</span> Favorites <span class="node-count">${favList.length}</span></div></button></li>` + showNode;
    if (!shown.length) {
      list.innerHTML = `<li class="empty">${links.length ? 'No albums match these filters.' : 'No albums yet.'}</li>` + favNode + aboutNode + socialNode;
      return;
    }

    const years = groupBy(shown, (l) => (l.date ? l.date.slice(0, 4) : 'Undated'));
    const yearKeys = [...years.keys()].sort((a, b) => (a === 'Undated') - (b === 'Undated') || b.localeCompare(a));
    const cur = inFav() ? null : current?.link;
    const curKeys = cur ? (() => {
      const y = cur.date ? cur.date.slice(0, 4) : 'Undated', t = cur.eventType || 'Other', c = groupLabel(cur);
      return new Set([`y:${y}`, `t:${y}|${t}`, `c:${y}|${t}|${c}`]);
    })() : new Set();
    // Default: newest year open when browsing; everything open when filtering; always open the path to the selected album.
    const isOpen = (key, defaultOpen) => (userOpen.has(key) ? userOpen.get(key) : defaultOpen || filtering || curKeys.has(key));
    const node = (key, open, label, count, cls, inner) => `
      <li><details class="${cls}" data-key="${esc(key)}"${open ? ' open' : ''}>
        <summary><span class="caret" aria-hidden="true"></span><span class="node-label">${label}</span><span class="node-count">${count}</span></summary>
        <ul>${inner}</ul></details></li>`;

    const albumItems = (albums) => albums
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.alias.localeCompare(b.alias))
      .map((l) => `
          <li><button type="button" class="album" data-id="${esc(l.id)}" aria-current="${cur?.id === l.id}">
            <div class="alias">${lockIcon(l)}${esc(l.alias)}</div>
            ${l.date || l.location ? `<div class="meta">
              ${l.date ? `<span>📅 ${esc(fmtDate(l.date))}</span>` : ''}
              ${l.location ? `<span>📍 ${esc(l.location)}</span>` : ''}
            </div>` : ''}
          </button></li>`).join('');

    list.innerHTML = yearKeys.map((y, yi) => {
      const types = groupBy(years.get(y), (l) => l.eventType || 'Other');
      const typeKeys = [...types.keys()].sort((a, b) => (a === 'Other') - (b === 'Other') || a.localeCompare(b));
      const yKey = `y:${y}`;
      return node(yKey, isOpen(yKey, yi === 0), esc(y), years.get(y).length, 'n-year', typeKeys.map((t) => {
        const inType = types.get(t);
        const tKey = `t:${y}|${t}`;
        const cats = groupBy(inType.filter((l) => groupLabel(l)), groupLabel);
        const catNodes = [...cats.keys()].sort((a, b) => a.localeCompare(b)).map((c) => {
          const cKey = `c:${y}|${t}|${c}`;
          return node(cKey, isOpen(cKey, false), esc(c), cats.get(c).length, 'n-cat', albumItems(cats.get(c)));
        }).join('');
        return node(tKey, isOpen(tKey, false), esc(t), inType.length, 'n-type', catNodes + albumItems(inType.filter((l) => !groupLabel(l))));
      }).join(''));
    }).join('') + favNode + aboutNode + socialNode;
  }
  const SOCIAL_ICONS = {
    instagram: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4.2"/><circle cx="17.4" cy="6.6" r="1.1" fill="currentColor" stroke="none"/></svg>',
    facebook: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M13.3 21.9v-7.1h2.4l.4-2.8h-2.8v-1.8c0-.8.2-1.4 1.4-1.4h1.5V6.3a19 19 0 0 0-2.2-.1c-2.2 0-3.7 1.3-3.7 3.8V12H7.9v2.8h2.4v7.1z" fill="var(--panel, #fff)"/></svg>',
  };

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

  const refresh = () => { userOpen.clear(); renderSelects(); renderFileTypes(); renderList(); };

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
  let pendingDare = null; // from a puzzle challenge's link: { file, n: pieces, t: seconds to beat }
  let pendingFile = ''; // file to open once its folder has loaded (from a link to a photo)

  function openLink(link, path = '', file = '', push = false) {
    leaveAbout();
    favDirty = false;
    current = { link, path };
    pendingFile = file;
    setHash(link, path, '', push);
    renderList();
    $('viewerBar').hidden = false;
    $('viewerTitle').innerHTML = lockIcon(link) + esc(link.alias);
    if (selecting) setSelecting(false);
    updateSelectBtn();
    if (config.dropboxApi) { loadFolder(); loadAlbumTags(link); }
    else renderUnavailable();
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
    $('paneBarText').textContent = l ? `${l.alias}${l.date ? ' · ' + fmtDate(l.date) : ''}` : aboutOpen ? PAGES[pageKey].title : 'Browse albums';
    $('hidePane').hidden = !links.length; // nothing to come back to while the albums load, or without any
    if (!l && !aboutOpen) setPaneCollapsed(isPhone.matches && links.length > 0); // phones: the welcome screen shows first, with the list one tap away
  }
  function setPaneCollapsed(on) {
    if (on && !current && !aboutOpen && !links.length) return;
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

  // Phones: swipe up on the pane hides it (unless the swipe was scrolling the pane); swipe down on the album
  // name (the slim bar, or the title above the photos) shows it again.
  function onSwipe(el, handler) {
    let start = null;
    // On phones the whole pane (filters + album tree) scrolls; on desktop only the tree does.
    const listTop = () => leftPane.scrollTop + $('linkList').scrollTop;
    el.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      start = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, at: Date.now(), list: listTop(), inList: !!e.target.closest('#leftPane') } : null;
    }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (!start || !isPhone.matches) return;
      const t = e.changedTouches[0], s = start;
      start = null;
      const dx = t.clientX - s.x, dy = t.clientY - s.y;
      if (Date.now() - s.at > 800 || Math.abs(dy) < 50 || Math.abs(dy) < Math.abs(dx) * 1.5) return; // not a quick up/down swipe
      handler(dy < 0 ? 'up' : 'down', s.inList && Math.abs(listTop() - s.list) > 4);
    }, { passive: true });
    el.addEventListener('touchcancel', () => { start = null; }, { passive: true });
  }
  onSwipe(leftPane, (dir, scrolledList) => {
    if (dir === 'up' && !leftPane.classList.contains('collapsed') && !scrolledList) setPaneCollapsed(true);
  });

  // Phones: the pane follows the finger. With it hidden, pulling down draws it out (in place of the browser's
  // pull-to-refresh, switched off in styles.css): on the photos once they're scrolled to the top, or on the slim album
  // bar at any time. With it open, moving the finger up on the photos folds it away, anywhere in the album.
  // Let go past a short distance and it finishes the move; otherwise it springs back.
  (() => {
    let pull = null;
    const atTop = () => scrollY <= 1 && (document.querySelector('.viewer-body')?.scrollTop || 0) <= 0;
    const start = (e, fromBar) => {
      pull = null;
      if (newUi) return; // there is no pane
      if (!isPhone.matches || e.touches.length !== 1 || lbIndex >= 0) return;
      const collapsed = leftPane.classList.contains('collapsed');
      if (!collapsed && (fromBar || !links.length)) return; // no albums yet: the pane can't be hidden
      if (collapsed && !fromBar && !atTop()) return; // pulling down further into the album just scrolls back up
      pull = { x: e.touches[0].clientX, y: e.touches[0].clientY, opening: collapsed, active: false };
    };
    const move = (e) => {
      if (!pull) return;
      const dx = e.touches[0].clientX - pull.x;
      const dy = (e.touches[0].clientY - pull.y) * (pull.opening ? 1 : -1); // distance in the direction that counts
      if (!pull.active) {
        if (dy < 8 && Math.abs(dx) < 8) return; // not moved enough to tell yet
        if (dy < 8 || Math.abs(dx) > dy) { pull = null; return; } // the other way, or sideways: leave it alone
        pull.active = true;
        leftPane.classList.add('pulling');
        // Heights of the slim bar and of the open pane (its own CSS limit applies).
        leftPane.classList.add('collapsed');
        pull.bar = leftPane.getBoundingClientRect().height;
        leftPane.classList.remove('collapsed');
        pull.full = leftPane.getBoundingClientRect().height;
      }
      e.preventDefault();
      const h = pull.opening ? pull.bar + dy : pull.full - dy;
      leftPane.style.maxHeight = Math.max(pull.bar, Math.min(pull.full, h)) + 'px';
    };
    const end = () => {
      const p = pull;
      pull = null;
      if (!p?.active) return;
      const h = leftPane.getBoundingClientRect().height;
      const moved = p.opening ? h - p.bar : p.full - h;
      const finish = moved > Math.min(90, p.full * 0.25);
      const open = p.opening ? finish : !finish;
      leftPane.classList.remove('pulling');
      leftPane.classList.add('settling');
      requestAnimationFrame(() => { leftPane.style.maxHeight = (open ? p.full : p.bar) + 'px'; });
      setTimeout(() => {
        leftPane.classList.remove('settling');
        leftPane.style.maxHeight = '';
        setPaneCollapsed(!open);
      }, 240);
    };
    for (const [el, fromBar] of [[document.querySelector('.right'), false], [$('paneBar'), true]]) {
      el.addEventListener('touchstart', (e) => start(e, fromBar), { passive: true });
      el.addEventListener('touchmove', move, { passive: false }); // passive: false so the page doesn't move as well
      el.addEventListener('touchend', end, { passive: true });
      el.addEventListener('touchcancel', end, { passive: true });
    }
  })();

  function renderCrumbs() {
    const crumbs = $('crumbs');
    const parts = current.path.split('/').filter(Boolean);
    if (!parts.length) { if (newUi) newCrumbs(`<span>${esc(current.link.alias)}</span>`); else crumbs.hidden = true; return; }
    crumbs.hidden = false;
    let html = `<button type="button" data-path="">${esc(current.link.alias)}</button>`;
    let acc = '';
    parts.forEach((part, i) => {
      acc += '/' + part;
      html += '<span class="sep">/</span>' + (i === parts.length - 1 ? `<span>${esc(part)}</span>` : `<button type="button" data-path="${esc(acc)}">${esc(part)}</button>`);
    });
    if (newUi) newCrumbs(html); else crumbs.innerHTML = html;
  }
  // On /view: a Back button (one step up), then the way there: all events, the list the album was picked from, the album.
  function newCrumbs(html) {
    const link = current?.link, steps = ['<a href="/">All events</a>'];
    window.PtpBar?.mark(link?.fav && !link.team ? 'saved' : '');
    if (link?.fav && !link.team) steps.push('<a href="/#saved">Favorites</a>');
    else if (link?.id || link?.team) {
      let from = null;
      try { from = JSON.parse(sessionStorage.getItem('ptp_new_from')); } catch { /* private mode, or opened from a link */ }
      const h = new URLSearchParams(from?.id === (link.id || `team:${link.team}`) ? from.hash.slice(1) : ''), type = String(link.eventType || '').trim() || 'Other';
      if (link.id || h.size) steps.push(h.size && !h.get('event') ? `<a href="/${esc(from.hash)}">Search results</a>` : `<a href="/${esc(h.size ? from.hash : '#' + new URLSearchParams({ event: type }))}">${esc(h.get('event') || type)}</a>`);
    }
    const crumbs = $('crumbs');
    crumbs.innerHTML = `<button type="button" class="crumb-back" aria-label="Back one level" title="Back one level"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg></button><div class="crumb-way">${[...steps, ...(plainFav() ? [] : [html])].join('<span class="sep">/</span>')}</div>`;
    crumbs.hidden = false;
    const way = crumbs.lastElementChild; way.scrollLeft = way.scrollWidth; // a long way: the end of it shows
  }

  // In the Favorites view a tile's path is its key ("albumId|path"): send its own album and path.
  const target = (p) => {
    if (!inFav()) return { id: current.link.id, path: p };
    const f = favRef.get(p);
    return f ? { id: f.linkId, path: f.path } : { id: '', path: p };
  };
  // Same order as always (id, path, …) so a favorite's preview has the album's exact address and comes from the cache.
  const apiUrl = (kind, extra) => { const t = target(extra.path); return `/api/dropbox/${kind}?` + new URLSearchParams({ id: t.id, ...extra, path: t.path }); };
  const checkUrl = (p) => '/api/credits/check?' + new URLSearchParams(target(p));

  async function loadFolder() {
    const token = ++loadToken;
    const viewer = $('viewer');
    renderCrumbs();
    lastRender = null; // nothing drawn for this folder yet
    viewer.innerHTML = '<div class="spinner"></div>';
    try {
      const res = await fetch(apiUrl('list', { path: current.path }));
      const data = await res.json();
      if (token !== loadToken) return;
      if (res.status === 401) { viewer.innerHTML = ''; return showGate(); }
      if (res.status === 403 && data.blocked) { viewer.innerHTML = ''; return showBlocked(data); }
      if (res.status === 403 && data.locked) return renderLocked();
      if (!res.ok) throw new Error(data.error || 'Could not load this album.');
      renderEntries(data.entries, data);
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
    if (!newUi) $('crumbs').innerHTML = '';
    $('viewer').innerHTML = `<div class="unlock"><div class="unlock-icon" aria-hidden="true">🔒</div>
        <h3>${esc(link.alias)} is password protected</h3></div>`;
    $('viewer').firstElementChild.append(unlockForm(link, () => {
      if (current?.link !== link) return;
      $('viewerTitle').innerHTML = lockIcon(link) + esc(link.alias);
      loadFolder();
    }));
    if (!isPhone.matches) $('viewer').querySelector('.unlock input').focus();
  }
  // Asks for an album's password; done() runs once it is unlocked on this device.
  function unlockForm(link, done) {
    const form = document.createElement('form');
    form.autocomplete = 'off';
    form.innerHTML = `<p>Enter the album password to see the photos. You'll only need to do this once on this device.</p>
        <div class="unlock-row">
          <input type="password" placeholder="Album password" aria-label="Password for ${esc(link.alias)}" required maxlength="200" autocomplete="off">
          <button class="btn primary" type="submit">Unlock</button>
        </div>
        <p class="unlock-error" role="alert"></p>`;
    const pw = form.querySelector('input'), btn = form.querySelector('button'), error = form.querySelector('.unlock-error');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      btn.disabled = true;
      error.textContent = '';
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
        await done();
      } catch (err) {
        error.textContent = err.message;
        pw.select();
      } finally {
        btn.disabled = false;
      }
    });
    return form;
  }

  // Admin only: a crossed-out eye on each folder and file; when on, visitors don't see that item.
  const EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-2.9 3.9"/><path d="M6.6 6.6C3.6 8.5 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/></svg>';
  const hideBtn = (e) => `<button type="button" class="tile-hide" data-hide="${esc(e.path)}" aria-pressed="${Boolean(e.hidden)}" title="${e.hidden ? 'Hidden from visitors (click to show)' : 'Hide from visitors'}" aria-label="Hide ${esc(e.name)} from visitors">${EYE_OFF}</button>`;

  // ---- pictures per row (desktop): Auto, or a fixed 1–10, remembered per browser.
  // Fewer per row means bigger tiles, so those get a bigger preview to stay sharp.
  const desktopGrid = matchMedia('(min-width: 761px) and (hover: hover) and (pointer: fine)');
  let perRow = 0;
  try { const n = Number(localStorage.getItem('ptp_per_row')); if (n >= 1 && n <= 10) perRow = n; } catch {}
  let lastRender = null;
  const fixedRow = () => (desktopGrid.matches ? perRow : 0);
  // Auto and 5+ per row: about 256×171 (half of the earlier 480×320); 3–4 per row: 480×320; 1–2 per row: viewer-size.
  const gridThumbSize = () => { const n = fixedRow(); return !n || n >= 5 ? 'w256h256' : n >= 3 ? 'w480h320' : 'w1024h768'; };
  function applyPerRow() {
    $('perRow').value = perRow ? String(perRow) : '';
    $('viewer').classList.toggle('fixed-cols', Boolean(perRow));
    $('viewer').style.setProperty('--per-row', String(perRow || 1));
  }
  $('perRow').addEventListener('change', (e) => {
    const before = gridThumbSize();
    perRow = Number(e.target.value) || 0;
    try { localStorage.setItem('ptp_per_row', String(perRow)); } catch {}
    applyPerRow();
    // A different preview size is needed: draw the folder again, keeping the top tile in view.
    if (lastRender && gridThumbSize() !== before) {
      const viewer = $('viewer');
      const top = [...viewer.querySelectorAll('.tile[data-file]')].find((t) => t.getBoundingClientRect().bottom > viewer.getBoundingClientRect().top);
      const keep = top?.dataset.file;
      if (lastRender.fav) renderFavorites(); else renderEntries(lastRender.entries, lastRender.info);
      if (keep) [...viewer.querySelectorAll('.tile[data-file]')].find((t) => t.dataset.file === keep)?.scrollIntoView({ block: 'start' });
    }
  });
  applyPerRow();

  function renderEntries(entries, info = {}) {
    lastRender = { entries, info };
    const viewer = $('viewer');
    const admin = Boolean(info.admin);
    const hiddenNote = admin && info.insideHidden ? '<div class="hidden-note">This folder is hidden from visitors.</div>' : '';
    const folders = entries.filter((e) => e.type === 'folder');
    const allFiles = entries.filter((e) => e.type === 'file');
    const files = allFiles.filter(typeFits);
    paintTypeBtn(allFiles);
    mediaItems = files.filter((f) => f.kind === 'image' || f.kind === 'video');
    if (!entries.length) {
      viewer.innerHTML = hiddenNote + '<div class="notice"><p>This folder is empty.</p></div>';
      return;
    }
    const icon = { video: '🎬', file: '📄' };
    let html = hiddenNote;
    if (folders.length) {
      html += `<div class="section-title">Folders · ${folders.length}</div><div class="grid">` +
        folders.map((f) => `<div role="button" tabindex="0" class="tile folder${f.hidden ? ' is-hidden' : ''}" data-folder="${esc(f.path)}">
          <div class="thumb"><span class="icon">📁</span></div>${admin ? hideBtn(f) : ''}<div class="name">${esc(f.name)}</div></div>`).join('') + '</div>';
    }
    if (files.length) {
      const thumbSize = gridThumbSize();
      html += `<div class="section-title">${filters.fileType.length ? esc(filters.fileType.join(', ')) : 'Files'} · ${files.length}${files.length < allFiles.length ? ` of ${allFiles.length}` : ''}</div><div class="grid files">` +
        files.map((f) => fileTile(f, thumbSize, admin)).join('') + '</div>';
    } else if (allFiles.length) {
      html += `<div class="notice"><p>No ${esc(filters.fileType.join(' or ').toLowerCase())} files here. <button type="button" class="link-btn" id="allTypes">Show all file types</button></p></div>`;
    }
    viewer.innerHTML = html;
    watchGrid();
    afterGridDrawn();
  }
  // The smallest grid size comes from the server plain: the watermark is drawn over it here (class "wm"). Bigger
  // tiles (1–4 per row) get previews with the watermark burned in.
  const PLAIN_SIZES = new Set(['w256h256']); // the only size the server sends everyone without a burned-in watermark
  // Unlimited visitors get no watermarks: the server decides that itself. The extra `u` only gives their previews other
  // addresses, so a marked copy kept by the browser isn't shown after someone becomes unlimited.
  const unmarked = () => (clean ? { u: '1' } : {});
  function fileTile(f, thumbSize, admin) {
    const pic = f.kind === 'image' || f.kind === 'video';
    const plain = pic && PLAIN_SIZES.has(thumbSize), overlay = plain && !clean;
    const thumb = pic
      ? `<img alt="" draggable="false" data-fallback="${f.kind === 'video' ? '🎬' : '🖼'}" data-src="${esc(apiUrl('thumb', { path: f.path, size: thumbSize, v: f.rev || '', ...(plain ? { p: '1' } : unmarked()) }))}">`
      : '<span class="icon">📄</span>';
    // A div, not a <button>: it holds its own download, star and hide buttons.
    return `<div role="button" tabindex="0" class="tile${f.hidden ? ' is-hidden' : ''}" data-file="${esc(f.path)}" title="${esc(f.name)} · ${esc(fmtSize(f.size))}">
      <div class="thumb${overlay ? ' wm' : ''}">${thumb}${tagMark(favKey(f))}</div>
      ${f.kind === 'video' ? '<span class="badge">▶ video</span>' : ''}
      ${starBtn(favKey(f), f.name, 'tile-fav')}
      ${listBtn(favKey(f), f.name)}
      <button type="button" class="tile-dl" data-download="${esc(f.path)}" aria-label="Download ${esc(f.name)}" title="Download">${DL_ICON}</button>
      ${admin ? hideBtn(f) : ''}
      <div class="name">${esc(f.name)}</div></div>`;
  }

  // ------------------------------------------------------------ tag mark on tiles
  // Files with team tags get a small tag in the bottom-left corner of their tile. Keys are as favKey: "albumId|path".
  const tileTags = new Map(); // key -> team names
  const TAG_MARK_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>';
  function tagMark(key) {
    const teams = tileTags.get(key) || (inTeamView() ? [current.link.team] : null);
    if (!teams) return '';
    const label = `Teams: ${teams.join(', ')}`;
    return `<span class="tile-tag" title="${esc(label)}" aria-label="${esc(label)}">${TAG_MARK_SVG}</span>`;
  }
  // Put the mark on (or take it off) a tile already on screen.
  function refreshTagMark(key) {
    const tile = [...$('viewer').querySelectorAll('.tile[data-file]')].find((t) => (inFav() ? t.dataset.file : `${current?.link?.id}|${t.dataset.file}`) === key);
    if (!tile) return;
    tile.querySelector('.tile-tag')?.remove();
    const html = tagMark(key);
    if (html) tile.querySelector('.thumb').insertAdjacentHTML('beforeend', html);
    if (typeof applyHideTagged === 'function') applyHideTagged();
  }
  async function loadAlbumTags(link) {
    try {
      const r = await fetch('/api/tags/album?' + new URLSearchParams({ id: link.id }));
      if (!r.ok) return;
      const d = await r.json();
      for (const k of [...tileTags.keys()]) if (k.startsWith(link.id + '|')) tileTags.delete(k);
      for (const [p, teams] of Object.entries(d)) tileTags.set(`${link.id}|${p}`, teams);
      if (current?.link?.id === link.id && !inFav()) {
        for (const tile of $('viewer').querySelectorAll('.tile[data-file]')) {
          tile.querySelector('.tile-tag')?.remove();
          const html = tagMark(`${link.id}|${tile.dataset.file}`);
          if (html) tile.querySelector('.thumb').insertAdjacentHTML('beforeend', html);
        }
        applyHideTagged();
      }
    } catch {}
  }

  // ------------------------------------------------------------ admin: select several files, tag them together
  // "Select" in the album bar turns clicks on tiles into ticks (Shift-click ticks a run). The bar at the bottom then
  // adds or removes teams on every ticked file at once. Not in Favorites or team views, nor in albums whose one or
  // two teams already cover every photo.
  const PLACEHOLDER_TEAM_RE = /^all\s*teams?$/i;
  const albumRealTeams = (l) => [...new Set((l?.teams || []).map((t) => String(t).trim()).filter((t) => t && !PLACEHOLDER_TEAM_RE.test(t)))];
  let selecting = false, lastSel = -1;
  const selected = new Set();   // paths in the folder on screen
  const bulkPending = new Set(); // teams (lower case) being changed
  function canBulk() {
    if (!canTagUser || !current?.link || inFav() || aboutOpen) return false;
    const n = albumRealTeams(current.link).length;
    return !(n >= 1 && n <= 2);
  }
  // Premium visitors select too: for collections, looks and calendars.
  const canSelect = () => canBulk() || Boolean(current?.link && !aboutOpen);
  function updateSelectBtn() {
    const ok = canSelect(), tag = canBulk();
    $('faceBtn').hidden = !((canTagUser || premiumUi) && current?.link && !inFav() && !aboutOpen);
    $('selectBtn').hidden = !ok;
    $('hideTaggedWrap').hidden = !tag;
    $('bulkTeams').hidden = !tag;
    $('bulkColl').hidden = false;
    for (const id of ['bulkLook', 'bulkCal']) $(id).hidden = !premiumUi;
    $('bulkRemove').hidden = !inList() && !plainFav(); $('bulkRemove').textContent = plainFav() ? 'Remove from Favorites' : 'Remove from collection';
    $('listShare').hidden = $('listRename').hidden = $('listDelete').hidden = !inList() || aboutOpen;
    if (!ok && selecting) setSelecting(false);
    applyHideTagged();
  }

  // Admin: "Hide tagged" leaves only the photos still to tag (remembered per browser). A ticked tile stays in view
  // until the selection is cleared, so several teams can be added to it in one go; the viewer's arrows skip tagged ones.
  let hideTagged = false;
  try { hideTagged = localStorage.getItem('ptp_hide_tagged') === '1'; } catch {}
  $('hideTagged').checked = hideTagged;
  const hidingTagged = () => hideTagged && canBulk();
  const isTaggedPath = (p) => Boolean(current?.link && tileTags.get(`${current.link.id}|${p}`)?.length);
  function applyHideTagged() {
    const on = hidingTagged();
    $('viewer').classList.toggle('hide-tagged', on);
    const n = on ? [...$('viewer').querySelectorAll('.tile[data-file]')].filter((t) => isTaggedPath(t.dataset.file)).length : 0;
    $('hideTaggedN').textContent = n ? `(${n})` : '';
  }
  $('hideTagged').addEventListener('change', (e) => {
    hideTagged = e.target.checked;
    try { localStorage.setItem('ptp_hide_tagged', hideTagged ? '1' : '0'); } catch {}
    applyHideTagged();
    if (selecting) { for (const p of [...selected]) if (hideTagged && isTaggedPath(p)) selected.delete(p); paintSelection(); }
  });
  function setSelecting(on) {
    selecting = on;
    selected.clear(); lastSel = -1;
    $('viewer').classList.toggle('selecting', on);
    $('selectBtn').setAttribute('aria-pressed', String(on));
    $('selectBtn').querySelector('.lbl').textContent = on ? 'Cancel' : 'Select';
    $('bulkBar').hidden = !on;
    document.body.classList.toggle('bulk-on', on);
    closeBulkPicker();
    paintSelection();
  }
  // The file tiles on screen (with "Hide tagged" on, tagged ones that aren't ticked don't count).
  const fileTiles = () => [...$('viewer').querySelectorAll('.tile[data-file]')]
    .filter((t) => !hidingTagged() || !isTaggedPath(t.dataset.file) || selected.has(t.dataset.file));
  function paintSelection() {
    for (const t of $('viewer').querySelectorAll('.tile[data-file]')) {
      const on = selected.has(t.dataset.file);
      t.classList.toggle('selected', on);
      if (selecting) t.setAttribute('aria-pressed', String(on)); else t.removeAttribute('aria-pressed');
    }
    $('bulkCount').textContent = `${selected.size} selected`;
    for (const id of ['bulkTeams', 'bulkColl', 'bulkLook', 'bulkCal', 'bulkRemove']) $(id).disabled = !selected.size;
    if (!selected.size) closeBulkPicker();
    else if (bulkOpen()) renderBulk();
  }
  function selectTile(tile, shift) {
    const tiles = fileTiles(), i = tiles.indexOf(tile);
    const p = tile.dataset.file, on = !selected.has(p);
    if (shift && lastSel >= 0 && lastSel < tiles.length) {
      const [a, b] = lastSel < i ? [lastSel, i] : [i, lastSel];
      for (let k = a; k <= b; k++) selected.add(tiles[k].dataset.file); // a Shift-click ticks the whole run
    } else if (on) selected.add(p); else selected.delete(p);
    lastSel = i;
    paintSelection();
  }
  // The folder on screen was drawn again (or another opened): keep only ticks that are still there.
  function afterGridDrawn() {
    updateSelectBtn();
    if (!selecting) return;
    const here = new Set(fileTiles().map((t) => t.dataset.file));
    for (const p of [...selected]) if (!here.has(p)) selected.delete(p);
    lastSel = -1;
    paintSelection();
  }

  const bulkOpen = () => !$('bulkPicker').hidden;
  function openBulkPicker() {
    if (!selected.size) return;
    $('bulkPicker').hidden = false;
    $('bulkSearch').value = '';
    $('bulkErr').hidden = true;
    renderBulk();
    $('bulkSearch').focus();
  }
  function closeBulkPicker() { $('bulkPicker').hidden = true; }
  function renderBulk() {
    const link = current?.link;
    if (!link) return;
    const activeTeam = $('bulkList').querySelector('.tp-opt.active')?.dataset.pick;
    const raw = $('bulkSearch').value.trim().replace(/\s+/g, ' '), q = raw.toLowerCase();
    const sel = [...selected];
    const teamsOf = (p) => (tileTags.get(`${link.id}|${p}`) || []).map((t) => t.toLowerCase());
    const onSel = new Map(); // team (lower) -> [name, how many selected files have it]
    for (const p of sel) for (const t of tileTags.get(`${link.id}|${p}`) || []) {
      const k = t.toLowerCase();
      onSel.set(k, [onSel.get(k)?.[0] || t, (onSel.get(k)?.[1] || 0) + 1]);
    }
    const fits = (t) => !q || t.toLowerCase().includes(q);
    const albumT = albumRealTeams(link);
    const inAlbum = new Set(albumT.map((t) => t.toLowerCase()));
    const listed = new Set([...albumT, ...teamsInfo.teams].map((t) => t.toLowerCase()));
    const onPhotos = [...onSel.values()].map(([t]) => t).filter((t) => fits(t) && !listed.has(t.toLowerCase()));
    const album = albumT.filter(fits);
    const rest = teamsInfo.teams.filter((t) => fits(t) && !inAlbum.has(t.toLowerCase()));
    const exact = raw && [...listed, ...onSel.keys()].includes(q);
    const opt = (t) => {
      const k = t.toLowerCase(), n = onSel.get(k)?.[1] || 0, busy = bulkPending.has(k);
      const state = n === 0 ? 'false' : n === sel.length ? 'true' : 'mixed';
      return `<button type="button" class="tp-opt${state === 'true' ? ' on' : state === 'mixed' ? ' some' : ''}${busy ? ' busy' : ''}" role="checkbox" aria-checked="${state}" data-pick="${esc(t)}"
        title="${state === 'mixed' ? `On ${n} of the ${sel.length} selected files: tick to add it to all of them` : ''}"><span class="tp-box" aria-hidden="true"></span><span class="tp-name">${esc(t)}</span>${state === 'mixed' ? `<span class="tp-n">${n}/${sel.length}</span>` : ''}</button>`;
    };
    let html = '';
    if (onPhotos.length) html += '<div class="tp-head">On the selected files</div>' + onPhotos.map(opt).join('');
    if (album.length) html += '<div class="tp-head">In this album</div>' + album.map(opt).join('');
    if (rest.length) html += `<div class="tp-head">${album.length ? 'Other teams' : 'Teams'}</div>` + rest.map(opt).join('');
    if (isAdmin && raw && !exact) html += `<button type="button" class="tp-opt new" data-pick="${esc(raw)}" data-new="1">+ Add new team “${esc(raw)}”</button>`;
    if (!html) html = '<div class="tp-empty">No team matches.</div>';
    $('bulkList').innerHTML = html;
    const opts = [...$('bulkList').querySelectorAll('.tp-opt')];
    (opts.find((o) => o.dataset.pick === activeTeam) || opts[0])?.classList.add('active');
  }
  async function bulkToggle(btn) {
    const link = current?.link;
    if (!link || !selected.size || btn.classList.contains('busy')) return;
    const team = btn.dataset.pick, k = team.toLowerCase();
    const on = Boolean(btn.dataset.new) || btn.getAttribute('aria-checked') !== 'true'; // some or none: add to all; all: remove
    const items = new Map((lastRender?.entries || []).map((e) => [e.path, e]));
    const files = [...selected].map((p) => { const e = items.get(p) || {}; return { path: p, name: e.name, size: e.size, rev: e.rev }; });
    $('bulkErr').hidden = true;
    bulkPending.add(k);
    renderBulk();
    try {
      const res = await fetch('/api/admin/tags/bulk', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: link.id, team, on, files }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not change the teams.');
      const n = d.changed || 0, s = (x) => (x === 1 ? '' : 's');
      $('bulkHint').textContent = on
        ? `Added ${d.team} to ${n} file${s(n)}.${d.skipped ? ` ${d.skipped} already had the most teams allowed.` : ''}`
        : `Removed ${d.team} from ${n} file${s(n)}.`;
      await Promise.all([loadAlbumTags(link), loadTeams()]);
      renderSelects();
      renderList();
    } catch (err) {
      $('bulkErr').textContent = err.message; $('bulkErr').hidden = false;
    } finally {
      bulkPending.delete(k);
      if (bulkOpen()) renderBulk();
    }
  }
  $('selectBtn').addEventListener('click', () => setSelecting(!selecting));
  $('bulkDone').addEventListener('click', () => setSelecting(false));
  $('bulkAll').addEventListener('click', () => { for (const t of fileTiles()) selected.add(t.dataset.file); paintSelection(); });
  $('bulkNone').addEventListener('click', () => { selected.clear(); lastSel = -1; paintSelection(); });
  $('bulkTeams').addEventListener('click', () => { if (bulkOpen()) closeBulkPicker(); else openBulkPicker(); });
  $('bulkList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const typed = Boolean(b.dataset.new);
    bulkToggle(b);
    if (typed) { $('bulkSearch').value = ''; renderBulk(); }
    $('bulkSearch').focus();
  });
  $('bulkSearch').addEventListener('input', () => { $('bulkErr').hidden = true; renderBulk(); });
  $('bulkSearch').addEventListener('keydown', (e) => {
    e.stopPropagation();
    const opts = [...$('bulkList').querySelectorAll('.tp-opt')];
    const i = opts.findIndex((o) => o.classList.contains('active'));
    if (e.key === 'Escape') { e.preventDefault(); closeBulkPicker(); $('bulkTeams').focus(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const b = opts[Math.max(0, i)];
      if (!b) return;
      const hadSearch = Boolean($('bulkSearch').value.trim());
      bulkToggle(b);
      if (hadSearch) { $('bulkSearch').value = ''; renderBulk(); }
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!opts.length) return;
      const n = (i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, k) => o.classList.toggle('active', k === n));
      opts[n].scrollIntoView({ block: 'nearest' });
    }
  });
  document.addEventListener('click', (e) => { if (bulkOpen() && e.target.isConnected && !e.target.closest('#bulkPicker, #bulkTeams')) closeBulkPicker(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !selecting || lbIndex >= 0) return;
    if (bulkOpen()) closeBulkPicker(); else setSelecting(false);
  });

  // ------------------------------------------------------------ premium: collections
  // The ticked files, wherever they are on screen: { linkId, path, name, kind, size, rev, album }.
  function selectedItems() {
    if (inFav()) return [...selected].map((k) => favRef.get(k)).filter(Boolean);
    const by = new Map((lastRender?.entries || []).map((e) => [e.path, e]));
    return [...selected].map((p) => by.get(p)).filter(Boolean).map((e) => ({ ...e, linkId: current.link.id, album: current.link.alias, albumDate: current.link.date || '' }));
  }
  const sendJson = async (url, method, b) => {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: b && JSON.stringify(b) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || 'That did not work. Please try again.'), { status: r.status });
    return d;
  };
  async function loadLists() {
    try { const r = await fetch('/api/collections'); if (r.ok) lists = await r.json(); } catch { /* keep what we have */ }
    for (const t of $('viewer').querySelectorAll('[data-list-tile]')) { const l = lists.find((x) => x.id === t.dataset.listTile); if (l) t.querySelector('.name').textContent = `${l.name} · ${withSubs(l)}`; }
    if (links.length) renderList();
  }
  const subsOf = (id) => lists.filter((l) => l.parent === id);
  const DEEPEST = 2; // levels of sub collections (the server checks it too)
  const levelOf = (l) => { let n = 0; for (let p = l?.parent; p && n < DEEPEST; p = lists.find((x) => x.id === p)?.parent) n++; return n; }; // 0: an outer one
  const allSubs = (id) => subsOf(id).flatMap((l) => [l, ...allSubs(l.id)]);
  const withSubs = (l) => l.n + allSubs(l.id).reduce((n, x) => n + x.n, 0); // files, with those in its sub collections
  async function listFiles(id) {
    const r = await fetch(`/api/collections/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Error('Could not load the collection.');
    return r.json();
  }
  const forList = (items) => items.map((f) => ({ id: f.linkId, path: f.path, size: f.size, rev: f.rev }));
  async function changeList(id, items, on) {
    for (let i = 0; i < items.length; i += 500) await sendJson(`/api/collections/${encodeURIComponent(id)}/files`, 'POST', { on, files: forList(items.slice(i, i + 500)) });
    await loadLists();
  }
  // Asks for a name in a window of the page. (Some phones leave the keyboard up after the browser's own prompt.)
  // save(name) does the work; if it fails, the window stays open with the reason. Gives what save returned, or null.
  let naming = null; // { d, done } while it is open
  const nameDlg = document.createElement('div');
  nameDlg.className = 'gate buy show-dlg share-dlg name-dlg'; nameDlg.hidden = true;
  nameDlg.setAttribute('role', 'dialog'); nameDlg.setAttribute('aria-modal', 'true'); nameDlg.setAttribute('aria-labelledby', 'nameTitle');
  nameDlg.innerHTML = `<div class="gate-card"><button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2 id="nameTitle"></h2>
    <form class="sh-form" novalidate><label><span></span><input type="text" maxlength="60" autocomplete="off" enterkeyhint="done"></label><button class="btn primary" type="submit"></button></form><div class="error" role="alert"></div></div>`;
  function closeName(result) {
    if (!naming) return;
    const { done, back } = naming;
    naming = null;
    nameDlg.querySelector('input').blur(); // puts the keyboard away; hiding a focused box doesn't on every phone
    nameDlg.hidden = true;
    if (back?.isConnected && !back.matches('input, textarea')) back.focus({ preventScroll: true });
    done(result);
  }
  function askName({ title, label = 'Name', value = '', ok = 'Save', save }) {
    closeName(null);
    const input = nameDlg.querySelector('input'), btn = nameDlg.querySelector('[type=submit]'), err = nameDlg.querySelector('.error');
    nameDlg.querySelector('h2').textContent = title;
    nameDlg.querySelector('label span').textContent = label;
    btn.textContent = ok; btn.disabled = false; err.textContent = ''; input.value = value;
    const back = document.activeElement;
    document.body.append(nameDlg); // over any window already open
    nameDlg.hidden = false;
    input.focus(); input.select(); // straight from the tap, or phones won't bring up the keyboard
    return new Promise((done) => {
      const mine = naming = { done, back };
      nameDlg.querySelector('form').onsubmit = async (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (btn.disabled) return;
        if (!name) { err.textContent = 'Type a name.'; return input.focus(); }
        btn.disabled = true; err.textContent = '';
        input.blur();
        try { const r = await save(name); if (naming === mine) closeName(r); else done(r); }
        catch (x) { if (naming === mine) { err.textContent = x.message; btn.disabled = false; } else alert(x.message); }
      };
    });
  }
  nameDlg.querySelector('[data-x]').addEventListener('click', () => closeName(null));
  nameDlg.addEventListener('mousedown', (e) => { if (e.target === nameDlg) closeName(null); });
  addEventListener('keydown', (e) => { // typing here is not for the page underneath
    if (!naming) return;
    e.stopImmediatePropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeName(null); }
  }, true);
  async function newList(items = [], parent = '') { // parent: the id of the collection to make it in
    const outer = parent && lists.find((l) => l.id === parent);
    const l = await askName({ title: outer ? 'New sub collection' : 'New collection', label: outer ? `Name (it goes in “${outer.full}”)` : 'Name, for example “Grad video”', ok: 'Create',
      save: (name) => sendJson('/api/collections', 'POST', { name, parent }) });
    if (!l) return null;
    try {
      if (items.length) await changeList(l.id, items, true); else await loadLists();
      if (items.length) notice(`Added ${items.length} file${items.length === 1 ? '' : 's'} to “${l.name}”.`);
    } catch (err) { await loadLists(); alert(err.message); }
    return l;
  }
  // The list of collections to tick. Ticking adds the files, unticking takes them out.
  // anchor: the button, or a function giving it (tiles are drawn again now and then).
  function pickLists(anchor, items, has) {
    // Favorites comes first: the built-in collection, whose files are the starred ones.
    if (items.length && items.every((x) => favs.has(`${x.linkId}|${x.path}`))) has = [FAV_ID, ...has];
    let now = new Set(has), work = Promise.resolve();
    openMulti({
      anchor: typeof anchor === 'function' ? anchor : () => anchor, title: 'Collections', values: [...now], options: [{ value: FAV_ID, label: '★ Favorites', note: favList.length }, ...lists.map((l) => ({ value: l.id, label: l.full, note: l.n }))],
      extra: { label: 'New collection…', run: () => newList(items) },
      onChange: (ids) => {
        const next = new Set(ids), changed = [{ id: FAV_ID, full: 'Favorites' }, ...lists].filter((l) => next.has(l.id) !== now.has(l.id)).map((l) => [l, next.has(l.id)]);
        now = next;
        work = work.then(async () => {
          for (const [l, on] of changed) {
            if (l.id === FAV_ID) await (on ? addFavs(items) : removeFavs(items)); else await changeList(l.id, items, on);
            if (!on && inList() && current.link.list === l.id) { if (lbIndex >= 0) favDirty = true; else reloadList(); }
            const text = on ? `Added to “${l.full}”` : `Removed from “${l.full}”`;
            if (lbIndex >= 0) toast(text); else notice(`${text}: ${items.length} file${items.length === 1 ? '' : 's'}.`);
          }
        }).catch((err) => { alert(err.message); });
      },
    });
  }
  // One photo ({ …, linkId, path }): the list opens with the collections it is already in ticked.
  let listsAsked = 0;
  async function pickListsFor(anchor, item, still) {
    if (multi) return multi.close(true);
    const mine = ++listsAsked;
    try {
      const got = await sendJson('/api/collections?' + new URLSearchParams({ id: item.linkId, path: item.path }), 'GET');
      if (mine !== listsAsked || !still()) return;
      lists = got;
      pickLists(anchor, [item], lists.filter((l) => l.has).map((l) => l.id));
    } catch (err) { if (mine === listsAsked) alert(err.message); }
  }
  // The button beside the star on each tile.
  const LIST_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h11M4 12h7M4 18h7M17 12v8M13 16h8"/></svg>';
  const listBtn = (key, name) => `<button type="button" class="tile-list" data-list-add="${esc(key)}" aria-haspopup="dialog" aria-label="Add ${esc(name)} to a collection" title="Add to a collection">${LIST_SVG}</button>`;
  async function reloadList() {
    const link = current?.link;
    if (!link?.list) return;
    try { listNow = await listFiles(link.list); } catch { return; }
    if (current?.link === link) renderFavorites(true);
  }
  const openList = async (id, push = false, file = '') => {
    await listsReady;
    const l = lists.find((x) => x.id === id);
    if (!l) return showHome();
    return openCollection({ id: '', alias: l.name, fav: true, list: l.id, parent: l.parent }, push, file);
  };
  $('bulkColl').addEventListener('click', (e) => { const items = selectedItems(); if (items.length) pickLists(e.currentTarget, items, []); });
  $('bulkRemove').addEventListener('click', async () => {
    const items = selectedItems(), id = current?.link?.list;
    if (items.length && plainFav()) {
      try { await removeFavs(items); setSelecting(false); notice(`Removed ${items.length} file${items.length === 1 ? '' : 's'} from Favorites.`); } catch (err) { alert(err.message); }
      return;
    }
    if (!items.length || !id) return;
    try { await changeList(id, items, false); setSelecting(false); await reloadList(); } catch (err) { alert(err.message); }
  });
  $('bulkLook').addEventListener('click', () => premiumUi?.openBatch?.(selectedItems()));
  $('bulkCal').addEventListener('click', () => premiumUi?.openCalendar?.(selectedItems()));
  // Sharing (public/share.js). Once per visit, after the page is drawn: collections offered to them, and answers to theirs.
  let shareUi = null, sharesAsked = false;
  const sharing = () => (shareUi ||= window.PtpShare?.create({ esc, notice, sendJson, loadLists, openList: (id) => openList(id, true) }));
  function checkShares() {
    if (sharesAsked || !links.length) return;
    sharesAsked = true;
    if (newUi) try { // the start page asks as well (new.js)
      if (sessionStorage.getItem('ptp_shares_asked')) return;
      sessionStorage.setItem('ptp_shares_asked', '1');
    } catch { /* private mode */ }
    listsReady.then(() => sharing()?.check());
  }
  $('listShare').addEventListener('click', () => { const link = current?.link; if (link?.list) sharing()?.openSend({ id: link.list, name: link.alias, subs: allSubs(link.list).length }); });
  $('listRename').addEventListener('click', async () => {
    const link = current?.link;
    if (!link?.list) return;
    const d = await askName({ title: `Rename this ${link.parent ? 'sub ' : ''}collection`, label: 'New name', value: link.alias, ok: 'Rename',
      save: (name) => (name === link.alias ? null : sendJson(`/api/collections/${encodeURIComponent(link.list)}`, 'PUT', { name })) });
    if (!d) return;
    link.alias = d.name;
    if (current?.link === link) { paintFavTitle(link); updatePaneBar(); }
    await loadLists();
  });
  $('listDelete').addEventListener('click', async () => {
    const link = current?.link;
    const subs = link?.list ? allSubs(link.list).length : 0;
    if (!link?.list || !confirm(`Delete the ${link.parent ? 'sub ' : ''}collection “${link.alias}”${subs ? ` and the ${subs === 1 ? 'sub collection' : `${subs} sub collections`} in it` : ''}? The photos themselves stay in their albums.`)) return;
    try { await sendJson(`/api/collections/${encodeURIComponent(link.list)}`, 'DELETE'); await loadLists(); if (link.parent) openList(link.parent, true); else if (newUi) location.href = '/#saved'; else openFavorites(true); } catch (err) { alert(err.message); }
  });
  $('lbList').addEventListener('click', (e) => {
    const item = mediaItems[lbIndex], btn = e.currentTarget;
    if (!item) return;
    const t = target(item.path);
    pickListsFor(btn, { ...item, linkId: t.id, path: t.path }, () => mediaItems[lbIndex] === item);
  });
  const findUi = () => (facesUi ||= window.PtpFaces.create({ esc, notice, links: () => links, teams: () => teamsInfo.teams, albumRealTeams, sendJson,
      who: () => $('visitorEmail').textContent || 'admin',
      canList: () => true, staff: () => canTagUser, newList, pickLists, addFavs, toggleFav, starBtn,
      tagged: () => { loadTeams().then(() => renderList()); if (current?.link && !inFav()) loadAlbumTags(current.link); },
      clean: () => clean }));
  $('faceBtn').addEventListener('click', () => { if (current?.link && !current.link.fav && window.PtpFaces) findUi().open({ linkId: current.link.id, path: '', name: '', folder: current.path || '' }); });
  $('lbFace').addEventListener('click', () => {
    const item = mediaItems[lbIndex];
    if (!item || !(canTagUser || premiumUi) || !window.PtpFaces) return;
    const t = target(item.path);
    findUi().open({ linkId: t.id, path: t.path, name: item.name, rev: item.rev || '' });
  });
  let facesUi = null;
  const puzzle = window.PtpPuzzle?.create({ notice: (t) => notice(t), urlOf: (item) => photoUrl(item),
    log: (what, b) => fetch('/api/puzzle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what, ...b }), keepalive: true }).catch(() => {}) }); // the photo on screen as a jigsaw puzzle (public/puzzle.js)
  const openPuzzle = (dare) => { const img = $('lbStage').querySelector('img'), item = mediaItems[lbIndex]; if (img && item) puzzle?.open(img, { item, ...target(item.path) }, dare); };
  $('lbPuzzle').addEventListener('click', () => openPuzzle());
  // the photo on screen as a trading card (public/card.js)
  let cardItem = null;
  const card = window.PtpCard?.create({ notice: (t) => notice(t), unmarked: () => unmarked(), downloaded: () => refreshCredits(), log: (kind) => signal(kind, cardItem?.path), who: () => $('visitorEmail').textContent || 'admin',
    allowed: (it, free) => (free ? mayDownload() : guardDownload(cardItem.path)),
    cost: async () => {
      if (credits.mode !== 'credits') return '';
      const c = await (await fetch(checkUrl(cardItem.path))).json();
      return c.owned ? 'You already have this photo, so saving the card is free.' : c.allowed ? `Saving uses 1 of your ${c.balance} downloads. After that, more cards of this photo are free.` : 'Saving a card uses 1 download, and you have none left. You can buy more when you save.';
    } });
  $('lbCard').addEventListener('click', () => {
    const item = mediaItems[lbIndex];
    if (!item || !card) return;
    const t = target(item.path), link = links.find((l) => l.id === t.id), tagged = fileTags?.key === favKey(item) ? (fileTags.tags || []).map((x) => x.team) : [], teams = [...new Set([...tagged, ...albumRealTeams(link)])];
    cardItem = item;
    card.open({ id: t.id, path: t.path, name: item.name, rev: item.rev || '', teams, team: tagged.length === 1 ? tagged[0] : teams.length === 1 ? teams[0] : '', year: (link?.date || '').slice(0, 4), sport: (link?.eventType || '').trim() });
  });
  $('lbMake').addEventListener('click', () => { const item = mediaItems[lbIndex]; if (!item) return; const t = target(item.path); premiumUi?.openWallpaper?.({ ...item, linkId: t.id, path: t.path }); });

  // ------------------------------------------------------------ favorites
  const STAR_PATH = 'M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4L2.8 9.5l6.4-.8z';
  const STAR_ON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;
  const starSvg = `<svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="${STAR_PATH}"/></svg>`;
  const favKey = (f) => (inFav() ? f.path : `${current.link.id}|${f.path}`);
  const starLabel = (on, name) => (on ? `Remove ${name} from favorites` : `Add ${name} to favorites`);
  const starBtn = (key, name, cls) => { const on = favs.has(key);
    return `<button type="button" class="${cls}" data-fav="${esc(key)}" aria-pressed="${on}" aria-label="${esc(starLabel(on, name))}" title="${on ? 'Remove from favorites' : 'Add to favorites'}">${starSvg}</button>`; };
  function showStar(btn, on, name) {
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Remove from favorites' : 'Add to favorites';
    if (name) btn.setAttribute('aria-label', starLabel(on, name));
  }
  async function loadFavorites() {
    try {
      const r = await fetch('/api/favorites');
      if (!r.ok) return;
      favList = await r.json();
      for (const f of favList) if (f.teams) tileTags.set(`${f.linkId}|${f.path}`, f.teams);
      favs = new Set(favList.map((f) => `${f.linkId}|${f.path}`));
    } catch { /* keep what we have */ }
  }
  // Star or unstar a file (key "albumId|path"); item gives its name, size and revision when adding.
  async function toggleFav(key, item) {
    const cut = key.indexOf('|');
    const linkId = key.slice(0, cut), path = key.slice(cut + 1);
    const on = !favs.has(key);
    const link = links.find((l) => l.id === linkId);
    // Show it straight away; put it back if the server says no.
    const apply = (state) => {
      if (state) {
        favs.add(key);
        if (!favList.some((f) => f.linkId === linkId && f.path === path)) favList.unshift({ linkId, album: link?.alias || '', albumDate: link?.date || '', path,
          name: item?.name || path.split('/').pop(), kind: item?.kind || 'file', size: item?.size ?? null, rev: item?.rev || '', added: new Date().toISOString() });
      } else {
        favs.delete(key);
        favList = favList.filter((f) => !(f.linkId === linkId && f.path === path));
      }
      document.querySelectorAll(`[data-fav="${CSS.escape(key)}"]`).forEach((b) => showStar(b, state, item?.name));
      renderList();
    };
    apply(on);
    try {
      const res = await fetch('/api/favorites', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: linkId, path, on, name: item?.name, size: item?.size, rev: item?.rev }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not change your favorites.');
      if (lbIndex >= 0) toast(on ? 'Added to favorites' : 'Removed from favorites');
    } catch (err) {
      apply(!on);
      alert(err.message);
      return;
    }
    // In the Favorites album an unstarred file leaves it (once the viewer closes, if it's open).
    if (plainFav()) { if (lbIndex >= 0) favDirty = true; else if (!on) renderFavorites(true); }
  }
  // After many files were starred or unstarred at once.
  async function favsChanged() {
    await loadFavorites();
    document.querySelectorAll('[data-fav]').forEach((b) => showStar(b, favs.has(b.dataset.fav)));
    renderList();
    if (plainFav()) { if (lbIndex >= 0) favDirty = true; else renderFavorites(true); }
  }
  async function removeFavs(items) {
    const by = new Map();
    for (const x of items) by.set(x.linkId, [...(by.get(x.linkId) || []), { path: x.path }]);
    try { for (const [id, files] of by) for (let i = 0; i < files.length; i += 500) await sendJson('/api/favorites/bulk', 'POST', { id, on: false, files: files.slice(i, i + 500) }); }
    finally { await favsChanged(); }
  }
  // Star many files at once ({ linkId, path, … }); the ones already starred are left alone. Gives how many were added.
  async function addFavs(items) {
    const by = new Map();
    for (const x of items) if (!favs.has(`${x.linkId}|${x.path}`)) by.set(x.linkId, [...(by.get(x.linkId) || []), x]);
    let n = 0;
    try {
      for (const [id, files] of by) for (let i = 0; i < files.length; i += 500) {
        n += (await sendJson('/api/favorites/bulk', 'POST', { id, files: files.slice(i, i + 500).map((x) => ({ path: x.path, size: x.size, rev: x.rev })) })).changed || 0;
      }
    } finally {
      if (by.size) await favsChanged();
    }
    return n;
  }
  // The address for the Favorites album, with the open photo (f = its key).
  function setFavHash(file, push = false) {
    const base = inList() ? 'list=' + encodeURIComponent(current.link.list) : inTeamView() ? 'team=' + encodeURIComponent(current.link.team) : 'favorites';
    const hash = '#' + base + (file ? '&' + new URLSearchParams({ f: file }) : '');
    if (location.hash === hash) return;
    if (push) history.pushState(null, '', hash); else history.replaceState(null, '', hash);
  }
  const openFavorites = (push = false, file = '') => openCollection(FAV_LINK, push, file);
  // A team's tagged photos, from every album, shown like Favorites.
  const openTeam = (team, push = false, file = '') => openCollection({ id: '', alias: team, fav: true, team }, push, file);
  async function loadTeamList(team) {
    try { const r = await fetch('/api/tags/team?' + new URLSearchParams({ team })); teamList = r.ok ? await r.json() : []; } catch { teamList = []; }
  }
  async function openCollection(link, push = false, file = '') {
    if (!aboutCanLeave()) return;
    if (lbIndex >= 0) closeLightbox();
    leaveAbout();
    loadToken++; // ignore a folder still loading
    pendingFile = ''; favDirty = false;
    current = { link, path: '' };
    if (selecting) setSelecting(false);
    updateSelectBtn();
    setFavHash('', push);
    renderList();
    $('viewerBar').hidden = false;
    paintFavTitle(link);
    $('viewer').innerHTML = '<div class="spinner"></div>';
    updatePaneBar();
    setFiltersOpen(false, false);
    if (isPhone.matches) { setPaneCollapsed(true); scrollToViewer(); }
    const token = loadToken;
    if (link.list) { try { listNow = await listFiles(link.list); } catch { listNow = []; } }
    else if (link.team) await loadTeamList(link.team); else await loadFavorites();
    if (token !== loadToken || current?.link !== link) return;
    renderList();
    renderFavorites();
    if (file) { const i = mediaItems.findIndex((m) => m.path === file); if (i >= 0) openLightbox(i); }
  }
  function paintFavTitle(link) {
    $('viewerTitle').innerHTML = link.list ? `<span class="list-ico" aria-hidden="true">☰</span> ${esc(link.alias)}` : link.team ? `<span class="team-ico" aria-hidden="true">${TAG_ICON}</span> Tagged photos · ${esc(link.team)}`
      : `<span class="fav-star" aria-hidden="true">${STAR_ON}</span> Favorites`;
    const up = []; // in a sub collection: the way back up
    for (let o = lists.find((l) => l.id === link.parent); o && up.length < DEEPEST; o = lists.find((l) => l.id === o.parent)) up.unshift(o);
    $('crumbs').hidden = !up.length;
    if (newUi || up.length) (newUi ? newCrumbs : (html) => { $('crumbs').innerHTML = html; })(up.map((o) => `<button type="button" data-list-up="${esc(o.id)}">${esc(o.name)}</button><span class="sep">/</span>`).join('') + `<span>${esc(link.alias)}</span>`);
  }
  // The top of a collection: the collections inside it, and a button to make one unless it is at the deepest level.
  function subsHtml() {
    if (!inList() || levelOf(current.link) >= DEEPEST) return '';
    const subs = subsOf(current.link.list);
    return `<div class="section-title grp">${subs.length ? `<span>Sub collections · ${subs.length}</span>` : ''}<button type="button" class="link-btn sub-new" data-sub-new>＋ New sub collection</button></div>`
      + (subs.length ? `<div class="grid">${subs.map((l) => `<div role="button" tabindex="0" class="tile folder" data-list-tile="${esc(l.id)}"><div class="thumb"><span class="icon list-ico" aria-hidden="true">☰</span></div><div class="name">${esc(l.name)} · ${withSubs(l)}</div></div>`).join('')}</div>` : '');
  }
  // Grouped by album, newest album first; files in name order.
  function renderFavorites(keepScroll = false) {
    lastRender = { fav: true };
    const viewer = $('viewer');
    const y = scrollY;
    const source = inList() ? listNow : inTeamView() ? teamList : favList;
    const shown = source.filter((f) => !f.locked && typeFits(f));
    paintTypeBtn(source.filter((f) => !f.locked));
    const items = shown.map((f) => ({ ...f, key: `${f.linkId}|${f.path}` }));
    favRef = new Map(items.map((f) => [f.key, f]));
    const groups = new Map();
    for (const f of [...items, ...source.filter((f) => f.locked)]) { if (!groups.has(f.linkId)) groups.set(f.linkId, []); groups.get(f.linkId).push(f); }
    const order = [...groups.values()].sort((a, b) => (b[0].albumDate || '').localeCompare(a[0].albumDate || '') || a[0].album.localeCompare(b[0].album));
    if (!order.length) {
      mediaItems = [];
      afterGridDrawn();
      viewer.innerHTML = subsHtml() + (inList() ? subsOf(current.link.list).length ? '' : '<div class="notice"><p>This collection is empty. Use the <b>Add to a collection</b> button beside the star on any photo, or press <b>Select</b> in an album to add several at once.</p></div>' : inTeamView()
        ? `<div class="notice"><p>No photos are tagged with ${esc(current.link.team)} yet. Open a photo and use <b>+ Tag team</b> under it to add one.${albumsWith(current.link.team) ? ` ${albumsWith(current.link.team)} album${albumsWith(current.link.team) === 1 ? ' lists' : 's list'} this team: see them in the album list.` : ''}</p></div>`
        : '<div class="notice"><p>Favorites is your built-in collection. It is empty for now. Click the star on any photo or video to add it here.</p></div>');
      return;
    }
    const thumbSize = gridThumbSize();
    const tiles = [];
    let html = subsHtml();
    for (const g of order) {
      const name = esc(g[0].album), id = esc(g[0].linkId), n = source.filter((f) => f.linkId === g[0].linkId).length; // n: also those the file type filter leaves out
      const what = inList() ? 'this collection' : 'Favorites', drop = inList() || plainFav() ? `<button type="button" class="link-btn drop-album" data-drop-album="${id}" data-n="${n}" aria-label="Remove ${name} from ${what}" title="Take all of this album's files out of ${what}">${TRASH_SVG}</button>` : '';
      if (g[0].locked) { // the album's name only; pressing it asks for the password
        html += `<div class="section-title grp"><button type="button" class="link-btn fav-album" data-unlock-album="${id}" aria-expanded="false" title="Password protected: press to enter the password">${lockIcon({ locked: true })}${name}</button> · ${g.length}${drop}</div>`;
        continue;
      }
      g.sort((a, b) => collator.compare(a.path, b.path));
      const view = g.map((f) => ({ ...f, path: f.key })); // tiles and the viewer address files by key
      tiles.push(...view);
      html += `<div class="section-title grp"><button type="button" class="link-btn fav-album" data-goto-album="${id}" title="Open this album">${name}</button> · ${g.length}${drop}</div>
        <div class="grid files">${view.map((f) => fileTile(f, thumbSize, false)).join('')}</div>`;
    }
    mediaItems = tiles.filter((f) => f.kind === 'image' || f.kind === 'video');
    viewer.innerHTML = html;
    watchGrid();
    afterGridDrawn();
    if (keepScroll) scrollTo({ top: y });
  }
  const TRASH_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>';
  // Show or put away the password box under a locked album's name (Favorites, collections and team pages).
  function askUnlock(btn) {
    const row = btn.closest('.section-title'), open = row.nextElementSibling?.classList.contains('unlock') ? row.nextElementSibling : null;
    btn.setAttribute('aria-expanded', String(!open));
    if (open) return open.remove();
    const link = links.find((l) => l.id === btn.dataset.unlockAlbum), view = current.link;
    if (!link) return;
    const box = document.createElement('div');
    box.className = 'unlock in-list';
    box.append(unlockForm(link, async () => {
      if (inList()) await reloadList();
      else { if (inTeamView()) await loadTeamList(view.team); else await loadFavorites(); if (current?.link === view) renderFavorites(true); }
      $('viewer').querySelector(`[data-goto-album="${CSS.escape(link.id)}"]`)?.focus({ preventScroll: true });
    }));
    row.after(box);
    box.querySelector('input').focus();
  }
  // Take every file of one album out of the open collection, whether or not the album is unlocked here.
  async function dropAlbum(btn) {
    const list = current?.link?.list, album = links.find((l) => l.id === btn.dataset.dropAlbum)?.alias || 'this album', n = Number(btn.dataset.n);
    const fav = plainFav(), what = fav ? 'Favorites' : 'this collection';
    if ((!list && !fav) || !confirm(`Remove “${album}” (${n} file${n === 1 ? '' : 's'}) from ${what}? The photos themselves stay in the album.`)) return;
    btn.disabled = true;
    try {
      await sendJson(`${fav ? '/api/favorites' : `/api/collections/${encodeURIComponent(list)}`}/albums/${encodeURIComponent(btn.dataset.dropAlbum)}`, 'DELETE');
      if (selecting) setSelecting(false);
      if (fav) await favsChanged(); else { await loadLists(); await reloadList(); }
      notice(`Removed “${album}” from ${fav ? 'Favorites' : 'the collection'}.`);
    } catch (err) { btn.disabled = false; alert(err.message); }
  }
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const albumsWith = (team) => links.filter((l) => (l.teams || []).some((t) => t.toLowerCase() === team.toLowerCase())).length;

  // ------------------------------------------------------------ team tags (viewer)
  const TAG_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.5"/></svg>';
  async function loadTeams() {
    try { const r = await fetch('/api/teams'); if (r.ok) teamsInfo = await r.json(); } catch { /* keep what we have */ }
  }
  // quiet: refresh the photo on screen without blanking the strip (after a tag change, with the picker open).
  async function loadFileTags(item, quiet = false) {
    const key = favKey(item), t = target(item.path);
    if (!quiet) {
      closePicker();
      fileTags = { key, loading: true };
      renderTags();
    }
    try {
      const r = await fetch('/api/tags?' + new URLSearchParams({ id: t.id, path: t.path }));
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || '');
      if (fileTags?.key !== key) return; // moved on to another photo
      fileTags = { key, item, ...d, pickSuggest: quiet ? fileTags.pickSuggest : null };
    } catch {
      if (fileTags?.key !== key) return;
      if (quiet) return;
      fileTags = { key, item, error: true };
    }
    renderTags();
    if (pickerOpen()) renderPicker();
  }
  function renderTags() {
    const box = $('lbTags'), f = fileTags;
    const label = `<span class="tags-label">${TAG_ICON} Teams</span>`;
    if (!f || f.loading) { box.innerHTML = label; return; }
    if (f.error) { box.innerHTML = label + '<span class="tags-hint">Teams aren\'t available right now.</span>'; return; }
    if (f.implied) {
      box.innerHTML = label + f.implied.map((t) => `<span class="tag-chip fixed" title="Every photo in this album has this team">${esc(t)}</span>`).join('');
      return;
    }
    if (!f.canTag) { // visitors: the teams, nothing to change
      box.innerHTML = label + (f.tags.length ? f.tags.map((t) => `<span class="tag-chip">${esc(t.team)}</span>`).join('') : '<span class="tags-hint">No teams tagged yet</span>');
      return;
    }
    const chips = f.tags.map((t) => `<span class="tag-chip${t.mine ? ' mine' : ''}" title="${t.by ? 'Added by ' + esc(t.by) : t.mine ? 'You added this' : ''}">${esc(t.team)}${t.removable
      ? `<button type="button" data-untag="${esc(t.team)}" aria-label="Remove ${esc(t.team)}" title="Remove">×</button>` : ''}</span>`).join('');
    box.innerHTML = label + chips + `<button type="button" class="tag-add" id="tagAdd" aria-haspopup="dialog"
      title="Choose the teams in this photo">${f.tags.length ? 'Edit teams' : '+ Tag teams'}</button>`
      + (f.tags.length >= f.maxTeams ? '' : suggestedTeams(f, 3).map((t) =>
        `<button type="button" class="tag-chip suggest" data-suggest="${esc(t)}" title="Suggested: tap to tag ${esc(t)}">+ ${esc(t)}</button>`).join(''))
      + (f.tags.length ? '' : '<span class="tags-hint">No teams tagged yet</span>');
  }
  // Suggested teams, best first: what this visitor tagged on the photo they last changed (sports shots come in bursts),
  // then the teams tagged most in this album, then their own recent tags. Teams already on the photo are left out.
  let lastPicked = null; // { key, teams } of the last photo whose tags this visitor changed
  function suggestedTeams(f, limit = 4) {
    if (!f?.item || f.implied) return [];
    const have = new Set(f.tags.map((t) => t.team.toLowerCase()));
    const out = [], seen = new Set();
    const prev = lastPicked && lastPicked.key !== f.key ? lastPicked.teams : [];
    for (const t of [...prev, ...(f.albumTagged || []), ...(f.recent || [])]) {
      const k = t.toLowerCase();
      if (have.has(k) || seen.has(k)) continue;
      seen.add(k); out.push(t);
      if (out.length >= limit) break;
    }
    return out;
  }

  // The picker is a checklist: tick or untick as many teams as needed; it stays open until Done, Esc or a click outside.
  const pickerOpen = () => !$('tagPicker').hidden;
  const tagPending = new Map(); // team (lower case) -> true (being added) / false (being removed)
  function openPicker() {
    if (!fileTags?.item || fileTags.implied) return;
    fileTags.pickSuggest = null;
    $('tagPicker').hidden = false;
    $('tagSearch').value = '';
    $('tagErr').hidden = true;
    renderPicker();
    $('tagSearch').focus();
  }
  function closePicker() { $('tagPicker').hidden = true; }
  function renderPicker() {
    const f = fileTags;
    if (!f?.item || f.implied) return;
    const activeTeam = $('tagList').querySelector('.tp-opt.active')?.dataset.pick;
    const raw = $('tagSearch').value.trim().replace(/\s+/g, ' '), q = raw.toLowerCase();
    const tagged = new Map(f.tags.map((t) => [t.team.toLowerCase(), t]));
    const isOn = (t) => { const k = t.toLowerCase(); return tagPending.has(k) ? tagPending.get(k) : tagged.has(k); };
    const count = [...new Set([...tagged.keys(), ...tagPending.keys()])].filter((k) => (tagPending.has(k) ? tagPending.get(k) : true)).length;
    const full = count >= f.maxTeams;
    const fits = (t) => !q || t.toLowerCase().includes(q);
    const inAlbum = new Set(f.albumTeams.map((t) => t.toLowerCase()));
    const listed = new Set([...f.albumTeams, ...teamsInfo.teams].map((t) => t.toLowerCase()));
    const extra = f.tags.map((t) => t.team).filter((t) => !listed.has(t.toLowerCase()) && fits(t) && !(f.pickSuggest || []).some((s) => s.toLowerCase() === t.toLowerCase())); // tagged, but not in any list
    // Suggestions sit on top while nothing is typed (taken out of the sections below, so each team shows once). Kept
    // as they were while the picker is open, so a team just ticked doesn't jump away.
    if (!q && !f.pickSuggest) f.pickSuggest = suggestedTeams(f, 5);
    const sug = q ? [] : f.pickSuggest || [];
    const inSug = new Set(sug.map((t) => t.toLowerCase()));
    const album = f.albumTeams.filter((t) => fits(t) && !inSug.has(t.toLowerCase()));
    const rest = teamsInfo.teams.filter((t) => fits(t) && !inAlbum.has(t.toLowerCase()) && !inSug.has(t.toLowerCase()));
    const exact = raw && [...teamsInfo.teams, ...f.albumTeams, ...f.tags.map((t) => t.team)].some((t) => t.toLowerCase() === q);
    const opt = (t) => {
      const k = t.toLowerCase(), on = isOn(t), tag = tagged.get(k), busy = tagPending.has(k);
      const locked = on && tag && !tag.removable && !busy; // someone else's tag: only they (or the admin) can take it off
      const blocked = !on && full;
      const title = locked ? 'Added by another visitor' : blocked ? `A photo can have at most ${f.maxTeams} team${f.maxTeams === 1 ? '' : 's'}` : '';
      return `<button type="button" class="tp-opt${on ? ' on' : ''}${busy ? ' busy' : ''}" role="checkbox" aria-checked="${on}"
        data-pick="${esc(t)}" ${locked || blocked ? 'aria-disabled="true"' : ''} title="${title}"><span class="tp-box" aria-hidden="true"></span>${esc(t)}</button>`;
    };
    let html = '';
    if (sug.length) html += '<div class="tp-head">Suggested</div>' + sug.map(opt).join('');
    if (extra.length) html += '<div class="tp-head">Tagged</div>' + extra.map(opt).join('');
    if (album.length) html += '<div class="tp-head">In this album</div>' + album.map(opt).join('');
    if (rest.length) html += `<div class="tp-head">${album.length ? 'Other teams' : 'Teams'}</div>` + rest.map(opt).join('');
    if (f.canAddTeams && raw && !exact) html += `<button type="button" class="tp-opt new" data-pick="${esc(raw)}" ${full ? 'aria-disabled="true"' : ''}>+ Add new team “${esc(raw)}”</button>`;
    if (!html) html = `<div class="tp-empty">${q ? 'No team matches.' : 'No teams yet.'}${f.canAddTeams ? '' : ' If a team is missing, ask the site owner to add it.'}</div>`;
    $('tagList').innerHTML = html;
    const opts = [...$('tagList').querySelectorAll('.tp-opt')];
    (opts.find((o) => o.dataset.pick === activeTeam) || opts[0])?.classList.add('active');
    $('tagCount').textContent = `${count} of ${f.maxTeams} team${f.maxTeams === 1 ? '' : 's'}`;
  }
  async function togglePick(btn) {
    const f = fileTags;
    if (!f?.item || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('busy')) return;
    const team = btn.dataset.pick, k = team.toLowerCase();
    const on = btn.classList.contains('new') || btn.getAttribute('aria-checked') !== 'true';
    $('tagErr').hidden = true;
    tagPending.set(k, on); // show the tick change straight away
    renderPicker();
    await setTag(team, on);
    tagPending.delete(k);
    if (pickerOpen()) renderPicker();
  }
  async function setTag(team, on) {
    const f = fileTags;
    if (!f?.item) return false;
    const t = target(f.item.path);
    try {
      const res = await fetch('/api/tags', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: t.id, path: t.path, team, on, name: f.item.name, size: f.item.size, rev: f.item.rev }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not change the teams.');
      toast(on ? `Tagged ${d.team || team}` : `Removed ${team}`);
      // In a team's tagged photos, a photo that loses that team leaves the view when the viewer closes.
      if (!on && inTeamView() && current.link.team.toLowerCase() === team.toLowerCase()) favDirty = true;
      await Promise.all([loadFileTags(f.item, true), loadTeams()]);
      if (fileTags?.key === f.key && fileTags.tags) {
        lastPicked = { key: f.key, teams: fileTags.tags.map((x) => x.team) };
        if (fileTags.tags.length) tileTags.set(f.key, lastPicked.teams); else tileTags.delete(f.key);
        refreshTagMark(f.key);
      }
      renderSelects();
      renderList();
      return true;
    } catch (err) {
      if (pickerOpen()) { $('tagErr').textContent = err.message; $('tagErr').hidden = false; }
      else alert(err.message);
      return false;
    }
  }
  $('lbTags').addEventListener('click', (e) => {
    if (e.target.closest('#tagAdd')) { if (pickerOpen()) closePicker(); else openPicker(); return; }
    const rm = e.target.closest('[data-untag]');
    if (rm) setTag(rm.dataset.untag, false);
    const sg = e.target.closest('[data-suggest]');
    if (sg && !sg.disabled) { sg.disabled = true; setTag(sg.dataset.suggest, true); }
  });
  $('tagList').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const typed = b.classList.contains('new');
    togglePick(b);
    if (typed) { $('tagSearch').value = ''; renderPicker(); }
    $('tagSearch').focus();
  });
  $('tagDone').addEventListener('click', () => { closePicker(); $('tagAdd')?.focus(); });
  $('tagSearch').addEventListener('input', () => { $('tagErr').hidden = true; renderPicker(); });
  $('tagSearch').addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep the viewer's arrow keys and Esc for the photo
    const opts = [...$('tagList').querySelectorAll('.tp-opt')];
    const i = opts.findIndex((o) => o.classList.contains('active'));
    if (e.key === 'Escape') { e.preventDefault(); closePicker(); $('tagAdd')?.focus(); }
    else if (e.key === 'Enter') {
      // Tick the highlighted team, then clear the search so the next team can be typed straight away.
      e.preventDefault();
      const b = opts[Math.max(0, i)];
      if (!b) return;
      const hadSearch = Boolean($('tagSearch').value.trim());
      togglePick(b);
      if (hadSearch) { $('tagSearch').value = ''; renderPicker(); }
    }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!opts.length) return;
      const n = (i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length;
      opts.forEach((o, k) => o.classList.toggle('active', k === n));
      opts[n].scrollIntoView({ block: 'nearest' });
    }
  });
  // (A click inside the list re-draws it, so the clicked row may already be gone from the page: that is not "outside".)
  document.addEventListener('click', (e) => { if (pickerOpen() && e.target.isConnected && !e.target.closest('#tagPicker, #tagAdd')) closePicker(); });

  // The server has no Dropbox connected: nothing can be shown.
  function renderUnavailable() {
    if (newUi) renderCrumbs(); else $('crumbs').hidden = true;
    $('viewer').innerHTML = '<div class="notice"><p>This album isn\'t available right now.</p></div>';
  }

  // ------------------------------------------------------------ retry previews that fail to load
  // A preview that fails (Dropbox busy, a network blip) is retried a few times, waiting longer each time.
  // Retries go through a small queue so a whole grid of failures doesn't hit the server at once.
  // After the last try a grid tile shows an icon instead; the full-screen image shows a message.
  const RETRY_DELAYS = [1500, 4000, 10000, 25000];
  const RETRY_PARALLEL = 2;
  const retryQueue = [];
  let retriesRunning = 0;
  const isPreview = (el) => el instanceof HTMLImageElement && Boolean(el.closest('#viewer, #lbStage'));

  function pumpRetries() {
    while (retriesRunning < RETRY_PARALLEL && retryQueue.length) {
      const img = retryQueue.shift();
      if (!img.isConnected) continue; // the visitor moved on
      retriesRunning++;
      // Released when this attempt ends, even if the image was removed meanwhile (then no document event fires).
      let released = false;
      const release = () => { if (released) return; released = true; retriesRunning--; pumpRetries(); };
      img.addEventListener('load', release, { once: true });
      img.addEventListener('error', release, { once: true });
      setTimeout(release, 60000);
      const u = new URL(img.src, location.href);
      u.searchParams.set('retry', img.dataset.tries);
      img.src = u.pathname + u.search;
    }
  }
  function giveUpPreview(img) {
    img.classList.remove('retrying');
    if (img.closest('#lbStage')) {
      const msg = document.createElement('div');
      msg.className = 'lb-failed';
      msg.textContent = "This photo couldn't be loaded. Try again in a moment.";
      img.replaceWith(msg);
    } else {
      img.replaceWith(Object.assign(document.createElement('span'), { className: 'icon', textContent: img.dataset.fallback || '🖼' }));
    }
  }
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!isPreview(img)) return;
    const n = Number(img.dataset.tries || 0);
    if (n >= RETRY_DELAYS.length) return giveUpPreview(img);
    img.dataset.tries = String(n + 1);
    img.classList.add('retrying');
    const wait = RETRY_DELAYS[n] * (0.75 + Math.random() * 0.5); // spread out, so they don't all come back together
    if (img._grid) {
      // Usually Dropbox saying "too many requests": hold back new previews for a moment too.
      gridPauseUntil = Date.now() + GRID_PAUSE;
      setTimeout(() => { img._due = true; pumpGrid(); }, wait);
      return;
    }
    setTimeout(() => { retryQueue.push(img); pumpRetries(); }, wait);
  }, true);

  // ------------------------------------------------------------ grid previews: a few at a time, nearest first
  // An album can hold thousands of photos, and a preview not made before has to come from Dropbox, which turns
  // away too many at once. So the grid asks for at most GRID_PARALLEL previews at a time, only for tiles on or
  // near the screen, the ones nearest the middle of the screen first; tiles scrolled past before their turn
  // are skipped until they come back into view. Failed ones are retried the same way.
  const GRID_PARALLEL = 4;
  const GRID_PAUSE = 2000;
  const gridNear = new Set(); // previews on or near the screen
  let gridObserver = null, gridActive = 0, gridGen = 0, gridPauseUntil = 0, gridTimer = null;

  function watchGrid() {
    gridObserver?.disconnect();
    gridNear.clear();
    gridActive = 0;
    gridGen++;
    const viewer = $('viewer');
    const imgs = viewer.querySelectorAll('img[data-src]');
    if (!imgs.length) return;
    // On phones the page scrolls; on wider screens the photo pane scrolls by itself.
    const root = viewer.scrollHeight > viewer.clientHeight + 1 ? viewer : null;
    gridObserver = new IntersectionObserver((entries) => {
      for (const en of entries) (en.isIntersecting ? gridNear.add(en.target) : gridNear.delete(en.target));
      pumpGrid();
    }, { root, rootMargin: '400px 0px' });
    for (const img of imgs) { img._grid = true; img._due = true; gridObserver.observe(img); }
  }

  function pumpGrid() {
    const wait = gridPauseUntil - Date.now();
    if (wait > 0) { clearTimeout(gridTimer); gridTimer = setTimeout(pumpGrid, wait + 20); return; }
    while (gridActive < GRID_PARALLEL) {
      let best = null, bestDist = Infinity;
      const mid = innerHeight / 2;
      for (const img of gridNear) {
        if (!img._due) continue;
        if (!img.isConnected) { gridNear.delete(img); continue; }
        const r = img.getBoundingClientRect();
        const d = Math.abs((r.top + r.bottom) / 2 - mid);
        if (d < bestDist) { best = img; bestDist = d; }
      }
      if (!best) return;
      startGrid(best);
    }
  }

  function startGrid(img) {
    img._due = false;
    gridActive++;
    const gen = gridGen;
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      if (gen !== gridGen) return; // a different folder is on screen now
      gridActive--;
      pumpGrid();
    };
    img.addEventListener('load', release, { once: true });
    img.addEventListener('error', release, { once: true });
    setTimeout(release, 30000);
    const u = new URL(img.dataset.src, location.href);
    if (img.dataset.tries) u.searchParams.set('retry', img.dataset.tries);
    img.src = u.pathname + u.search;
  }
  document.addEventListener('load', (e) => {
    if (!isPreview(e.target)) return;
    e.target.classList.remove('retrying');
    e.target.parentElement.classList.add('loaded'); // the drawn-on watermark shows once the picture is there
  }, true);

  // ------------------------------------------------------------ fast scroll (touch screens)
  // Phone scroll bars are thin and can't be dragged. In a long album a large handle appears on the right edge
  // while scrolling; dragging it jumps through the photos, showing the name of the file it is at.
  const touchScreen = matchMedia('(pointer: coarse)');
  const fs = document.createElement('div');
  fs.className = 'fast-scroll';
  fs.innerHTML = '<div class="fs-label" aria-hidden="true"></div><div class="fs-thumb" role="scrollbar" aria-label="Drag to scroll through the album" aria-orientation="vertical"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m7 9 5-5 5 5"/><path d="m7 15 5 5 5-5"/></svg></div>';
  document.body.append(fs);
  const fsThumb = fs.querySelector('.fs-thumb');
  const fsLabel = fs.querySelector('.fs-label');
  const viewerEl = $('viewer');
  let fsDrag = null, fsTimer = null;
  // On phones the whole page scrolls; on wider screens the photo pane scrolls by itself.
  const pageScrolls = () => viewerEl.scrollHeight <= viewerEl.clientHeight + 1;
  function fsGeom() {
    if (pageScrolls()) {
      const pinned = Math.max(0, ...[document.querySelector('.site-header'), leftPane, document.querySelector('.new-top')].filter(Boolean).map((el) => el.getBoundingClientRect().bottom));
      const min = Math.max(0, document.querySelector('.right').getBoundingClientRect().top + scrollY - pinned);
      const max = document.scrollingElement.scrollHeight - innerHeight;
      const low = document.querySelector('.new-bar')?.offsetHeight || 0;
      return { top: pinned + 8, bottom: innerHeight - low - 8, min: Math.min(min, max), max, get: () => scrollY, set: (y) => scrollTo(0, y) };
    }
    const r = viewerEl.getBoundingClientRect();
    return { top: r.top + 8, bottom: r.bottom - 8, min: 0, max: viewerEl.scrollHeight - viewerEl.clientHeight, get: () => viewerEl.scrollTop, set: (y) => { viewerEl.scrollTop = y; } };
  }
  function fsPlace() {
    const g = fsGeom();
    const span = g.max - g.min;
    // Only worth it when there's a lot to scroll through (about four screens or more).
    if (!touchScreen.matches || !current || span < innerHeight * 3 || $('lightbox').classList.contains('open')) { fs.classList.remove('show'); return null; }
    const h = fsThumb.offsetHeight || 56;
    const frac = Math.min(1, Math.max(0, (g.get() - g.min) / span));
    fs.style.top = g.top + 'px';
    fs.style.height = (g.bottom - g.top) + 'px';
    fsThumb.style.transform = `translateY(${frac * (g.bottom - g.top - h)}px)`;
    return g;
  }
  function fsShow() {
    if (!fsPlace()) return;
    fs.classList.add('show');
    clearTimeout(fsTimer);
    if (!fsDrag) fsTimer = setTimeout(() => fs.classList.remove('show'), 2500);
  }
  // The name of the file at the top of the photos, shown beside the handle while dragging.
  function fsUpdateLabel(g) {
    const r = viewerEl.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + r.width / 2, Math.max(g.top, r.top) + 40);
    const tile = el && el.closest('#viewer .tile');
    const name = tile?.querySelector('.name')?.textContent || '';
    fsLabel.textContent = name;
    fsLabel.hidden = !name;
    const t = fsThumb.getBoundingClientRect();
    fsLabel.style.top = (t.top + t.height / 2 - fs.getBoundingClientRect().top) + 'px';
  }
  addEventListener('scroll', () => { if (!fsDrag) fsShow(); }, { passive: true });
  viewerEl.addEventListener('scroll', () => { if (!fsDrag) fsShow(); }, { passive: true });
  addEventListener('resize', () => { if (fs.classList.contains('show')) fsPlace(); });
  fsThumb.addEventListener('pointerdown', (e) => {
    const g = fsPlace();
    if (!g) return;
    e.preventDefault();
    try { fsThumb.setPointerCapture(e.pointerId); } catch { /* keeps working without capture */ }
    fsDrag = { offset: e.clientY - fsThumb.getBoundingClientRect().top };
    fs.classList.add('show', 'dragging');
    clearTimeout(fsTimer);
    fsUpdateLabel(g);
  });
  fsThumb.addEventListener('pointermove', (e) => {
    if (!fsDrag) return;
    const g = fsGeom();
    const h = fsThumb.offsetHeight;
    const frac = Math.min(1, Math.max(0, (e.clientY - fsDrag.offset - g.top) / (g.bottom - g.top - h)));
    g.set(g.min + frac * (g.max - g.min));
    fsPlace();
    fsUpdateLabel(g);
  });
  const fsEnd = () => { if (!fsDrag) return; fsDrag = null; fs.classList.remove('dragging'); fsShow(); };
  fsThumb.addEventListener('pointerup', fsEnd);
  fsThumb.addEventListener('pointercancel', fsEnd);

  // ------------------------------------------------------------ discourage saving previews
  // Not foolproof (screenshots, developer tools), but stops right-click "Save image", long-press save and drag-out.
  const DL_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/></svg>';
  const protectedMedia = (t) => t instanceof Element && t.closest('#viewer img, #lbStage img, #lbStage video, #lbStage canvas, .ss-stage *, .ed-stage canvas, .pz *');
  document.addEventListener('contextmenu', (e) => {
    if (!protectedMedia(e.target)) return;
    e.preventDefault();
    if (e.target.closest('.ss-stage, .ed-stage, .pz')) return;
    signal('save', openFile() || e.target.closest('[data-file]')?.dataset.file);
  });
  document.addEventListener('dragstart', (e) => { if (protectedMedia(e.target)) e.preventDefault(); });

  // ---- Signs that someone wants to keep a photo, for the admin's Activity table: a save attempt (right-click, or a long
  // press where the browser reports one) and a likely screenshot. No page can see screenshots as such, only some of the
  // keys that take them on a computer, so these are a minimum. The server keeps one per file, visitor and day.
  const signalled = new Set();
  const openFile = () => (lbIndex >= 0 ? mediaItems[lbIndex]?.path : undefined); // the file in the full-screen viewer
  function signal(kind, file) {
    if (isAdmin || !file) return;
    const t = target(file), key = `${kind}|${t.id}|${t.path}`;
    if (!t.id || signalled.has(key)) return;
    signalled.add(key);
    fetch('/api/signal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, id: t.id, path: t.path }), keepalive: true })
      .catch(() => { signalled.delete(key); });
  }
  // With no photo open, a screenshot is of the album's page: recorded against the folder on screen.
  function screenshotTaken() {
    if (!current?.link || aboutOpen || document.body.classList.contains('gated')) return;
    signal('shot', openFile() || (inFav() ? '' : current.path || '/'));
  }
  // Print Screen (Windows reports its release). Win+Shift+S: the snipping tool takes the focus while both keys are down.
  // Mac Cmd+Shift+3/4/5: macOS keeps the number to itself, so Cmd+Shift goes down and up with no other key between.
  const onMac = /Mac/i.test(navigator.platform) && !navigator.maxTouchPoints;
  let comboAt = 0; // when Win/Cmd and Shift were both down with nothing else pressed
  document.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    const mod = e.key === 'Meta' || e.key === 'Shift';
    if (mod) comboAt = e.metaKey && e.shiftKey && !e.ctrlKey && !e.altKey ? Date.now() : 0;
    else if (comboAt && (onMac ? /^Digit[345]$/ : /^KeyS$/).test(e.code)) { comboAt = 0; screenshotTaken(); }
    else comboAt = 0;
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.key === 'PrintScreen') screenshotTaken();
    else if (comboAt && (e.key === 'Meta' || e.key === 'Shift')) { comboAt = 0; if (onMac && document.hasFocus()) screenshotTaken(); }
  }, true);
  window.addEventListener('blur', () => { if (comboAt && !onMac && Date.now() - comboAt < 3000) screenshotTaken(); comboAt = 0; });

  // ------------------------------------------------------------ lightbox
  // Takes the photo or video off the stage (an AVI player also stops loading and playing).
  function clearStage() {
    $('lbStage').querySelectorAll('img, video, .avi-player').forEach((el) => { if (el.destroy) el.destroy(); el.remove(); });
  }
  function openLightbox(i, push = false) {
    const wasOpen = $('lightbox').classList.contains('open');
    lbIndex = i;
    const item = mediaItems[i];
    const stage = $('lbStage');
    clearStage();
    let el;
    if (item.kind === 'video' && /\.avi$/i.test(item.name) && window.AviPlayer) {
      // Browsers can't play AVI; this player handles the Motion-JPEG clips older cameras make.
      el = window.AviPlayer.create(apiUrl('file', { path: item.path }));
    } else if (item.kind === 'video') {
      el = document.createElement('video');
      el.controls = true; el.autoplay = true; el.playsInline = true;
      el.setAttribute('controlslist', 'nodownload noplaybackrate'); el.disablePictureInPicture = true;
      el.src = apiUrl('file', { path: item.path });
    } else {
      // Large rendered preview works for RAW/HEIC too; the Download button gets the original.
      el = document.createElement('img');
      el.alt = item.name;
      el.draggable = false;
      el.src = apiUrl('thumb', { path: item.path, size: 'w2048h1536', v: item.rev || '', ...unmarked() });
    }
    stage.prepend(el);
    $('lbName').textContent = item.name;
    $('lbName').title = item.name;
    $('lbPos').textContent = `${i + 1} / ${mediaItems.length}`;
    $('lbSize').textContent = item.size != null ? `  ·  ${fmtSize(item.size)}` : '';
    $('lbPrem').hidden = premium || !['image', 'video'].includes(item.kind);
    $('lbEdit').hidden = !premiumUi || (item.kind === 'video' && !premiumUi.openVideo);
    $('lbEdit').title = item.kind === 'video' ? 'Trim, slow down or save a frame' : 'Edit and download';
    $('lbEdit').setAttribute('aria-label', $('lbEdit').title);
    $('lbPuzzle').hidden = item.kind !== 'image' || !window.PtpPuzzle;
    $('lbCard').hidden = item.kind !== 'image' || !card;
    $('lbMake').hidden = !premiumUi || item.kind !== 'image';
    $('lbFace').hidden = !(canTagUser || premiumUi) || item.kind !== 'image';
    $('lbDownload').href = apiUrl('file', { path: item.path, download: '1' });
    loadFileTags(item);
    $('lbFav').dataset.fav = favKey(item);
    showStar($('lbFav'), favs.has(favKey(item)), item.name);
    updateDownloadHint(item.path);
    $('lbPrev').hidden = mediaItems.length < 2;
    $('lbNext').hidden = mediaItems.length < 2;
    $('lightbox').classList.add('open');
    if (current) {
      const addStep = push && !wasOpen; // Next/Previous replace the step instead of adding one per photo
      if (inFav()) setFavHash(item.path, addStep); else setHash(current.link, current.path, item.path, addStep);
      if (addStep) lbPushed = true;
    }
    if (pendingDare && item.kind === 'image' && item.path.toLowerCase() === pendingDare.file) { const dare = pendingDare; pendingDare = null; openPuzzle(dare); }
    // Warm the next image.
    const next = mediaItems[(i + 1) % mediaItems.length];
    if (next && next.kind === 'image') new Image().src = apiUrl('thumb', { path: next.path, size: 'w2048h1536', v: next.rev || '', pre: '1', ...unmarked() }); // warms the server cache; not counted as a view
  }
  // Closing by ×, Esc or clicking outside: if opening the photo added a history step, go Back to remove it.
  function userCloseLightbox() {
    if (lbPushed) { lbPushed = false; history.back(); return; } // popstate closes it
    closeLightbox();
  }
  function closeLightbox() {
    lbPushed = false;
    $('lightbox').classList.remove('open');
    clearStage();
    lbIndex = -1;
    closePicker(); fileTags = null;
    if (inFav()) {
      setFavHash('');
      if (favDirty) { favDirty = false; if (inList()) reloadList(); else if (inTeamView()) { const link = current.link; loadTeamList(link.team).then(() => { if (current?.link === link) renderFavorites(true); }); } else renderFavorites(true); }
    }
    else if (current) setHash(current.link, current.path);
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
  // The address of the photo on screen.
  function photoUrl(item) {
    let url = `${location.origin}/view${location.hash}`;
    if (inFav() && item) { // the photo in its own album
      const f = favRef.get(item.path);
      const q = new URLSearchParams({ a: f.linkId });
      const folder = f.path.slice(0, f.path.lastIndexOf('/'));
      if (folder) q.set('p', folder);
      q.set('f', f.path);
      url = `${location.origin}/view#${q}`;
    }
    return url;
  }
  $('lbShare').addEventListener('click', async () => {
    const item = mediaItems[lbIndex], url = photoUrl(item);
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: item ? item.name : document.title, url }); } catch { /* cancelled */ }
      return;
    }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch { prompt('Copy this link:', url); }
  });
  const step = (d) => {
    const n = mediaItems.length;
    let i = (lbIndex + d + n) % n;
    // With "Hide tagged" on, skip photos that already have teams (unless every other one does).
    if (hidingTagged() && !inFav()) for (let k = 0; k < n - 1 && isTaggedPath(mediaItems[i].path); k++) i = (i + d + n) % n;
    openLightbox(i);
  };

  // Zoomed in or not: decides what one finger on a photo does (styles.css).
  const isZoomed = () => Boolean(window.visualViewport) && visualViewport.scale > 1.01;
  window.visualViewport?.addEventListener('resize', () => document.documentElement.classList.toggle('zoomed', isZoomed()));

  // Swipe left / right on touch screens. The photo follows the finger, then slides out or snaps back.
  (() => {
    const stage = $('lbStage');
    let x0 = 0, y0 = 0, dx = 0, t0 = 0, tracking = false, horizontal = null;
    const media = () => stage.querySelector('img, video, .avi-player');
    const setX = (x, animate) => {
      const m = media();
      if (!m) return;
      m.style.transition = animate ? 'transform .18s ease-out, opacity .18s ease-out' : 'none';
      m.style.transform = x ? `translateX(${x}px)` : '';
      m.style.opacity = x ? String(Math.max(0.35, 1 - Math.abs(x) / innerWidth)) : '';
    };
    stage.addEventListener('touchstart', (e) => {
      // Ignore pinch-zoom and swipes while the page is zoomed in.
      if (e.touches.length !== 1 || mediaItems.length < 2 || isZoomed()) { tracking = false; return; }
      if (e.target.closest('.lb-nav, .avi-controls')) { tracking = false; return; }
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
  $('viewer').addEventListener('click', (e) => {
    const link = links.find((l) => l.id === e.target.closest('button[data-latest]')?.dataset.latest);
    if (link) openLink(link, '', '', true);
    else if (e.target.closest('button[data-browse]')) { setPaneCollapsed(false); scrollTo({ top: 0, behavior: 'smooth' }); } // phones only: elsewhere the list is always there
  });
  $('linkList').addEventListener('click', (e) => {
    if (e.target.closest('button[data-custom-show]')) { premiumUi?.openCustom(); return; }
    if (e.target.closest('button[data-premium-info]')) { openPremium(); return; }
    if (e.target.closest('button[data-recap]')) { premiumUi?.openRecap?.(); return; }
    if (e.target.closest('button[data-list-new]')) { newList().then((l) => { if (l) openList(l.id, true); }); return; }
    const lo = e.target.closest('button[data-list-open]');
    if (lo) { if (!inList() || current.link.list !== lo.dataset.listOpen || aboutOpen) openList(lo.dataset.listOpen, true); return; }
    if (e.target.closest('button[data-fav-open]')) { if (!plainFav() || aboutOpen) openFavorites(true); return; }
    const tb = e.target.closest('button[data-team-open]');
    if (tb) { if (!inTeamView() || current.link.team !== tb.dataset.teamOpen || aboutOpen) openTeam(tb.dataset.teamOpen, true); return; }
    const pg = e.target.closest('button[data-page]');
    if (pg) { if (!aboutOpen || pageKey !== pg.dataset.page) openAbout(true, pg.dataset.page); return; }
    const btn = e.target.closest('button[data-id]');
    if (!btn) return;
    const link = links.find((l) => l.id === btn.dataset.id);
    if (link && aboutCanLeave()) openLink(link, '', '', true);
  });

  // Download straight from a preview tile (uses a credit when paid downloads are on).
  async function downloadFile(p) {
    if (!(await guardDownload(p))) return;
    location.href = apiUrl('file', { path: p, download: '1' });
    setTimeout(refreshCredits, 2500);
  }
  async function toggleHidden(btn) {
    const on = btn.getAttribute('aria-pressed') !== 'true';
    btn.disabled = true;
    try {
      const res = await fetch(`/api/admin/links/${encodeURIComponent(current.link.id)}/hidden`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: btn.dataset.hide, hidden: on }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not change this.');
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? 'Hidden from visitors (click to show)' : 'Hide from visitors';
      btn.closest('.tile').classList.toggle('is-hidden', on);
      const item = mediaItems.find((m) => m.path === btn.dataset.hide);
      if (item) item.hidden = on;
    } catch (err) {
      alert(err.message);
    } finally {
      btn.disabled = false;
    }
  }
  $('viewer').addEventListener('keydown', (e) => {
    const tile = e.target.closest('div.tile[data-file], div.tile[data-folder], div.tile[data-list-tile]');
    if (tile && e.target === tile && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); tile.click(); }
  });
  $('viewer').addEventListener('click', (e) => {
    if (e.target.id === 'allTypes') { filters.fileType = []; renderFileTypes(); renderList(); redrawView(); noteFilters(); return; }
    if (selecting) {
      const tile = e.target.closest('.tile[data-file]');
      if (tile) { e.preventDefault(); e.stopPropagation(); selectTile(tile, e.shiftKey); return; }
    }
    const dl = e.target.closest('[data-download]');
    if (dl) { e.stopPropagation(); downloadFile(dl.dataset.download); return; }
    const hide = e.target.closest('[data-hide]');
    if (hide) { e.stopPropagation(); toggleHidden(hide); return; }
    const star = e.target.closest('[data-fav]');
    if (star) {
      e.stopPropagation();
      const tile = star.closest('[data-file]');
      const item = inFav() ? favRef.get(tile.dataset.file) : lastRender?.entries?.find((x) => x.path === tile.dataset.file);
      toggleFav(star.dataset.fav, item);
      return;
    }
    const toList = e.target.closest('[data-list-add]');
    if (toList) {
      e.stopPropagation();
      const key = toList.dataset.listAdd, path = toList.closest('[data-file]').dataset.file;
      const item = inFav() ? favRef.get(path) : lastRender?.entries?.find((x) => x.path === path);
      const btn = () => $('viewer').querySelector(`[data-list-add="${CSS.escape(key)}"]`);
      if (item) pickListsFor(btn, { ...item, linkId: inFav() ? item.linkId : current.link.id }, () => Boolean(btn()) && lbIndex < 0 && !selecting);
      return;
    }
    const sub = e.target.closest('[data-list-tile]');
    if (sub) { openList(sub.dataset.listTile, true); return; }
    if (e.target.closest('[data-sub-new]')) { newList([], current.link.list).then((l) => { if (l) openList(l.id, true); }); return; }
    const unlock = e.target.closest('[data-unlock-album]');
    if (unlock) { askUnlock(unlock); return; }
    const drop = e.target.closest('[data-drop-album]');
    if (drop) { dropAlbum(drop); return; }
    const goto = e.target.closest('[data-goto-album]');
    if (goto) { const link = links.find((l) => l.id === goto.dataset.gotoAlbum); if (link) openLink(link, '', '', true); return; }
    const folder = e.target.closest('[data-folder]');
    if (folder) { current.path = folder.dataset.folder; setHash(current.link, current.path, '', true); loadFolder(); return; }
    const file = e.target.closest('[data-file]');
    if (!file) return;
    const i = mediaItems.findIndex((m) => m.path === file.dataset.file);
    if (i >= 0) openLightbox(i, true);
    else guardDownload(file.dataset.file).then((ok) => { if (ok) { window.open(apiUrl('file', { path: file.dataset.file }), '_blank', 'noopener'); setTimeout(refreshCredits, 2500); } });
  });

  if (newUi) document.addEventListener('click', (e) => { // the bar at the bottom (new-bar.js); Favorites is a screen of the start page, so its link just opens
    const a = e.target.closest('.new-bar [data-page]');
    if (!a || !PAGES[a.dataset.page] || !links.length || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    if (!aboutOpen || pageKey !== a.dataset.page) openAbout(true, a.dataset.page);
  });
  $('crumbs').addEventListener('click', (e) => {
    if (e.target.closest('[data-page-top]')) { $('viewer').scrollTop = 0; window.scrollTo(0, 0); return; }
    if (e.target.closest('.crumb-back')) { [...$('crumbs').querySelectorAll('.crumb-way > :is(a, button:not([data-page-top]))')].pop()?.click(); return; }
    if (e.target.closest('a')) { try { sessionStorage.setItem('ptp_new_return', '1'); } catch { /* private mode */ } return; } // the list opens where it was
    const up = e.target.closest('button[data-list-up]');
    if (up) { openList(up.dataset.listUp, true); return; }
    const b = e.target.closest('button[data-path]');
    if (!b) return;
    current.path = b.dataset.path; setHash(current.link, current.path, '', true); loadFolder();
  });

  $('lbClose').addEventListener('click', userCloseLightbox);
  $('lbFav').addEventListener('click', () => { const item = mediaItems[lbIndex]; if (item) toggleFav($('lbFav').dataset.fav, item); });
  $('lbPrev').addEventListener('click', () => step(-1));
  $('lbNext').addEventListener('click', () => step(1));
  $('lightbox').addEventListener('click', (e) => { if (e.target.id === 'lbStage') userCloseLightbox(); });
  document.addEventListener('keydown', (e) => {
    if (lbIndex < 0) return;
    if (pickerOpen() && e.key === 'Escape') { closePicker(); return; }
    if (e.key === 'Escape') userCloseLightbox();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
  });

  for (const [key, sel] of Object.entries(selects)) {
    if (!MULTI.has(key)) sel.addEventListener('change', () => { filters[key] = sel.value; refresh(); noteFilters(); });
    else sel.addEventListener('click', () => openMulti({
      anchor: () => sel, title: FILTER_LABELS[key], options: multiOptions[key] || [], values: filters[key],
      onChange: (v) => { filters[key] = v; refresh(); noteFilters(); },
    }));
  }

  // ---- File type: names for extensions come from the admin's list (case-insensitive); anything unlisted is "Other".
  const extOf = (name) => (String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  const typeOf = (f) => (config.fileTypes || {})[extOf(f.name || f.path)] || 'Other';
  const typeFits = (f) => !filters.fileType.length || filters.fileType.includes(typeOf(f));
  const typeNames = () => [...new Set([...Object.values(config.fileTypes || {}).sort((a, b) => a.localeCompare(b)), 'Other'])];
  function renderFileTypes() {
    const names = typeNames();
    filters.fileType = filters.fileType.filter((t) => names.includes(t));
    paintMulti($('fFileType'), 'File type', filters.fileType, 'All file types');
  }
  // The new site has no filter panel beside an album: a button above the files, when there is more than one type of them.
  let typesHere = new Map();
  function paintTypeBtn(files) {
    typesHere = new Map();
    for (const f of files) typesHere.set(typeOf(f), (typesHere.get(typeOf(f)) || 0) + 1);
    const on = filters.fileType, b = $('typeBtn');
    b.hidden = !newUi || (typesHere.size < 2 && !on.length);
    b.classList.toggle('on', on.length > 0);
    b.setAttribute('aria-haspopup', 'dialog');
    b.querySelector('.lbl').textContent = on.length ? `File type: ${on.join(', ')}` : 'File type';
  }
  $('typeBtn').addEventListener('click', () => openMulti({
    anchor: () => $('typeBtn'), title: 'File type', options: typeNames().filter((t) => typesHere.has(t) || filters.fileType.includes(t)).map((value) => ({ value, note: typesHere.get(value) || 0 })), values: filters.fileType,
    onChange: (v) => { filters.fileType = v; renderFileTypes(); redrawView(); noteFilters(); },
  }));
  function redrawView() {
    if (!lastRender) return;
    if (lastRender.fav) renderFavorites(); else renderEntries(lastRender.entries, lastRender.info);
  }
  $('fFileType').addEventListener('click', () => openMulti({
    anchor: () => $('fFileType'), title: 'File type', options: typeNames().map((value) => ({ value })), values: filters.fileType,
    onChange: (v) => { filters.fileType = v; renderFileTypes(); renderList(); redrawView(); noteFilters(); },
  }));
  $('fSearch').addEventListener('input', (e) => { filters.q = e.target.value.trim(); refresh(); noteFilters(); });

  // Activity log: what the visitor filtered by. Sent once the choices settle (so typing a search
  // is one entry, not one per letter), and only when they differ from the last one sent.
  const FILTER_LABELS = { q: 'Search', from: 'From', to: 'To', eventType: 'Event type', eventSubType: 'Event category', league: 'League', team: 'Team', location: 'Location', city: 'City', fileType: 'File type' };
  let filterTimer = null;
  let filterSent = '';
  const filterSummary = () => Object.entries(FILTER_LABELS).filter(([k]) => isSet(filters[k]))
    .map(([k, label]) => `${label}: ${k === 'from' || k === 'to' ? monthLabel(filters[k]) : k === 'q' ? '"' + filters[k] + '"' : [filters[k]].flat().join(', ')}`).join(' · ');
  function sendFilters() {
    clearTimeout(filterTimer); filterTimer = null;
    const s = filterSummary();
    if (s === filterSent) return;
    filterSent = s;
    fetch('/api/visitor/filters', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filters: s }) }).catch(() => {});
  }
  function noteFilters(now = false) {
    clearTimeout(filterTimer);
    if (now) sendFilters(); else filterTimer = setTimeout(sendFilters, 1500);
  }
  addEventListener('pagehide', () => { if (filterTimer) sendFilters(); });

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
  $('fFrom').addEventListener('change', (e) => { filters.from = e.target.value; refresh(); noteFilters(); });
  $('fTo').addEventListener('change', (e) => { filters.to = e.target.value; refresh(); noteFilters(); });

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
  // The rest of the Filters bar toggles too; its own buttons (Clear all, Hide) keep their job.
  document.querySelector('.filters-head').addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setFiltersOpen($('filtersPanel').classList.contains('closed'), true);
  });

  $('clearFilters').addEventListener('click', () => {
    const hadType = filters.fileType.length > 0;
    Object.keys(filters).forEach((k) => { filters[k] = noFilter(k); });
    $('fSearch').value = '';
    $('fFrom').value = ''; $('fTo').value = '';
    refresh();
    if (hadType) redrawView();
    noteFilters(true);
  });

  // ------------------------------------------------------------ About me page
  // Everyone sees the page. The admin also gets a bar with View / Edit; Edit opens the page in the Jodit
  // editor (public/vendor/jodit, loaded only when needed): styles, fonts, colours, lists, tables, links,
  // and pictures that can be resized by dragging their corners. Saved HTML is cleaned before it is shown.
  let about = { html: '', updatedAt: '' };
  let aboutMode = 'view';
  let aboutDirty = false;
  let editor = null; // the Jodit editor while in Edit mode
  const ABOUT_TAGS = new Set(['P', 'H2', 'H3', 'H4', 'H5', 'H6', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'SUB', 'SUP', 'A', 'UL', 'OL', 'LI',
    'BLOCKQUOTE', 'PRE', 'CODE', 'BR', 'HR', 'IMG', 'FIGURE', 'FIGCAPTION', 'DIV', 'SPAN', 'FONT',
    'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION', 'COLGROUP', 'COL']);
  const ABOUT_DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'MATH', 'LINK', 'META', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'VIDEO', 'AUDIO', 'FRAME', 'FRAMESET', 'BASE']);
  // Inline styles the editor writes (sizes, alignment, colours, fonts) are kept; anything else is dropped.
  const ABOUT_CSS = new Set(['text-align', 'width', 'height', 'max-width', 'min-width', 'float', 'margin', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
    'display', 'vertical-align', 'color', 'background-color', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-decoration', 'text-decoration-line',
    'line-height', 'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'border', 'border-width', 'border-style', 'border-color',
    'border-collapse', 'text-indent', 'list-style-type', 'white-space']);
  function cleanAbout(html) {
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    (function walk(node) {
      for (const el of [...node.children]) {
        if (ABOUT_DROP.has(el.tagName)) { el.remove(); continue; }
        if (el.tagName === 'H1') { const h = doc.createElement('h2'); h.append(...el.childNodes); for (const a of el.attributes) h.setAttribute(a.name, a.value); el.replaceWith(h); walk({ children: [h] }); continue; }
        if (!ABOUT_TAGS.has(el.tagName)) { walk(el); el.replaceWith(...el.childNodes); continue; }
        for (const a of [...el.attributes]) {
          const v = a.value.trim();
          if (a.name === 'style') {
            const kept = [];
            // Write "border: 2px dashed …" (and margin/padding) as one line where the browser can, not twelve.
            const covered = new Set();
            for (const [sh, re] of [['border', /^border-(top|right|bottom|left)-(width|style|color)$/], ['border-width', /^border-\w+-width$/],
              ['border-style', /^border-\w+-style$/], ['border-color', /^border-\w+-color$/], ['margin', /^margin-/], ['padding', /^padding-/]]) {
              const val = el.style.getPropertyValue(sh);
              if (!val || /url\(|expression|javascript:/i.test(val)) continue;
              const longs = [...el.style].filter((p) => re.test(p) && !covered.has(p));
              if (!longs.length) continue;
              kept.push(`${sh}: ${val}`);
              longs.forEach((p) => covered.add(p));
            }
            for (let i = 0; i < el.style.length; i++) {
              const p = el.style[i], val = el.style.getPropertyValue(p);
              if (covered.has(p)) continue;
              const allowed = ABOUT_CSS.has(p) || /^border(-(top|right|bottom|left))?(-(width|style|color))?$/.test(p) || /^text-decoration-(style|color|thickness)$/.test(p);
              if (allowed && !/url\(|expression|javascript:/i.test(val)) kept.push(`${p}: ${val}`);
            }
            if (kept.length) el.setAttribute('style', kept.join('; ')); else el.removeAttribute('style');
            continue;
          }
          const keep = (el.tagName === 'A' && a.name === 'href' && /^(https?:|mailto:|tel:|\/|#)/i.test(v))
            || (el.tagName === 'IMG' && a.name === 'src' && /^(https:|\/api\/about\/images\/)/i.test(v))
            || (el.tagName === 'IMG' && ['alt', 'title'].includes(a.name))
            || (['IMG', 'TABLE', 'TD', 'TH', 'COL'].includes(el.tagName) && ['width', 'height'].includes(a.name) && /^\d+(\.\d+)?%?$/.test(v))
            || (['TD', 'TH'].includes(el.tagName) && ['colspan', 'rowspan'].includes(a.name) && /^\d+$/.test(v))
            || (el.tagName === 'FONT' && ['color', 'size', 'face'].includes(a.name) && !/[<>"]/.test(v));
          if (!keep) el.removeAttribute(a.name);
        }
        if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
        walk(el);
      }
    })(doc.body);
    return doc.body.innerHTML;
  }
  const aboutCanLeave = () => !aboutOpen || !aboutDirty || confirm(`You have unsaved changes on the ${PAGES[pageKey].title} page. Leave without saving?`);
  window.addEventListener('beforeunload', (e) => { if (aboutOpen && aboutDirty) { e.preventDefault(); e.returnValue = ''; } });

  function closeEditor() {
    if (editor) { try { editor.destruct(); } catch { /* already gone */ } editor = null; }
  }
  function leaveAbout() {
    if (!aboutOpen) return;
    closeEditor();
    aboutOpen = false; aboutDirty = false; aboutMode = 'view';
    $('viewerBar').classList.remove('about-mode');
    if (newUi) window.PtpBar?.mark('');
  }
  async function openAbout(push = false, key = 'about') {
    if (!aboutCanLeave()) return;
    const tab = Boolean(aboutOpen && HELP_TABS[key] && $('helpPanel')); // only another tab of the same page
    if (lbIndex >= 0) closeLightbox();
    closeEditor();
    loadToken++; // ignore a folder still loading
    current = null; pendingFile = ''; mediaItems = []; lastRender = null;
    if (selecting) setSelecting(false);
    aboutOpen = true; pageKey = key; aboutMode = 'view'; aboutDirty = false;
    updateSelectBtn(); // the album's buttons (Select, Find person, a collection's own) don't belong on a page
    about = { html: '', updatedAt: '' };
    const hash = '#' + key;
    if (location.hash !== hash) { if (push) history.pushState(null, '', hash); else history.replaceState(null, '', hash); }
    renderList();
    $('viewerBar').hidden = false;
    $('viewerBar').classList.add('about-mode');
    $('viewerTitle').textContent = PAGES[key].title;
    if (newUi) { newCrumbs(`<span>${esc(PAGES[key].title)}</span>${HELP_TABS[key] ? `<span class="sep">/</span><button type="button" data-page-top title="Back to the top">${HELP_TABS[key]}</button>` : ''}`); window.PtpBar?.mark(HELP_TABS[key] ? 'faq' : key); } else $('crumbs').hidden = true;
    if (tab) { // what is there stays until the other text has loaded; it can't be edited meanwhile
      markHelpTab();
      $('helpPanel').setAttribute('aria-busy', 'true');
      for (const b of $('viewer').querySelectorAll('.about-admin button')) b.disabled = true;
    } else $('viewer').innerHTML = '<div class="spinner"></div>';
    updatePaneBar();
    setFiltersOpen(false, false);
    if (isPhone.matches && !tab) { setPaneCollapsed(true); scrollToViewer(); }
    if (PAGES[key].paint) return PAGES[key].paint();
    try {
      const res = await fetch('/api/page/' + key);
      if (!res.ok) throw new Error();
      const d = await res.json();
      if (!aboutOpen || pageKey !== key) return; // moved on while it loaded
      about = d;
      if (key === 'howto' && isAdmin) { // the admins' topics come apart from the page, so editing it can't put them in it
        const more = await fetch('/api/admin/howto').then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (!aboutOpen || pageKey !== key) return;
        about.admin = more?.html || '<h2>Running the site (Admin)</h2><p>The admin topics could not load. Reload the page to try again.</p>';
      }
    } catch { if (aboutOpen && pageKey === key) { const sorry = '<div class="notice"><p>Could not load this page.</p></div>'; if (HELP_TABS[key]) paintHelp('', sorry); else $('viewer').innerHTML = sorry; } return; }
    renderAbout();
  }

  // ---- "Borders" in the table cell toolbar: thickness, line style and colour for the selected cells or the whole table.
  const BORDER_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="1"/><path d="M3 12h18M12 3v18" stroke-dasharray="2 2.5"/></svg>';
  const BORDER_WIDTHS = [['0', 'None'], ['1', 'Thin'], ['2', 'Medium'], ['4', 'Thick']];
  const BORDER_STYLES = [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted'], ['double', 'Double']];
  const BORDER_COLOURS = ['#3a3a3f', '#7a7a80', '#ffffff', '#000000', '#d9a55b', '#c0392b', '#2e86de', '#27ae60'];
  const toHex = (c) => { const m = String(c).match(/\d+/g); return m && m.length >= 3 ? '#' + m.slice(0, 3).map((n) => Number(n).toString(16).padStart(2, '0')).join('') : '#7a7a80'; };
  const BORDERS_CONTROL = {
    name: 'tableBorders',
    tooltip: 'Borders',
    popup: (ed, _current, close) => {
      const cells = ed.getInstance('Table', ed.o).getAllSelectedCells();
      if (!cells.length) return false;
      const table = cells[0].closest('table');
      // Start from what the first selected cell has now.
      const own = cells[0].style;
      const w = own.borderTopStyle === 'none' ? 0 : parseInt(own.borderTopWidth, 10);
      const st = {
        scope: cells.length > 1 ? 'cells' : 'table',
        width: own.borderTopStyle === 'none' ? '0' : ['1', '2', '4'].includes(String(w)) ? String(w) : '1',
        style: ['solid', 'dashed', 'dotted', 'double'].includes(own.borderTopStyle) ? own.borderTopStyle : 'solid',
        colour: own.borderTopColor ? toHex(own.borderTopColor) : '#3a3a3f',
      };
      const box = document.createElement('div');
      box.className = 'tb-pop';
      const seg = (key, opts) => `<div class="tb-seg" data-key="${key}">${opts.map(([v, l]) => `<button type="button" data-v="${v}" aria-pressed="${st[key] === v}">${l}</button>`).join('')}</div>`;
      box.innerHTML = `
        <div class="tb-row"><span class="tb-label">Apply to</span>${seg('scope', [['cells', `Selected cell${cells.length === 1 ? '' : 's'}`], ['table', 'Whole table']])}</div>
        <div class="tb-row"><span class="tb-label">Thickness</span>${seg('width', BORDER_WIDTHS)}</div>
        <div class="tb-row"><span class="tb-label">Line</span>${seg('style', BORDER_STYLES)}</div>
        <div class="tb-row"><span class="tb-label">Colour</span><div class="tb-swatches">${BORDER_COLOURS.map((c) => `<button type="button" class="tb-sw" data-c="${c}" style="background:${c}" title="${c}" aria-pressed="${st.colour === c}"></button>`).join('')}<input type="color" class="tb-custom" value="${st.colour}" title="Other colour"></div></div>
        <div class="tb-actions"><button type="button" class="tb-reset">Default borders</button><button type="button" class="tb-apply">Apply</button></div>`;
      const press = () => {
        box.querySelectorAll('.tb-seg').forEach((s) => s.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(st[s.dataset.key] === b.dataset.v))));
        box.querySelectorAll('.tb-sw').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.c === st.colour)));
        box.querySelector('.tb-custom').value = st.colour;
        const none = st.width === '0';
        box.querySelectorAll('[data-key="style"] button, .tb-sw, .tb-custom').forEach((b) => { b.disabled = none; });
      };
      const targets = () => (st.scope === 'table' && table ? [...table.querySelectorAll('td, th')] : cells);
      const done = () => { ed.synchronizeValues(); markAboutDirty(); close(); };
      box.addEventListener('mousedown', (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); }); // keep the cell selection
      box.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.v) { st[b.closest('.tb-seg').dataset.key] = b.dataset.v; press(); }
        else if (b.dataset.c) { st.colour = b.dataset.c; press(); }
        else if (b.classList.contains('tb-apply')) {
          for (const cell of targets()) cell.style.border = st.width === '0' ? 'none' : `${st.width}px ${st.style} ${st.colour}`;
          if (table && st.scope === 'table') table.style.borderCollapse = 'collapse';
          done();
        } else if (b.classList.contains('tb-reset')) {
          for (const cell of targets()) { for (const p of ['border', 'border-color', 'border-width', 'border-style']) cell.style.removeProperty(p); if (!cell.getAttribute('style')) cell.removeAttribute('style'); }
          done();
        }
      });
      box.querySelector('.tb-custom').addEventListener('input', (e) => { st.colour = e.target.value; press(); });
      press();
      return box;
    },
  };

  // The editor's files are loaded the first time Edit is used.
  let joditLoading = null;
  function loadJodit() {
    if (window.Jodit) return Promise.resolve();
    if (!joditLoading) {
      joditLoading = new Promise((resolve, reject) => {
        // A dropped connection (see the fetch note at the top) gets up to 4 more tries.
        const css = document.createElement('link');
        css.rel = 'stylesheet'; css.href = '/vendor/jodit/jodit.min.css';
        css.setAttribute('onerror', 'ptpRetry(this)');
        document.head.append(css);
        const addJs = (n) => {
          const js = document.createElement('script');
          js.src = '/vendor/jodit/jodit.min.js' + (n ? '?try=' + n : '');
          js.onload = () => resolve();
          js.onerror = () => {
            js.remove();
            if (n < 4) setTimeout(() => addJs(n + 1), 300 * (n + 1));
            else { joditLoading = null; reject(new Error('Could not load the editor.')); }
          };
          document.head.append(js);
        };
        addJs(0);
      });
    }
    return joditLoading;
  }

  // Pictures are made no wider than 1600 px in the browser before they're uploaded.
  async function shrinkImage(file) {
    if (file.type === 'image/gif' || !file.type.startsWith('image/')) return file;
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / bmp.width);
      if (scale === 1 && file.size <= 2 * 1024 * 1024) return file;
      const cv = document.createElement('canvas');
      cv.width = Math.round(bmp.width * scale); cv.height = Math.round(bmp.height * scale);
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const blob = await new Promise((r) => cv.toBlob(r, type, 0.88));
      return new File([blob], file.name.replace(/\.\w+$/, '') + (type === 'image/png' ? '.png' : '.jpg'), { type });
    } catch { return file; }
  }

  function renderAbout() {
    closeEditor();
    const v = $('viewer');
    const bar = isAdmin ? `<div class="about-admin" role="toolbar" aria-label="Page mode">
        <span class="about-admin-label">Admin${HELP_TABS[pageKey] ? ` · ${HELP_TABS[pageKey]}` : ''}</span>
        <div class="seg" role="group" aria-label="Mode">
          <button type="button" data-about-mode="view" aria-pressed="${aboutMode === 'view'}">View</button>
          <button type="button" data-about-mode="edit" aria-pressed="${aboutMode === 'edit'}">Edit</button>
        </div>
        <span class="about-status" id="aboutStatus">${about.updatedAt ? 'Last saved ' + esc(new Date(about.updatedAt).toLocaleString()) : 'Not saved yet'}</span>
        ${pageKey === 'terms' && aboutMode === 'view' ? `<label class="check"><input type="checkbox" id="termsOn" ${about.on ? 'checked' : ''}> Visitors must agree before downloading${about.on ? ` (${about.agreed || 0} agreed)` : ''}</label>` : ''}
        ${aboutMode === 'edit' ? '<button type="button" class="btn" id="aboutCancel">Cancel</button><button type="button" class="btn primary" id="aboutSave" disabled>Save</button>' : ''}
      </div>` : '';
    const html = cleanAbout(about.html || '');
    if (aboutMode === 'edit') {
      v.innerHTML = bar + '<div class="about-editor" id="aboutEditor"><div class="spinner"></div></div>';
      startEditor(html);
    } else {
      const more = pageKey === 'howto' && isAdmin && about.admin ? cleanAbout(about.admin) : '';
      const text = (html.trim() || more
        ? `<article class="about-page">${html}${more}</article>`
        : `<div class="notice"><p>${isAdmin ? 'This page is empty. Switch to <b>Edit</b> to write it.' : 'Nothing here yet.'}</p></div>`);
      if (HELP_TABS[pageKey]) paintHelp(bar, text); else v.innerHTML = bar + text;
      if (pageKey === 'howto') dressHowTo(v.querySelector('.about-page'));
    }
  }
  // The Help page: its tabs, and the text or form of the one that is open.
  function paintHelp(bar, text) {
    const v = $('viewer');
    if ($('helpPanel')) {
      v.querySelector('.about-admin')?.remove();
      v.insertAdjacentHTML('afterbegin', bar);
    } else {
      v.innerHTML = bar + `<div class="help-tabs" role="tablist" aria-label="Help topics">${Object.entries(HELP_TABS).map(([k, name]) => `<button type="button" role="tab" id="helpTab-${k}" data-help-tab="${k}" aria-controls="helpPanel">${name}</button>`).join('')}</div>
        <div id="helpPanel" role="tabpanel"></div>`;
    }
    $('helpPanel').innerHTML = text;
    $('helpPanel').removeAttribute('aria-busy');
    markHelpTab();
  }
  function markHelpTab() {
    for (const b of $('viewer').querySelectorAll('[data-help-tab]')) { const on = b.dataset.helpTab === pageKey; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
    $('helpPanel').setAttribute('aria-labelledby', `helpTab-${pageKey}`);
  }
  $('viewer').addEventListener('click', (e) => { const b = e.target.closest('[data-help-tab]'); if (b && b.dataset.helpTab !== pageKey) openAbout(false, b.dataset.helpTab); });
  $('viewer').addEventListener('keydown', (e) => { // arrow keys move between the tabs
    const b = /^Arrow(Left|Right)$/.test(e.key) && e.target.closest?.('[data-help-tab]');
    if (b) { e.preventDefault(); const all = [...b.parentElement.children], other = all[(all.indexOf(b) + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length]; other.focus(); other.click(); }
  });
  // How to: a badge on headings that end in "(Premium)" or "(Admin)", and a list of topics at the top, made from the headings.
  function dressHowTo(page) {
    if (!page) return;
    const toc = document.createElement('nav'), badgeOf = (m) => (m ? ` <span class="prem-badge">${/admin/i.test(m[2]) ? 'Admin' : 'Premium'}</span>` : '');
    toc.className = 'howto-toc'; toc.setAttribute('aria-label', 'Topics');
    let part = null;
    for (const h of page.querySelectorAll('h2, h3')) {
      const m = h.textContent.trim().match(/^(.*?)\s*\((premium|admin)\)$/i), name = m ? m[1] : h.textContent.trim();
      if (!name) continue;
      if (m) h.innerHTML = esc(name) + badgeOf(m);
      h.tabIndex = -1;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'link-btn'; b.innerHTML = esc(name) + badgeOf(m);
      b.addEventListener('click', () => { h.scrollIntoView({ block: 'start' }); h.focus({ preventScroll: true }); });
      if (h.tagName === 'H2' || !part) { part = document.createElement('div'); toc.append(part); }
      if (h.tagName === 'H2') { const top = document.createElement('button'); top.type = 'button'; top.className = 'link-btn howto-top'; top.textContent = 'Back to topics'; top.addEventListener('click', () => { toc.scrollIntoView({ block: 'start' }); toc.querySelector('button').focus({ preventScroll: true }); }); h.after(top); b.classList.add('part'); }
      part.append(b);
    }
    const first = page.querySelector('h2');
    if (first) first.before(toc);
  }
  async function startEditor(html) {
    try { await loadJodit(); } catch (err) { setAboutStatus(err.message, true); return; }
    if (!aboutOpen || aboutMode !== 'edit' || !$('aboutEditor')) return;
    try { window.Jodit.modules.Icon.set('tableBorders', BORDER_ICON); } catch { /* the button shows its name instead */ }
    $('aboutEditor').innerHTML = '<textarea id="aboutDoc"></textarea>';
    editor = window.Jodit.make('#aboutDoc', {
      theme: 'dark',
      height: Math.max(480, Math.round(innerHeight * 0.7)),
      toolbarSticky: true,
      toolbarStickyOffset: 0,
      toolbarAdaptive: false,
      showCharsCounter: false,
      showWordsCounter: false,
      showXPathInStatusbar: false,
      askBeforePasteHTML: false,
      askBeforePasteFromWord: false,
      defaultActionOnPaste: 'insert_clear_html',
      language: 'en',
      placeholder: PAGES[pageKey].placeholder,
      buttons: ['paragraph', 'font', 'fontsize', 'brush', '|', 'bold', 'italic', 'underline', 'strikethrough', 'eraser', '|',
        'ul', 'ol', 'indent', 'outdent', 'align', 'lineHeight', '|', 'image', 'link', 'table', 'hr', 'symbols', '|',
        'undo', 'redo', '|', 'source', 'fullsize', 'preview'],
      controls: { paragraph: { list: { p: 'Normal', h2: 'Heading 1', h3: 'Heading 2', h4: 'Heading 3', blockquote: 'Quote', pre: 'Code' } } },
      // Pictures: drag a corner to resize; double-click one for size, alignment, margins and alt text.
      allowResizeX: false,
      allowResizeY: true,
      image: { editSrc: false, editLink: true, editClass: false, editId: false, editStyle: false, useImageEditor: false },
      uploader: {
        url: '/api/admin/about/images',
        insertImageAsBase64URI: false,
        imagesExtensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'],
        filesVariableName: (i) => `file${i}`,
        withCredentials: true,
        format: 'json',
        beforeUpload: (files) => Promise.all(files.map(shrinkImage)),
        isSuccess: (r) => Boolean(r && r.ok),
        getMessage: (r) => (r && r.error) || '',
        process: (r) => ({ files: (r && r.urls) || [], isImages: ((r && r.urls) || []).map(() => true), baseurl: '', messages: r && r.error ? [r.error] : [] }),
      },
      filebrowser: { ajax: { url: '' } },
      popup: { cells: ['brushCell', BORDERS_CONTROL, ...(window.Jodit.defaultOptions.popup.cells || []).filter((c) => c !== 'brushCell')] },
    });
    editor.value = html;
    editor.events.on('change', () => markAboutDirty());
    aboutDirty = false;
    setTimeout(() => { if (editor) editor.s.focus(); }, 0);
  }
  function setAboutStatus(text, error = false) {
    const s = $('aboutStatus');
    if (s) { s.textContent = text; s.classList.toggle('error', error); }
  }
  function markAboutDirty() {
    if (!editor || aboutDirty) return;
    if (cleanAbout(editor.value) === cleanAbout(about.html || '')) return; // e.g. just placing the cursor
    aboutDirty = true;
    setAboutStatus('Unsaved changes');
    if ($('aboutSave')) $('aboutSave').disabled = false;
  }
  async function saveAbout() {
    const btn = $('aboutSave');
    if (!editor || !btn) return;
    const html = cleanAbout(editor.value);
    const again = pageKey === 'terms' && about.on && confirm('Ask everyone to agree again before their next download?\n\nOK: ask everyone again (for a real change).\nCancel: save without asking again (for a small correction).');
    btn.disabled = true; setAboutStatus('Saving…');
    try {
      const res = await fetch('/api/admin/page/' + pageKey, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ html, again }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not save.');
      about = { ...about, html, updatedAt: d.updatedAt, ...(again ? { agreed: 0 } : {}) };
      aboutDirty = false;
      setAboutStatus('Saved ' + new Date(d.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    } catch (err) { setAboutStatus(err.message, true); btn.disabled = false; }
  }

  $('viewer').addEventListener('click', (e) => {
    if (!aboutOpen) return;
    const m = e.target.closest('[data-about-mode]');
    if (m) {
      const want = m.dataset.aboutMode;
      if (want === aboutMode) return;
      if (want === 'view' && aboutDirty && !confirm('Discard your unsaved changes?')) return;
      aboutMode = want; aboutDirty = false; renderAbout(); return;
    }
    if (e.target.closest('#aboutSave')) { saveAbout(); return; }
    if (e.target.closest('#aboutCancel')) {
      if (aboutDirty && !confirm('Discard your unsaved changes?')) return;
      aboutMode = 'view'; aboutDirty = false; renderAbout();
    }
  });
  // Admin: switch the terms of use on or off.
  $('viewer').addEventListener('change', async (e) => {
    if (e.target.id !== 'termsOn') return;
    const box = e.target, on = box.checked;
    if (on && !confirm('Show the terms to visitors, and ask each one to agree before their next download?')) { box.checked = false; return; }
    box.disabled = true;
    try {
      const r = await fetch('/api/admin/terms', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Could not change this.');
      if (aboutOpen && pageKey === 'terms') openAbout(false, 'terms');
    } catch (err) { box.checked = !on; box.disabled = false; setAboutStatus(err.message, true); }
  });
  // Ctrl+S (Cmd+S) saves while editing.
  document.addEventListener('keydown', (e) => {
    if (aboutOpen && aboutMode === 'edit' && editor && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); if (aboutDirty) saveAbout(); }
  });

  // ------------------------------------------------------------ boot
  async function loadSite() {
    if (new URLSearchParams(location.search).get('next') === 'home') return location.replace('/'); // came from the start page to sign in
    if (HOME) { // signed in: the server now has the start page at this address (it passes on what the rest of the address asks for)
      // Not a reload: after a link in an email or on another site, browsers leave the sign-in cookie out of that too.
      const u = new URL(location.href);
      if (u.searchParams.has('in')) u.pathname = '/classic'; // it had this page again
      u.searchParams.set('in', '1');
      return location.replace(u);
    }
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
    if (newUi) window.PtpBar?.paint(config);
    await Promise.all([loadFavorites(), loadTeams(), refreshCredits(), listsReady = loadLists()]);
    fillMonths();
    refresh();
    const settings = alertsFromHash();
    const opening = settings ? null : openFromHash();
    if (newUi && location.hash.startsWith('#list=')) await opening; // a collection opens once the list of them is there
    if (!current && !aboutOpen) { if (newUi && settings) $('viewer').innerHTML = ''; else if (newUi) return location.replace('/'); paintLatest(); updatePaneBar(); }
    checkShares();
    finishPayReturn();
  }

  // Show whatever the address describes (page load, Back/Forward, or a link pasted into the tab).
  function openFromHash() {
    if (/^#team=/.test(location.hash)) {
      const h = new URLSearchParams(location.hash.slice(1));
      const team = h.get('team') || '', file = h.get('f') || '';
      if (!inTeamView() || current.link.team !== team || aboutOpen) return openTeam(team, false, file);
      if (file) { const i = mediaItems.findIndex((m) => m.path === file); if (i >= 0) return openLightbox(i); }
      if (lbIndex >= 0) closeLightbox();
      return;
    }
    if (/^#list=/.test(location.hash)) {
      const h = new URLSearchParams(location.hash.slice(1)), id = h.get('list') || '', file = h.get('f') || '';
      if (!inList() || current.link.list !== id || aboutOpen) return openList(id, false, file);
      if (file) { const i = mediaItems.findIndex((m) => m.path === file); if (i >= 0) return openLightbox(i); }
      if (lbIndex >= 0) closeLightbox();
      return;
    }
    if (/^#favorites(&|$)/.test(location.hash)) {
      const file = new URLSearchParams(location.hash.slice(1)).get('f') || '';
      if (!plainFav() || aboutOpen) return openFavorites(false, file);
      if (file) { const i = mediaItems.findIndex((m) => m.path === file); if (i >= 0) return openLightbox(i); }
      if (lbIndex >= 0) closeLightbox();
      return;
    }
    const pk = pageFromHash();
    if (pk) {
      const tool = /^#(slideshow|recap|eventshow|eventfind)$/.exec(location.hash)?.[1]; // the Premium page, with one of its windows open
      if (!aboutOpen || pageKey !== pk) openAbout(false, pk);
      if (tool && pageKey === pk) { history.replaceState(null, '', '#' + pk); if (/^event/.test(tool)) eventTool(tool); else premiumTool(tool); }
      return;
    }
    const h = new URLSearchParams(location.hash.slice(1));
    const link = links.find((l) => l.id === h.get('a'));
    if (!link) return showHome();
    const path = h.get('p') || '', file = h.get('f') || '';
    pendingDare = file && h.has('pz') ? { file: file.toLowerCase(), n: Number(h.get('pz')), t: Number(h.get('t')) } : null;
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
  // Welcome screen, below the introduction: the newest albums by event date, with a photo from each (not for locked ones).
  const LATEST = 3, covers = new Map(); // album id -> promise of { path, rev }
  function paintLatest() {
    const intro = $('viewer').querySelector('.site-intro');
    $('viewer').querySelector('.latest')?.remove();
    const newest = links.filter((l) => l.date).sort((a, b) => b.date.localeCompare(a.date) || a.alias.localeCompare(b.alias)).slice(0, LATEST);
    if (!intro || !newest.length) return;
    intro.insertAdjacentHTML('afterend', `<section class="latest" aria-labelledby="latestTitle"><h2 id="latestTitle">Latest albums</h2><div class="latest-row">${newest.map((l) => `
      <button type="button" class="latest-card" data-latest="${esc(l.id)}"><span class="latest-pic" aria-hidden="true">${l.locked && !l.unlocked ? '🔒' : '🖼'}</span>
        <span class="latest-text"><span class="latest-name">${lockIcon(l)}${esc(l.alias)}</span><span class="latest-meta">${esc([fmtDate(l.date), l.location].filter(Boolean).join(' · '))}</span></span></button>`).join('')}</div><button type="button" class="btn latest-all" data-browse>Browse all albums</button></section>`);
    if (!config.dropboxApi) return;
    for (const l of newest) if (!l.locked || l.unlocked) paintCover(l.id, $('viewer').querySelector(`[data-latest="${CSS.escape(l.id)}"] .latest-pic`));
  }
  async function paintCover(id, box) {
    if (!covers.has(id)) covers.set(id, fetch('/api/dropbox/cover?' + new URLSearchParams({ id })).then((r) => (r.ok ? r.json() : Promise.reject(new Error()))));
    let cover;
    try { cover = await covers.get(id); } catch { covers.delete(id); return; } // the picture symbol stays
    if (!cover.path || !box.isConnected) return;
    const img = new Image();
    img.alt = ''; img.draggable = false;
    img.onload = () => { box.textContent = ''; box.append(img); box.classList.toggle('wm', !clean); };
    img.src = '/api/dropbox/thumb?' + new URLSearchParams({ id, path: cover.path, size: 'w256h256', v: cover.rev, p: '1' }); // the grid's smallest size, so no image transformation
  }
  function showHome() {
    if (newUi && (current || aboutOpen)) return location.replace('/');
    if (lbIndex >= 0) closeLightbox();
    if (aboutOpen) { leaveAbout(); $('viewerBar').hidden = true; $('viewer').innerHTML = homeHtml; paintLatest(); renderList(); updatePaneBar(); return; }
    if (!current) return;
    current = null;
    loadToken++; // ignore a folder still loading
    pendingFile = '';
    mediaItems = [];
    renderList();
    $('viewerBar').hidden = true;
    $('viewer').innerHTML = homeHtml;
    paintLatest();
    updatePaneBar();
  }
  window.addEventListener('popstate', () => { if (puzzle?.onPop() || card?.onPop()) return; if (premiumUi?.onPop()) return; if (links.length && alertsFromHash()) return; if (links.length) openFromHash(); });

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
    $('gatePwStep').hidden = step !== 'password';
    $('gateError').textContent = '';
    const focus = { email: 'gateEmail', code: 'gateCode', password: 'gatePw' }[step];
    setTimeout(() => $(focus).focus(), 0);
  }

  // ---- Power users and listed admins.
  // Added to the Users list by the admin: on their next visit they confirm their email again, then choose a password
  // (roleSetup), which can be put off with "Not now" for this browser session. Once it's set, they browse as a visitor
  // and sign in with it from the settings button (the admin page), like the site owner.
  const ROLE_WORDS = { power: ['a power user', 'power user'], admin: ['an admin', 'admin'] };
  let setupPass = '', setupRole = '';
  const skippedRole = () => { try { return sessionStorage.getItem('ptp_role_skip') === '1'; } catch { return false; } };
  function openGate() { gate.hidden = false; document.body.classList.add('gated'); }
  function showRoleSetup(email, role) {
    openGate();
    gateEmail = email;
    $('gateEmail').value = email;
    $('gateTitle').textContent = `You've been made ${ROLE_WORDS[role][0]}`;
    $('gateIntro').textContent = "First confirm your email: we'll send you a 6-digit code. Then you'll choose a password.";
    $('gateSkipRow').hidden = false;
    gateStep('email');
  }
  function showPasswordStep(token, role, email) {
    openGate();
    setupPass = token; setupRole = role;
    $('gatePwEmail').textContent = email; $('gatePwUser').value = email;
    $('gatePwRole').textContent = ROLE_WORDS[role][1];
    $('gatePw').value = ''; $('gatePw2').value = '';
    checkPw();
    $('gateSkipRow').hidden = true;
    gateStep('password');
  }
  // The same rules as the server: 12+ characters, three kinds, not the email name, nothing common.
  function pwRules(pw, email) {
    const name = String(email || '').split('@')[0].toLowerCase();
    return {
      len: pw.length >= 12,
      mix: [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length >= 3,
      name: !(name.length >= 4 && pw.toLowerCase().includes(name)),
      common: Boolean(pw) && !/(.)\1{3,}/.test(pw) && !/password|qwerty|123456|abcdef|letmein|welcome|philtang/i.test(pw.replace(/[^a-z0-9]/gi, '')),
    };
  }
  function checkPw() {
    const pw = $('gatePw').value, pw2 = $('gatePw2').value;
    const r = pwRules(pw, $('gatePwEmail').textContent);
    for (const li of $('gatePwRules').children) li.classList.toggle('ok', Boolean(pw) && r[li.dataset.rule]);
    const strong = Object.values(r).every(Boolean);
    const m = $('gatePwMatch');
    m.textContent = !pw2 ? '' : pw2 === pw ? '✓ The passwords match' : "The passwords don't match yet";
    m.classList.toggle('ok', Boolean(pw2) && pw2 === pw);
    $('gatePwSave').disabled = !(strong && pw && pw === pw2);
  }
  $('gatePw').addEventListener('input', checkPw);
  $('gatePw2').addEventListener('input', checkPw);
  $('gatePwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('gatePwSave');
    gateBusy(btn, true, 'Saving…');
    $('gateError').textContent = '';
    try {
      const res = await fetch('/api/user/set-password', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: setupPass, password: $('gatePw').value, confirm: $('gatePw2').value }) });
      const d = await res.json().catch(() => ({}));
      if (d.expired) { showRoleSetup($('gatePwEmail').textContent, setupRole); throw new Error(d.error); }
      if (!res.ok) throw new Error(d.error || 'The password could not be saved.');
      location.reload();
    } catch (err) {
      $('gateError').textContent = err.message;
      gateBusy(btn, false, 'Save password');
      checkPw();
    }
  });
  $('gateSkip').addEventListener('click', () => {
    try { sessionStorage.setItem('ptp_role_skip', '1'); } catch { /* private mode */ }
    gate.hidden = true;
    document.body.classList.remove('gated');
    $('gateSkipRow').hidden = true;
    loadSite();
  });
  // Show / hide a password while typing.
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-eye]');
    if (!b) return;
    const input = $(b.dataset.eye), show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    b.setAttribute('aria-pressed', String(show));
    b.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
    b.title = show ? 'Hide password' : 'Show password';
    input.focus();
  });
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
      if (data.setupToken) return showPasswordStep(data.setupToken, data.roleSetup, data.email);
      gate.hidden = true;
      document.body.classList.remove('gated');
      setVisitor(data.email); setupSettings({ verified: true, ...data });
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
  // ---- premium visitors: slide shows and the photo editor (public/premium.js)
  let premiumUi = null;
  function setPremium(on, noMarks) {
    if (on === premium && noMarks === clean) return;
    premium = on; clean = noMarks;
    premiumUi ||= on && window.PtpPremium ? window.PtpPremium.create({
      esc, notice, typeOf, matches, valuesOf, monthLabel, FACETS, lockIcon, fmtDate, collator,
      config: () => config, links: () => links, favorites: () => favList, teams: () => teamsInfo.counts, pageFilters: () => structuredClone(filters), MULTI, noFilter, isSet, typeNames, paintMulti, openMulti,
      teamFiles: async (team) => { const r = await fetch('/api/tags/team?' + new URLSearchParams({ team })); if (!r.ok) throw new Error('Could not load the tagged photos.'); return r.json(); },
      downloaded: () => refreshCredits(), mayDownload, unmarked, paysPerDownload: () => credits.mode === 'credits',
      askName, lists: () => lists, listFiles, albumRealTeams, teamNames: () => teamsInfo.teams,
    }) : null;
    if (!on) premiumUi = null;
    document.body.classList.toggle('premium', Boolean(premiumUi));
    if (!links.length) return; // still loading: the page is drawn after this
    renderList();
    redrawView();
  }
  // What's on screen, as slides: Favorites, a team's photos, or the open folder with everything under it.
  async function slidesOnScreen() {
    if (inFav()) return mediaItems.map((m) => { const f = favRef.get(m.path); return { ...f, linkId: f.linkId, path: f.path }; });
    const { link, path } = current, has = lastRender.entries.some((e) => e.type === 'folder');
    const own = (f) => ({ ...f, linkId: link.id, album: link.alias, albumDate: link.date || '' });
    if (!has) return mediaItems.filter((m) => !m.hidden).map(own);
    return (await premiumUi.media(link.id, path)).filter(typeFits).map(own);
  }
  $('slideBtn').addEventListener('click', () => {
    if (!premiumUi || !current) return;
    if (!lastRender) return notice('Open the album first, then start the slide show.');
    const link = current.link, path = current.path || '';
    premiumUi.openShow({ title: link.alias, log: link.fav ? {} : { id: link.id, path }, load: slidesOnScreen });
  });
  $('lbEdit').addEventListener('click', () => {
    const item = mediaItems[lbIndex];
    if (!premiumUi || !item) return;
    const t = target(item.path);
    if (item.kind === 'video') return premiumUi.openVideo({ ...item, linkId: t.id, path: t.path });
    premiumUi.openEditor({ linkId: t.id, path: t.path, name: item.name, rev: item.rev || '' });
  });
  async function refreshCredits() {
    try { const r = await fetch('/api/credits/me'); if (r.ok) credits = await r.json(); } catch { /* keep the last known */ }
    if (credits.terms) {
      const shown = termsState.on;
      termsState = credits.terms;
      if (shown !== termsState.on && links.length) renderList(); // its page appears in, or leaves, the list
    }
    setPremium(Boolean(credits.premium), Boolean(credits.unmarked));
    const chip = $('creditsChip');
    const m = credits.mode;
    chip.hidden = !['credits', 'unlimited', 'domain'].includes(m);
    chip.classList.toggle('free', m !== 'credits');
    chip.classList.toggle('empty', m === 'credits' && !credits.balance);
    chip.textContent = m === 'unlimited' || m === 'domain' ? 'Unlimited downloads'
      : `${credits.balance} download${credits.balance === 1 ? '' : 's'} left`;
    const sub = credits.subscription;
    chip.title = m === 'credits' ? 'Buy more downloads' : sub ? subText(sub) : m === 'domain' ? `Unlimited for @${credits.domain} emails` : '';
    if (lbIndex >= 0) updateDownloadHint(mediaItems[lbIndex].path);
    if (aboutOpen && pageKey === 'market') paintMarket();
    if (aboutOpen && pageKey === 'premium') paintPremium();
  }
  // Ask the server whether this file would use a credit; if none left, offer to buy.
  // Always asked (not only when the page thinks downloads cost something): charging may have been
  // switched on, or downloads added, since this page loaded.
  async function guardDownload(p) {
    let c;
    try {
      c = await (await fetch(checkUrl(p))).json();
    } catch { return true; } // let the server decide
    if (c.needsTerms && !(await agreeTerms())) return false;
    if (c.mode && c.mode !== credits.mode) await refreshCredits();
    if (c.allowed !== false) return true;
    openBuy('You have no downloads left. Buy a pack to download this file.');
    return false;
  }
  // ---- terms of use: agreed to once, before the first download (kept on the server by email, so it counts on every device)
  let termsAsk = null; // { version, done, promise } while the question is on screen
  const closeTerms = (ok) => { if (!termsAsk) return; const { done, from } = termsAsk; termsAsk = null; $('termsModal').hidden = true; $('termsText').innerHTML = ''; from?.focus?.(); done(ok); };
  async function loadTerms() {
    const r = await fetch('/api/terms'), d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'The terms of use could not be loaded. Please try again.');
    if (!d.needed) return false; // agreed on another device meanwhile
    termsAsk.version = d.version;
    $('termsText').innerHTML = cleanAbout(d.html); $('termsText').scrollTop = 0;
    $('termsBox').checked = false; $('termsBox').disabled = false; $('termsYes').disabled = true;
    return true;
  }
  /** Ask for agreement; true once they have agreed. */
  function agreeTerms() {
    if (termsAsk) return termsAsk.promise;
    const ask = termsAsk = { from: document.activeElement };
    ask.promise = new Promise((done) => { ask.done = done; });
    $('termsError').textContent = ''; $('termsText').innerHTML = '<div class="spinner"></div>';
    $('termsBox').checked = false; $('termsBox').disabled = true; $('termsYes').disabled = true;
    $('termsModal').hidden = false; $('termsText').focus();
    loadTerms().then((asked) => { if (!asked && termsAsk === ask) { termsState.needed = false; closeTerms(true); } })
      .catch((e) => { if (termsAsk === ask) { $('termsText').innerHTML = ''; $('termsError').textContent = e.message; } });
    return ask.promise;
  }
  /** Before anything is saved from a photo: true if they have agreed, or needn't. */
  const mayDownload = async () => !termsState.needed || agreeTerms();
  $('termsBox').addEventListener('change', () => { $('termsYes').disabled = !$('termsBox').checked; });
  $('termsNo').addEventListener('click', () => closeTerms(false));
  $('termsClose').addEventListener('click', () => closeTerms(false));
  // Escape closes only this, not the photo or the tool behind it; other keys don't reach them either.
  window.addEventListener('keydown', (e) => { if (!termsAsk) return; e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); closeTerms(false); } }, true);
  $('termsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ask = termsAsk;
    if (!ask || !$('termsBox').checked) return;
    $('termsYes').disabled = true; $('termsError').textContent = '';
    try {
      const r = await fetch('/api/terms/agree', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agree: true, version: ask.version }) });
      const d = await r.json().catch(() => ({}));
      if (termsAsk !== ask) return;
      if (d.changed) await loadTerms();
      if (!r.ok) throw new Error(d.error || 'Your answer could not be saved. Please try again.');
      termsState.needed = false;
      closeTerms(true);
    } catch (err) { if (termsAsk === ask) { $('termsError').textContent = err.message; $('termsYes').disabled = !$('termsBox').checked; } }
  });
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
    e.preventDefault();
    const href = $('lbDownload').href;
    if (await guardDownload(mediaItems[lbIndex].path)) {
      location.href = href;
      setTimeout(refreshCredits, 2500);
    }
  });

  // ---- Subscription Unlimited: until when, and Stripe's page to cancel or change the card
  const subDate = (s) => new Date(s.length === 10 ? s + 'T12:00' : s).toLocaleDateString(undefined, { dateStyle: 'long' });
  const subText = (s) => (s.status === 'past_due' ? "Your renewal payment didn't go through. Update your card to keep Unlimited."
    : s.renews ? `Unlimited, renews ${subDate(s.ends)}` : `Unlimited until ${subDate(s.ends)}`);
  function openSub() {
    const s = credits.subscription, paid = s.source === 'stripe';
    $('buyPrem').hidden = true; $('buyError').textContent = ''; $('buyTitle').textContent = 'Your subscription'; $('buyIntro').textContent = subText(s) + (s.status === 'past_due' ? '' : '.');
    $('buyPlan').hidden = !paid; $('buyPacks').innerHTML = '';
    $('buyPlan').innerHTML = paid ? '<button class="btn primary" type="button" data-manage>Manage subscription</button>' : '';
    $('buyNote').textContent = 'Includes unlimited downloads, premium features and photos without the watermark.' + (paid ? ' Cancel, change your card or see receipts on Stripe\'s secure page. If you cancel, you keep everything until the end date.' : '');
    $('buyModal').hidden = false;
  }
  // Pressing a subscription (or Manage) or a pack, in the window or on the Marketplace page; say shows what went wrong.
  async function planClick(e, say) {
    const b = e.target.closest('[data-manage], [data-subscribe]');
    if (!b) return;
    if (b.matches('[data-subscribe]') && !(await mayDownload())) return;
    b.disabled = true; say('');
    try { location.href = (await sendJson(b.matches('[data-manage]') ? '/api/subscription/manage' : '/api/subscription/checkout', 'POST', { returnTo: location.hash, ...(b.dataset.subscribe ? { plan: b.dataset.subscribe } : {}) })).url; }
    catch (err) { say(err.message); b.disabled = false; }
  }
  async function packClick(e, say) {
    const b = e.target.closest('[data-pack]');
    if (!b || !(await mayDownload())) return;
    const all = b.parentElement.querySelectorAll('button');
    all.forEach((x) => { x.disabled = true; });
    b.classList.add('busy'); say('');
    try { location.href = (await sendJson('/api/credits/checkout', 'POST', { packId: b.dataset.pack, returnTo: location.hash })).url; } // Stripe's payment page
    catch (err) {
      say(err.message);
      all.forEach((x) => { x.disabled = false; });
      b.classList.remove('busy');
    }
  }
  const buyError = (m) => { $('buyError').textContent = m; };
  $('buyPlan').addEventListener('click', (e) => planClick(e, buyError));
  $('buyPacks').addEventListener('click', (e) => packClick(e, buyError));
  const planCards = (plans) => plans.map((p) => `<button class="buy-pack buy-plan" type="button" data-subscribe="${esc(p.id)}"><span><b>Unlimited</b> ${p.id === 'month' ? 'monthly' : 'yearly'}<small>Renews every ${esc(p.id)} at ${esc(p.price)} ${esc(p.currency)} until you cancel.</small></span><span>${esc(p.price)}</span></button>`).join('');
  const packCards = (packs) => packs.map((p) => `<button class="buy-pack" type="button" data-pack="${esc(p.id)}"><b>${p.credits}</b> downloads<span>${esc(p.price)}</span></button>`).join('');
  const untilEnd = (plans) => `Cancel any time and keep it until the end of the ${plans.length > 1 ? 'month or year' : esc(plans[0].id)} you paid for.`;
  const byEmail = () => `Buying downloads online isn't available yet.${credits.contact ? ` Email <a href="mailto:${esc(credits.contact)}?subject=${encodeURIComponent('Downloads – Phil Tang Photos')}">${esc(credits.contact)}</a> to arrange some.` : ''}`;
  // ---- Organizations to support: a section of the Marketplace, and the window to pick an amount
  const dollars = (cents) => new Intl.NumberFormat('en-CA', { style: 'currency', currency: (credits.currency || 'cad').toUpperCase(), minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
  const siteName = (url) => url.replace(/^https?:\/\/(www\.)?|\/$/g, '');
  function supportHtml() {
    const list = credits.support?.orgs || [];
    if (!list.length) return '';
    return `<h2>Help me support these organizations</h2><div class="orgs">${list.map((o) => `<section class="org">
      ${o.logo ? `<span class="org-logo"><img src="${esc(o.logo)}" alt="${esc(o.name)} logo" loading="lazy"></span>` : ''}
      <div class="org-text"><h3>${esc(o.name)}</h3>${o.url ? `<a href="${esc(o.url)}" target="_blank" rel="noopener noreferrer">${esc(siteName(o.url))}</a>` : ''}
        ${o.description ? `<p>${esc(o.description)}</p>` : ''}${credits.canBuy ? `<button class="btn primary" type="button" data-support="${esc(o.id)}">Support ${esc(o.name)}</button>` : ''}</div></section>`).join('')}</div>`;
  }
  let supporting = null, supportCents = 0; // the organization in the window, and the amount picked
  function paintSupport() {
    $('supportAmounts').querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(!$('supportOwn').value.trim() && Number(b.dataset.cents) === supportCents)));
    $('supportGo').disabled = !supportCents;
    $('supportGo').textContent = supportCents ? `Give ${dollars(supportCents)}` : 'Continue to payment';
  }
  function openSupport(id) {
    supporting = credits.support.orgs.find((o) => o.id === id);
    if (!supporting) return;
    supportCents = 0;
    $('supportTitle').textContent = `Support ${supporting.name}`;
    $('supportCur').textContent = `(${(credits.currency || 'cad').toUpperCase()})`;
    $('supportOwn').value = ''; $('supportError').textContent = '';
    $('supportAmounts').innerHTML = credits.support.amounts.map((a) => `<button type="button" data-cents="${a}" aria-pressed="false">${dollars(a)}</button>`).join('');
    $('supportNote').textContent = `One payment by card, Apple Pay or Google Pay through Stripe. It goes to Phil Tang Photos, which passes it on to ${supporting.name}. Phil Tang Photos can't give a tax receipt.`;
    $('supportModal').hidden = false; paintSupport();
    $('supportClose').focus();
  }
  const closeSupport = () => { $('supportModal').hidden = true; };
  $('supportClose').addEventListener('click', closeSupport);
  $('supportModal').addEventListener('mousedown', (e) => { if (e.target === $('supportModal')) closeSupport(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('supportModal').hidden) closeSupport(); });
  $('supportAmounts').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cents]');
    if (!b) return;
    supportCents = Number(b.dataset.cents); $('supportOwn').value = ''; $('supportError').textContent = ''; paintSupport();
  });
  $('supportOwn').addEventListener('input', () => {
    const v = $('supportOwn').value.trim().replace(/^\$\s*/, '').replace(',', '.'), { min, max } = credits.support;
    const cents = /^\d+(\.\d{0,2})?$/.test(v) ? Math.round(Number(v) * 100) : 0;
    supportCents = cents >= min && cents <= max ? cents : 0;
    $('supportError').textContent = v && !supportCents && (cents > max || !cents) ? `Enter an amount from ${dollars(min)} to ${dollars(max)}.` : '';
    paintSupport();
  });
  // Too small is only mentioned once they are done typing: a 1 may become a 10.
  $('supportOwn').addEventListener('change', () => { if ($('supportOwn').value.trim() && !supportCents) $('supportError').textContent = `Enter an amount from ${dollars(credits.support.min)} to ${dollars(credits.support.max)}.`; });
  $('supportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!supportCents) { $('supportError').textContent = `Enter an amount from ${dollars(credits.support.min)} to ${dollars(credits.support.max)}.`; return; }
    $('supportGo').disabled = true; $('supportError').textContent = '';
    try { location.href = (await sendJson('/api/support/checkout', 'POST', { org: supporting.id, amount: (supportCents / 100).toFixed(2), returnTo: location.hash })).url; }
    catch (err) { $('supportError').textContent = err.message; $('supportGo').disabled = false; }
  });
  addEventListener('pageshow', (e) => { if (e.persisted) paintSupport(); }); // back from Stripe with the browser's Back button
  // ---- The Partners page (called sponsors in the code and the database): the organizations an admin listed; the whole card opens their website
  function paintSponsors() {
    const list = config.sponsors || [];
    $('viewer').innerHTML = `<div class="about-page">${list.length ? `<p>Thank you to the organizations that support Phil Tang Photos.</p><div class="sponsors">${list.map((o) => `<a class="sponsor" href="${esc(o.url)}" target="_blank" rel="noopener">
      ${o.logo ? `<span class="org-logo"><img src="${esc(o.logo)}" alt="" loading="lazy"></span>` : ''}<b>${esc(o.name)}</b><span class="sponsor-url">${esc(siteName(o.url))}</span></a>`).join('')}</div>` : '<p>There are no partners yet.</p>'}</div>`;
  }
  // ---- The Marketplace page: everything for sale now, and what this visitor already has
  function paintMarket() {
    const m = credits.mode, plans = credits.plans || [], packs = credits.packs || [], sub = credits.subscription, n = credits.balance || 0;
    if (!credits.packs) { $('viewer').innerHTML = '<div class="notice"><p>Could not load the prices. Please reload the page.</p></div>'; return; }
    const have = m === 'admin' ? 'This is what visitors see. Admins have everything already, so the buy buttons are off.'
      : sub ? `${esc(subText(sub))}${sub.status === 'past_due' ? '' : '.'}`
      : m === 'unlimited' || m === 'domain' ? 'You have unlimited downloads, so you don\'t need to buy any.'
      : m === 'credits' ? `You have <b>${n}</b> download${n === 1 ? '' : 's'} left.` : 'Downloads are free right now.';
    const features = document.querySelector('#premModal .prem-list').outerHTML;
    const sections = [];
    if (['credits', 'admin'].includes(m)) sections.push(`<h2>Download packs</h2><p>Each download is one full-resolution original, without the watermark. Downloading a file you already have again is free.</p>`
      + (credits.canBuy && packs.length ? `<div class="buy-packs" data-packs>${packCards(packs)}</div>` : `<p>${byEmail()}</p>`));
    if (plans.length) sections.push(`<h2>Unlimited subscription</h2><p>Everything in Premium, and no watermark on the photos you view on the site:</p>${features}<div class="market-plans">${planCards(plans)}</div><p class="hint">${untilEnd(plans)}</p>`);
    else if (!premium || m === 'admin') sections.push(`<h2>Premium</h2>${features}<p>Premium isn't sold on the site yet. Send a message to ask about it.</p><p><button class="btn primary" type="button" data-ask-premium>Ask about Premium</button></p>`);
    const online = credits.canBuy && (plans.length || (packs.length && ['credits', 'admin'].includes(m)));
    $('viewer').innerHTML = `<div class="about-page market"><p class="market-have"><span>${have}</span>${sub?.source === 'stripe' ? ' <button class="btn" type="button" data-manage>Manage subscription</button>' : ''}</p>
      <div class="error" data-market-error role="alert"></div>${sections.join('')}
      <p class="hint">${online ? 'Secure payment by card, Apple Pay or Google Pay through Stripe. ' : ''}You pay for the download, not for the photo or video itself.${termsState.on ? ' <button class="link-btn" type="button" data-go-terms>Read the terms of use</button>' : ''}</p>${supportHtml()}</div>`;
    if (m === 'admin') $('viewer').querySelectorAll('[data-pack], [data-subscribe], [data-support]').forEach((b) => { b.disabled = true; });
  }
  $('viewer').addEventListener('click', (e) => {
    if (!aboutOpen || pageKey !== 'market') return;
    const say = (msg) => { const x = $('viewer').querySelector('[data-market-error]'); if (x) { x.textContent = msg; if (msg) x.scrollIntoView({ block: 'nearest' }); } };
    const org = e.target.closest('[data-support]')?.dataset.support;
    if (org) return openSupport(org);
    if (e.target.closest('[data-ask-premium]')) askPremium();
    else if (e.target.closest('[data-go-terms]')) openAbout(true, 'terms');
    else { planClick(e, say); packClick(e, say); }
  });
  function openBuy(reason) {
    $('buyError').textContent = ''; $('buyTitle').textContent = 'Buy downloads'; $('buyPrem').hidden = premium;
    const plans = credits.plans || []; // the subscriptions for sale: monthly, yearly, both or none
    $('buyPlan').hidden = !plans.length;
    $('buyPlan').innerHTML = planCards(plans) + (plans.length ? `<p class="hint">Unlimited downloads, premium features and no watermarks. ${untilEnd(plans)}</p>` : '');
    $('buyIntro').textContent = (reason ? reason + ' ' : '') + 'Each download is the full-resolution original. Downloading a file you already have again is free.';
    const packs = credits.packs || [];
    $('buyPacks').innerHTML = credits.canBuy && packs.length
      ? packCards(packs) : '';
    $('buyNote').innerHTML = credits.canBuy && packs.length
      ? 'Secure payment by card, Apple Pay or Google Pay through Stripe.'
      : byEmail();
    $('buyModal').hidden = false;
  }
  const closeBuy = () => { $('buyModal').hidden = true; };
  // ---- What Premium includes, for visitors without it: from the list, an open photo and the window to buy downloads
  // The Premium page of the new site: the slide shows made from many albums, or what Premium is.
  const premiumTool = (which) => { if (which === 'recap') premiumUi?.openRecap?.(); else premiumUi?.openCustom(); };
  // Slide show and Find person for the albums of one event, from its screen (new.js), which comes back once they are closed.
  function eventTool(which) {
    let set = null;
    try { set = JSON.parse(sessionStorage.getItem('ptp_new_set')); } catch { /* private mode */ }
    const open = (ids) => (ids || []).filter((id) => links.some((l) => l.id === id && (!l.locked || l.unlocked)));
    const ids = open(set?.ids), mine = open(set?.mine), every = open(set?.every);
    if (!premiumUi || !(which === 'eventshow' ? ids : every).length) return;
    if (which === 'eventshow') premiumUi.openCustom({ title: set.event, ids });
    else if (window.PtpFaces) findUi().open({ linkId: '', path: '', name: '', folder: '', title: set.event, sets: [['My picks', mine, set.teams], [`All ${set.event}`, every]].filter(([, of]) => of.length), at: mine.length && set.all ? 1 : 0 });
    else return;
    const showing = () => document.querySelector('.show-dlg:not([hidden]), .ss:not([hidden])');
    let leaving = 0;
    const watch = new MutationObserver(() => {
      clearTimeout(leaving);
      leaving = setTimeout(() => { if (showing()) return; watch.disconnect(); if (history.length > 1) history.back(); else location.replace('/#' + new URLSearchParams({ event: set.event })); }, 250); // after a slide show's own step back
    });
    for (const n of document.querySelectorAll('.show-dlg, .ss')) watch.observe(n, { attributes: true, attributeFilter: ['hidden'] });
  }
  function paintPremium() {
    const list = document.querySelector('#premModal .prem-list').outerHTML, plans = credits.plans?.length;
    const how = '<button class="link-btn" type="button" data-prem-how>How each one works</button>';
    $('viewer').innerHTML = `<div class="about-page market">${premiumUi ? `<h2>Custom slide show</h2><p>Tick any mix of albums, collections, teams and favorites, and play them as one show.</p><p><button class="btn primary" type="button" data-tool="slideshow">Choose what to play</button></p>
      <h2>Season recap</h2><p>A highlight show of a team, your favorites or a collection, with photos from across the season and title cards.</p><p><button class="btn primary" type="button" data-tool="recap">Make a season recap</button></p>
      <h2>What Premium includes</h2>${list}<p>The other tools are in the albums and on each open photo. ${how}</p>`
      : `<h2>What Premium includes</h2>${list}<p class="hint">${plans ? 'An Unlimited subscription includes all of this, and removes the watermark from the photos you view on the site.' : "Photos you view on the site still show the watermark. The original files you download don't."}</p>
      <p><button class="btn primary" type="button" data-prem-ask>${plans ? 'Get Unlimited' : 'Ask about Premium'}</button></p><p>${how}</p>`}</div>`;
  }
  $('viewer').addEventListener('click', (e) => {
    if (!aboutOpen || pageKey !== 'premium') return;
    const tool = e.target.closest('[data-tool]');
    if (tool) premiumTool(tool.dataset.tool);
    else if (e.target.closest('[data-prem-how]')) openAbout(true, 'howto');
    else if (e.target.closest('[data-prem-ask]')) { if (credits.plans?.length) openBuy(''); else askPremium(); }
  });
  function openPremium() {
    closeBuy();
    if (credits.plans?.length) $('premNote').textContent = 'An Unlimited subscription includes all of this, and removes the watermark from the photos you view on the site.';
    $('premAsk').textContent = credits.plans?.length ? 'Get Unlimited' : 'Ask about Premium';
    $('premModal').hidden = false;
    $('premAsk').focus();
  }
  const closePremium = () => { $('premModal').hidden = true; };
  $('buyPremMore').addEventListener('click', openPremium);
  $('lbPrem').addEventListener('click', openPremium);
  $('premClose').addEventListener('click', closePremium);
  $('premModal').addEventListener('click', (e) => { if (e.target === $('premModal')) closePremium(); });
  addEventListener('keydown', (e) => { // before the photo underneath gets the key
    if ($('premModal').hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); closePremium(); }
    if (/^(Escape|Arrow)/.test(e.key)) e.stopImmediatePropagation();
  }, true);
  $('premAsk').addEventListener('click', () => {
    closePremium();
    if (credits.plans?.length) return openBuy('');
    askPremium();
  });
  function askPremium() {
    if (lbIndex >= 0) closeLightbox();
    helpDraft.subject ||= 'Premium';
    if ($('helpSubject')) $('helpSubject').value = helpDraft.subject;
    openHelp('helpMessage');
  }
  $('premHow').addEventListener('click', () => { closePremium(); if (lbIndex >= 0) closeLightbox(); openAbout(true, 'howto'); });
  $('buyClose').addEventListener('click', closeBuy);
  $('buyModal').addEventListener('click', (e) => { if (e.target === $('buyModal')) closeBuy(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('buyModal').hidden) closeBuy(); });
  $('creditsChip').addEventListener('click', () => { if (credits.mode === 'credits') openBuy(''); else if (credits.subscription) openSub(); else if (credits.plans?.length && credits.mode !== 'admin') openBuy(''); });

  // Back from Stripe: /?paid=<session id>&r=<where they were>
  const payReturn = (() => {
    if (HOME) return null; // not signed in yet
    const sp = new URLSearchParams(location.search), there = newUi ? '#market' : ''; // on /view something has to be open
    if (sp.has('subscription')) { history.replaceState(null, '', PAGE + (location.hash || there)); return { manage: true }; } // back from Stripe's customer page
    if (!sp.has('paid')) return null;
    const out = { id: sp.get('paid') };
    history.replaceState(null, '', PAGE + (sp.get('r') || location.hash || there));
    return out;
  })();
  async function finishPayReturn() {
    if (!payReturn) return;
    if (payReturn.manage) { await fetch('/api/subscription/refresh', { method: 'POST' }).catch(() => {}); return refreshCredits(); }
    if (payReturn.id === 'cancel') return notice('Payment cancelled — nothing was charged.');
    try {
      const r = await fetch('/api/credits/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: payReturn.id }) });
      const d = await r.json().catch(() => ({}));
      if (d.ok && d.subscription) notice(`Thank you! You have Unlimited. It renews ${subDate(d.subscription.ends)}.`);
      else if (d.ok && d.donation) notice(`Thank you! Your ${d.donation.amount} for ${d.donation.name} was received.`);
      else if (d.ok) notice(`Thank you! ${d.credits} downloads ${d.already ? 'are' : 'have been'} added.`);
      else if (d.pending) notice('Your payment is still processing. Your purchase will appear shortly.');
      else notice(d.error || 'We could not confirm that payment. If you were charged, please get in touch.');
    } catch { notice('We could not confirm that payment yet. Refresh in a moment.'); }
    refreshCredits();
  }

  // ---- the settings button: the admin page for staff, the start page's settings for everyone else
  function setupSettings(me) {
    if (!me.verified || !me.email || me.staff || me.admin || newUi) return; // the start page has its own button
    const a = $('settingsLink');
    a.href = '/#settings'; a.title = 'Settings'; a.setAttribute('aria-label', 'Settings');
  }
  // Where the email subscriptions used to be.
  function alertsFromHash() {
    if (location.hash !== '#alerts') return false;
    location.replace('/#settings');
    return true;
  }

  function setVisitor(email) {
    $('visitorEmail').textContent = email || '';
    $('visitorBox').hidden = !email;
    if ($('helpOpen')) $('helpOpen').hidden = !email;
  }

  // ------------------------------------------------------------ the help form (emails the site owner)
  // It is a tab of the Help page. What was typed stays while the site is open.
  const helpDraft = { subject: '', message: '' };
  function openHelp(focus = 'helpSubject') {
    if (pageKey !== 'contact' || !aboutOpen) openAbout(true, 'contact').then(() => $(focus)?.focus()); else $(focus)?.focus();
  }
  function helpCard() {
    const me = $('visitorEmail').textContent;
    return me ? `<section class="help-card" aria-labelledby="helpTitle"><h2 id="helpTitle">Send a message</h2>
      <p>We'll reply to <strong>${esc(me)}</strong>.</p>
      <form id="helpForm"><label for="helpSubject">Subject</label><input type="text" id="helpSubject" maxlength="150" required value="${esc(helpDraft.subject)}">
        <label for="helpMessage">Message</label><textarea id="helpMessage" rows="5" maxlength="5000" required>${esc(helpDraft.message)}</textarea>
        <button class="btn primary" type="submit" id="helpSend">Send</button></form>
      <div class="error" id="helpError" role="alert"></div></section>` : '<div class="notice"><p>Sign in with your email to send a message.</p></div>';
  }
  $('helpOpen')?.addEventListener('click', () => { if (!aboutOpen || !HELP_TABS[pageKey]) openAbout(true, 'faq'); });
  $('viewer').addEventListener('input', (e) => { if (e.target.id === 'helpSubject') helpDraft.subject = e.target.value; else if (e.target.id === 'helpMessage') helpDraft.message = e.target.value; });
  $('viewer').addEventListener('submit', async (e) => {
    if (e.target.id !== 'helpForm') return;
    e.preventDefault();
    const form = e.target, btn = form.querySelector('button'), error = form.nextElementSibling;
    error.textContent = '';
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const r = await fetch('/api/help', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(helpDraft) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'Your message could not be sent. Please try again.');
      helpDraft.subject = helpDraft.message = '';
      form.reset(); for (const x of form.querySelectorAll('input, textarea')) x.value = '';
      document.activeElement?.blur(); // puts a phone's keyboard away
      notice("Thanks! Your message was sent. We'll reply by email.");
    } catch (err) {
      error.textContent = err.message;
    } finally {
      btn.disabled = false; btn.textContent = 'Send';
    }
  });
  $('visitorLogout').addEventListener('click', async () => {
    await Promise.all([fetch('/api/visitor/logout', { method: 'POST' }), fetch('/api/user/logout', { method: 'POST' })]);
    try { sessionStorage.removeItem('ptp_role_skip'); sessionStorage.removeItem('ptp_shares_asked'); } catch { /* private mode */ }
    location.hash = '';
    location.reload();
  });

  // ------------------------------------------------------------ boot
  (async () => {
    let me = { verified: false };
    try { me = await fetch('/api/visitor/me').then((r) => r.json()); } catch { /* treat as not verified */ }
    if (me.blocked) { setVisitor(me.email); return showBlocked(me); }
    if (!me.verified) return showGate();
    isAdmin = Boolean(me.admin);
    canTagUser = Boolean(me.canTag || me.admin); document.body.classList.toggle('staff', canTagUser);
    setVisitor(me.email);
    setupSettings(me);
    if (me.roleSetup && !skippedRole()) return showRoleSetup(me.email, me.roleSetup);
    loadSite();
  })();
})();

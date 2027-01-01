// The start page: visitors pick the events they like, and those come first as large tiles. A tile opens its
// albums, newest first; an album itself opens on the classic site. The picks are kept on this device.
(() => {
  'use strict';
  const main = document.getElementById('main'), gear = document.getElementById('settingsLink');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');
  const fmtMonth = (m) => (m ? new Date(m + '-01T00:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'long' }) : 'No date');
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const albums = (n) => `${n.toLocaleString()} album${n === 1 ? '' : 's'}`;
  const read = (store, key) => { try { return JSON.parse(window[store].getItem(key)); } catch { return null; } };
  const write = (store, key, v) => { try { window[store].setItem(key, JSON.stringify(v)); } catch { /* private mode: only for this visit */ } };

  // ---- albums. An event is an album's event type (Rugby); a category ("Boys- U18" is "Boys - U18") and teams narrow it down.
  let links = [], config = {}, clean = false, me = {}, terms = false, premium = false, tagged = []; // tagged: teams with tagged photos, [{ team, n, words }]
  const eventOf = (l) => String(l.eventType || '').trim() || 'Other';
  const catOf = (l) => String(l.eventSubType || '').trim().replace(/\s+-\s*|\s*-\s+/g, ' - ');
  const teamsOf = (l) => [...new Set((l.teams || []).map((t) => String(t).trim()).filter((t) => t && !/^all\s*teams?$/i.test(t)))];
  const inEvent = (ev) => links.filter((l) => eventOf(l) === ev);
  const eventNames = () => [...new Set(links.map(eventOf))]; // links are newest first, so these are too
  const countBy = (list, of) => { const m = new Map(); for (const l of list) for (const v of of(l)) if (v) m.set(v, (m.get(v) || 0) + 1); return m; };

  // ---- picks: { events: ['Rugby'], cats: { Rugby: ['Womens'] }, teams: { Rugby: ['Saracens'] } }; null until chosen or skipped
  const KEY = 'ptp_new_picks';
  let picks = null, at = ''; // at: the address the screen was drawn for
  // Keeps what still exists. Categories are those of the chosen teams, so a pick never ends up without albums.
  const ofTeams = (list, teams) => (teams.length ? list.filter((l) => teamsOf(l).some((t) => teams.includes(t))) : list);
  function tidy(p) {
    if (!p || !Array.isArray(p.events)) return null;
    const out = { events: eventNames().filter((e) => p.events.includes(e)), cats: {}, teams: {} };
    for (const e of out.events) {
      const list = inEvent(e), teams = countBy(list, teamsOf);
      out.teams[e] = [].concat(p.teams?.[e] || []).filter((t) => teams.has(t));
      const cats = countBy(ofTeams(list, out.teams[e]), (l) => [catOf(l)]);
      out.cats[e] = [].concat(p.cats?.[e] || []).filter((c) => cats.has(c));
    }
    return out;
  }
  const refined = (p, ev) => Boolean(p?.events.includes(ev) && (p.cats[ev].length || p.teams[ev].length));
  const picked = (p, ev) => inEvent(ev).filter((l) => (!p.cats[ev].length || p.cats[ev].includes(catOf(l))) && (!p.teams[ev].length || teamsOf(l).some((t) => p.teams[ev].includes(t))));

  // ---- pictures: loaded as they come near the screen, four at a time. Covers are remembered while the tab is open.
  const covers = new Map(Object.entries(read('sessionStorage', 'ptp_new_covers') || {}));
  const waiting = [];
  let busy = 0;
  const near = new IntersectionObserver((seen) => {
    for (const e of seen) if (e.isIntersecting) { near.unobserve(e.target); waiting.push(e.target); }
    next();
  }, { rootMargin: '300px' });
  function next() {
    while (busy < 4 && waiting.length) {
      const box = waiting.shift();
      if (!box.isConnected) continue;
      busy++;
      paint(box).catch(() => {}).finally(() => { busy--; next(); }); // on failure the symbol stays
    }
  }
  async function coverOf(id) {
    if (covers.has(id)) return covers.get(id);
    const r = await fetch('/api/dropbox/cover?' + new URLSearchParams({ id }));
    if (!r.ok) throw new Error();
    const c = await r.json();
    covers.set(id, c); write('sessionStorage', 'ptp_new_covers', Object.fromEntries(covers));
    return c;
  }
  // Favorites ('fav') and collections: the first few photos in each that can be shown.
  async function savedPhotos(list) {
    const files = list === 'fav' ? favorites : await getJson('/api/collections/' + encodeURIComponent(list));
    return files.filter((f) => f.kind === 'image' && !f.locked && f.path).slice(0, 3).map((f) => ({ id: f.linkId, path: f.path, rev: f.rev }));
  }
  async function* choices(box) { // the first of these albums or collections that has a photo
    if (box.dataset.lists) { for (const l of box.dataset.lists.split(' ')) yield* await savedPhotos(l).catch(() => []); return; }
    for (const id of box.dataset.cover.split(' ')) { const c = await coverOf(id).catch(() => null); if (c?.path) yield { ...c, id }; }
  }
  async function paint(box) {
    for await (const c of choices(box)) {
      const { id } = c;
      const size = box.dataset.size, img = new Image();
      img.alt = ''; img.decoding = 'async';
      const ok = await new Promise((done) => {
        img.onload = () => done(true); img.onerror = () => done(false);
        img.src = '/api/dropbox/thumb?' + new URLSearchParams({ id, path: c.path, size, v: c.rev || '', p: '1', ...(clean ? { u: '1' } : {}) });
      });
      if (!ok) continue;
      box.textContent = ''; box.append(img);
      box.classList.toggle('wm', size === 'w256h256' && !clean); // bigger sizes come with the watermark in them
      return;
    }
  }
  const open = (l) => !l.locked || l.unlocked;
  const pic = (list, size) => {
    const ids = config.dropboxApi ? list.filter(open).slice(0, 3).map((l) => l.id) : [];
    return `<span class="nu-pic" aria-hidden="true"${ids.length ? ` data-cover="${esc(ids.join(' '))}" data-size="${size}"` : ''}>${list.some(open) ? '🖼' : '🔒'}</span>`;
  };

  // ---- pieces
  function eventTile(ev, mine) {
    const some = mine && refined(picks, ev), list = some ? picked(picks, ev) : inEvent(ev);
    const what = some ? [...picks.cats[ev], ...picks.teams[ev]] : [];
    return `<a class="nu-event" href="${esc('#' + new URLSearchParams({ event: ev }))}">${pic(list, 'w640h480')}<span class="nu-text"><b>${esc(ev)}</b>
      ${what.length ? `<small>${esc(what.slice(0, 3).join(', '))}${what.length > 3 ? ` and ${what.length - 3} more` : ''}</small>` : ''}
      <small>${albums(list.length)}${list[0]?.date ? ` · newest ${esc(fmtDate(list[0].date))}` : ''}</small></span></a>`;
  }
  const albumCard = (l, withEvent) => `<li><a class="nu-album" href="/view#a=${encodeURIComponent(l.id)}" data-album="${esc(l.id)}">${pic([l], 'w256h256')}<span class="nu-text">
    <b>${l.locked ? `<span title="Needs a password">${l.unlocked ? '🔓' : '🔒'}</span> ` : ''}${esc(l.alias)}</b>
    <small>${esc([fmtDate(l.date), withEvent && eventOf(l), catOf(l)].filter(Boolean).join(' · '))}</small>${l.location ? `<small>${esc(l.location)}</small>` : ''}</span></a></li>`;
  const byMonth = (list, withEvent) => {
    const months = new Map();
    for (const l of list) { const m = (l.date || '').slice(0, 7); if (!months.has(m)) months.set(m, []); months.get(m).push(l); }
    return [...months].map(([m, of]) => `<h3>${esc(fmtMonth(m))}</h3><ul class="nu-albums">${of.map((l) => albumCard(l, withEvent)).join('')}</ul>`).join('');
  };
  function show(html, { title = '' } = {}) {
    near.disconnect(); waiting.length = 0;
    main.innerHTML = html;
    watchPics();
    document.title = (title ? title + ' · ' : '') + 'Phil Tang Photos';
  }
  const watchPics = () => { for (const box of main.querySelectorAll('[data-cover], [data-lists]')) if (!box.firstElementChild) near.observe(box); };

  // ---- what is on the screen, all of it in the address: { event, all, q, from, to, and a list for each of FILTERS }
  const FILTERS = {
    kind: { label: 'Event', of: (l) => [eventOf(l)] },
    cat: { label: 'Category', of: (l) => [catOf(l)] },
    team: { label: 'Team', of: teamsOf },
    league: { label: 'League', of: (l) => [String(l.league || '').trim()] },
    place: { label: 'Location', of: (l) => [String(l.location || '').trim()] },
    city: { label: 'City', of: (l) => [String(l.city || '').trim()] },
  };
  const LISTS = Object.keys(FILTERS);
  let now = null;
  const stateOf = (h) => ({ event: h.get('event') || '', all: h.get('all') === '1', q: h.get('q') || '', from: h.get('from') || '', to: h.get('to') || '', ...Object.fromEntries(LISTS.map((k) => [k, h.getAll(k)])) });
  function hashOf(s) {
    const h = new URLSearchParams();
    if (s.event) h.set('event', s.event);
    if (s.all) h.set('all', '1');
    for (const k of ['q', 'from', 'to']) if (s[k]) h.set(k, s[k]);
    for (const k of LISTS) for (const v of s[k] || []) h.append(k, v);
    return h.size ? '#' + h : '';
  }
  // ---- searching. Every term has to be in the album, in any of its fields: "saracens mens calgary". "or" gives a choice, between
  // the words beside it (saracens men or women calgary) or, with commas, between all that is between two commas
  // (calgary saracens or calgary hornets, women). "Quotes" keep words together.
  const plain = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f'\u2018\u2019]/g, '').toLowerCase(); // Women's is womens
  const wordsOf = (t) => plain(t).match(/[\p{L}\p{N}]+/gu) || [];
  // -> a list of terms, each a list of choices, each a list of { words }: every term needs one choice with all its words.
  function parse(q) {
    q = q.replace(/\s+o$/i, ''); // halfway through typing "or"
    const terms = [], commas = /[,;]/.test(q.replace(/"[^"]*"/g, ''));
    for (const part of q.match(/(?:"[^"]*"?|[^,;"])+/g) || []) {
      let choices = [], or = false;
      const bits = (part.match(/"[^"]*"?|[^\s"]+/g) || []).map((b) => (/^(or|\|+)$/i.test(b) ? 'or' : /^(and|&|\+)$/i.test(b) ? null : { words: wordsOf(b) })).filter((b) => b === 'or' || b?.words.length);
      for (const b of bits) {
        if (b === 'or') or = choices.length > 0;
        else if (or) { choices.push([b]); or = false; }
        else if (commas && choices.length) choices.at(-1).push(b);
        else { if (choices.length) terms.push(choices); choices = [[b]]; }
      }
      if (choices.length) terms.push(choices);
    }
    return terms;
  }
  const albumWords = new WeakMap();
  const wordsIn = (l) => {
    if (!albumWords.has(l)) albumWords.set(l, [l.alias, l.location, l.city, eventOf(l), catOf(l), l.league, fmtDate(l.date), l.date && fmtMonth(l.date.slice(0, 7)), ...teamsOf(l)].filter(Boolean).map(wordsOf));
    return albumWords.get(l);
  };
  // A word matches the beginning of one (men: Mens, not Womens), and with an s too many the word without it. One that starts
  // no word in any album may be in the middle (hawks: Mohawks).
  const starts = (word, w) => word.startsWith(w) || (w.length > 3 && w.endsWith('s') && word === w.slice(0, -1));
  const anywhere = new Map();
  const fits = (word, w) => {
    if (!anywhere.has(w)) anywhere.set(w, !links.some((l) => wordsIn(l).some((f) => f.some((x) => starts(x, w)))));
    return anywhere.get(w) ? word.includes(w) : starts(word, w);
  };
  const has = (l, { words }) => wordsIn(l).some((field) => field.some((_, i) => words.every((w, n) => i + n < field.length && fits(field[i + n], w)))); // one after the other, in one field
  let asked = { q: '', terms: [] };
  function found(l, q) {
    if (asked.q !== q) asked = { q, terms: parse(q) };
    return asked.terms.every((choices) => choices.some((all) => all.every((b) => has(l, b))));
  }
  const filterCount = (s) => (s.from || s.to ? 1 : 0) + LISTS.reduce((n, k) => n + s[k].length, 0);
  function matches(l, s, skip) {
    if (s.q && !found(l, s.q)) return false;
    if (skip !== 'dates' && (s.from || s.to)) {
      const m = (l.date || '').slice(0, 7), [lo, hi] = s.from && s.to && s.from > s.to ? [s.to, s.from] : [s.from, s.to];
      if (!m || (lo && m < lo) || (hi && m > hi)) return false;
    }
    return LISTS.every((k) => k === skip || !s[k].length || FILTERS[k].of(l).some((v) => s[k].includes(v)));
  }
  // Photos of one team from every album, as they were tagged. Offered when that team is ticked or searched for.
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const taggedFor = (s) => (s.team.length ? tagged.filter((t) => s.team.some((v) => same(v, t.team))) : s.q ? tagged.filter((t) => found(t.words, s.q)) : []);
  const taggedLinks = (list) => (list.length ? `<ul class="nu-tagged">${list.slice(0, 6).map((t) => `<li><a href="/view#${esc(new URLSearchParams({ team: t.team }))}" data-album="${esc('team:' + t.team)}"><span aria-hidden="true">🏷</span><span>Tagged photos · <b>${esc(t.team)}</b></span><small>${t.n.toLocaleString()}</small></a></li>`).join('')}</ul>` : '');
  // The albums this screen is about, before searching and filtering.
  const within = (s) => (!s.event ? links : !s.all && refined(picks, s.event) ? picked(picks, s.event) : inEvent(s.event));

  // The main screen (the visitor's events, then the others) and the screen of one event. Both have the search bar on top.
  function screen(s) {
    if (s.event && !inEvent(s.event).length) s = stateOf(new URLSearchParams());
    now = s;
    const some = s.event && refined(picks, s.event);
    show(`<div class="nu-search" role="search"><input type="search" id="q" enterkeyhint="search" placeholder="${s.event ? `Search in ${esc(s.event)}` : 'Search albums, teams, places'}" aria-label="${s.event ? `Search in ${esc(s.event)}` : 'Search albums'}" autocomplete="off" value="${esc(s.q)}">
        <button type="button" class="btn nu-filter" id="filterBtn" aria-haspopup="dialog" title="Filters"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8.5V20l-4-2v-4.5z"/></svg><span id="filterN"></span></button></div>
      ${s.event ? `<a class="nu-back" href="#">← All events</a><div class="nu-head"><h2>${esc(s.event)}</h2>${some
        ? `<div class="nu-seg" role="group" aria-label="Which albums"><button type="button" data-all="">My picks (${picked(picks, s.event).length})</button><button type="button" data-all="1">All ${esc(s.event)} (${inEvent(s.event).length})</button></div>` : ''}</div>` : ''}
      <div id="below"></div>`, { title: s.event });
    below();
  }
  // Premium, for the albums of an event that are listed: app.js opens these windows and comes back here when they close.
  const eventTools = () => `<p class="nu-prem nu-tools"><a class="btn" href="/view#eventfind" data-tool><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7.5"/><path d="M16 16l5 5"/><circle cx="10.5" cy="8.3" r="2"/><path d="M6.8 14a3.8 3.8 0 0 1 7.4 0"/></svg> Find person</a><a class="btn" href="/view#eventshow" data-tool><span aria-hidden="true">▶</span> Slide show</a></p>`;
  let listed = []; // the albums on the screen of an event
  function below() {
    const s = now, box = document.getElementById('below'), n = filterCount(s), narrowed = Boolean(s.q || n), base = within(s);
    for (const b of main.querySelectorAll('.nu-seg button')) b.setAttribute('aria-pressed', Boolean(b.dataset.all) === s.all);
    document.getElementById('filterN').textContent = n || '';
    document.getElementById('filterBtn').setAttribute('aria-label', n ? `Filters, ${n} in use` : 'Filters');
    if (s.event || narrowed) {
      const list = narrowed ? base.filter((l) => matches(l, s)) : base, tags = taggedFor(s);
      listed = list.filter((l) => !l.locked || l.unlocked);
      box.innerHTML = `${premium && s.event && listed.length ? eventTools() : ''}<p class="nu-count" role="status">${!narrowed ? `${albums(list.length)}, newest first` : list.length ? `${list.length} of ${albums(base.length)}` : 'No albums found'}${n ? ' · <button type="button" class="link-btn" data-clear>Clear filters</button>' : ''}</p>${taggedLinks(tags)}
        ${!list.length && tags.length ? '' : list.length ? byMonth(list, !s.event) : `<p class="nu-note">Try fewer words${n ? ' or fewer filters' : ', or part of a team name'}. Every word has to match; write “or” for a choice, such as: Saracens, men or women, Calgary.${s.event && !s.all && refined(picks, s.event) ? ` You are looking at your picks only: “All ${esc(s.event)}” has more.` : ''}</p>`}`;
    } else {
      const mine = picks?.events || [], rest = eventNames().filter((e) => !mine.includes(e));
      const own = new Set(mine.flatMap((e) => picked(picks, e))); // of the visitor's events, as narrowed down; of all without any
      const latest = links.filter((l) => l.date && (!mine.length || own.has(l))).slice(0, 4);
      box.innerHTML = (premium ? '<p class="nu-prem"><a class="btn" href="/view#slideshow"><span aria-hidden="true">▶</span> Custom slide show</a><a class="btn" href="/view#recap"><span aria-hidden="true">✦</span> Season recap</a></p>' : '')
        + (mine.length ? `<section class="nu-sec"><h2>Your events</h2><div class="nu-events">${mine.map((e) => eventTile(e, true)).join('')}</div></section>`
        : '<section class="nu-sec"><p class="nu-note">Pick your favourite events and they will show first, in large tiles.</p><a class="btn primary" href="#choose">Choose my events</a></section>')
        + (latest.length ? `<section class="nu-sec"><h2>Latest albums</h2><ul class="nu-albums nu-latest">${latest.map((l) => albumCard(l, true)).join('')}</ul></section>` : '')
        + (!rest.length ? '' : mine.length // closed until it is pressed; open again on the way back from an album
          ? `<details class="nu-sec nu-more"${read('sessionStorage', 'ptp_new_more') ? ' open' : ''}><summary><h2>More events <small>${rest.length}</small></h2></summary><div class="nu-events more">${rest.map((e) => eventTile(e, false)).join('')}</div></details>`
          : `<section class="nu-sec"><h2>All events</h2><div class="nu-events more">${rest.map((e) => eventTile(e, false)).join('')}</div></section>`)
        + (premium ? '' : '<section class="nu-sec"><h2>Premium</h2><p class="nu-note">Unlimited downloads, a photo editor, slide shows, and finding a person or team in an album.</p><a class="btn" href="/view#premium">What is Premium?</a></section>');
    }
    near.disconnect(); waiting.length = 0; watchPics();
  }
  // Something was typed, ticked or switched: the address changes along, so Back from an album finds it again.
  function change(part) {
    Object.assign(now, part);
    at = hashOf(now);
    history.replaceState(null, '', location.pathname + at);
    below();
    noteSearch();
    const top = document.querySelector('.site-header').offsetHeight; // the first results, with the search bar still in place
    if (scrollY > top) scrollTo(0, top);
  }
  // Activity log: searches and filters, once they settle (not one entry per letter), and the events the visitor chose.
  // Admins aren't recorded (src/visitors.js).
  const tell = (what) => fetch('/api/visitor/filters', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(what) });
  let searchTimer = 0, searchSent = '';
  function sendSearch() {
    if (!searchTimer) return;
    clearTimeout(searchTimer); searchTimer = 0;
    const s = now, words = [s.q && `Search: "${s.q}"`, s.from && `From: ${fmtMonth(s.from)}`, s.to && `To: ${fmtMonth(s.to)}`, ...LISTS.map((k) => s[k].length && `${FILTERS[k].label}: ${s[k].join(', ')}`)].filter(Boolean);
    if (!words.length) { searchSent = ''; return; } // all cleared
    if (s.event) words.push(`In ${s.event}`);
    const text = words.join(' · ');
    if (text === searchSent) return;
    searchSent = text;
    tell({ filters: `${text} · ${albums(within(s).filter((l) => matches(l, s)).length)} found` }).catch(() => {});
  }
  function noteSearch() { clearTimeout(searchTimer); searchTimer = setTimeout(sendSearch, 1500); }
  addEventListener('pagehide', sendSearch);
  const SENT = 'ptp_new_picks_sent'; // this device's choice is in the log
  function tellEvents() {
    if (me.admin) return;
    const text = picks.events.map((ev) => { const some = [...picks.cats[ev], ...picks.teams[ev]]; return ev + (some.length ? ` (${some.join(', ')})` : ''); }).join(' · ');
    tell({ events: true, filters: text }).then((r) => { if (r.ok) write('localStorage', SENT, 1); }).catch(() => {});
  }
  // The album's breadcrumbs lead back to this list (newCrumbs in app.js).
  main.addEventListener('click', (e) => { const a = e.target.closest('[data-album]'); if (a) write('sessionStorage', 'ptp_new_from', { id: a.dataset.album, hash: at }); });
  main.addEventListener('click', (e) => { if (e.target.closest('[data-tool]')) write('sessionStorage', 'ptp_new_set', { event: now.event, ids: listed.map((l) => l.id), // on the screen: for the slide show
    all: now.all, every: inEvent(now.event).map((l) => l.id), mine: refined(picks, now.event) ? picked(picks, now.event).map((l) => l.id) : [], teams: picks?.teams[now.event] || [] }); }); // for Find person
  main.addEventListener('toggle', (e) => { if (e.target.matches('.nu-more')) write('sessionStorage', 'ptp_new_more', e.target.open ? 1 : 0); }, true);
  let typing;
  main.addEventListener('input', (e) => {
    if (e.target.id !== 'q') return;
    clearTimeout(typing);
    typing = setTimeout(() => { if (e.target.isConnected) change({ q: e.target.value.trim() }); }, 200);
  });
  main.addEventListener('keydown', (e) => { if (e.target.id === 'q' && e.key === 'Enter') e.target.blur(); }); // puts a phone's keyboard away
  main.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'filterBtn') openFilters();
    else if ('clear' in b.dataset) { change(noFilters()); document.getElementById('filterBtn').focus({ preventScroll: true }); }
    else if ('all' in b.dataset && Boolean(b.dataset.all) !== now.all) change({ all: Boolean(b.dataset.all) });
  });

  // ---- the filter panel: works right away, on the albums behind it. Each list offers what the other filters leave.
  const noFilters = () => ({ from: '', to: '', ...Object.fromEntries(LISTS.map((k) => [k, []])) });
  const panel = document.createElement('dialog');
  panel.className = 'nu-panel'; panel.setAttribute('aria-labelledby', 'panelTitle');
  document.body.append(panel);
  function openFilters() {
    panel.innerHTML = `<div class="nu-panel-head"><h2 id="panelTitle">Filters</h2><button type="button" class="btn" data-close aria-label="Close filters">✕</button></div>
      <div class="nu-panel-body"><fieldset class="nu-dates"><legend>Date range</legend><select data-date="from" aria-label="From month"></select><span>to</span><select data-date="to" aria-label="To month"></select></fieldset>
      ${LISTS.filter((k) => k !== 'kind' || !now.event).map((k) => `<details data-list="${k}"${now[k].length ? ' open' : ''}><summary></summary><input type="text" placeholder="Find in this list" aria-label="Find in ${FILTERS[k].label}" autocomplete="off" hidden><div class="nu-opts"></div></details>`).join('')}</div>
      <div class="nu-panel-foot"><button type="button" class="btn" data-clear>Clear all</button><button type="button" class="btn primary" data-close></button></div>`;
    drawPanel();
    panel.showModal();
  }
  function drawPanel() {
    const base = within(now), months = [...new Set(base.map((l) => (l.date || '').slice(0, 7)).filter(Boolean))];
    for (const sel of panel.querySelectorAll('[data-date]')) {
      const v = now[sel.dataset.date], all = v && !months.includes(v) ? [...months, v].sort().reverse() : months;
      sel.innerHTML = `<option value="">Any</option>${all.map((m) => `<option value="${m}"${m === v ? ' selected' : ''}>${esc(fmtMonth(m))}</option>`).join('')}`;
    }
    for (const box of panel.querySelectorAll('[data-list]')) {
      const k = box.dataset.list, counts = countBy(base.filter((l) => matches(l, now, k)), FILTERS[k].of);
      for (const v of now[k]) if (!counts.has(v)) counts.set(v, 0); // a ticked one stays, to untick it
      if (k === 'team' && !now.event) for (const t of tagged) if (!t.inAlbums && ![...counts.keys()].some((v) => same(v, t.team) && counts.get(v))) counts.set(now.team.find((v) => same(v, t.team)) || t.team, 'tagged photos');
      box.hidden = !counts.size;
      box.querySelector('summary').innerHTML = `${FILTERS[k].label}<small>${now[k].length ? `${now[k].length} chosen` : counts.size}</small>`;
      box.querySelector('.nu-opts').innerHTML = [...counts.keys()].sort(collator.compare).map((v) => option(k, v, counts.get(v), now[k].includes(v))).join('');
      box.querySelector('input[type=text]').hidden = counts.size <= 12;
      findIn(box);
    }
    const n = base.filter((l) => matches(l, now)).length;
    panel.querySelector('.primary').textContent = n ? `Show ${albums(n)}` : taggedFor(now).length ? 'Show tagged photos' : 'No albums match';
    panel.querySelector('[data-clear]').disabled = !filterCount(now);
  }
  function findIn(box) {
    const input = box.querySelector('input[type=text]'), t = input.hidden ? '' : input.value.trim().toLowerCase();
    for (const o of box.querySelectorAll('.nu-opt')) o.hidden = Boolean(t) && !o.firstElementChild.checked && !o.firstElementChild.value.toLowerCase().includes(t);
  }
  panel.addEventListener('input', (e) => { if (e.target.type === 'text') findIn(e.target.closest('details')); });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.date) change({ [t.dataset.date]: t.value });
    else if (t.type === 'checkbox') change({ [t.name]: now[t.name].filter((v) => v !== t.value).concat(t.checked ? t.value : []) });
    else return;
    drawPanel();
    if (t.type === 'checkbox') [...panel.querySelectorAll(`input[name="${t.name}"]`)].find((i) => i.value === t.value)?.focus({ preventScroll: true });
  });
  panel.addEventListener('click', (e) => {
    if (e.target === panel || e.target.closest('[data-close]')) return panel.close(); // outside it, or a button
    if (e.target.closest('[data-clear]')) { change(noFilters()); drawPanel(); }
  });

  // ---- choosing: first the events, then (if wanted) teams and categories of each
  let draft = null, cancelTo = ''; // cancelTo: where Cancel goes, the settings or the main screen
  const option = (name, value, n, on) => `<label class="nu-opt"><input type="checkbox" name="${name}" value="${esc(value)}"${on ? ' checked' : ''}><span>${esc(value)}<small>${name === 'event' ? albums(n) : n}</small></span></label>`;
  function chooseEvents() {
    draft ||= structuredClone(picks || { events: [], cats: {}, teams: {} });
    const counts = countBy(links, (l) => [eventOf(l)]), names = [...counts.keys()].sort((a, b) => counts.get(b) - counts.get(a) || collator.compare(a, b));
    show(`<form class="nu-choose"><h2>Which events do you want to see first?</h2><p class="nu-note">Pick as many as you like. You can still see everything else.</p>
      ${picks ? '' : `<p class="nu-tip">${gear.innerHTML}<span>To change your events later, select the settings icon at the top right, then <b>My events</b>.</span></p>`}
      <fieldset class="nu-opts big" aria-label="Events">${names.map((e) => option('event', e, counts.get(e), draft.events.includes(e))).join('')}</fieldset>
      <div class="nu-foot"><button type="button" class="btn" data-do="skip">${picks ? 'Cancel' : 'Skip'}</button><span class="sp"></span><button type="submit" class="btn primary">Next</button></div></form>`, { title: 'Choose your events' });
    const form = main.querySelector('form'), nextBtn = form.querySelector('[type=submit]');
    const update = () => { draft.events = [...form.querySelectorAll('input:checked')].map((i) => i.value); nextBtn.disabled = !draft.events.length && !picks?.events.length; nextBtn.textContent = draft.events.length || !picks?.events.length ? 'Next' : 'Clear my events'; };
    form.addEventListener('change', update); update();
    form.addEventListener('submit', (e) => { e.preventDefault(); draft = tidy(draft); if (draft.events.length) location.hash = '#refine'; else save(); });
    form.querySelector('[data-do=skip]').addEventListener('click', () => { if (!picks) draft = { events: [], cats: {}, teams: {} }; else { draft = null; location.hash = cancelTo; return; } save(); });
  }
  function refine() {
    if (!draft?.events.length) { draft = picks?.events.length ? structuredClone(picks) : null; if (!draft) return location.replace('#choose'); }
    draft = tidy(draft);
    show(`<form class="nu-choose"><h2>Narrow it down, if you like</h2><p class="nu-note">Choose teams or categories to see only those under your events. Leave an event as it is to see all of it.</p>
      ${draft.events.some((ev) => countBy(inEvent(ev), teamsOf).size > 1) ? '<input type="search" class="nu-find" placeholder="Search teams" aria-label="Search teams" autocomplete="off" enterkeyhint="search">' : ''}
      <p class="nu-note" data-none role="status"></p>
      ${draft.events.map((ev, i) => `<section class="nu-ref" data-i="${i}"></section>`).join('')}
      <div class="nu-foot"><a class="btn" href="#choose">Back</a><span class="sp"></span><button type="submit" class="btn primary">Show my albums</button></div></form>`, { title: 'Choose your events' });
    const form = main.querySelector('form');
    const draw = (box) => {
      const ev = draft.events[box.dataset.i], list = inEvent(ev), teams = countBy(list, teamsOf), cats = countBy(ofTeams(list, draft.teams[ev]), (l) => [catOf(l)]), n = picked(draft, ev).length;
      const wasOpen = (name) => { const d = box.querySelector(`[data-list=${name}]`); return d?.dataset.was ? d.dataset.was === 'yes' : d?.open; };
      // A list to open and close. It stays as the visitor left it; at first the teams are open, and the categories only with one chosen.
      const section = (name, label, all, on, open) => `<details data-list="${name}"${wasOpen(name) ?? open ? ' open' : ''}><summary>${label} (${all.size})${on.length ? `, ${on.length} chosen` : ''}</summary><fieldset class="nu-opts" aria-label="${label} in ${esc(ev)}">${names(all).map((v) => option(name, v, all.get(v), on.includes(v))).join('')}</fieldset></details>`;
      const names = (m) => [...m.keys()].sort(collator.compare);
      box.innerHTML = `<h3>${esc(ev)}<small role="status">${n === list.length ? `all ${albums(n)}` : `${n} of ${albums(list.length)}`}</small></h3>
        ${teams.size > 1 ? section('team', 'Teams', teams, draft.teams[ev], true) : ''}
        ${cats.size > 1 || draft.cats[ev].length ? section('cat', 'Categories', cats, draft.cats[ev], draft.cats[ev].length > 0) : ''}
        ${cats.size < 2 && teams.size < 2 ? '<p class="nu-note" style="margin:0">Nothing to narrow down here.</p>' : ''}`;
    };
    const boxes = [...form.querySelectorAll('.nu-ref')];
    boxes.forEach(draw);
    // The search, over the teams of every event. Ticked ones stay in sight, and events without a match step aside.
    const search = form.querySelector('.nu-find');
    const find = () => {
      if (!search) return;
      const words = plain(search.value).split(/\s+/).filter(Boolean);
      let found = !words.length;
      for (const box of boxes) {
        const d = box.querySelector('[data-list=team]');
        let any = false;
        for (const o of d?.querySelectorAll('.nu-opt') || []) {
          const i = o.firstElementChild, hit = !words.length || words.some((w) => plain(i.value).includes(w)); // any of the words, to find several teams at once
          o.hidden = !hit && !i.checked;
          any ||= !o.hidden; found ||= hit;
        }
        if (d && words.length) { d.dataset.was ||= d.open ? 'yes' : 'no'; d.open = true; } // open while searching, then as it was
        else if (d?.dataset.was) { d.open = d.dataset.was === 'yes'; delete d.dataset.was; }
        box.hidden = words.length > 0 && !any;
      }
      form.querySelector('[data-none]').textContent = found ? '' : 'No teams match.';
    };
    search?.addEventListener('input', find);
    search?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search.blur(); } }); // puts the phone's keyboard away, and doesn't save
    form.addEventListener('change', (e) => {
      const box = e.target.closest('.nu-ref');
      if (!box) return; // the search
      const ev = draft.events[box.dataset.i], { name, value, checked } = e.target, key = name === 'cat' ? 'cats' : 'teams';
      draft[key][ev] = draft[key][ev].filter((v) => v !== value).concat(checked ? value : []);
      draft = tidy(draft); draw(box); find();
      [...box.querySelectorAll(`input[name="${name}"]`)].find((i) => i.value === value)?.focus({ preventScroll: true });
    });
    form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  }
  function save() {
    const before = JSON.stringify(picks);
    picks = tidy(draft); draft = null;
    write('localStorage', KEY, picks);
    if (JSON.stringify(picks) !== before) { tellEvents(); followEvents(); }
    if (location.hash) location.hash = ''; else route(false);
  }

  // ---- favorites and collections, on one screen. Each opens on the album screen (app.js), which also renames, shares and deletes.
  let favorites = [];
  async function getJson(url, body) {
    const r = await fetch(url, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
    return d;
  }
  const count = (n, what) => `${n.toLocaleString()} ${what}${n === 1 ? '' : 's'}`;
  async function saved(back, quiet = false) { // quiet: it is showing already, only bring it up to date
    const y = scrollY;
    const title = '<a class="nu-back" href="#">← All events</a><div class="nu-head"><h2>Favorites</h2></div>', still = () => at === '#saved' && location.hash === '#saved';
    if (!quiet) show(`${title}<p class="nu-note" role="status">Loading…</p>`, { title: 'Favorites' });
    let lists, shares;
    try {
      [favorites, lists, shares] = await Promise.all([getJson('/api/favorites'), getJson('/api/collections'), getJson('/api/shares').catch(() => ({ incoming: [] }))]);
    } catch (err) { if (still() && !quiet) main.querySelector('[role=status]').textContent = err.message; return; }
    if (!still()) return;
    const inside = (id) => lists.filter((l) => l.parent === id).flatMap((l) => [l, ...inside(l.id)]);
    const tile = (href, ids, icon, name, about) => `<a class="nu-event" href="${href}"><span class="nu-pic" aria-hidden="true"${ids.length ? ` data-lists="${esc(ids.join(' '))}" data-size="w256h256"` : ''}>${icon}</span><span class="nu-text"><b>${esc(name)}</b><small>${esc(about)}</small></span></a>`;
    const asked = shares.incoming.length;
    show(`${title}
      ${asked ? `<p class="nu-tip"><span>${asked === 1 ? 'Someone shared a collection' : `${asked} collections were shared`} with you. <button type="button" class="link-btn" data-shares>Accept or decline</button></span></p>` : ''}
      <div class="nu-events more">${tile('/view#favorites', favorites.length ? ['fav'] : [], '★', 'Favorites', favorites.length ? count(favorites.length, 'file') : 'Select the star on a photo to add it here')}
      ${lists.filter((l) => !l.parent).map((l) => { const subs = inside(l.id), full = [l, ...subs].filter((x) => x.n).map((x) => x.id); return tile('/view#list=' + encodeURIComponent(l.id), full, '☰', l.name, count(l.n, 'file') + (subs.length ? ` · ${count(subs.length, 'sub collection')}` : '')); }).join('')}
      <button type="button" class="nu-event nu-new" aria-haspopup="dialog"><span class="nu-pic" aria-hidden="true">＋</span><span class="nu-text"><b>Add new collection</b></span></button></div>`, { title: 'Favorites' });
    scrollTo(0, quiet ? y : back ? spots[at] || 0 : 0);
    main.querySelector('.nu-new').addEventListener('click', askName);
    main.querySelector('[data-shares]')?.addEventListener('click', () => sharing()?.check());
  }
  // ---- collections offered by others, and their answers to what was shared (share.js): asked once per visit, on whatever is open first
  let shareUi = null, toastT;
  const notice = (text) => { const t = document.getElementById('noticeToast'); t.textContent = text; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 4500); };
  const sendJson = async (url, method, body) => {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }), d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || 'That did not work. Please try again.'), { status: r.status });
    return d;
  };
  const sharing = () => (shareUi ||= window.PtpShare?.create({ esc, notice, sendJson, loadLists: async () => {}, openList: (id) => { location.href = '/view#list=' + encodeURIComponent(id); },
    closed: () => { if (at === '#saved') saved(true, true); } }));
  function checkShares() {
    if (read('sessionStorage', 'ptp_shares_asked')) return;
    write('sessionStorage', 'ptp_shares_asked', 1); // app.js looks at this too
    sharing()?.check();
  }

  // ---- who is signed in, and their downloads, at the top as on the album screens
  function account(cr) {
    const by = (id) => document.getElementById(id), chip = by('creditsChip'), m = cr.mode, sub = cr.subscription;
    by('visitorEmail').textContent = me.email || ''; by('visitorBox').hidden = !me.email;
    chip.hidden = !['credits', 'unlimited', 'domain'].includes(m);
    chip.classList.toggle('free', m !== 'credits'); chip.classList.toggle('empty', m === 'credits' && !cr.balance);
    chip.textContent = m === 'credits' ? count(cr.balance || 0, 'download') + ' left' : 'Unlimited downloads';
    chip.title = m === 'credits' ? 'Buy more downloads' : sub ? 'Your subscription' : 'Marketplace';
  }
  document.getElementById('visitorLogout').addEventListener('click', async (e) => {
    e.target.disabled = true;
    try {
      const done = await Promise.all(['/api/visitor/logout', '/api/user/logout'].map((u) => fetch(u, { method: 'POST' })));
      if (!done.every((r) => r.ok)) throw new Error();
    } catch { e.target.disabled = false; return notice('Could not sign out. Check your connection and try again.'); }
    try { for (const k of ['ptp_role_skip', 'ptp_shares_asked', 'ptp_new_from', 'ptp_new_return']) sessionStorage.removeItem(k); } catch { /* private mode */ }
    history.replaceState(null, '', '/');
    location.reload();
  });

  // The small window that asks for a new collection's name.
  const naming = document.createElement('dialog');
  naming.className = 'nu-name'; naming.setAttribute('aria-labelledby', 'nameTitle');
  document.body.append(naming);
  function askName() {
    naming.innerHTML = `<form><h2 id="nameTitle">New collection</h2><label for="nameBox">Name, for example “Grad video”</label><input type="text" id="nameBox" maxlength="60" required autocomplete="off"><p class="error" role="alert"></p>
      <div class="nu-name-foot"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">Create</button></div></form>`;
    naming.showModal();
    naming.querySelector('input').focus();
  }
  naming.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) naming.close(); });
  naming.addEventListener('submit', async (e) => {
    e.preventDefault();
    const box = naming.querySelector('input'), btn = naming.querySelector('[type=submit]'), error = naming.querySelector('.error'), name = box.value.trim();
    if (!name) { box.value = ''; error.textContent = 'Type a name.'; return; }
    btn.disabled = true; error.textContent = '';
    try { await getJson('/api/collections', { name, parent: '' }); box.blur(); naming.close(); if (at === '#saved') saved(true, true); }
    catch (err) { error.textContent = err.message; btn.disabled = false; }
  });
  addEventListener('pageshow', (e) => { if (e.persisted && at === '#saved') saved(true, true); }); // back from a collection that may have changed

  // ---- settings: the visitor's events, and what else they can set elsewhere on the site
  // Emails (src/alerts.js). The picks are on this device, so the server gets a copy while the emails are on.
  let mails = null; // { picks: what the emails go by, or null while they are off; news }
  const ownMail = () => Boolean(me.email && !me.staff && !me.admin); // staff have the admin page
  const putMail = async (url, body) => {
    const r = await fetch(url, { method: 'PUT', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'That could not be saved. Please try again.');
    return (mails = d);
  };
  function followEvents() {
    if (!ownMail()) return;
    putMail('/api/alerts', { picks }).then((d) => { if (d.stopped) notice('Emails about new albums are off, because you have no events.'); paintMail(); })
      .catch(() => notice('Your emails could not be changed to your new events. Look under Settings.'));
  }
  function paintMail() {
    const box = document.getElementById('mailAlbums'), news = document.getElementById('mailNews'), note = document.getElementById('mailNote');
    if (!box) return;
    const none = !picks?.events.length, on = Boolean(mails?.picks);
    box.checked = on; box.disabled = !mails || (none && !on);
    news.checked = Boolean(mails?.news); news.disabled = !mails;
    const other = on && JSON.stringify(tidy(mails.picks)) !== JSON.stringify(picks); // chosen on another device, or the change didn't arrive
    note.innerHTML = none && !on ? 'Choose your events first.' : other ? `Your emails go by other events, chosen on another device.${none ? '' : ' <button type="button" class="link-btn" data-use>Use the events above</button>'}` : '';
  }
  async function loadMail() {
    try { mails = await getJson('/api/alerts'); paintMail(); }
    catch { const note = document.getElementById('mailNote'); if (note) note.textContent = 'Your email choices could not be loaded. Open Settings again to retry.'; }
  }
  async function setMail(box, url, body, done) {
    box.disabled = true;
    try { await putMail(url, body); notice(done); } catch (e) { notice(e.message); }
    paintMail();
  }
  main.addEventListener('change', ({ target: t }) => {
    if (t.id === 'mailAlbums') setMail(t, '/api/alerts', { on: t.checked, picks }, t.checked ? "We'll email you when albums are added in your events." : 'Emails about new albums are off.');
    if (t.id === 'mailNews') setMail(t, '/api/alerts-news', { on: t.checked }, t.checked ? "You're subscribed to news." : 'News is off.');
  });
  main.addEventListener('click', (e) => { const b = e.target.closest('[data-use]'); if (b) setMail(b, '/api/alerts', { on: true, picks }, 'Your emails now go by the events above.'); });
  function settings() {
    const events = picks?.events || [], own = ownMail();
    show(`<div class="nu-choose"><a class="nu-back" href="#">← All events</a><h2>Settings</h2>
      <section class="nu-set"><h3>My events</h3>${events.length
        ? `<p class="nu-note">These show first on the main screen.</p><ul class="nu-mine">${events.map((ev) => `<li><b>${esc(ev)}</b><small>${esc([...picks.cats[ev], ...picks.teams[ev]].join(', ') || 'Everything')}</small></li>`).join('')}</ul>`
        : '<p class="nu-note">You haven’t chosen any. The events you choose show first on the main screen, in large tiles.</p>'}
        <a class="btn primary" href="#choose">${events.length ? 'Change my events' : 'Choose my events'}</a>${own ? '<label class="nu-check"><input type="checkbox" id="mailAlbums" disabled aria-describedby="mailNote"> <span>Please send me emails when new albums are added in my events.</span></label><p class="nu-mail" id="mailNote" role="status"></p>' : ''}</section>
      ${own ? '<section class="nu-set"><h3>News</h3><label class="nu-check"><input type="checkbox" id="mailNews" disabled> <span>Email me news and announcements</span></label></section>' : ''}
      ${me.staff || me.admin ? '<section class="nu-set"><h3>Site administration</h3><p class="nu-note">Albums, visitors and everything else about running the site.</p><a class="btn" href="/admin">Open the admin page</a></section>' : ''}
      ${terms || me.admin ? '<section class="nu-set"><h3>Terms of use</h3><p class="nu-note">What you agree to when you use the site and its photos.</p><a class="btn" href="/view#terms">Read the terms of use</a></section>' : ''}</div>`, { title: 'Settings' });
    if (own) { paintMail(); loadMail(); }
  }

  // ---- what the address asks for. Each address remembers how far down it was scrolled.
  history.scrollRestoration = 'manual';
  const spots = read('sessionStorage', 'ptp_new_scroll') || {};
  const keepSpot = () => { spots[at] = scrollY; write('sessionStorage', 'ptp_new_scroll', spots); };
  let scrolled; addEventListener('scroll', () => { clearTimeout(scrolled); scrolled = setTimeout(keepSpot, 150); }, { passive: true });
  addEventListener('pagehide', keepSpot);
  function route(back) {
    clearTimeout(scrolled); clearTimeout(typing); sendSearch();
    if (panel.open) panel.close();
    if (naming.open) naming.close();
    const h = new URLSearchParams(location.hash.slice(1)), step = location.hash.slice(1);
    if (step === 'settings') gear.setAttribute('aria-current', 'page'); else gear.removeAttribute('aria-current');
    window.PtpBar?.mark(step === 'saved' ? 'saved' : '');
    if (step === 'choose' && at !== '#refine') { cancelTo = at === '#settings' ? at : ''; draft = null; }
    if (step === 'choose' || (!picks && !step)) chooseEvents();
    else if (step === 'refine') refine();
    else if (step === 'settings') settings();
    else if (step !== 'saved') { draft = null; screen(stateOf(h)); }
    at = location.hash;
    if (step === 'saved') saved(back);
    scrollTo(0, back ? spots[at] || 0 : 0);
  }
  // A click on a link starts at the top; Back and Forward return to where the page was.
  let clicked = false;
  addEventListener('click', (e) => { clicked = Boolean(e.target.closest?.('a, button')); setTimeout(() => { clicked = false; }, 400); }, true);
  addEventListener('hashchange', () => { if (window.ptpForward()) return; route(!clicked); main.focus({ preventScroll: true }); });

  (async () => {
    try {
      me = await fetch('/api/visitor/me').then((r) => r.json());
      let skipped = false; try { skipped = sessionStorage.getItem('ptp_role_skip') === '1'; } catch { /* private mode */ }
      // app.js says they are blocked, confirms the email or asks new staff to choose a password, then comes back.
      if (me.blocked || !me.verified || (me.roleSetup && !skipped)) return location.replace('/view?next=home');
      const [cfg, list, cr, tm] = await Promise.all(['/api/config', '/api/links', '/api/credits/me', '/api/teams'].map((u) => fetch(u)));
      if (list.status === 401 || list.status === 403) return location.replace('/view?next=home');
      if (!cfg.ok || !list.ok) throw new Error();
      config = await cfg.json(); links = await list.json();
      window.PtpBar?.paint(config);
      const mine = cr.ok ? await cr.json() : {}; terms = Boolean(mine.terms?.on); clean = Boolean(mine.unmarked); premium = Boolean(mine.premium); // clean: Unlimited and staff, no watermarks
      account(mine);
      const inAlbums = new Set(links.flatMap(teamsOf).map((t) => t.toLowerCase())), counts = (tm.ok && (await tm.json()).counts) || {};
      tagged = Object.entries(counts).map(([team, n]) => ({ team, n, inAlbums: inAlbums.has(team.toLowerCase()), words: { alias: team, eventType: team } })).sort((a, b) => b.n - a.n || collator.compare(a.team, b.team));
      links.sort((a, b) => (b.date || '').localeCompare(a.date || '') || collator.compare(a.alias, b.alias));
      picks = tidy(read('localStorage', KEY));
    } catch {
      main.innerHTML = '<p class="nu-note" role="alert">The albums could not be loaded. Check your connection and try again.</p><button type="button" class="btn" id="again">Try again</button>';
      document.getElementById('again').onclick = () => location.reload();
      return;
    }
    if (!links.length) { main.innerHTML = '<p class="nu-note">There are no albums to show yet.</p>'; return; }
    const back = read('sessionStorage', 'ptp_new_return'); write('sessionStorage', 'ptp_new_return', 0); // came by an album's breadcrumbs
    route(Boolean(back) || performance.getEntriesByType('navigation')[0]?.type !== 'navigate');
    checkShares();
    if (picks && !read('localStorage', SENT)) tellEvents(); // chosen before this was recorded
  })();
})();

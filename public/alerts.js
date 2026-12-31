/* Phil Tang Photos: Settings for visitors, which is the emails they want: news, and new albums. Server side: src/alerts.js. */
window.PtpAlerts = { create(app) {
  const { esc, notice, sendJson, FACETS } = app;
  const TITLES = { eventType: 'Event type', eventSubType: 'Event category', league: 'League', team: 'Team' }, KEYS = Object.keys(TITLES);
  const blank = () => Object.fromEntries(KEYS.map((k) => [k, []]));
  const low = (s) => String(s).trim().toLowerCase(), ALL = /^all\s*teams?$/i;
  const some = (v) => (v.length > 5 ? `${v.slice(0, 4).join(' or ')} or ${v.length - 4} more` : v.join(' or '));
  const text = (f) => KEYS.map((k) => some(f[k] || [])).filter(Boolean).join(' · ') || 'Every new album';
  // The same rule as the server's: an album for "All teams" counts as having every team.
  const fits = (l, f, skip) => KEYS.every((k) => {
    if (k === skip || !f[k].length) return true;
    const has = app.valuesOf(l, k);
    return (k === 'team' && has.some((t) => ALL.test(t.trim()))) || has.some((v) => f[k].some((w) => low(w) === low(v)));
  });
  let d = null, alerts = [], news = false, now = blank(), editing = '', back = null;
  const full = new Set(); // lists where Select all was pressed: saved as any, so that new teams and leagues count too
  const q = (s) => d.querySelector(s), err = (t) => { q('[data-err]').textContent = t; };
  const close = () => { if (!d || d.hidden) return; d.hidden = true; back?.focus?.(); app.closed?.(); };

  function build() {
    d = document.createElement('div');
    d.className = 'gate buy show-dlg share-dlg alert-dlg'; d.hidden = true;
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'Settings');
    d.innerHTML = `<div class="gate-card"><button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2>Email subscriptions</h2>
      <div class="sh-body"><p class="al-intro">Choose what we email to <b data-me></b>.</p>
        <h3>News</h3><label class="check al-news"><input type="checkbox" data-news> <span>Email me news and announcements</span></label>
        <h3>New albums</h3>
        <div data-have></div>
        <h3 data-head></h3>
        <div class="cs-filters">${KEYS.map((k) => `<label>${TITLES[k]}<button type="button" class="ms-btn" data-ms="${k}"></button></label>`).join('')}</div>
        <p class="al-now" aria-live="polite">We'll email you about: <b data-now></b></p></div>
      <div class="error" data-err role="alert"></div>
      <div class="so-foot"><button type="button" class="btn" data-stop hidden>Cancel</button><button type="button" class="btn primary" data-save></button></div></div>`;
    document.body.append(d);
    q('[data-news]').addEventListener('change', async (e) => {
      const box = e.target, on = box.checked;
      box.disabled = true; err('');
      try { take(await sendJson('/api/alerts-news', 'PUT', { on })); notice(on ? "You're subscribed to news." : 'News is off.'); } catch (x) { err(x.message); }
      finally { box.checked = news; box.disabled = false; }
    });
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
    addEventListener('keydown', (e) => {
      if (d.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopImmediatePropagation();
    }, true);
    d.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.matches('[data-x]')) close();
      else if (b.dataset.ms) pick(b);
      else if (b.dataset.edit) { const a = alerts.find((x) => x.id === b.dataset.edit); if (a) { editing = a.id; now = { ...blank(), ...structuredClone(a.filters) }; full.clear(); err(''); draw(); q('[data-ms]').focus(); } }
      else if (b.dataset.remove) change(b, `/api/alerts/${encodeURIComponent(b.dataset.remove)}`, 'DELETE', null, 'Removed.');
      else if (b.matches('[data-stop]')) { reset(); err(''); draw(); }
      else if (b.matches('[data-save]')) change(b, editing ? `/api/alerts/${encodeURIComponent(editing)}` : '/api/alerts', editing ? 'PUT' : 'POST', { filters: now }, editing ? 'Changed.' : "You're subscribed. We'll email you when a new album matches.");
    });
  }
  const take = (r) => { alerts = r.alerts; news = r.news; q('[data-news]').checked = news; };
  const reset = () => { editing = ''; now = blank(); full.clear(); };
  async function change(b, url, method, body, done) {
    b.disabled = true; err('');
    try {
      const gone = b.dataset.remove;
      take(await sendJson(url, method, ...(body ? [body] : [])));
      if (!gone || gone === editing) reset();
      draw(); notice(done);
      if (gone) q('[data-x]').focus();
    } catch (x) { err(x.message); } finally { b.disabled = false; }
  }
  // Each list shows what the site's albums have, given the other choices.
  function choices(k) {
    const n = new Map(), names = new Map(), add = (v, by) => { const key = low(v); if (!key || (k === 'team' && ALL.test(key))) return; if (!names.has(key)) names.set(key, v); n.set(key, (n.get(key) || 0) + by); };
    for (const l of app.links()) if (fits(l, now, k)) for (const v of app.valuesOf(l, k)) add(v, 1);
    if (k === 'team' && KEYS.every((x) => x === k || !now[x].length)) for (const t of app.teams()) add(t, 0);
    for (const v of now[k]) { add(v, 0); names.set(low(v), v); } // spelled the way it was picked, so its tick shows
    return [...names].map(([key, value]) => ({ value, note: n.get(key) })).sort((a, b) => a.value.localeCompare(b.value));
  }
  function pick(b) {
    const k = b.dataset.ms, options = choices(k);
    app.openMulti({ anchor: () => q(`[data-ms="${k}"]`), title: TITLES[k], options, selectAll: true, values: full.has(k) ? options.map((o) => o.value) : now[k],
      onChange: (v, all) => { now[k] = all ? [] : v; if (all) full.add(k); else full.delete(k); paint(); } });
  }
  function paint() {
    for (const b of d.querySelectorAll('[data-ms]')) app.paintMulti(b, TITLES[b.dataset.ms], now[b.dataset.ms], FACETS[b.dataset.ms].all);
    q('[data-now]').textContent = text(now);
  }
  function draw() {
    q('[data-have]').innerHTML = alerts.length ? `<ul class="sh-list">${alerts.map((a) => `<li${a.id === editing ? ' class="on"' : ''}><span class="sh-what">${esc(text(a.filters))}</span>
      <span class="sh-act"><button type="button" class="link-btn" data-edit="${esc(a.id)}" aria-label="Change ${esc(text(a.filters))}">Change</button><button type="button" class="link-btn" data-remove="${esc(a.id)}" aria-label="Remove ${esc(text(a.filters))}">Remove</button></span></li>`).join('')}</ul>` : '';
    q('[data-head]').textContent = editing ? 'Change this one' : alerts.length ? 'Add another' : '';
    q('[data-save]').textContent = editing ? 'Save changes' : 'Subscribe';
    q('[data-stop]').hidden = !editing;
    paint();
  }
  async function open() {
    if (!d) build();
    back = document.activeElement; alerts = []; news = false; q('[data-news]').checked = false; reset(); err('');
    q('[data-me]').textContent = app.me();
    draw(); d.hidden = false; q('[data-x]').focus();
    const wait = [q('[data-save]'), q('[data-news]')]; for (const x of wait) x.disabled = true;
    try { take(await sendJson('/api/alerts', 'GET')); draw(); for (const x of wait) x.disabled = false; } catch (x) { err(x.message); }
  }
  return { open };
} };

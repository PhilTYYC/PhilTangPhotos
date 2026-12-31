/* Phil Tang Photos: sharing a collection. The receiver is asked the next time they open the site and gets a copy if they
   accept; the sender is told the answer the next time they open it. Server side: /api/shares in src/index.js. */
window.PtpShare = { create(app) {
  const { esc, notice, sendJson } = app;
  const many = (n) => `${n} file${n === 1 ? '' : 's'}`;
  const who = (e) => (e === 'admin' ? 'Phil Tang Photos' : e);
  function dialog(title, body) {
    const d = document.createElement('div');
    d.className = 'gate buy show-dlg share-dlg'; d.hidden = true;
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', title);
    d.innerHTML = `<div class="gate-card"><button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button><h2>${esc(title)}</h2>
      ${body}<div class="error" data-err role="alert"></div></div>`;
    document.body.append(d);
    let back = null, onClose = null;
    const q = (s) => d.querySelector(s);
    const close = () => { if (d.hidden) return; d.hidden = true; back?.focus?.(); onClose?.(); };
    q('[data-x]').addEventListener('click', close);
    d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
    // Before the page's own keys: arrows here don't change the photo underneath.
    addEventListener('keydown', (e) => {
      if (d.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopImmediatePropagation();
    }, true);
    return { d, q, close, err: (t) => { q('[data-err]').textContent = t; },
      open(closed) { back = document.activeElement; onClose = closed; q('[data-err]').textContent = ''; d.hidden = false; } };
  }

  // ---- sending
  let send = null, list = null;
  const STATES = { pending: 'Waiting for an answer', accepted: 'Accepted', declined: 'Declined' };
  async function paintSent() {
    const mine = list, rows = await sendJson('/api/shares?' + new URLSearchParams({ list: mine.id }), 'GET');
    if (list !== mine) return;
    send.q('[data-sent]').innerHTML = rows.length ? `<h3>Shared with</h3><ul class="sh-list">${rows.map((r) => `<li><span class="sh-what"><b>${esc(r.to)}</b><small class="sh-${esc(r.state)}">${esc(STATES[r.state] || r.state)}</small></span>
      ${r.state === 'pending' ? `<button type="button" class="link-btn" data-cancel="${esc(r.id)}" aria-label="Cancel sharing with ${esc(r.to)}">Cancel</button>` : ''}</li>`).join('')}</ul>` : '';
  }
  function openSend(l) { // { id, name, subs: how many are inside it }
    if (!send) {
      send = dialog('Share this collection', `<p data-intro></p>
        <form class="sh-form" data-form novalidate><label>Their email address<input type="email" name="email" autocomplete="off" maxlength="254" required></label><button class="btn primary" type="submit">Share</button></form>
        <p class="so-note">They must sign in with this email address. No email is sent.</p><div data-sent></div>`);
      const form = send.q('[data-form]');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const email = form.elements.email.value.trim(), btn = form.querySelector('button');
        send.err('');
        if (!email) return form.elements.email.focus();
        btn.disabled = true;
        form.elements.email.blur(); // puts a phone's keyboard away
        try {
          const r = await sendJson('/api/shares', 'POST', { id: list.id, email });
          form.reset();
          notice(`Shared with ${r.to}. They will be asked the next time they open the site.`);
          await paintSent();
        } catch (x) { send.err(x.message); } finally { btn.disabled = false; }
      });
      send.d.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-cancel]');
        if (!b) return;
        b.disabled = true; send.err('');
        try { await sendJson(`/api/shares/${encodeURIComponent(b.dataset.cancel)}`, 'DELETE'); } catch (x) { send.err(x.message); }
        paintSent().catch(() => {});
      });
    }
    list = l;
    send.q('[data-intro]').innerHTML = `<b>${esc(l.name)}</b>: the next time they open the site, they are asked whether they want it. If they accept, they get their own copy, and you are told their answer.${l.subs ? ` ${l.subs === 1 ? 'The sub collection in it goes' : `The ${l.subs} sub collections in it go`} with it.` : ''}`;
    send.q('[data-sent]').innerHTML = '';
    send.q('[data-form]').reset();
    send.open();
    send.q('input').focus();
    paintSent().catch((x) => send.err(x.message));
  }

  // ---- receiving, and the answers to what was sent
  let box = null, shares = new Map(); // offers on screen: id -> { about, have: their own collection with that name }
  const size = (s) => `${many(s.n)}${s.subs ? ` · ${s.subs} sub collection${s.subs === 1 ? '' : 's'}` : ''}`;
  async function check() {
    let got;
    try { const r = await fetch('/api/shares'); if (!r.ok) return; got = await r.json(); } catch { return; } // asked again next time
    if (!got.incoming.length && !got.answers.length) return;
    if (!box) {
      box = dialog('Shared collections', '<div class="sh-body" data-body></div>');
      box.d.addEventListener('click', async (e) => {
        const open = e.target.closest('[data-open]');
        if (open) { box.close(); return app.openList(open.dataset.open); }
        const b = e.target.closest('[data-answer]');
        if (!b) return;
        const li = b.closest('li'), act = li.querySelector('.sh-act'), small = li.querySelector('small'), say = b.dataset.answer;
        const share = shares.get(li.dataset.id), btns = [...act.children];
        const buttons = (text, list) => {
          small.textContent = text;
          act.innerHTML = list.map(([v, t, cls = '']) => `<button type="button" class="btn${cls}" data-answer="${v}">${esc(t)}</button>`).join('');
          act.querySelector('.btn:not(.danger)').focus(); // never on Replace: Enter pressed twice must not empty a collection
        };
        // They already have one with this name: what to do with it. Replacing asks once more.
        const choose = () => buttons(`You already have a collection named “${share.have.name}” (${size(share.have)}).`,
          [['merge', 'Add to mine', ' primary'], ['replace?', 'Replace mine'], ['new', 'Keep both'], ['back', 'Back']]);
        box.err('');
        if (say === 'choose') return choose();
        if (say === 'back') return buttons(share.about, [['yes', 'Accept', ' primary'], ['no', 'Decline']]);
        if (say === 'replace?') return buttons(`Replace what is in your “${share.have.name}” (${size(share.have)}) with these ${many(share.have.incoming)}? This can't be undone.`, [['replace', 'Replace', ' danger'], ['choose', 'Back']]);
        btns.forEach((x) => { x.disabled = true; });
        try {
          const accept = say !== 'no';
          const r = await sendJson(`/api/shares/${encodeURIComponent(li.dataset.id)}/answer`, 'POST', { accept, mode: say === 'yes' ? 'ask' : say });
          if (r.choose) { share.have = r.choose; return choose(); }
          act.innerHTML = accept ? `<button type="button" class="btn" data-open="${esc(r.id)}">Open</button>` : '';
          small.textContent = !accept ? 'Declined' : r.mode === 'replace' ? `Replaced your “${r.name}”`
            : r.mode === 'merge' ? (r.files ? `Added ${r.files} new file${r.files === 1 ? '' : 's'} to your “${r.name}”` : `Your “${r.name}” already had all of these files`)
            : `Added to your collections as “${r.name}”`;
          (act.firstElementChild || box.q('[data-x]')).focus();
          if (accept) await app.loadLists();
        } catch (x) {
          box.err(x.message);
          btns.forEach((y) => { y.disabled = false; });
          if (x.status === 404) { act.innerHTML = ''; small.textContent = 'No longer available'; }
        }
      });
    }
    const about = (s) => `${size(s)} · from ${who(s.from)}`;
    shares = new Map(got.incoming.map((s) => [s.id, { about: about(s) }]));
    box.q('[data-body]').innerHTML = (got.incoming.length ? `<h3>Shared with you</h3><ul class="sh-list">${got.incoming.map((s) => `<li data-id="${esc(s.id)}"><span class="sh-what"><b>${esc(s.name)}</b><small>${esc(about(s))}</small></span>
        <span class="sh-act"><button type="button" class="btn primary" data-answer="yes" aria-label="Accept ${esc(s.name)}">Accept</button><button type="button" class="btn" data-answer="no" aria-label="Decline ${esc(s.name)}">Decline</button></span></li>`).join('')}</ul>
        <p class="so-note">Accept adds your own copy to your collections. Close this window to decide later.</p>` : '')
      + (got.answers.length ? `<ul class="sh-list sh-answers">${got.answers.map((s) => `<li><span class="sh-what"><b>${esc(s.name)}</b><small class="sh-${esc(s.state)}">${esc(s.to)} ${s.state === 'accepted' ? 'accepted it' : 'declined it'}</small></span></li>`).join('')}</ul>` : '');
    // An answer counts as seen once this window is closed.
    box.open(() => { if (got.answers.length) sendJson('/api/shares/seen', 'POST', { ids: got.answers.map((s) => s.id) }).catch(() => {}); app.closed?.(); });
    box.q('[data-x]').focus();
  }
  return { openSend, check };
} };

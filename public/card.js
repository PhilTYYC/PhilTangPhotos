/* Phil Tang Photos: a trading card of the open photo, for every visitor. It is designed on the preview (with the watermark
   where the visitor has it) and made from the original, which counts as a download of that photo. Everything is drawn on
   this device: the name and the other words on the card are never sent to the site. */
window.PtpCard = { create({ notice, allowed, cost, downloaded, unmarked, log, who }) {
  const SHORT = 1500, LONG = 2100; // pixels: 2.5 × 3.5 inches at 600 per inch
  const RAW = /\.(cr2|cr3|nef|arw|dng|raf|orf|rw2|tiff?)$/i;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v)), sizeOf = (p) => [p.naturalWidth || p.width, p.naturalHeight || p.height];
  const icon = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">${d}</svg>`;
  const COLOURS = [['#b3122a', '#f4f4f4', 'Red and white'], ['#12306b', '#f2b632', 'Navy and gold'], ['#0b6b3a', '#f4f4f4', 'Green and white'], ['#111317', '#f2b632', 'Black and gold'],
    ['#1668c7', '#f4f4f4', 'Blue and white'], ['#5b2a86', '#f2b632', 'Purple and gold'], ['#e2691b', '#15171b', 'Orange and black'], ['#7a1230', '#9fc6e8', 'Maroon and sky blue']];
  const SANS = '"HelveticaNeue-CondensedBlack", Impact, "Roboto Condensed", "sans-serif-condensed", "Arial Narrow", sans-serif', PLAIN = '"Segoe UI", -apple-system, Roboto, sans-serif', SERIF = 'Rockwell, "Roboto Slab", Georgia, serif';

  // ---- drawing. A card is 1000 units on its short side; W and H are its size in units.
  const rgb = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const light = (c) => { const [r, g, b] = rgb(c); return r * 0.3 + g * 0.59 + b * 0.11 > 150; };
  const ink = (c) => (light(c) ? '#15161a' : '#ffffff');
  const mix = (c, to, k) => { const b = rgb(to); return `rgb(${rgb(c).map((v, i) => Math.round(v + (b[i] - v) * k)).join(',')})`; };
  const apart = (a, b) => { const x = rgb(a), y = rgb(b); return x.reduce((s, v, i) => s + Math.abs(v - y[i]), 0) > 120; };
  // One line of text, made smaller until it fits. y: its middle.
  function line(g, text, x, y, room, size, { font = SANS, weight = '', colour = '#fff', align = 'left', edge = '' } = {}) {
    if (!text) return;
    const set = (s) => { g.font = `${weight} ${s}px ${font}`; };
    set(size);
    const k = Math.min(1, room / g.measureText(text).width);
    set(size * k);
    g.textAlign = align; g.textBaseline = 'middle';
    if (edge) { g.lineJoin = 'round'; g.lineWidth = size * k * 0.14; g.strokeStyle = edge; g.strokeText(text, x, y, room); }
    g.fillStyle = colour; g.fillText(text, x, y, room);
  }
  const shape = (g, points, colour) => { g.beginPath(); points.forEach(([x, y], i) => g[i ? 'lineTo' : 'moveTo'](x, y)); g.closePath(); g.fillStyle = colour; g.fill(); };
  const round = (g, x, y, w, h, r) => { g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); };
  const credit = (g, x, y, colour, align = 'center') => line(g, 'PHILTANGPHOTOS.CA', x, y, 400, 22, { font: PLAIN, weight: '600', colour, align });
  // The season or year: a label in the top right corner, its right and top edges at x, y.
  function year(g, text, x, y, back, colour, { font = SANS, weight = '', rim = '' } = {}) {
    if (!text) return;
    g.font = `${weight} 66px ${font}`;
    const w = Math.min(400, g.measureText(text).width) + 48, h = 92;
    if (rim) { g.fillStyle = rim; g.fillRect(x - w - 7, y, w + 7, h + 7); }
    g.fillStyle = back; g.fillRect(x - w, y, w, h);
    line(g, text, x - w / 2, y + h / 2 + 3, w - 48, 66, { font, weight, colour, align: 'center' });
  }
  // Where the team's logo can go: below the year at the top right, and clear of the number and the words.
  const SPOTS = { tl: 'Top left', tr: 'Top right', bl: 'Bottom left', br: 'Bottom right' };
  // Each style: where the team's logo goes, in room(): the size of the square it fits in, its distance from the sides and the
  // top, its top under the year, and its bottom on the left and the right; where the photo goes, what is under it and what is over it. t: { title, sub (team and position), num, year }.
  const STYLES = {
    classic: { name: 'Classic', logo: (H, t) => ({ size: 200, side: 68, top: 68, year: 166, left: H - 272, right: H - 272 }), photo: (W, H) => [44, 44, W - 88, H - 290],
      under(g, W, H) { g.fillStyle = '#fbfaf6'; g.fillRect(0, 0, W, H); },
      over(g, W, H, c, t) {
        const y = H - 246, h = 170, n = t.num ? 210 : 0;
        g.fillStyle = c.main; g.fillRect(44, y, W - 88, h);
        g.fillStyle = c.second; g.fillRect(44, y, W - 88, 12);
        if (n) { shape(g, [[44, y], [44 + n + 36, y], [44 + n, y + h], [44, y + h]], c.second); line(g, t.num, 44 + n / 2 + 4, y + h / 2 + 6, n - 30, 130, { colour: ink(c.second), align: 'center' }); }
        const x = 44 + (n ? n + 50 : 36), room = W - 44 - 34 - x;
        line(g, t.title, x, y + (t.sub ? 68 : 94), room, 84, { colour: ink(c.main) });
        line(g, t.sub, x, y + 134, room, 46, { font: PLAIN, weight: '600', colour: ink(c.main) });
        year(g, t.year, W - 44, 44, c.main, ink(c.main), { rim: c.second });
        credit(g, W / 2, H - 38, '#77787d');
      } },
    bold: { name: 'Bold', logo: (H, t) => ({ size: 210, side: 26, top: 26, year: 122, left: H - 424, right: H - (t.num ? 526 : 352) }), photo: (W, H) => [0, 0, W, H - 130],
      under(g, W, H, c) { g.fillStyle = c.main; g.fillRect(0, 0, W, H); },
      over(g, W, H, c, t) {
        shape(g, [[0, H - 400], [W, H - 300], [W, H], [0, H]], c.second);
        shape(g, [[0, H - 366], [W, H - 266], [W, H], [0, H]], c.main);
        shape(g, [[0, 0], [230, 0], [0, 230]], c.main); shape(g, [[252, 0], [276, 0], [0, 276], [0, 252]], c.second);
        if (t.num) line(g, t.num, W - 44, H - 385, 330, 240, { colour: c.second, align: 'right', edge: mix(c.main, '#000000', 0.35) });
        line(g, t.title, 50, H - 184, W - 100, 124, { colour: ink(c.main) });
        line(g, t.sub, 52, H - 92, W - 104, 54, { font: PLAIN, weight: '700', colour: apart(c.main, c.second) ? c.second : ink(c.main) });
        year(g, t.year, W, 0, c.main, ink(c.main), { rim: c.second });
        credit(g, 52, H - 32, ink(c.main), 'left');
      } },
    full: { name: 'Full photo', logo: (H, t) => ({ size: 200, side: 66, top: 66, year: 164, left: H - 298, right: H - 298 }), photo: (W, H) => [0, 0, W, H],
      under() {},
      over(g, W, H, c, t) {
        const s = g.createLinearGradient(0, H - 560, 0, H); s.addColorStop(0, 'rgba(0,0,0,0)'); s.addColorStop(0.6, 'rgba(0,0,0,.62)'); s.addColorStop(1, 'rgba(0,0,0,.88)');
        g.fillStyle = s; g.fillRect(0, H - 560, W, 560);
        g.strokeStyle = c.main; g.lineWidth = 30; g.strokeRect(15, 15, W - 30, H - 30);
        g.strokeStyle = c.second; g.lineWidth = 5; g.strokeRect(40, 40, W - 80, H - 80);
        if (t.num) line(g, `#${t.num}`, W / 2, H - 326, 400, 84, { colour: '#fff', align: 'center' });
        line(g, t.title, W / 2, H - 218, W - 160, 124, { align: 'center' });
        g.fillStyle = c.main; g.fillRect(W / 2 - 90, H - 150, 90, 8); g.fillStyle = c.second; g.fillRect(W / 2, H - 150, 90, 8);
        line(g, t.sub, W / 2, H - 106, W - 180, 50, { font: PLAIN, weight: '600', align: 'center' });
        year(g, t.year, W - 42, 42, c.main, ink(c.main), { rim: c.second });
        credit(g, W / 2, H - 60, 'rgba(255,255,255,.75)');
      } },
    retro: { name: 'Retro', logo: (H, t) => ({ size: 180, side: 112, top: t.year ? 164 : 112, year: 164, left: H - 312, right: H - (t.num ? 424 : 312) }), photo: (W, H) => [70, 70, W - 140, H - 340],
      under(g, W, H) { g.fillStyle = '#f0e3c4'; g.fillRect(0, 0, W, H); },
      over(g, W, H, c, t) {
        round(g, 70, 70, W - 140, H - 340, 60); g.strokeStyle = c.main; g.lineWidth = 16; g.stroke();
        round(g, 54, 54, W - 108, H - 308, 74); g.strokeStyle = mix(c.second, '#8a6a34', 0.25); g.lineWidth = 8; g.stroke();
        line(g, t.title, W / 2, H - 178, W - 150, 104, { font: SERIF, weight: '700', colour: light(c.main) ? '#3a2b18' : c.main, align: 'center' });
        line(g, t.sub, W / 2, H - 98, W - 170, 52, { font: SERIF, weight: '400', colour: '#4a3a24', align: 'center' });
        if (t.year) { // on a plate that hangs from the top of the frame
          g.font = `700 64px ${SERIF}`;
          const w = Math.min(420, g.measureText(t.year).width) + 64;
          round(g, W / 2 - w / 2, 44, w, 100, 18); g.fillStyle = c.main; g.fill(); g.lineWidth = 8; g.strokeStyle = '#f0e3c4'; g.stroke();
          line(g, t.year, W / 2, 97, w - 64, 64, { font: SERIF, weight: '700', colour: ink(c.main), align: 'center' });
        }
        credit(g, W / 2, H - 42, '#8a7753');
        if (t.num) { const x = W - 150, y = H - 318; g.beginPath(); g.arc(x, y, 82, 0, 7); g.fillStyle = c.main; g.fill(); g.lineWidth = 8; g.strokeStyle = '#f0e3c4'; g.stroke(); line(g, t.num, x, y + 4, 120, 92, { font: SERIF, weight: '700', colour: ink(c.main), align: 'center' }); }
      }, radius: 60 },
    foil: { name: 'Foil', logo: (H, t) => ({ size: 180, side: 84, top: 84, num: 266, year: 186, left: H - 330, right: H - 330 }), photo: (W, H) => [64, 64, W - 128, H - 128],
      under(g, W, H, c) {
        const s = g.createLinearGradient(0, 0, W, H), a = mix(c.second, '#ffffff', 0.65), b = mix(c.second, '#000000', 0.38);
        [b, c.second, a, c.second, b, c.second, a, c.second, b].forEach((v, i) => s.addColorStop(i / 8, v));
        g.fillStyle = s; g.fillRect(0, 0, W, H);
      },
      over(g, W, H, c, t) {
        g.strokeStyle = mix(c.main, '#000000', 0.2); g.lineWidth = 10; g.strokeRect(64, 64, W - 128, H - 128);
        const y = H - 300, h = 186, s = g.createLinearGradient(0, y, 0, y + h); s.addColorStop(0, mix(c.main, '#ffffff', 0.14)); s.addColorStop(1, mix(c.main, '#000000', 0.3));
        shape(g, [[34, y + 24], [64, y - 6], [W - 64, y - 6], [W - 34, y + 24], [W - 34, y + h - 24], [W - 64, y + h + 6], [64, y + h + 6], [34, y + h - 24]], mix(c.second, '#ffffff', 0.3));
        shape(g, [[42, y + 28], [68, y + 2], [W - 68, y + 2], [W - 42, y + 28], [W - 42, y + h - 28], [W - 68, y + h - 2], [68, y + h - 2], [42, y + h - 28]], s);
        line(g, t.title, W / 2, y + (t.sub ? 70 : 94), W - 190, 96, { colour: ink(c.main), align: 'center' });
        line(g, t.sub, W / 2, y + 142, W - 200, 48, { font: PLAIN, weight: '600', colour: ink(c.main), align: 'center' });
        if (t.num) { const x = 156, m = 156; g.beginPath(); for (let i = 0; i < 6; i++) { const a = Math.PI / 3 * i + Math.PI / 6; g[i ? 'lineTo' : 'moveTo'](x + 92 * Math.cos(a), m + 92 * Math.sin(a)); } g.closePath(); g.fillStyle = c.main; g.fill(); g.lineWidth = 9; g.strokeStyle = mix(c.second, '#ffffff', 0.3); g.stroke(); line(g, t.num, x, m + 4, 116, 92, { colour: ink(c.main), align: 'center' }); }
        year(g, t.year, W - 64, 64, c.main, ink(c.main), { rim: mix(c.second, '#ffffff', 0.3) });
        credit(g, W / 2, H - 31, ink(c.second));
      } },
  };
  function words() {
    const v = (k) => S.text[k].trim(), name = v('name').toUpperCase(), team = v('team');
    return { title: name || team.toUpperCase(), sub: [name ? team : '', v('pos')].filter(Boolean).join('  ·  '), num: v('num').replace(/^#/, ''), year: v('year') };
  }
  const units = () => (S.wide ? [1400, 1000] : [1000, 1400]);
  // The part of the photo that fills its place, kept inside the photo.
  function view(pic, w, h) {
    const [pw, ph] = sizeOf(pic), k = Math.max(w / pw, h / ph) * S.zoom, sw = w / k, sh = h / k;
    S.x = clamp(S.x, sw / 2 / pw, 1 - sw / 2 / pw); S.y = clamp(S.y, sh / 2 / ph, 1 - sh / 2 / ph);
    return { sx: S.x * pw - sw / 2, sy: S.y * ph - sh / 2, sw, sh };
  }
  function render(canvas, pic, w, h) {
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext('2d'), [W, H] = units(), st = STYLES[S.style], c = { main: S.main, second: S.second };
    g.scale(w / W, h / H); g.imageSmoothingQuality = 'high';
    st.under(g, W, H, c);
    const [x, y, pw, ph] = st.photo(W, H), v = view(pic, pw, ph);
    g.save();
    if (st.radius) round(g, x, y, pw, ph, st.radius); else { g.beginPath(); g.rect(x, y, pw, ph); }
    g.clip(); g.drawImage(pic, v.sx, v.sy, v.sw, v.sh, x, y, pw, ph); g.restore();
    const t = words(), logo = logoUsed()?.img;
    st.over(g, W, H, c, t);
    if (logo?.ready) { // with a soft white edge, so that it stands out from its own colour
      const at = st.logo(H, t), room = at.size, [iw, ih] = sizeOf(logo), s = room / Math.max(iw, ih), left = S.spot[1] === 'l';
      const lx = left ? at.side : W - at.side - room, ly = S.spot[0] === 'b' ? at[left ? 'left' : 'right'] - room : left ? (t.num && at.num) || at.top : t.year ? at.year : at.top;
      g.save(); g.shadowColor = 'rgba(255,255,255,.85)'; g.shadowBlur = 9 * w / W;
      for (let n = 0; n < 2; n++) g.drawImage(logo, lx + (room - iw * s) / 2, ly + (room - ih * s) / 2, iw * s, ih * s);
      g.restore();
    }
  }
  // ---- the logos of the team typed (src/logos.js). S.logo: the name of the one chosen, '' for none; otherwise the team's first.
  let logoList = null, logos = [];
  const logoImages = new Map();
  const teamLogos = () => { const team = S.text.team.trim().toLowerCase(); return (team && logos.find((x) => x.team.toLowerCase() === team)?.logos) || []; };
  function logoUsed() {
    const l = S.logo === '' ? null : teamLogos().find((x) => x.name === S.logo) || teamLogos()[0];
    if (!l) return null;
    if (!logoImages.has(l.url)) {
      const img = new Image();
      img.done = new Promise((r) => { img.onload = () => { img.ready = true; r(); if (S) draw(); }; img.onerror = () => { logoImages.delete(l.url); r(); }; });
      img.src = l.url; logoImages.set(l.url, img);
    }
    return { ...l, img: logoImages.get(l.url) };
  }
  async function loadLogos() {
    logoList ||= fetch('/api/team-logos').then((r) => (r.ok ? r.json() : Promise.reject(new Error('no logos'))));
    try { logos = (await logoList).map((t) => ({ team: t.team, logos: t.logos.map((l) => ({ name: l.name, url: '/api/team-logos/file?' + new URLSearchParams({ t: t.folder, n: l.name, v: l.v }) })) })); if (S) draw(); } catch { logoList = null; } // none to choose from
  }
  let shownLogos = '';
  function drawLogos() {
    const list = teamLogos(), used = logoUsed()?.url || '', key = JSON.stringify(list);
    q('[data-logos]').hidden = !list.length;
    if (key !== shownLogos) {
      shownLogos = key;
      q('.cd-logos').innerHTML = '<button type="button" class="btn" data-logo="">No logo</button>';
      q('.cd-logos').prepend(...list.map((l, i) => { const b = document.createElement('button'), p = new Image(); b.type = 'button'; b.className = 'cd-logo'; b.dataset.logo = l.name; b.dataset.url = l.url; b.title = l.name.replace(/\.[^.]+$/, ''); b.setAttribute('aria-label', `Logo ${i + 1}: ${b.title}`); p.alt = ''; p.src = l.url; b.append(p); return b; }));
    }
    for (const b of all('[data-logo]')) b.setAttribute('aria-pressed', String((b.dataset.url || '') === used));
    q('.cd-spots').hidden = !used;
    for (const b of all('[data-spot]')) b.setAttribute('aria-pressed', String(b.dataset.spot === S.spot));
  }

  // ---- the window
  let d = null, S = null, token = 0, back = null, raf = 0; // S: the card being made
  const q = (s) => d.querySelector(s), all = (s) => [...d.querySelectorAll(s)];
  const say = (t, bad) => { const s = q('.ed-status'); s.textContent = t; s.hidden = !t; s.classList.toggle('bad', Boolean(bad)); };
  const hex = (v, or) => (/^#[0-9a-f]{6}$/i.test(v) ? v : or);
  const touch = () => matchMedia('(pointer: coarse)').matches;
  // The colours and style are kept for the next card. The words only until this tab is closed, so a trip to the payment page doesn't lose them.
  const read = (store, k) => { try { return JSON.parse(window[store].getItem(k)) || {}; } catch { return {}; } };
  const keep = (store, k, v) => { try { window[store].setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };
  function remember() {
    const { style, wide, main, second, spot, x, y, zoom, text, logo } = S;
    keep('localStorage', 'ptp_card_style', { style, wide, main, second, spot });
    keep('sessionStorage', 'ptp_card', { key: S.key, x, y, zoom, text, logo });
  }
  // ---- saved profiles: the words and the look of a card, for the next photo of the same player. Kept in this browser, per
  // visitor, like saved faces. The sport is filled in from the album and isn't on the card. The season isn't part of it: that comes from each photo's album.
  const PROFILES = 'ptp_card_profiles', MOST = 40, PARTS = ['name', 'num', 'pos', 'team', 'sport'], LOOK = ['style', 'wide', 'main', 'second', 'logo', 'spot'];
  const profiles = () => { const l = read('localStorage', PROFILES)[who()]; return Array.isArray(l) ? l.filter((p) => p && typeof p.name === 'string') : []; };
  const sameOne = (a, b) => ['name', 'team', 'sport'].every((k) => (a[k] || '').trim().toLowerCase() === (b[k] || '').trim().toLowerCase()); // one player can have a profile for each team and sport
  const current = () => ({ ...Object.fromEntries(PARTS.map((k) => [k, S.text[k].trim()])), ...Object.fromEntries(LOOK.map((k) => [k, S[k]])) });
  const putProfiles = (list) => { try { localStorage.setItem(PROFILES, JSON.stringify({ ...read('localStorage', PROFILES), [who()]: list })); return true; } catch { return false; } };
  function saveProfile() {
    const p = current(), list = profiles(), at = list.findIndex((x) => sameOne(x, p));
    if (!p.name) { q('[data-t=name]').focus(); return say('Type a name first.', true); }
    if (at < 0 && list.length >= MOST) return say(`You can save up to ${MOST} profiles. Delete one first.`, true);
    if (at < 0) list.push(p); else list[at] = p;
    if (!putProfiles(list)) return say('This browser does not allow saving. It may be in private mode.', true);
    draw(); say(at < 0 ? `Saved ${p.name}. Pick the profile on any other photo.` : `Updated ${p.name}.`);
  }
  function useProfile(p) {
    for (const k of PARTS) S.text[k] = String(p[k] || '');
    if (Object.hasOwn(STYLES, p.style)) S.style = p.style;
    S.logo = typeof p.logo === 'string' ? p.logo : undefined; S.spot = Object.hasOwn(SPOTS, p.spot) ? p.spot : 'tl';
    S.wide = Boolean(p.wide); S.main = hex(p.main, S.main); S.second = hex(p.second, S.second);
    for (const i of all('[data-t]')) i.value = S.text[i.dataset.t];
    changed();
  }
  let listed = '';
  function drawProfiles() {
    const here = (p) => (p.sport || '').toLowerCase() === (S.it.sport || '').toLowerCase(), list = profiles().sort((a, b) => here(b) - here(a) || a.name.localeCompare(b.name)), // this album's sport first
       now = current(), mine = list.find((p) => sameOne(p, now)), key = JSON.stringify([list, mine?.name, mine?.team, mine?.sport]);
    const b = q('[data-keep]'), same = mine && [...PARTS, ...LOOK].every((k) => (k === 'spot' ? mine[k] || 'tl' : mine[k]) === now[k]);
    b.textContent = same ? 'Profile saved' : mine ? 'Update profile' : 'Save profile'; b.disabled = Boolean(same);
    if (key === listed) return; // unchanged: keeps the focus where it is
    listed = key;
    q('[data-profiles]').hidden = !list.length;
    q('.cd-people').replaceChildren(...list.map((p) => {
      const box = document.createElement('span'), use = document.createElement('button'), del = document.createElement('button');
      box.className = 'cd-person'; use.type = del.type = 'button';
      use.textContent = p.name; use.setAttribute('aria-pressed', String(p === mine));
      const about = [p.team, p.sport].filter(Boolean).join(' · ');
      if (about) { const t = document.createElement('small'); t.textContent = about; use.append(t); }
      use.addEventListener('click', () => useProfile(p));
      del.textContent = '×'; del.title = 'Delete this profile'; del.setAttribute('aria-label', `Delete the profile of ${[p.name, about].filter(Boolean).join(', ')}`);
      del.addEventListener('click', () => { if (!confirm(`Delete the profile of ${p.name}${about ? ` (${about})` : ''}?`)) return; putProfiles(profiles().filter((x) => !sameOne(x, p))); draw(); say('Profile deleted.'); });
      box.append(use, del);
      return box;
    }));
  }
  const FIELDS = [['name', 'Name', 40, 'wide'], ['num', 'Number', 4, ''], ['pos', 'Position', 30, ''], ['team', 'Team', 50, 'wide'], ['year', 'Season or year', 20, 'wide']];
  function build() {
    d = document.createElement('div');
    d.className = 'ed cd'; d.hidden = true;
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'Trading card');
    d.innerHTML = `<div class="ed-bar"><span class="ed-name">Trading card</span><button class="btn" type="button" data-share hidden>Share card</button><button class="btn primary" type="button" data-save>Save card</button><button class="btn icon-btn" type="button" data-x aria-label="Close" title="Close">${icon('<path d="M6 6l12 12M18 6 6 18"/>')}</button></div>
      <div class="ed-stage"><canvas aria-label="The card. Drag the photo to move it."></canvas></div>
      <div class="ed-side">
        <section data-profiles hidden><h3>Saved profiles</h3><div class="cd-people"></div></section>
        <section><h3>On the card</h3><div class="cd-fields">${FIELDS.map(([k, label, max, wide]) => `<label${wide ? ' class="wide"' : ''}>${label}<input type="text" data-t="${k}" maxlength="${max}" autocomplete="off"${k === 'team' ? ' list="cdTeams"' : ''}${k === 'num' ? ' inputmode="numeric"' : ''}></label>`).join('')}<datalist id="cdTeams"></datalist></div>
          <div class="cd-keep"><label>Sport (for the profile, not on the card)<input type="text" data-t="sport" maxlength="40" autocomplete="off"></label><button type="button" class="btn" data-keep>Save profile</button></div>
          <p class="hint">A profile is saved by name, team and sport, and keeps the number, position, style and colours too. All of it stays on this device and is never sent to the site.</p></section>
        <section data-logos hidden><h3>Team logo</h3><div class="cd-row cd-logos"></div><div class="cd-row cd-spots" role="group" aria-label="Where the logo goes">${Object.entries(SPOTS).map(([k, n]) => `<button type="button" class="btn" data-spot="${k}">${n}</button>`).join('')}</div></section>
        <section><h3>Style</h3><div class="cd-row">${Object.entries(STYLES).map(([k, s]) => `<button type="button" class="btn" data-style="${k}">${s.name}</button>`).join('')}</div></section>
        <section><h3>Colours</h3><div class="cd-row">${COLOURS.map(([a, b, n], i) => `<button type="button" class="cd-dot" data-colours="${i}" aria-label="${n}" title="${n}" style="background:linear-gradient(135deg,${a} 50%,${b} 50%)"></button>`).join('')}</div>
          <div class="cd-row cd-own"><label><input type="color" data-c="main">Main</label><label><input type="color" data-c="second">Second</label></div></section>
        <section><h3>Photo</h3><div class="cd-row"><button type="button" class="btn" data-wide="">Upright</button><button type="button" class="btn" data-wide="1">Sideways</button></div>
          <label class="ed-slider"><span>Zoom</span><output></output><input type="range" min="1" max="5" step="0.01" data-zoom aria-label="Zoom"></label><p class="hint">Drag the photo on the card to move it.</p></section>
        <p class="hint" data-cost></p></div>
      <div class="ed-status" role="status" hidden></div>`;
    document.body.append(d);
    const c = q('canvas'), pts = new Map(); let pinch = 0;
    c.addEventListener('pointerdown', (e) => { if (!S?.pic || S.busy) return; e.preventDefault(); document.activeElement?.blur?.(); c.setPointerCapture(e.pointerId); pts.set(e.pointerId, e); pinch = 0; });
    c.addEventListener('pointermove', (e) => {
      const p = pts.get(e.pointerId); if (!p || !S?.pic || S.busy) return;
      const r = c.getBoundingClientRect(), k = units()[0] / r.width, [, , w, h] = STYLES[S.style].photo(...units()), v = view(S.pic, w, h), [pw, ph] = sizeOf(S.pic), n = pts.size;
      S.x -= (e.clientX - p.clientX) / n * k * v.sw / w / pw; S.y -= (e.clientY - p.clientY) / n * k * v.sh / h / ph;
      pts.set(e.pointerId, e);
      if (n === 2) { const [a, b] = [...pts.values()], far = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); if (pinch) S.zoom = clamp(S.zoom * far / pinch, 1, 5); pinch = far; }
      changed();
    });
    for (const t of ['pointerup', 'pointercancel']) c.addEventListener(t, (e) => { pts.delete(e.pointerId); pinch = 0; });
    c.addEventListener('wheel', (e) => { if (!S?.pic || S.busy) return; e.preventDefault(); S.zoom = clamp(S.zoom * Math.exp(-e.deltaY / 800), 1, 5); changed(); }, { passive: false });
    d.addEventListener('input', (e) => {
      if (!S) return;
      const t = e.target, { t: field, c: colour } = t.dataset;
      if (field) S.text[field] = t.value; else if (colour) S[colour] = t.value; else if ('zoom' in t.dataset) S.zoom = Number(t.value); else return;
      changed();
    });
    d.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.dataset.t) e.target.blur(); }); // puts the phone's keyboard away
    d.addEventListener('click', (e) => {
      const b = e.target.closest('button'), s = b?.dataset;
      if (!b || !S) return;
      if ('x' in s) return close();
      if ('save' in s) return save();
      if ('share' in s) return share();
      if ('keep' in s) return saveProfile();
      if (b.closest('.cd-people')) return;
      if ('logo' in s) S.logo = s.logo;
      else if (s.spot) S.spot = s.spot;
      else if (s.style) S.style = s.style;
      else if (s.colours) [S.main, S.second] = COLOURS[s.colours];
      else if ('wide' in s) S.wide = Boolean(s.wide);
      changed();
    });
    addEventListener('keydown', (e) => { // not for the photo underneath
      if (!S || e.defaultPrevented) return;
      if (document.querySelector('.gate:not([hidden])')) { // the terms, or buying downloads, on top of the card
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); document.querySelector('.gate:not([hidden]) .buy-close')?.click(); } else if (/^Arrow/.test(e.key)) e.stopPropagation();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopPropagation();
    }, true);
    new ResizeObserver(() => { if (S) draw(); }).observe(q('.ed-stage'));
  }
  function changed() { S.made = null; if (!S.busy) say(''); remember(); draw(); }
  function draw() {
    drawProfiles(); drawLogos();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      if (!S) return;
      for (const b of all('[data-style]')) b.setAttribute('aria-pressed', String(b.dataset.style === S.style));
      for (const b of all('[data-wide]')) b.setAttribute('aria-pressed', String(Boolean(b.dataset.wide) === S.wide));
      for (const b of all('[data-colours]')) b.setAttribute('aria-pressed', String(COLOURS[b.dataset.colours][0] === S.main && COLOURS[b.dataset.colours][1] === S.second));
      for (const i of all('[data-c]')) i.value = S[i.dataset.c];
      q('[data-zoom]').value = S.zoom; q('output').textContent = `${S.zoom.toFixed(1)}×`;
      q('[data-save]').disabled = !S.pic || S.busy; q('[data-share]').hidden = !S.made;
      if (!S.pic) return;
      const [W, H] = units(), box = q('.ed-stage'), cs = getComputedStyle(box), dpr = Math.min(2, devicePixelRatio || 1);
      const k = Math.min((box.clientWidth - 2 * parseFloat(cs.paddingLeft)) / W, (box.clientHeight - 2 * parseFloat(cs.paddingTop)) / H), c = q('canvas');
      if (k <= 0) return;
      c.style.width = `${W * k}px`; c.style.height = `${H * k}px`;
      render(c, S.pic, Math.round(W * k * dpr), Math.round(H * k * dpr));
    });
  }

  /** it: { id, path, name, rev, teams: those to choose from, team, sport and year: filled in at first } */
  async function open(it) {
    if (S) return;
    if (!d) build();
    const mine = ++token, kept = read('localStorage', 'ptp_card_style'), key = `${it.id}|${it.path}`, last = read('sessionStorage', 'ptp_card'), same = last.key === key;
    S = { it, key, pic: null, busy: false, made: null, full: null, logo: same && typeof last.logo === 'string' ? last.logo : undefined, spot: Object.hasOwn(SPOTS, kept.spot) ? kept.spot : 'tl', style: Object.hasOwn(STYLES, kept.style) ? kept.style : 'classic', wide: Boolean(kept.wide), main: hex(kept.main, COLOURS[1][0]), second: hex(kept.second, COLOURS[1][1]),
      x: same && last.x || 0.5, y: same && last.y || 0.5, zoom: same && last.zoom || 1, text: { name: '', num: '', pos: '', team: it.team || '', year: it.year || '', sport: it.sport || '', ...(same ? last.text : {}) } };
    for (const i of all('[data-t]')) i.value = S.text[i.dataset.t];
    q('#cdTeams').replaceChildren(...it.teams.map((t) => new Option(t, t)));
    q('[data-cost]').textContent = ''; q('.ed-side').scrollTop = 0;
    const c = q('canvas'); c.width = c.height = 1;
    back = document.activeElement; d.hidden = false;
    document.getElementById('lightbox').inert = true;
    history.pushState(null, '', location.href); // Back closes the card, not the photo
    say('Loading the photo…'); draw(); q('[data-x]').focus({ preventScroll: true });
    log('card_open');
    tellCost(mine); loadLogos();
    try {
      const pic = await picture('/api/dropbox/thumb?' + new URLSearchParams({ id: it.id, path: it.path, size: 'w2048h1536', v: it.rev || '', pre: '1', ...unmarked() }));
      if (mine !== token) return;
      S.pic = pic; say(''); draw();
    } catch (e) { if (mine === token) say(e.message, true); }
  }
  async function picture(url) {
    for (let n = 0; n < 3; n++) {
      const img = new Image();
      if (await new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); img.src = n ? `${url}&retry=${n}` : url; })) return img;
      await new Promise((r) => setTimeout(r, 1200 * (n + 1)));
    }
    throw new Error('This photo could not be loaded. Please try again.');
  }
  async function tellCost(mine) {
    const text = RAW.test(S.it.name) ? '' : await cost(S.it).catch(() => '');
    if (mine === token) q('[data-cost]').textContent = text;
  }
  // The original, asked for once while the card is open: changing the card and saving again downloads nothing.
  async function original(it, alive) {
    const res = await fetch('/api/dropbox/file?' + new URLSearchParams({ id: it.id, path: it.path, download: '1', edited: 'card' }));
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || 'The photo could not be downloaded. Please try again.'); }
    const total = Number(res.headers.get('content-length')) || 0, parts = [], reader = res.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!alive()) { reader.cancel(); return null; }
      parts.push(value); got += value.length;
      say(`Getting the full-size photo…${total ? ` ${Math.round(got / total * 100)}%` : ''}`);
    }
    return new Blob(parts, { type: /\.jpe?g$/i.test(it.name) ? 'image/jpeg' : res.headers.get('content-type') || '' });
  }
  async function decode(blob) {
    if (window.createImageBitmap) try { return await createImageBitmap(blob); } catch { /* try the other way */ }
    const url = URL.createObjectURL(blob), img = new Image();
    try { img.src = url; await img.decode(); return img; } catch { return null; } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  async function save() {
    if (!S?.pic || S.busy) return;
    const mine = token, alive = () => mine === token, { it } = S, raw = RAW.test(it.name);
    S.busy = true; draw();
    try {
      if (!S.full && !(await allowed(it, raw))) return; // the terms of use, and a download to pay with
      if (!alive()) return;
      let big = null;
      if (!raw) {
        const fresh = !S.full;
        if (fresh) { say('Getting the full-size photo…'); const blob = await original(it, alive); if (!alive()) return; S.full = blob; downloaded(); tellCost(mine); }
        say('Making the card…');
        big = await decode(S.full);
        if (!alive()) { big?.close?.(); return; }
        if (big) { const [a, b] = sizeOf(big), [x, y] = sizeOf(S.pic); if (Math.abs(a / b - x / y) > 0.02 * x / y) { big.close?.(); big = null; } }
      }
      await logoUsed()?.img.done; // still loading
      if (!alive()) { big?.close?.(); return; }
      const out = document.createElement('canvas');
      render(out, big || S.pic, S.wide ? LONG : SHORT, S.wide ? SHORT : LONG);
      big?.close?.();
      const blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.95));
      out.width = out.height = 1;
      if (!alive()) return;
      if (!blob) throw new Error('This device ran out of memory. Close some other pages and try again.');
      const name = `${(S.text.name.trim() || it.name.replace(/\.[^.]+$/, '')).replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ').trim() || 'Photo'} trading card.jpg`;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      const file = new File([blob], name, { type: 'image/jpeg' });
      S.made = touch() && navigator.canShare?.({ files: [file] }) ? file : null;
      say(`Saved to your downloads.${S.made ? ' Press Share card to send it or add it to your photos.' : ''}${big ? '' : ` It was made from the preview${unmarked().u ? '' : ', with the watermark'}, as this device can't open the original file.`}`);
      log('card_save');
    } catch (e) { if (alive()) say(e.message || 'The card could not be made. Please try again.', true); } finally { if (alive()) { S.busy = false; draw(); } }
  }
  async function share() {
    if (!S.made) return;
    try { await navigator.share({ files: [S.made], title: 'Trading card' }); log('card_share'); } catch (e) { if (e.name !== 'AbortError') notice('Sharing did not work. The card is in your downloads.'); }
  }
  const close = () => { if (S) history.back(); };
  // From app.js, for every Back: true when it was the card's.
  function onPop() {
    if (!S) return false;
    token++; S = null; d.hidden = true; say('');
    const c = q('canvas'); c.width = c.height = 1;
    document.getElementById('lightbox').inert = false; back?.focus?.({ preventScroll: true });
    return true;
  }
  return { open, onPop };
} };

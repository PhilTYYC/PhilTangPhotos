/* Phil Tang Photos: the open photo as a jigsaw puzzle. The picture lies in the middle at 75% of the room there is, and the
   pieces start around it; one dropped near its place snaps in. Everything happens on this device, with the picture that is
   already on screen. A puzzle that was closed halfway goes on when the same photo's puzzle is opened again. */
window.PtpPuzzle = { create({ notice, log, urlOf }) {
  const SIZE = 0.75, small = () => Math.min(innerWidth, innerHeight) < 600;
  const counts = () => (small() ? [6, 12, 20] : [12, 24, 50, 100]);
  const icon = (d) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  let d = null, cv, g, shown = false, back = null;
  let pic = null;  // the <img>
  let game = null; // { key, cols, rows, across, down (the edges), pieces, peek, ms, done }. Loose pieces are at x, y: where their middle is, as parts of the room
  let L = null;    // sizes for the room there is now: { W, H, dpr, bx, by, bw, bh, pw, ph, m }
  let base = null; // the board with the pieces that are in place
  let photo = null; // { item: app.js's, id, path }
  let dare = null;  // someone's time to beat, from their link: { n: pieces, t: seconds }. It counts while that many pieces are chosen
  let drag = null, moves = [], bits = [], frame = 0, since = 0;
  const q = (s) => d.querySelector(s), still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * L.dpr)); c.height = Math.max(1, Math.round(h * L.dpr)); const x = c.getContext('2d'); x.scale(L.dpr, L.dpr); return [c, x]; };
  const shuffled = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  // ---- a new puzzle: exactly n pieces, in the rows and columns that make them most nearly square
  function deal(n) {
    const ratio = pic.naturalWidth / pic.naturalHeight;
    let cols = n, off = Infinity;
    for (let c = 1; c <= n; c++) if (n % c === 0) { const o = Math.abs(Math.log(ratio / (c / (n / c)))); if (o < off) { off = o; cols = c; } }
    const rows = n / cols, edge = () => ({ out: Math.random() < 0.5 ? 1 : -1, at: 0.5 + (Math.random() - 0.5) * 0.14 });
    const grid = (r, c) => Array.from({ length: r }, () => Array.from({ length: c }, edge));
    game = { key: pic.src, n, cols, rows, across: grid(rows - 1, cols), down: grid(rows, cols - 1), pieces: [], peek: game?.peek || false, ms: 0, done: false };
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) game.pieces.push({ r, c, in: false, x: 0, y: 0 });
    bits = []; moves = []; drag = null; since = Date.now();
    measure(); spread(); cut(); paintBar();
  }
  // The room has another size: everything keeps its relative place, or is laid out again when the phone was turned.
  function refit() {
    const before = game.room;
    measure();
    if (Math.abs(L.W / before - 1) > 0.15) spread(); else game.room = L.W;
    cut(); paintBar();
  }

  // ---- sizes
  function measure() {
    const W = cv.clientWidth, H = cv.clientHeight, k = Math.min(W / pic.naturalWidth, H / pic.naturalHeight) * SIZE;
    const bw = pic.naturalWidth * k, bh = pic.naturalHeight * k, pw = bw / game.cols, ph = bh / game.rows;
    L = { W, H, dpr: Math.min(2, devicePixelRatio || 1), bx: (W - bw) / 2, by: (H - bh) / 2, bw, bh, pw, ph, s: Math.min(pw, ph) };
    L.m = L.s * 0.27 + 6; // room around a piece for its tabs and shadow
    cv.width = Math.round(W * L.dpr); cv.height = Math.round(H * L.dpr);
  }
  const homeX = (p) => L.bx + (p.c + 0.5) * L.pw, homeY = (p) => L.by + (p.r + 0.5) * L.ph;

  // Lays the pieces out around the picture: as far apart as there is room for, overlapping a little when there isn't.
  function spread() {
    const { W, H, bx, by, bw, bh, pw, ph, s } = L, t = s * 0.5, w = pw + t, h = ph + t, loose = game.pieces.filter((p) => !p.in), n = loose.length;
    game.room = W;
    const strips = [[0, 0, W, by], [0, by + bh, W, H - by - bh], [0, by, bx, bh], [bx + bw, by, W - bx - bw, bh]];
    let spots = [];
    for (const tight of [true, false]) { // at first only where a piece fits beside the picture
      for (let gap = 1.1; gap > 0.3 && spots.length < n; gap -= 0.05) {
        spots = [];
        strips.forEach(([x, y, sw, sh], i) => {
          if (tight && (sw < w || sh < h)) return;
          const nx = Math.max(1, Math.floor((sw - w) / (w * gap)) + 1), ny = Math.max(1, Math.floor((sh - h) / (h * gap)) + 1);
          const line = (a, size, one, k, j, far) => (size < one ? (far ? a + size - one / 2 : a + one / 2) : k === 1 ? a + size / 2 : a + one / 2 + (size - one) * j / (k - 1));
          for (let a = 0; a < nx; a++) for (let b = 0; b < ny; b++) spots.push([line(x, sw, w, nx, a, i === 3), line(y, sh, h, ny, b, i === 1)]);
        });
      }
      if (spots.length >= n) break;
    }
    while (spots.length < n) spots.push([w / 2 + Math.random() * (W - w), h / 2 + Math.random() * (H - h)]);
    shuffled(spots);
    const jig = () => (Math.random() - 0.5) * s * 0.12;
    shuffled(loose).forEach((p, i) => { p.x = (spots[i][0] + jig()) / W; p.y = (spots[i][1] + jig()) / H; });
  }

  // ---- the shape of a piece, with 0, 0 at the corner of its cell. Each edge is a row of points for curves, shared by the two
  // pieces beside it: one goes along it the other way round.
  function edgePoints(len, e) {
    if (!e) return [[0, 0], [len / 3, 0], [len * 2 / 3, 0], [len, 0]];
    const { s } = L, c = len * e.at, o = e.out * s;
    return [[0, 0], [(c - 0.09 * s) * 0.7, 0], [c - 0.03 * s, -0.03 * o], [c - 0.08 * s, 0.06 * o], [c - 0.17 * s, 0.13 * o], [c - 0.13 * s, 0.25 * o], [c, 0.25 * o],
      [c + 0.13 * s, 0.25 * o], [c + 0.17 * s, 0.13 * o], [c + 0.08 * s, 0.06 * o], [c + 0.03 * s, -0.03 * o], [len - (len - c - 0.09 * s) * 0.7, 0], [len, 0]];
  }
  function shape({ r, c }) {
    const { pw, ph } = L, path = new Path2D(), flat = (e, y) => edgePoints(pw, e).map(([a, b]) => [a, y + b]), up = (e, x) => edgePoints(ph, e).map(([a, b]) => [x + b, a]);
    path.moveTo(0, 0);
    for (const pts of [flat(game.across[r - 1]?.[c], 0), up(game.down[r][c], pw), flat(game.across[r]?.[c], ph).reverse(), up(game.down[r][c - 1], 0).reverse()])
      for (let i = 1; i < pts.length; i += 3) path.bezierCurveTo(...pts[i], ...pts[i + 1], ...pts[i + 2]);
    path.closePath();
    return path;
  }
  function paintPiece(x, p) { // x: a context with 0, 0 at the corner of the piece's cell
    x.save(); x.clip(p.path);
    x.drawImage(L.pic, -p.c * L.pw, -p.r * L.ph, L.bw, L.bh);
    x.lineWidth = 2.5; x.strokeStyle = 'rgba(255,255,255,.28)'; x.stroke(p.path);
    x.restore();
    x.lineWidth = 1; x.strokeStyle = 'rgba(0,0,0,.6)'; x.stroke(p.path);
  }
  function cut() {
    const [scaled, sx] = canvas(L.bw, L.bh);
    sx.imageSmoothingQuality = 'high'; sx.drawImage(pic, 0, 0, L.bw, L.bh); L.pic = scaled;
    for (const p of game.pieces) {
      p.path = shape(p); p.img = null;
      if (p.in) continue;
      const [c, x] = canvas(L.pw + 2 * L.m, L.ph + 2 * L.m);
      x.translate(L.m, L.m);
      x.save(); x.shadowColor = 'rgba(0,0,0,.7)'; x.shadowBlur = 5 * L.dpr; x.shadowOffsetY = 2 * L.dpr; x.fill(p.path); x.restore();
      paintPiece(x, p); p.img = c;
    }
    paintBase(); ask();
  }
  function paintBase() {
    const [c, x] = canvas(L.W, L.H), { bx, by, bw, bh } = L;
    base = { c, x };
    x.fillStyle = '#1b1c20'; x.fillRect(bx, by, bw, bh);
    if (game.peek) { x.globalAlpha = 0.3; x.drawImage(L.pic, bx, by, bw, bh); x.globalAlpha = 1; }
    x.strokeStyle = 'rgba(255,255,255,.35)'; x.lineWidth = 1; x.strokeRect(bx - 0.5, by - 0.5, bw + 1, bh + 1);
    if (game.done) x.drawImage(L.pic, bx, by, bw, bh); else for (const p of game.pieces) if (p.in && p.path) putOnBase(p);
  }
  const putOnBase = (p) => { base.x.save(); base.x.translate(L.bx + p.c * L.pw, L.by + p.r * L.ph); paintPiece(base.x, p); base.x.restore(); };

  // ---- drawing, only when something changed
  function ask() { frame ||= requestAnimationFrame(draw); }
  function draw(t) {
    frame = 0;
    if (!shown || !L) return;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height); g.drawImage(base.c, 0, 0);
    g.setTransform(L.dpr, 0, 0, L.dpr, 0, 0);
    const put = (p, x, y, k = 1) => { const w = (L.pw + 2 * L.m) * k, h = (L.ph + 2 * L.m) * k; g.drawImage(p.img, x - w / 2, y - h / 2, w, h); };
    for (const p of game.pieces) if (!p.in && p !== drag?.p) put(p, p.x * L.W, p.y * L.H);
    for (const m of moves) { // snapping into place
      const k = Math.min(1, (t - (m.t0 ??= t)) / 110), e = 1 - (1 - k) ** 2;
      if (k < 1) put(m.p, m.x + (homeX(m.p) - m.x) * e, m.y + (homeY(m.p) - m.y) * e); else { m.over = true; putOnBase(m.p); m.p.img = null; g.setTransform(1, 0, 0, 1, 0, 0); g.drawImage(base.c, 0, 0); g.setTransform(L.dpr, 0, 0, L.dpr, 0, 0); ask(); }
    }
    if (moves.length) { moves = moves.filter((m) => !m.over); ask(); if (!moves.length && game.done) finish(); }
    if (drag) put(drag.p, drag.p.x * L.W, drag.p.y * L.H, 1.06);
    if (bits.length) {
      const dt = Math.min(0.05, (t - (bits.t || t)) / 1000); bits.t = t;
      const list = bits.filter((b) => b.y < L.H + 20); list.t = t; bits = list;
      for (const b of bits) { b.v += 500 * dt; b.x += b.h * dt; b.y += b.v * dt; b.a += b.spin * dt; g.save(); g.translate(b.x, b.y); g.rotate(b.a); g.fillStyle = b.color; g.fillRect(-4, -2.5, 8, 5 * Math.abs(Math.cos(b.a * 2)) + 1); g.restore(); }
      ask();
    }
  }

  // ---- moving the pieces
  const spot = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  function under(x, y, touch) {
    const loose = game.pieces.filter((p) => !p.in).reverse(), at = (p) => [x - p.x * L.W + L.pw / 2, y - p.y * L.H + L.ph / 2];
    return loose.find((p) => g.isPointInPath(p.path, ...at(p))) // below: a finger just beside a piece takes the nearest
      || (touch && loose.map((p) => ({ p, far: Math.max(Math.abs(x - p.x * L.W) - L.pw / 2, Math.abs(y - p.y * L.H) - L.ph / 2) })).filter((o) => o.far < 14).sort((a, b) => a.far - b.far)[0]?.p) || null;
  }
  function down(e) {
    if (drag || !L || game.done || (e.pointerType === 'mouse' && e.button)) return;
    const [x, y] = spot(e), touch = e.pointerType !== 'mouse';
    g.setTransform(1, 0, 0, 1, 0, 0);
    const p = under(x, y, touch);
    if (!p) return;
    e.preventDefault();
    game.pieces.splice(game.pieces.indexOf(p), 1); game.pieces.push(p); // on top
    drag = { p, id: e.pointerId, touch, x0: x, y0: y, dx: p.x * L.W - x, dy: p.y * L.H - y };
    try { cv.setPointerCapture(e.pointerId); } catch { /* the pointer is gone already */ }
    cv.style.cursor = 'grabbing'; ask();
  }
  function move(e) {
    if (!drag) { if (e.pointerType === 'mouse' && L && game && !game.done) { g.setTransform(1, 0, 0, 1, 0, 0); cv.style.cursor = under(...spot(e), false) ? 'grab' : ''; } return; }
    if (e.pointerId !== drag.id) return;
    const [x, y] = spot(e), lift = drag.touch ? Math.min(L.ph * 0.6, Math.hypot(x - drag.x0, y - drag.y0) * 0.5) : 0; // so that the finger doesn't cover it
    drag.p.x = Math.min(1, Math.max(0, (x + drag.dx) / L.W)); drag.p.y = Math.min(1, Math.max(0, (y + drag.dy - lift) / L.H));
    ask();
  }
  function drop(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const { p } = drag, x = p.x * L.W, y = p.y * L.H;
    drag = null; cv.style.cursor = ''; ask();
    if (Math.hypot(x - homeX(p), y - homeY(p)) > Math.max(10, L.s * 0.33)) return;
    p.in = true; moves.push({ p, x, y });
    if (game.pieces.every((o) => o.in)) { game.done = true; game.ms += Date.now() - since; }
    paintBar();
  }

  // ---- the end
  const clock = (ms) => { const s = Math.round(ms / 1000), h = Math.floor(s / 3600), two = (n) => String(n).padStart(2, '0'); return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`; };
  const secs = () => Math.round(game.ms / 1000), toBeat = () => (dare && dare.n === game.n ? dare.t : 0);
  const tell = (what) => log(what, { id: photo.id, path: photo.path, n: game.n, ...(what === 'start' ? {} : { s: secs() }), beat: toBeat() });
  function finish() {
    tell('done');
    paintBase(); paintBar(); q('[data-dare]').focus({ preventScroll: true });
    if (!still()) bits = Array.from({ length: small() ? 70 : 150 }, () => ({ x: Math.random() * L.W, y: -20 - Math.random() * L.H * 0.5, v: 60 + Math.random() * 120, h: (Math.random() - 0.5) * 80, a: Math.random() * 6, spin: (Math.random() - 0.5) * 9, color: ['#d9a04e', '#f4f1ea', '#e4574c', '#5aa9e6', '#7bc86c'][Math.floor(Math.random() * 5)] }));
    ask();
  }
  function paintBar() {
    const n = game.pieces.length, k = game.pieces.filter((p) => p.in).length, over = game.done && !moves.length;
    q('[data-say]').textContent = `${k} of ${n} in place`;
    q('select').innerHTML = [...new Set([...counts(), n])].sort((a, b) => a - b).map((c) => `<option value="${c}"${c === n ? ' selected' : ''}>${c} pieces</option>`).join('');
    q('[data-peek]').setAttribute('aria-pressed', String(game.peek)); q('[data-peek]').hidden = game.done;
    q('.pz-end').hidden = !over; q('.pz-dare').hidden = true; d.classList.remove('waiting');
    if (!over) return;
    const t = toBeat(), mine = `${n} pieces in ${clock(game.ms)}`, was = `The time to beat was ${clock(t * 1000)}.`;
    q('.pz-end b').textContent = !t ? `You did it! ${mine}.` : secs() < t ? `You won the challenge! ${mine}. ${was}` : secs() === t ? `It's a tie! ${mine}.` : `You finished ${mine}. ${was}`;
  }
  // A link to this puzzle with the time to beat: the phone's share sheet, or copied.
  async function challenge() {
    const text = `I finished this ${game.n}-piece photo puzzle in ${clock(game.ms)}. Can you beat my time?`, url = `${urlOf(photo.item)}&${new URLSearchParams({ pz: game.n, t: Math.max(1, secs()) })}`;
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      try { await navigator.share({ title: 'Photo puzzle challenge', text, url }); tell('share'); return; } catch (e) { if (e.name === 'AbortError') return; } // closed without sharing
    }
    try { await navigator.clipboard.writeText(`${text}\n${url}`); notice('Challenge copied. Paste it into a message to a friend.'); tell('share'); }
    catch { prompt('Copy this challenge:', `${text} ${url}`); tell('share'); }
  }
  const sure = (what) => game.done || game.pieces.filter((p) => p.in).length < 3 || confirm(what);

  // ---- the window
  function build() {
    d = document.createElement('div');
    d.className = 'pz'; d.hidden = true;
    d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); d.setAttribute('aria-label', 'Puzzle');
    d.innerHTML = `<div class="pz-bar"><span class="pz-say" data-say role="status"></span>
        <select aria-label="Number of pieces"></select>
        <button type="button" class="btn icon-btn" data-peek aria-pressed="false" aria-label="Show the picture faintly" title="Show the picture faintly">${icon('<path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>')}</button>
        <button type="button" class="btn icon-btn" data-again aria-label="Start over" title="Start over">${icon('<path d="M4 12a8 8 0 1 0 2.6-5.9L4 8.5"/><path d="M4 4v4.5h4.5"/>')}</button>
        <button type="button" class="btn icon-btn" data-x aria-label="Close the puzzle" title="Close the puzzle">${icon('<path d="M6 6l12 12"/><path d="M18 6 6 18"/>')}</button></div>
      <div class="pz-room"><canvas aria-label="Puzzle pieces. Drag each one to its place in the picture."></canvas>
        <div class="pz-end" role="status" hidden><b></b><button type="button" class="btn primary" data-dare>Challenge a friend</button><button type="button" class="btn" data-new>Play again</button><button type="button" class="btn" data-x>Close</button></div>
        <div class="pz-end pz-dare" hidden><b>You've been challenged!</b><p></p><button type="button" class="btn primary" data-go>Start</button><button type="button" class="btn" data-x>Not now</button></div></div>`;
    document.body.append(d);
    cv = q('canvas'); g = cv.getContext('2d');
    cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', drop); cv.addEventListener('pointercancel', drop);
    q('select').addEventListener('change', (e) => { if (sure('Start a new puzzle? The pieces you placed will be mixed again.')) deal(Number(e.target.value)); else paintBar(); });
    d.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.matches('[data-x]')) close();
      else if (b.matches('[data-dare]')) challenge();
      else if (b.matches('[data-go]')) { deal(dare && counts().at(-1) >= dare.n ? dare.n : counts().at(-1)); tell('start'); q('[data-peek]').focus({ preventScroll: true }); }
      else if (b.matches('[data-peek]')) { game.peek = !game.peek; paintBase(); paintBar(); ask(); }
      else if (b.matches('[data-new]') || sure('Start over? The pieces you placed will be mixed again.')) deal(game.n);
    });
    addEventListener('keydown', (e) => { // not for the photo underneath
      if (!shown) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); } else if (/^Arrow/.test(e.key)) e.stopPropagation();
    }, true);
    new ResizeObserver(() => { // the phone was turned, or the window changed
      if (!shown || !game || !L || (cv.clientWidth === L.W && cv.clientHeight === L.H) || !cv.clientWidth) return;
      for (const m of moves) m.over = true;
      moves = []; drag = null; bits = [];
      refit();
    }).observe(cv);
    document.addEventListener('visibilitychange', () => { if (!shown || !game || game.done) return; if (document.hidden) { game.ms += Date.now() - since; } else since = Date.now(); }); // the clock stops
  }
  // of: { item, id, path } of the photo; by: { n, t } from a challenge link, which waits for Start so that the clock is fair.
  async function open(img, of, by = null) {
    if (shown) return;
    if (by && !(Number.isInteger(by.t) && by.t > 0 && by.t < 1e6 && [6, 12, 20, 24, 50, 100].includes(by.n))) by = null;
    if (!img.complete || !img.naturalWidth) { try { await new Promise((ok, no) => { img.addEventListener('load', ok, { once: true }); setTimeout(no, 60000); }); } catch { return notice('Wait until the photo has loaded, then try again.'); } }
    if (!img.isConnected || shown) return; // another photo was opened meanwhile
    if (!d) build();
    photo = of; pic = img; back = document.activeElement; shown = true; d.hidden = false;
    document.getElementById('lightbox').inert = true;
    history.pushState(null, '', location.href); // Back closes the puzzle, not the photo
    if (by) {
      dare = by; game = null;
      d.classList.add('waiting'); q('[data-say]').textContent = ''; q('.pz-end').hidden = true; q('.pz-dare').hidden = false;
      q('.pz-dare p').textContent = counts().at(-1) >= by.n ? `Solve this ${by.n}-piece puzzle in less than ${clock(by.t * 1000)}. The clock starts when you press Start.`
        : `It has ${by.n} pieces, which is too many for a phone. Open the link on a computer to take the challenge, or play with ${counts().at(-1)} pieces here.`;
      q('[data-go]').focus({ preventScroll: true });
      return;
    }
    if (game?.key === pic.src && !game.done) { since = Date.now(); bits = []; refit(); } else { dare = null; deal(counts().at(-1)); }
    tell('start');
    q('[data-peek]').focus({ preventScroll: true });
  }
  const close = () => { if (shown) history.back(); };
  // From app.js, for every Back: true when it was the puzzle's.
  function onPop() {
    if (!shown) return false;
    shown = false; d.hidden = true; drag = null; moves = []; bits = [];
    if (game && !game.done && !document.hidden) game.ms += Date.now() - since;
    for (const p of game?.pieces || []) p.img = null; // memory
    base = null; L = null; pic = null; cv.width = cv.height = 1;
    document.getElementById('lightbox').inert = false; back?.focus?.({ preventScroll: true });
    return true;
  }
  return { open, onPop };
} };

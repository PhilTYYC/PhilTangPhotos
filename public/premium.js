// For premium visitors (and admins): slide shows, custom slide shows from any albums, and the photo
// editor behind "Edit and download". app.js creates this once it knows the visitor is premium; the server checks it too.
(() => {
  'use strict';

  const PREVIEW = 'w2048h1536';
  // The preview's address, as app.js builds it (so both share the browser's copy). `pre`: not counted as a photo view.
  // The server burns the watermark in unless this visitor has Unlimited; `unmarked` only gives those copies their own address.
  let unmarked = () => ({});
  const previewUrl = (it, size = PREVIEW) => '/api/dropbox/thumb?' + new URLSearchParams({ id: it.linkId, path: it.path, size, v: it.rev || '', pre: '1', ...unmarked() });
  const fileUrl = (it, extra = {}) => '/api/dropbox/file?' + new URLSearchParams({ id: it.linkId, path: it.path, ...extra });
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const postLog = (b) => fetch('/api/premium/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).catch(() => {});
  const svg = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
  const I = {
    prev: svg('<path d="m15 5-7 7 7 7"/>'), next: svg('<path d="m9 5 7 7-7 7"/>'),
    play: svg('<path d="M7 4.5v15l12-7.5z" fill="currentColor"/>'), pause: svg('<path d="M8 5v14M16 5v14"/>'),
    full: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'), unfull: svg('<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>'),
    close: svg('<path d="M6 6l12 12M18 6 6 18"/>'), rotate: svg('<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>'), flip: svg('<path d="M7 4 4 7l3 3M4 7h12a4 4 0 0 1 4 4M17 20l3-3-3-3M20 17H8a4 4 0 0 1-4-4"/>'),
  };

  // ================================================================ picture adjustments
  // Plain arithmetic on the pixels, the same code for the editor's small preview and the full-size file, so what is saved
  // is what was shown. Every setting is -100…100 (0 = no change); a filter is a set of the same settings.
  const ADJUST = [['bright', 'Brightness'], ['contrast', 'Contrast'], ['highlights', 'Highlights'], ['shadows', 'Shadows'],
    ['sat', 'Saturation'], ['warm', 'Warmth'], ['tint', 'Tint']];
  const FILTERS = [
    ['none', 'Original', {}],
    ['vivid', 'Vivid', { sat: 35, contrast: 18, shadows: 10 }],
    ['punch', 'Game day', { sat: 18, contrast: 32, shadows: 25, highlights: -15 }],
    ['warm', 'Warm', { warm: 35, sat: 8 }],
    ['golden', 'Golden hour', { warm: 60, tint: 12, sat: 10, bright: 6, contrast: -6, fade: 15 }],
    ['cool', 'Cool', { warm: -38, contrast: 8 }],
    ['cinema', 'Cinema', { split: 60, contrast: 18, sat: -8, highlights: -15 }],
    ['faded', 'Faded', { fade: 60, sat: -22, contrast: -12, bright: 5 }],
    ['vintage', 'Vintage', { sepia: 45, fade: 45, warm: 12, contrast: 8 }],
    ['sepia', 'Sepia', { sepia: 100 }],
    ['bw', 'B&W', { sat: -100 }],
    ['noir', 'Noir', { sat: -100, contrast: 50, shadows: -20 }],
  ];
  // Works out a 3×3 colour matrix and a tone curve per channel. Returns null when nothing changes.
  function recipe(adj, filterKey, strength) {
    const f = FILTERS.find(([k]) => k === filterKey)?.[2] || {}, s = {};
    for (const k of ['bright', 'contrast', 'highlights', 'shadows', 'sat', 'warm', 'tint', 'sepia', 'fade', 'split']) s[k] = ((adj[k] || 0) + (f[k] || 0) * strength / 100) / 100;
    if (Object.values(s).every((v) => !v)) return null;
    const mul = (a, b) => a.map((_, i) => { const r = i / 3 | 0, c = i % 3; return a[r * 3] * b[c] + a[r * 3 + 1] * b[c + 3] + a[r * 3 + 2] * b[c + 6]; });
    const k = s.sat < 0 ? Math.max(0, 1 + s.sat) : 1 + s.sat, L = [0.2126, 0.7152, 0.0722]; // saturation around the grey
    let m = [0, 1, 2].flatMap((r) => [0, 1, 2].map((c) => L[c] * (1 - k) + (r === c ? k : 0)));
    if (s.sepia) {
      const p = clamp(s.sepia, 0, 1), S = [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131];
      m = mul(S.map((v, i) => v * p + (i % 4 ? 0 : 1 - p)), m);
    }
    m = mul([1 + 0.22 * s.warm + 0.06 * s.tint, 0, 0, 0, 1 - 0.14 * s.tint, 0, 0, 0, 1 - 0.28 * s.warm + 0.06 * s.tint], m);
    const gamma = 2 ** -s.bright, gain = s.contrast < 0 ? 1 + 0.7 * s.contrast : 1 + s.contrast;
    const curves = [1, 0, -1].map((side) => {
      const lut = new Uint8ClampedArray(256);
      for (let i = 0; i < 256; i++) {
        let x = (i / 255) ** gamma;
        x += clamp(s.shadows, -1, 1) * x * (1 - x) ** 3 * 1.6 * (s.shadows < 0 ? 0.6 : 1);
        x += clamp(s.highlights, -1, 1) * (1 - x) * x ** 3 * 1.6 * (s.highlights > 0 ? 0.6 : 1);
        x = (x - 0.5) * gain + 0.5;
        x += side * s.split * 0.12 * (clamp(x, 0, 1) - 0.45); // warm highlights, blue shadows
        const fade = clamp(s.fade, 0, 1) * 0.18;
        lut[i] = 255 * (fade + clamp(x, 0, 1) * (1 - fade * 1.3));
      }
      return lut;
    });
    return { m, curves };
  }
  // Auto adjust: the light and colour settings a photo seems to need, worked out from its pixels (RGBA, w wide; only the
  // part inside crop counts). Careful on purpose: it goes part of the way, and leaves a photo that is fine alone.
  function autoAdjust(px, w, h, crop = { x: 0, y: 0, w: 1, h: 1 }) {
    const x0 = Math.floor(crop.x * w), y0 = Math.floor(crop.y * h), x1 = Math.min(w, Math.ceil((crop.x + crop.w) * w)), y1 = Math.min(h, Math.ceil((crop.y + crop.h) * h));
    const step = Math.max(1, Math.round(Math.sqrt((x1 - x0) * (y1 - y0) / 60000))), hist = new Float64Array(256);
    let n = 0, chroma = 0, gn = 0, gr = 0, gg = 0, gb = 0, cx = 0, cy = 0, cl = 0;
    for (let y = y0; y < y1; y += step) for (let x = x0; x < x1; x += step) {
      const p = (y * w + x) * 4, r = px[p], g = px[p + 1], b = px[p + 2], hi = Math.max(r, g, b), lo = Math.min(r, g, b), l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      hist[Math.round(l)]++; n++; chroma += (hi - lo) / 255;
      const c = (hi - lo) / hi, k = 1 - c / 0.45;
      if (hi < 245 && l > 45 && k > 0) { // greyish parts show the colour of the light, the greyer the better
        gn += k; gr += k * r / l; gg += k * g / l; gb += k * b / l;
        const u = (r - b) / l, v = (2 * g - r - b) / l; cx += k * u; cy += k * v; cl += k * Math.hypot(u, v);
      }
    }
    if (!n) return {};
    const adj = {}, set = (k, v, lo, hi) => { v = Math.round(clamp(v, lo, hi) / 2) * 2; if (Math.abs(v) >= 2) adj[k] = v; };
    const at = (lut, part) => { let sum = 0; for (let i = 0; i < 256; i++) { sum += hist[i]; if (sum >= part * n) return (lut ? lut[i] : i) / 255; } return 1; };
    const share = (lut, from, to) => { let sum = 0; for (let i = 0; i < 256; i++) { const v = (lut ? lut[i] : i) / 255; if (v >= from && v <= to) sum += hist[i]; } return sum / n; };
    const curve = () => recipe(adj, 'none', 100)?.curves[1];
    const grey = chroma / n < 0.025; // black and white already: only the light
    const burnt = share(null, 0.98, 1);
    if (!grey && gn / n > 0.03) {
      const r = gr / gn, g = gg / gn, b = gb / gn;
      const warm = (b - r) / (0.22 * r + 0.28 * b), a = (r * (1 + 0.22 * warm) + b * (1 - 0.28 * warm)) / 2, tint = (g - a) / (0.06 * a + 0.14 * g);
      // Surer when all of them lean the same way (a yellow gym), less so when they differ (a scene with its own colours).
      const agree = cl ? Math.hypot(cx, cy) / cl : 0, sure = Math.min(1, gn / n / 0.15) * clamp((agree - 0.45) / 0.45, 0, 1) * Math.max(0, 1 - burnt * 3) * 75;
      set('warm', warm * sure, -45, 45); set('tint', tint * sure, -20, 20);
    }
    // Middle brightness towards the middle. Bright skies and dark gyms are partly meant to be that way.
    const mid = clamp(at(null, 0.5), 0.02, 0.98), lit = at(null, 0.93) > 0.75; // lit: a bright subject on a dark background
    const goal = mid + (0.45 - mid) * (mid > 0.45 ? 0.35 : lit ? 0.3 : 0.6);
    if (mid < 0.36 || mid > 0.7) set('bright', -Math.log2(Math.log(goal) / Math.log(mid)) * 100, -25, burnt > 0.03 || lit ? 25 : 55);
    let lut = curve();
    set('shadows', (share(lut, 0, 0.12) - 0.1) * 100, 0, 30);
    set('highlights', -(share(lut, 0.93, 1) - 0.02) * 200, -35, 0);
    // Flat photos get more contrast, until the darkest and brightest parts nearly fill the range.
    lut = curve();
    const lo = at(lut, 0.005), hi = at(lut, 0.995);
    if (hi - lo > 0.1) set('contrast', Math.min(0.94 / (hi - lo) - 1, (0.5 / Math.max(0.05, 0.5 - lo)) - 1 + 0.1, (0.5 / Math.max(0.05, hi - 0.5)) - 1 + 0.1) * 85, 0, 85);
    if (!grey) set('sat', (0.24 - chroma / n) * 80, 0, 14);
    return adj;
  }
  function applyRecipe(src, dst, r) {
    if (!r) { if (src !== dst) dst.set(src); return; }
    const [a, b, c, d, e, f, g, h, i] = r.m, [R, G, B] = r.curves;
    const byte = (v) => (v < 0 ? 0 : v > 255 ? 255 : (v + 0.5) | 0);
    for (let p = 0; p < src.length; p += 4) {
      const x = src[p], y = src[p + 1], z = src[p + 2];
      dst[p] = R[byte(a * x + b * y + c * z)];
      dst[p + 1] = G[byte(d * x + e * y + f * z)];
      dst[p + 2] = B[byte(g * x + h * y + i * z)];
      dst[p + 3] = src[p + 3];
    }
  }
  // Where a picture lands when turned by `rot` quarter turns into a W×H space (its size after turning), moved by -x, -y.
  // `tilt` (degrees) straightens it: turned around the middle and enlarged just enough to leave no empty corners.
  function turnMatrix(rot, W, H, x = 0, y = 0, tilt = 0) {
    const m = new DOMMatrix().translateSelf(-x, -y);
    if (tilt) {
      const a = Math.abs(tilt) * Math.PI / 180, grow = Math.cos(a) + Math.sin(a) * Math.max(W / H, H / W);
      m.translateSelf(W / 2, H / 2).rotateSelf(tilt).scaleSelf(grow).translateSelf(-W / 2, -H / 2);
    }
    if (rot === 1) m.translateSelf(W, 0).rotateSelf(90);
    else if (rot === 2) m.translateSelf(W, H).rotateSelf(180);
    else if (rot === 3) m.translateSelf(0, H).rotateSelf(-90);
    return m;
  }
  function drawTurned(g, img, rot, W, H, x = 0, y = 0, tilt = 0) {
    g.save();
    g.setTransform(turnMatrix(rot, W, H, x, y, tilt));
    g.imageSmoothingQuality = 'high';
    if (rot % 2) g.drawImage(img, 0, 0, H, W); else g.drawImage(img, 0, 0, W, H);
    g.restore();
  }
  const newCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };

  // ================================================================ background blur
  // `mask` is a canvas whose opacity says what stays sharp. The blurred background is made small (nothing sharp is needed
  // in it) and without the people in it, so their colours don't glow around them.
  function backdrop(pic, mask, amount) {
    const pw = pic.naturalWidth || pic.width, ph = pic.naturalHeight || pic.height, k = 640 / Math.max(pw, ph), w = Math.max(2, Math.round(pw * k)), h = Math.max(2, Math.round(ph * k));
    const c = newCanvas(w, h), g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high';
    g.drawImage(mask, 0, 0, w, h);
    const m = g.getImageData(0, 0, w, h).data;
    g.clearRect(0, 0, w, h); g.drawImage(pic, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h), px = d.data, n = w * h;
    const planes = [0, 1, 2, 3].map(() => new Float32Array(n)), tmp = new Float32Array(n);
    for (let i = 0; i < n; i++) { const o = 1.002 - m[i * 4 + 3] / 255; planes[3][i] = o; for (let j = 0; j < 3; j++) planes[j][i] = px[i * 4 + j] * o; }
    const r = Math.max(1, Math.round(amount * 0.2));
    const pass = (from, to, len, lines, step, jump) => { // a running average along each line
      for (let l = 0; l < lines; l++) {
        const s = l * jump; let sum = from[s] * (r + 1);
        for (let i = 1; i <= r; i++) sum += from[s + Math.min(i, len - 1) * step];
        for (let i = 0; i < len; i++) {
          to[s + i * step] = sum / (2 * r + 1);
          sum += from[s + Math.min(i + r + 1, len - 1) * step] - from[s + Math.max(i - r, 0) * step];
        }
      }
    };
    for (const p of planes) for (let t = 0; t < 3; t++) { pass(p, tmp, w, h, 1, w); pass(tmp, p, h, w, w, 1); }
    for (let i = 0; i < n; i++) for (let j = 0; j < 3; j++) px[i * 4 + j] = planes[j][i] / planes[3][i];
    g.putImageData(d, 0, 0);
    return c;
  }
  // Draws `pic` with its background blurred, placed as drawTurned would.
  function drawBlurred(g, pic, mask, amount, ...place) {
    const layer = newCanvas(g.canvas.width, g.canvas.height), lg = layer.getContext('2d');
    drawTurned(lg, pic, ...place);
    lg.globalCompositeOperation = 'destination-in';
    drawTurned(lg, mask, ...place);
    drawTurned(g, backdrop(pic, mask, amount), ...place);
    g.drawImage(layer, 0, 0);
    layer.width = layer.height = 1;
  }
  // Finds the people in a picture, in the browser (public/vendor/mediapipe). Returns a mask canvas and how much of it is people.
  let segmenter = null;
  async function findPeople(pic) {
    segmenter ||= (async () => {
      const v = '/vendor/mediapipe/', { ImageSegmenter } = await import(v + 'vision_bundle.mjs');
      return ImageSegmenter.createFromOptions({ wasmLoaderPath: v + 'vision_wasm_internal.js', wasmBinaryPath: v + 'vision_wasm_internal.wasm' },
        { baseOptions: { modelAssetPath: v + 'selfie.tflite', delegate: 'CPU' }, runningMode: 'IMAGE', outputConfidenceMasks: true, outputCategoryMask: false });
    })();
    let seg;
    try { seg = await segmenter; } catch (e) { segmenter = null; throw e; }
    const pw = pic.naturalWidth || pic.width, ph = pic.naturalHeight || pic.height, k = Math.min(1, 1024 / Math.max(pw, ph));
    const c = newCanvas(pw * k, ph * k), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(pic, 0, 0, c.width, c.height);
    const res = seg.segment(c), conf = res.confidenceMasks[0], a = conf.getAsFloat32Array(), out = g.createImageData(conf.width, conf.height);
    let sum = 0;
    for (let i = 0; i < a.length; i++) { const t = clamp((a[i] - 0.3) / 0.4, 0, 1), v = t * t * (3 - 2 * t); sum += v; out.data[i * 4] = out.data[i * 4 + 1] = out.data[i * 4 + 2] = 255; out.data[i * 4 + 3] = 255 * v; }
    c.width = conf.width; c.height = conf.height; g.putImageData(out, 0, 0);
    res.close?.();
    return { mask: c, share: sum / a.length };
  }

  // A photo ready to draw. Previews can fail for a moment when Dropbox is busy, so it tries a few times.
  async function loadImage(url, tries = 3, alive = () => true) {
    for (let n = 0; ; n++) {
      const img = new Image();
      img.draggable = false; img.alt = '';
      const ok = await new Promise((r) => { img.onload = () => r(true); img.onerror = () => r(false); img.src = n ? `${url}&retry=${n}` : url; });
      if (ok) return img;
      if (n + 1 >= tries || !alive()) throw new Error('This photo could not be loaded.');
      await wait(1200 * (n + 1));
    }
  }

  function create(app) {
    const { esc, notice } = app;
    unmarked = app.unmarked;
    const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

    // ---------------------------------------------------------------- opening and closing
    // The player and the editor each add a step to the browser history, so Back closes them and nothing else.
    let layer = null; // { shut, key }
    let ignorePop = false;
    function openLayer(shut, key) {
      if (layer) { layer.shut(); layer = { shut, key }; return; } // one replaces the other: same step
      layer = { shut, key };
      history.pushState(null, '', location.href);
    }
    function closeLayer() {
      if (!layer) return;
      const l = layer; layer = null;
      l.shut();
      ignorePop = true;
      history.back();
    }
    // app.js calls this on Back/Forward: true = it was only one of these closing.
    function onPop() {
      if (ignorePop) { ignorePop = false; return true; }
      if (!layer) return false;
      const l = layer; layer = null;
      l.shut();
      return true;
    }
    // Keys go to whatever is open here, not to the photo viewer underneath.
    document.addEventListener('keydown', (e) => {
      const dlg = document.querySelector('.show-dlg:not([hidden])');
      if (dlg) { if (e.key === 'Escape') { e.stopImmediatePropagation(); dlg.hidden = true; } return; }
      if (!layer) return;
      e.stopImmediatePropagation();
      layer.key(e);
    }, true);

    // ================================================================ slide show: settings
    const prefs = { secs: 5, repeat: false, order: 'asc', quality: 'auto' };
    try { Object.assign(prefs, JSON.parse(localStorage.getItem('ptp_slideshow') || '{}')); } catch { /* first time */ }
    const goodSecs = (v) => clamp(Math.round(Number(v)) || 5, 1, 120);
    prefs.secs = goodSecs(prefs.secs);
    const savePrefs = () => { try { localStorage.setItem('ptp_slideshow', JSON.stringify(prefs)); } catch { /* private mode */ } };
    const ORDERS = [['asc', 'Date, oldest first'], ['desc', 'Date, newest first'], ['random', 'Random']];
    // Picture quality, as [setting, name, the size the server knows]: the name says about how many pixels the short side has.
    const QUALITY = [['240', '240p', 's240'], ['320', '320p', 's320'], ['480', '480p', 'w480h320'], ['720', '720p', 'w640h480'], ['1080', '1080p', 'w1024h768'], ['4k', '4K', PREVIEW]];
    if (!QUALITY.some(([k]) => k === prefs.quality)) prefs.quality = 'auto';
    // Auto: the best one the connection keeps up with. It starts from what the browser knows (not all of them say), then goes by how long photos take.
    let autoAt = QUALITY.length - 1, quick = 0;
    function autoStart() {
      const c = navigator.connection || {};
      quick = 0; autoAt = c.saveData || c.effectiveType === '3g' ? 2 : /2g/.test(c.effectiveType) ? 0 : QUALITY.length - 1;
    }
    autoStart();
    function autoLearn(ms) {
      const share = ms / (prefs.secs * 1000), was = autoAt;
      quick = share < 0.12 ? quick + 1 : 0;
      if (share > 0.6) autoAt = Math.max(0, autoAt - (share > 1.5 ? 2 : 1)); else if (quick >= 4) { quick = 0; autoAt = Math.min(QUALITY.length - 1, autoAt + 1); }
      if (autoAt !== was) for (const o of document.querySelectorAll('[data-so="quality"] option[value="auto"]')) o.textContent = autoName();
    }
    const autoName = () => `Auto (${QUALITY[autoAt][1]})`;
    const showSize = () => (prefs.quality === 'auto' ? QUALITY[autoAt] : QUALITY.find(([k]) => k === prefs.quality))[2];
    const optionFields = () => `
      <label class="so-secs">Seconds per photo <input type="number" min="1" max="120" step="1" data-so="secs" value="${prefs.secs}"></label>
      <label class="so-order">Order <select data-so="order">${ORDERS.map(([k, t]) => `<option value="${k}"${prefs.order === k ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
      <label class="so-quality">Quality <select data-so="quality" title="Lower uses less data. Videos always play at their own size.">${[...QUALITY].reverse().map(([k, t]) => `<option value="${k}"${prefs.quality === k ? ' selected' : ''}>${t}</option>`).join('')}<option value="auto"${prefs.quality === 'auto' ? ' selected' : ''}>${autoName()}</option></select></label>
      <label class="check so-repeat"><input type="checkbox" data-so="repeat"${prefs.repeat ? ' checked' : ''}> Repeat</label>`;
    function readOption(input) {
      const k = input.dataset.so;
      if (k === 'secs') { prefs.secs = goodSecs(input.value); input.value = prefs.secs; }
      else if (k === 'order') prefs.order = input.value;
      else if (k === 'quality') prefs.quality = input.value;
      else if (k === 'repeat') prefs.repeat = input.checked;
      savePrefs();
      return k;
    }

    // Album date first, then the file's own date, then its name (camera numbers run in shooting order).
    function byDate(a, b) {
      if (a.linkId !== b.linkId) {
        const x = a.albumDate || '', y = b.albumDate || '';
        return (!x - !y) || x.localeCompare(y) || (a.album || '').localeCompare(b.album || '') || a.linkId.localeCompare(b.linkId);
      }
      return (a.modified && b.modified ? a.modified.localeCompare(b.modified) : 0) || app.collator.compare(a.path, b.path);
    }
    function shuffle(list) {
      for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
      return list;
    }
    function arrange(list) {
      if (prefs.order === 'random') return shuffle([...list]);
      const out = [...list].sort(byDate);
      return prefs.order === 'desc' ? out.reverse() : out;
    }

    async function media(id, path = '') {
      const res = await fetch('/api/premium/media?' + new URLSearchParams({ id, path }));
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not load this album.');
      return d;
    }

    // ================================================================ slide show: the settings window
    const showDlg = el(`<div class="gate buy show-dlg" role="dialog" aria-modal="true" aria-labelledby="showTitle" hidden><div class="gate-card">
      <button class="buy-close" type="button" data-x aria-label="Close" title="Close">×</button>
      <h2 id="showTitle"></h2><p data-intro></p>
      <div class="cs-pick" data-pick hidden></div>
      <div class="so-row" data-options></div>
      <p class="hint so-note">Videos always play to the end. A lower quality uses less data for photos (480p about a tenth of 4K); videos always play at their own size.</p>
      <div class="error" data-err role="alert"></div>
      <div class="so-foot"><span class="hint" data-count></span><button class="btn primary" type="button" data-start>Start slide show</button></div>
    </div></div>`);
    document.body.append(showDlg);
    const dq = (s) => showDlg.querySelector(s);
    let request = null; // { title, log, load }
    let startN = 0;
    const closeDlg = () => { showDlg.hidden = true; startN++; };
    dq('[data-x]').addEventListener('click', closeDlg);
    showDlg.addEventListener('mousedown', (e) => { if (e.target === showDlg) closeDlg(); });
    dq('[data-options]').addEventListener('change', (e) => { if (e.target.dataset.so) readOption(e.target); });
    function openDlg(title, intro, wide) {
      startN++;
      dq('#showTitle').textContent = title;
      dq('[data-intro]').textContent = intro; dq('[data-intro]').hidden = !intro;
      dq('[data-options]').innerHTML = optionFields();
      dq('[data-err]').textContent = ''; dq('[data-count]').textContent = '';
      dq('[data-start]').disabled = false; dq('[data-start]').textContent = 'Start slide show';
      dq('[data-pick]').hidden = !wide;
      showDlg.classList.toggle('wide', wide);
      showDlg.hidden = false;
    }
    function openShow(req) {
      request = req;
      openDlg('Slide show', req.title, false);
      dq('[data-start]').focus();
    }
    dq('[data-start]').addEventListener('click', async () => {
      const btn = dq('[data-start]'), mine = ++startN;
      dq('[data-options]').querySelectorAll('[data-so]').forEach(readOption);
      btn.disabled = true; btn.textContent = 'Loading…';
      dq('[data-err]').textContent = '';
      try {
        const slides = (await request.load((text) => { if (mine === startN) dq('[data-count]').textContent = text; }))
          .filter((s) => (s.kind === 'image' || s.kind === 'video') && s.linkId);
        if (mine !== startN) return; // closed meanwhile
        if (!slides.length) throw new Error('There are no photos or videos here to show.');
        showDlg.hidden = true;
        play(request.title, slides, request.log);
      } catch (err) {
        if (mine === startN) dq('[data-err]').textContent = err.message;
      } finally {
        if (mine === startN) { btn.disabled = false; btn.textContent = 'Start slide show'; if (request.custom) paintCount(); }
      }
    });

    // ================================================================ custom slide show: pick albums, Favorites, a team's photos
    // Its own copy of the page's filters, so narrowing the choice here doesn't change what the page shows.
    const chosen = new Set(); // album ids, 'fav', 'team:<name>'
    let cf = {}; // the filters in this window
    let cfOptions = {}; // the choices in each multi-select filter
    const TITLES = { eventType: 'Event type', eventSubType: 'Event category', league: 'League', team: 'Team', location: 'Location', city: 'City' };
    const isLocked = (l) => Boolean(l.locked && !l.unlocked);
    const teamCount = (team) => { const n = app.teams(), k = Object.keys(n).find((t) => t.toLowerCase() === team.toLowerCase()); return k ? n[k] : 0; };
    const cfMatches = (l, skip) => app.matches(l, skip, cf);
    let only = null; // the albums of one event: { title, ids }, the newest first
    const shownAlbums = () => app.links().filter((l) => (only ? only.ids.includes(l.id) : cfMatches(l))).sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.alias.localeCompare(b.alias));

    function openCustom(event = null) {
      only = event;
      cf = app.pageFilters();
      if (only) { chosen.clear(); for (const l of shownAlbums().slice(0, 10)) chosen.add(l.id); }
      for (const id of [...chosen]) if (id.startsWith('list:') ? !app.lists().some((l) => `list:${l.id}` === id) : id !== 'fav' && !id.startsWith('team:') && !app.links().some((l) => l.id === id && !isLocked(l))) chosen.delete(id);
      request = { title: only?.title || 'Custom slide show', log: {}, load: loadCustom, custom: true };
      openDlg(only ? `Slide show: ${only.title}` : 'Custom slide show', only ? `Tick the albums to include.${only.ids.length > 10 ? ' The 10 newest are ticked.' : ''}` : 'Tick the albums to include. The filters narrow the list; albums you have ticked stay ticked.', true);
      dq('[data-pick]').innerHTML = `<details${only ? ' hidden' : ''} class="cs-fold"${matchMedia('(max-width: 760px)').matches ? '' : ' open'}><summary>Filters <span data-fcount></span></summary><div class="cs-filters" data-filters></div></details>
        <div class="cs-tools"><button type="button" class="link-btn" data-all></button><button type="button" class="link-btn" data-none>Clear ticks</button><button type="button" class="link-btn" data-nofilter>Clear filters</button></div>
        <div class="cs-list" data-list></div>`;
      drawFilters(); drawAlbums();
    }
    function drawFilters() {
      const all = app.links();
      const months = [...new Set(all.map((l) => (l.date || '').slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
      const month = (k, blank) => `<select data-cf="${k}" aria-label="${k === 'from' ? 'From month' : 'To month'}"><option value="">${blank}</option>${months.map((m) => `<option value="${m}"${cf[k] === m ? ' selected' : ''}>${esc(app.monthLabel(m))}</option>`).join('')}</select>`;
      let html = `<label class="cs-wide">Search<input type="text" data-cf="q" value="${esc(cf.q)}" placeholder="Name, place, event…"></label>
        <div class="cs-wide cs-dates"><span>Date range</span><div class="month-range">${month('from', 'Earliest')}<span>to</span>${month('to', 'Latest')}</div></div>`;
      const multi = (k, title) => `<label>${title}<button type="button" class="ms-btn" data-ms="${k}"></button></label>`;
      cfOptions = {};
      for (const [k, title] of Object.entries(TITLES)) {
        const n = new Map();
        for (const l of all) if (cfMatches(l, k)) for (const v of app.valuesOf(l, k)) n.set(v, (n.get(v) || 0) + 1);
        if (k === 'team') for (const [t, c] of Object.entries(app.teams())) if (c > 0 && ![...n.keys()].some((v) => v.toLowerCase() === t.toLowerCase())) n.set(t, 0);
        for (const v of [cf[k]].flat()) if (v && !n.has(v)) n.set(v, 0);
        if (!n.size) continue;
        const names = [...n.keys()].sort((a, b) => a.localeCompare(b)), note = (v) => n.get(v) || (k === 'team' && teamCount(v) ? 'tagged photos' : 0);
        if (app.MULTI.has(k)) { cfOptions[k] = names.map((v) => ({ value: v, note: note(v) })); html += multi(k, title); continue; }
        html += `<label>${title}<select data-cf="${k}"><option value="">${app.FACETS[k].all}</option>${names
          .map((v) => `<option value="${esc(v)}"${cf[k] === v ? ' selected' : ''}>${esc(v)} (${note(v)})</option>`).join('')}</select></label>`;
      }
      cfOptions.fileType = app.typeNames().map((value) => ({ value }));
      html += multi('fileType', 'File type');
      dq('[data-filters]').innerHTML = html;
      for (const b of dq('[data-filters]').querySelectorAll('[data-ms]')) paintCf(b);
    }
    const cfTitle = (k) => TITLES[k] || 'File type';
    function paintCf(b) { const k = b.dataset.ms; app.paintMulti(b, cfTitle(k), cf[k], app.FACETS[k]?.all || 'All file types'); }
    function drawAlbums() {
      const row = (id, name, meta, n, off) => `<label class="cs-row${off ? ' off' : ''}"><input type="checkbox" data-src="${esc(id)}"${chosen.has(id) && !off ? ' checked' : ''}${off ? ' disabled' : ''}>
        <span class="cs-name">${name}</span><span class="cs-meta">${meta}</span>${n === '' ? '' : `<span class="node-count">${n}</span>`}</label>`;
      const favN = app.favorites().filter((f) => !f.locked).length, albums = shownAlbums();
      let html = only ? '' : row('fav', '★ Favorites', '', favN, !favN);
      if (!only) for (const l of app.lists()) html += row(`list:${l.id}`, `☰ ${esc(l.full)}`, '', l.n, !l.n);
      if (!only) for (const t of cf.team) if (teamCount(t)) html += row(`team:${t}`, `Tagged photos · ${esc(t)}`, '', teamCount(t), false);
      html += albums.map((l) => row(l.id, app.lockIcon(l) + esc(l.alias), [l.date && app.fmtDate(l.date), l.location].filter(Boolean).map(esc).join(' · ') + (isLocked(l) ? ' (open it and enter its password first)' : ''), '', isLocked(l))).join('');
      if (!albums.length) html += '<p class="hint">No albums match these filters.</p>';
      dq('[data-list]').innerHTML = html;
      dq('[data-all]').textContent = `Tick all ${albums.filter((l) => !isLocked(l)).length} shown`;
      const active = Object.values(cf).filter(app.isSet).length;
      dq('[data-nofilter]').hidden = !active || Boolean(only);
      dq('[data-fcount]').textContent = active ? `(${active})` : '';
      paintCount();
    }
    function paintCount() {
      const seen = new Set([...dq('[data-list]').querySelectorAll('[data-src]')].map((b) => b.dataset.src));
      const hiddenN = [...chosen].filter((id) => !seen.has(id)).length;
      dq('[data-count]').textContent = `${chosen.size} selected${hiddenN ? ` (${hiddenN} not in this list)` : ''}`;
      dq('[data-start]').disabled = !chosen.size;
    }
    dq('[data-pick]').addEventListener('change', (e) => {
      const { src, cf: k } = e.target.dataset;
      if (src) { if (e.target.checked) chosen.add(src); else chosen.delete(src); paintCount(); }
      else if (k && k !== 'q') { cf[k] = e.target.value; drawFilters(); drawAlbums(); dq(`[data-cf="${k}"]`)?.focus(); }
    });
    dq('[data-pick]').addEventListener('input', (e) => { if (e.target.dataset.cf === 'q') { cf.q = e.target.value.trim(); drawAlbums(); } });
    dq('[data-pick]').addEventListener('click', (e) => {
      const k = e.target.closest('[data-ms]')?.dataset.ms;
      if (k) {
        app.openMulti({
          anchor: () => dq(`[data-ms="${k}"]`), title: cfTitle(k), options: cfOptions[k], values: cf[k], // drawFilters replaces the button, so it is looked up each time
          onChange: (v) => { cf[k] = v; drawFilters(); drawAlbums(); },
        });
        return;
      }
      if (e.target.closest('[data-all]')) for (const l of shownAlbums()) { if (!isLocked(l)) chosen.add(l.id); }
      else if (e.target.closest('[data-none]')) chosen.clear();
      else if (e.target.closest('[data-nofilter]')) { for (const k of Object.keys(cf)) cf[k] = app.noFilter(k); drawFilters(); }
      else return;
      drawAlbums();
    });
    async function loadCustom(progress) {
      const jobs = [...chosen], types = cf.fileType, out = [];
      let done = 0, failed = 0;
      const one = async (id) => {
        try {
          if (id === 'fav') out.push(...app.favorites().filter((f) => !f.locked));
          else if (id.startsWith('list:')) out.push(...(await app.listFiles(id.slice(5))).filter((f) => !f.locked));
          else if (id.startsWith('team:')) out.push(...(await app.teamFiles(id.slice(5))).filter((f) => !f.locked));
          else {
            const l = app.links().find((x) => x.id === id);
            if (l) out.push(...(await media(id)).map((f) => ({ ...f, linkId: id, album: l.alias, albumDate: l.date || '' })));
          }
        } catch { failed++; }
        progress(`Loading ${Math.min(++done + 1, jobs.length)} of ${jobs.length}…`);
      };
      progress(`Loading 1 of ${jobs.length}…`);
      const queue = [...jobs];
      await Promise.all([0, 1, 2].map(async () => { while (queue.length) await one(queue.shift()); })); // three at a time: Dropbox turns away bursts
      if (failed) { if (failed === jobs.length) throw new Error('The albums could not be loaded. Please try again.'); notice(`${failed} album${failed === 1 ? '' : 's'} could not be loaded and ${failed === 1 ? 'is' : 'are'} left out.`); }
      const once = new Map(); // a favorite may also be in a ticked album. The album's copy has the file's date, so it wins.
      for (const f of out) { const k = `${f.linkId}|${f.path.toLowerCase()}`; if (!once.has(k) || (f.modified && !once.get(k).modified)) once.set(k, f); }
      return [...once.values()].filter((f) => !types.length || types.includes(app.typeOf(f)));
    }

    // ================================================================ slide show: the player
    const ss = el(`<div class="ss" role="dialog" aria-modal="true" aria-label="Slide show" hidden>
      <div class="ss-stage"></div>
      <div class="ss-bar">
        <span class="ss-title"></span><span class="ss-pos"></span>
        <span class="ss-ctl"><button class="btn icon-btn" type="button" data-a="prev" aria-label="Previous" title="Previous">${I.prev}</button>
        <button class="btn icon-btn" type="button" data-a="toggle"></button>
        <button class="btn icon-btn" type="button" data-a="next" aria-label="Next" title="Next">${I.next}</button></span>
        <span class="ss-opts"></span>
        <span class="ss-end"><button class="btn icon-btn" type="button" data-a="full"></button>
        <button class="btn icon-btn" type="button" data-a="close" aria-label="Close slide show" title="Close">${I.close}</button></span>
      </div>
      <div class="ss-msg" role="status" hidden></div></div>`);
    document.body.append(ss);
    const sq = (s) => ss.querySelector(s), stage = sq('.ss-stage');
    let slides = [], at = 0, playing = false, token = 0, timer = null, misses = 0, title = '', warm = null, shownAt = -1, awake = null;

    // fixed: a season recap. It keeps its own order and has title cards ({ kind: 'card', title, text }).
    function play(name, list, log = {}, fixed = false) {
      autoStart();
      title = name; slides = fixed ? [...list] : arrange(list);
      ss.classList.toggle('recap', fixed); at = 0; misses = 0; playing = true; shownAt = -1;
      stage.replaceChildren();
      sq('.ss-opts').innerHTML = optionFields();
      if (fixed) sq('.ss-opts .so-order').remove();
      sq('.ss-title').textContent = name;
      ss.hidden = false;
      openLayer(shutShow, showKey);
      setFull(false); paintBar(); keepAwake();
      postLog({ kind: 'slideshow', title: name, count: list.filter((s) => s.kind !== 'card').length, ...log });
      show(0);
      sq('[data-a="toggle"]').focus();
    }
    function shutShow() {
      token++; clearTimeout(timer); playing = false; warm = null;
      dropMedia(stage.querySelectorAll('.ss-slide'));
      if (document.fullscreenElement === ss) document.exitFullscreen().catch(() => {});
      ss.hidden = true; ss.classList.remove('full', 'wake');
      slides = [];
      awake?.release?.().catch(() => {}); awake = null;
    }
    function dropMedia(nodes) {
      for (const n of nodes) {
        const v = n.querySelector('video'), a = n.querySelector('.avi-player');
        if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
        if (a) a.destroy();
        n.remove();
      }
    }
    // Keeps the screen from dimming while the show plays (where the browser allows it).
    async function keepAwake() {
      try { if (!ss.hidden && playing && document.visibilityState === 'visible' && (!awake || awake.released)) awake = await navigator.wakeLock?.request('screen'); } catch { /* not allowed: fine */ }
      if (ss.hidden && awake) { awake.release().catch(() => {}); awake = null; }
    }
    document.addEventListener('visibilitychange', keepAwake);

    function paintBar() {
      const b = sq('[data-a="toggle"]'), f = sq('[data-a="full"]'), full = ss.classList.contains('full');
      b.innerHTML = playing ? I.pause : I.play; b.title = playing ? 'Pause' : 'Play'; b.setAttribute('aria-label', b.title);
      f.innerHTML = (full ? I.unfull : I.full) + (full ? '<span>Exit full screen</span>' : ''); f.title = full ? 'Exit full screen' : 'Full screen'; f.setAttribute('aria-label', f.title);
      f.classList.toggle('icon-btn', !full);
      sq('.ss-pos').textContent = slides.length ? `${at + 1} / ${slides.length}` : '';
    }
    function message(text) { const m = sq('.ss-msg'); m.textContent = text; m.hidden = !text; }

    async function slidePic(it, alive) {
      const t0 = performance.now(), img = await loadImage(previewUrl(it, showSize()), 3, alive);
      if (!document.hidden) autoLearn(performance.now() - t0);
      return img;
    }
    async function show(i) {
      const mine = ++token, it = slides[i];
      clearTimeout(timer);
      at = i; paintBar();
      const box = document.createElement('div');
      box.className = 'ss-slide';
      let video = null;
      const failed = () => {
        if (mine !== token) return;
        dropMedia([box]);
        if (!playing) return message('This one could not be loaded.');
        if (++misses >= Math.min(5, slides.length)) { playing = false; paintBar(); wake(); return message('The photos could not be loaded. Check your connection, then press play.'); }
        timer = setTimeout(() => advance(), 400);
      };
      box.classList.add(i % 2 ? 'odd' : 'even'); box.style.setProperty('--secs', `${prefs.secs + 1}s`);
      if (it.kind === 'card') {
        const card = el('<div class="ss-card"><h2></h2><p></p></div>');
        card.querySelector('h2').textContent = it.title; card.querySelector('p').textContent = it.text || '';
        box.append(card); misses = 0;
      } else if (it.kind === 'video') {
        const avi = /\.avi$/i.test(it.name) && window.AviPlayer;
        video = avi ? window.AviPlayer.create(fileUrl(it), { autoplay: playing }) : document.createElement('video');
        if (!avi) { video.playsInline = true; video.preload = 'auto'; video.disablePictureInPicture = true; video.src = fileUrl(it); }
        video.addEventListener('ended', () => { if (mine === token) { misses = 0; if (playing) advance(); } });
        video.addEventListener(avi ? 'failed' : 'error', () => { if (video.isConnected || mine === token) failed(); });
        box.append(video);
      } else {
        try { box.append(warm?.path === it.path && warm.linkId === it.linkId ? await warm.img : await slidePic(it, () => mine === token)); }
        catch { return failed(); }
        if (mine !== token) return;
        misses = 0;
      }
      message('');
      const old = [...stage.querySelectorAll('.ss-slide')];
      for (const o of old) { const v = o.querySelector('video'); if (v) v.pause(); o.querySelector('.avi-player')?.pause(); }
      stage.append(box);
      shownAt = i;
      requestAnimationFrame(() => requestAnimationFrame(() => { box.classList.add('in'); old.forEach((o) => o.classList.remove('in')); }));
      setTimeout(() => dropMedia(old), 700);
      if (video) { if (playing) startVideo(video); } else if (playing) schedule();
      // Get the next photo ready, so slides change on time.
      const next = slides[(i + 1) % slides.length];
      if (next && next !== it && next.kind === 'image') { warm = { path: next.path, linkId: next.linkId, img: slidePic(next, () => !ss.hidden) }; warm.img.catch(() => {}); }
    }
    function startVideo(v) {
      const r = v.play?.();
      if (v.tagName !== 'VIDEO') return;
      r?.catch((err) => { // the browser blocks sound until a click: play without it rather than stop the show
        if (err.name !== 'NotAllowedError' || !v.isConnected) return;
        v.muted = true; v.play().catch(() => {});
        message('Tap the video to turn its sound on.');
        v.addEventListener('click', () => { v.muted = false; message(''); }, { once: true });
      });
    }
    function schedule() { clearTimeout(timer); timer = setTimeout(() => advance(), prefs.secs * 1000); }
    const currentVideo = () => stage.querySelector('.ss-slide:last-child video, .ss-slide:last-child .avi-player');
    // To the next slide; at the end, start over (Repeat) or stop on the last one.
    function advance() {
      if (at + 1 < slides.length) return show(at + 1);
      if (prefs.repeat) {
        if (prefs.order === 'random' && slides.length > 2 && !ss.classList.contains('recap')) { const last = slides[at]; do shuffle(slides); while (slides[0] === last); }
        if (slides.length === 1 && slides[0].kind !== 'video') return schedule();
        return show(0);
      }
      playing = false; paintBar(); wake();
    }
    function toggle() {
      playing = !playing; paintBar(); misses = 0;
      const v = shownAt === at ? currentVideo() : null;
      if (!playing) { clearTimeout(timer); v?.pause(); return; }
      keepAwake();
      if (shownAt !== at) return show(at);                      // it failed to load: try again
      if (v && !(v.ended || v.aviState?.().ended)) return startVideo(v);
      if (at + 1 >= slides.length && !v) return prefs.repeat ? schedule() : show(0); // stopped at the end: from the top
      if (v) return at + 1 >= slides.length ? show(0) : advance();
      schedule();
    }
    const step = (d) => { misses = 0; show((at + d + slides.length) % slides.length); };

    // ---- full screen: every toolbar goes; moving the mouse or touching brings the bar down from the top for a moment.
    // iPhones have no full screen for pages, so there the show just fills the page without its bar.
    let wakeTimer = null, lastX = -1, lastY = -1;
    function wake() {
      ss.classList.add('wake');
      clearTimeout(wakeTimer);
      wakeTimer = setTimeout(() => {
        if (sq('.ss-bar').matches(':hover') && matchMedia('(hover: hover)').matches || sq('.ss-opts').contains(document.activeElement)) return wake();
        ss.classList.remove('wake');
      }, 2500);
    }
    function setFull(on) {
      ss.classList.toggle('full', on);
      ss.classList.remove('wake'); clearTimeout(wakeTimer);
      if (on) document.activeElement?.blur?.();
      paintBar();
    }
    async function toggleFull() {
      const on = !ss.classList.contains('full');
      if (!on) { if (document.fullscreenElement) await document.exitFullscreen().catch(() => {}); setFull(false); return; }
      setFull(true); // at once: where the browser refuses or never answers, the show fills the page instead
      ss.requestFullscreen?.({ navigationUI: 'hide' })?.catch(() => {});
    }
    document.addEventListener('fullscreenchange', () => { if (!ss.hidden && !document.fullscreenElement) setFull(false); });
    // (Browsers also report a "move" when something appears under a still mouse: only a real one counts.)
    ss.addEventListener('pointermove', (e) => { if (e.clientX === lastX && e.clientY === lastY) return; const first = lastX < 0; lastX = e.clientX; lastY = e.clientY; if (!first) wake(); });
    ss.addEventListener('pointerdown', wake);

    ss.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a === 'prev') step(-1); else if (a === 'next') step(1); else if (a === 'toggle') toggle();
      else if (a === 'full') toggleFull(); else if (a === 'close') closeLayer();
    });
    sq('.ss-opts').addEventListener('change', (e) => {
      const k = readOption(e.target);
      if (k === 'secs' && playing && !currentVideo()) schedule();
      if (k === 'order') { // keep the slide on screen; the rest falls in around it
        const now = slides[at], list = arrange(slides);
        if (prefs.order === 'random') { list.splice(list.indexOf(now), 1); list.unshift(now); }
        slides = list; at = shownAt = slides.indexOf(now); paintBar();
        warm = null;
      }
      if (k === 'quality') { warm = null; if (slides[at]?.kind === 'image') show(at); } // this photo again, in the new quality
      if (k !== 'secs') e.target.blur();
    });
    function showKey(e) {
      const typing = e.target.matches?.('input[type=number], select');
      if (e.key === 'Escape') { if (ss.classList.contains('full')) toggleFull(); else closeLayer(); return; }
      if (typing) return;
      if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === ' ' && !e.target.closest?.('button, input')) { e.preventDefault(); toggle(); }
      else if (e.key === 'f' && !e.ctrlKey && !e.metaKey) toggleFull();
      else if (e.key === 'Tab') wake();
    }
    // Swipe left / right on touch screens.
    let sx = null, sy = 0;
    stage.addEventListener('touchstart', (e) => { sx = e.touches.length === 1 && !(window.visualViewport?.scale > 1.01) ? e.touches[0].clientX : null; sy = e.touches[0].clientY; }, { passive: true });
    stage.addEventListener('touchend', (e) => {
      if (sx === null) return;
      const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
      sx = null;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
    }, { passive: true });

    // ================================================================ photo editor
    // Works on the preview (quick); the full-size original is only fetched, changed and saved when Download is pressed.
    const OWN = ['strength', 'tilt', 'blur']; // sliders kept in E itself; the rest are in E.adj
    const RATIOS = [['free', 'Free'], ['orig', 'Original shape'], ['1', 'Square'], ['1.25', '4 × 5 / 8 × 10'], ['1.4', '5 × 7'], ['1.5', '4 × 6'], ['1.29412', '8.5 × 11'], ['1.77778', '16 × 9']];
    // A slider and its number, which can be typed as well.
    // Settings that go both ways (-100…100, and -15…15 degrees for Straighten) are shown as 0 to 100 with 50 in the middle,
    // so nobody has to type a minus. Only shown: E, the saved looks and the picture code keep the real values.
    const HALF = { ...Object.fromEntries(ADJUST.map(([k]) => [k, 100])), tilt: 15 };
    const toShown = (k, v) => (HALF[k] ? Number((50 + v / HALF[k] * 50).toFixed(1)) : v);
    const fromShown = (k, s) => (HALF[k] ? Number(((s - 50) / 50 * HALF[k]).toFixed(2)) : s);
    const slider = (k, label, min = 0, step = 1) => { const v = HALF[k] ? 50 : 0, at = `min="${min}" max="100" step="${step}" value="${v}"`; return `<div class="ed-slider"><span>${label}</span><span class="ed-num"><input type="number" ${at} data-num="${k}" aria-label="${label}, number"></span><input type="range" ${at} data-adj="${k}" aria-label="${label}"></div>`; };
    const ed = el(`<div class="ed" role="dialog" aria-modal="true" aria-label="Edit photo" hidden>
      <div class="ed-bar"><span class="ed-name"></span>
        <button class="btn" type="button" data-e="compare" title="Hold to see the photo without the changes">Hold to compare</button>
        <button class="btn" type="button" data-e="reset">Reset all</button>
        <button class="btn primary" type="button" data-e="save">Download</button>
        <button class="btn icon-btn" type="button" data-e="close" aria-label="Close" title="Close">${I.close}</button></div>
      <div class="ed-stage"><div class="spinner"></div><div class="ed-frame" hidden><canvas></canvas><div class="ed-crop">${['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((h) => `<i data-h="${h}" class="h-${h}"></i>`).join('')}</div></div></div>
      <div class="ed-side">
        <section><h3>Crop</h3><div class="ed-croprow"><select data-e="ratio" aria-label="Crop shape">${RATIOS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
          <button class="btn icon-btn" type="button" data-e="flip" aria-label="Swap tall and wide" title="Swap tall and wide">${I.flip}</button>
          <button class="btn icon-btn" type="button" data-e="rotate" aria-label="Turn right" title="Turn right">${I.rotate}</button></div>
          <p class="hint ed-size"></p>
          ${slider('tilt', 'Straighten', 0, 0.5)}</section>
        <section><h3>My looks</h3><div class="ed-looks"></div><button class="btn" type="button" data-e="savelook">Save this look…</button></section>
        <section><h3>Filters</h3><div class="ed-filters"></div>${slider('strength', 'Filter strength', 0)}</section>
        <section><h3>Light and colour</h3><button class="btn ed-auto" type="button" data-e="auto" aria-pressed="false" title="Sets the sliders below to suit this photo">✨ Auto adjust</button>${ADJUST.map(([k, t]) => slider(k, t)).join('')}</section>
        <section><h3>Background blur</h3>${slider('blur', 'Blur', 0)}
          <div class="ed-brush" hidden><p class="hint">Not quite right? Paint on the photo to fix it.</p><div class="ed-croprow">
            <button class="btn" type="button" data-brush="keep" aria-pressed="false">Paint sharp</button><button class="btn" type="button" data-brush="blur" aria-pressed="false">Paint blurred</button></div>${slider('brush', 'Brush size', 5)}</div></section>
        <label class="check ed-typing"><input type="checkbox" data-e="typing"> Type slider numbers</label>
      </div>
      <div class="ed-status" role="status" hidden></div></div>`);
    document.body.append(ed);
    const eq = (s) => ed.querySelector(s), frame = eq('.ed-frame'), canvas = eq('canvas'), cropBox = eq('.ed-crop');
    const g2 = canvas.getContext('2d', { willReadFrequently: true });
    let item = null, src = null, base = null, work = null, E = null, edToken = 0, busy = false, edDirty = false;
    let mask = null, finding = false, brush = '', brushSize = 30, looks = [];
    const fresh = () => ({ tilt: 0, blur: 0, rot: 0, crop: { x: 0, y: 0, w: 1, h: 1 }, ratio: 'free', tall: false, filter: 'none', strength: 100, adj: {} });
    // The photo's size after turning.
    const turned = (img = src) => { const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height; return E.rot % 2 ? [h, w] : [w, h]; };

    async function openEditor(it) {
      const mine = ++edToken;
      item = it; src = null; E = fresh(); auto = null; busy = false; edDirty = false; mask = null; finding = false; setBrush('');
      loadLooks().then((l) => { looks = l; drawLooks(); });
      eq('.ed-name').textContent = it.name;
      eq('.ed-stage .spinner').hidden = false; frame.hidden = true;
      status(''); ed.hidden = false; ed.classList.add('loading');
      eq('[data-e=save]').title = app.paysPerDownload() ? 'Uses 1 download, unless you already downloaded this photo' : '';
      openLayer(() => { edToken++; ed.hidden = true; src = base = work = null; canvas.width = canvas.height = 1; }, (e) => { const t = document.activeElement; if (t?.dataset.num) { if (e.key === 'Enter' || e.key === 'Escape') t.blur(); } else if (e.key === 'Escape') leaveEditor(); });
      paintControls();
      try {
        const img = await loadImage(previewUrl(it), 3, () => mine === edToken);
        if (mine !== edToken) return;
        src = img;
        eq('.ed-stage .spinner').hidden = true; frame.hidden = false; ed.classList.remove('loading');
        rebase(); drawChips();
      } catch (err) { if (mine === edToken) { eq('.ed-stage .spinner').hidden = true; status(err.message, true); } }
    }
    function leaveEditor() {
      if (busy && !confirm('The photo is still being saved. Stop?')) return;
      if (!busy && edDirty && !confirm('Close without downloading your edited photo?')) return;
      closeLayer();
    }
    function status(text, bad) { const s = eq('.ed-status'); s.textContent = text; s.hidden = !text; s.classList.toggle('bad', Boolean(bad)); }
    // The small copy being worked on, turned the right way.
    function rebase() {
      const [w, h] = turned(), k = Math.min(1, 1500 / Math.max(w, h));
      canvas.width = Math.round(w * k); canvas.height = Math.round(h * k);
      if (E.blur && mask) drawBlurred(g2, src, mask, E.blur, E.rot, canvas.width, canvas.height, 0, 0, E.tilt);
      else drawTurned(g2, src, E.rot, canvas.width, canvas.height, 0, 0, E.tilt);
      base = g2.getImageData(0, 0, canvas.width, canvas.height);
      work = g2.createImageData(canvas.width, canvas.height);
      fit(); render(); paintCrop();
    }
    function fit() {
      if (!src || ed.hidden) return;
      const st = eq('.ed-stage'), cs = getComputedStyle(st), W = st.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), H = st.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const k = Math.min(W / canvas.width, H / canvas.height);
      frame.style.width = `${Math.max(40, canvas.width * k)}px`; frame.style.height = `${Math.max(40, canvas.height * k)}px`;
    }
    addEventListener('resize', fit);
    let raf = 0;
    function render(plain = false) {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!base) return;
        if (plain && E.blur) return drawTurned(g2, src, E.rot, canvas.width, canvas.height, 0, 0, E.tilt); // comparing: without the blur too
        applyRecipe(base.data, work.data, plain ? null : recipe(E.adj, E.filter, E.strength));
        g2.putImageData(work, 0, 0);
      });
    }
    function drawChips() {
      const w = 96, h = 72, c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
      c.width = w; c.height = h;
      const iw = src.naturalWidth, ih = src.naturalHeight, k = Math.max(w / iw, h / ih);
      g.drawImage(src, (w - iw * k) / 2, (h - ih * k) / 2, iw * k, ih * k);
      const from = g.getImageData(0, 0, w, h);
      eq('.ed-filters').replaceChildren(...FILTERS.map(([key, name]) => {
        const b = el(`<button type="button" class="ed-chip" data-filter="${key}" aria-pressed="${E.filter === key}"><canvas width="${w}" height="${h}"></canvas><span>${esc(name)}</span></button>`);
        const g3 = b.querySelector('canvas').getContext('2d'), to = g3.createImageData(w, h);
        applyRecipe(from.data, to.data, recipe({}, key, 100));
        g3.putImageData(to, 0, 0);
        return b;
      }));
    }
    function paintControls() {
      ed.querySelectorAll('[data-adj]').forEach((r) => {
        const k = r.dataset.adj, v = toShown(k, OWN.includes(k) ? E[k] : k === 'brush' ? brushSize : E.adj[k] || 0);
        r.value = v;
        const num = eq(`[data-num="${k}"]`);
        if (num !== document.activeElement) num.value = v; // not while it is being typed
      });
      eq('[data-e="auto"]').setAttribute('aria-pressed', String(autoOn()));
      eq('[data-adj="strength"]').closest('.ed-slider').hidden = E.filter === 'none';
      eq('[data-e="ratio"]').value = E.ratio;
      eq('[data-e="flip"]').disabled = E.ratio === 'free' || E.ratio === 'orig' || E.ratio === '1';
      ed.querySelectorAll('[data-filter]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === E.filter)));
      eq('[data-e="save"]').disabled = busy;
      eq('.ed-brush').hidden = !E.blur || !mask;
      if (!E.blur && brush) setBrush('');
    }

    // ---- saved looks: the filter and the light and colour sliders, kept on the server under a name
    let looksGot = null;
    const loadLooks = () => (looksGot ||= fetch('/api/looks').then((r) => (r.ok ? r.json() : [])).catch(() => []));
    const looksChanged = (list) => { looks = list.sort((a, b) => a.name.localeCompare(b.name)); looksGot = Promise.resolve(looks); drawLooks(); };
    function drawLooks() {
      eq('.ed-looks').innerHTML = looks.length ? looks.map((l) => `<span class="ed-look"><button type="button" data-look="${esc(l.id)}">${esc(l.name)}</button><button type="button" data-unlook="${esc(l.id)}" aria-label="Delete ${esc(l.name)}" title="Delete">×</button></span>`).join('')
        : '<p class="hint">Save your filter and slider settings to use them again, on one photo or many.</p>';
    }
    async function saveLook() {
      if (E.filter === 'none' && !Object.values(E.adj).some(Boolean)) return status('Pick a filter or move a slider first.', true);
      const name = await app.askName({ title: 'Name this look', save: (n) => n });
      if (!name) return;
      if (looks.some((l) => l.name.toLowerCase() === name.toLowerCase()) && !confirm(`Replace your look “${name}”?`)) return;
      const r = await fetch('/api/looks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, filter: E.filter, strength: E.strength, adj: E.adj }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return status(d.error || 'The look could not be saved.', true);
      looksChanged([...looks.filter((l) => l.id !== d.id), d]);
      status(`Saved “${d.name}”. To use it on many photos, press Select in an album.`);
    }
    async function dropLook(id) {
      const l = looks.find((x) => x.id === id);
      if (!l || !confirm(`Delete your look “${l.name}”?`)) return;
      const r = await fetch(`/api/looks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (r.ok) looksChanged(looks.filter((x) => x.id !== id)); else status('The look could not be deleted.', true);
    }

    // ---- background blur: people stay sharp; the brushes correct what was found
    async function needMask() {
      if (mask || finding) return;
      // These are saved from the preview: blurring would take its watermark off.
      if (NO_DECODE.test(item.name) && !unmarked().u) { E.blur = 0; paintControls(); return status('Background blur isn’t available for this kind of file.', true); }
      const mine = edToken; finding = true; status('Finding the people in the photo…');
      try {
        const r = await findPeople(src);
        if (mine !== edToken) return;
        mask = r.mask;
        status(r.share < 0.005 ? 'No people were found. Use “Paint sharp” to mark what should stay sharp.' : '');
      } catch (err) {
        console.error(err);
        if (mine === edToken) { E.blur = 0; status('Background blur could not start on this device.', true); }
      } finally { if (mine === edToken) { finding = false; paintControls(); rebase(); } }
    }
    let rebaseRaf = 0;
    const rebaseSoon = () => { cancelAnimationFrame(rebaseRaf); rebaseRaf = requestAnimationFrame(() => { if (src) rebase(); }); };
    function setBrush(b) {
      brush = b; ed.classList.toggle('brushing', Boolean(b));
      ed.querySelectorAll('[data-brush]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.brush === b)));
    }
    let stroke = null;
    function dab(e) {
      const f = frame.getBoundingClientRect(), W = canvas.width, H = canvas.height;
      const p = turnMatrix(E.rot, W, H, 0, 0, E.tilt).inverse().transformPoint(new DOMPoint((e.clientX - f.left) / f.width * W, (e.clientY - f.top) / f.height * H));
      const x = p.x / (E.rot % 2 ? H : W) * mask.width, y = p.y / (E.rot % 2 ? W : H) * mask.height, r = Math.max(3, brushSize / 100 * 0.25 * Math.max(mask.width, mask.height));
      const g = mask.getContext('2d'), from = stroke || { x, y }, n = Math.max(1, Math.ceil(Math.hypot(x - from.x, y - from.y) / (r / 3)));
      g.save(); g.globalCompositeOperation = brush === 'keep' ? 'source-over' : 'destination-out';
      for (let i = 1; i <= n; i++) {
        const cx = from.x + (x - from.x) * i / n, cy = from.y + (y - from.y) * i / n, soft = g.createRadialGradient(cx, cy, r * 0.6, cx, cy, r);
        soft.addColorStop(0, 'rgba(255,255,255,1)'); soft.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = soft; g.beginPath(); g.arc(cx, cy, r, 0, 7); g.fill();
      }
      g.restore();
      stroke = { x, y }; edDirty = true; rebaseSoon();
    }
    canvas.addEventListener('pointerdown', (e) => { if (!brush || !mask || busy || !e.isPrimary) return; e.preventDefault(); canvas.setPointerCapture(e.pointerId); stroke = null; dab(e); });
    canvas.addEventListener('pointermove', (e) => { if (stroke) dab(e); });
    for (const t of ['pointerup', 'pointercancel']) canvas.addEventListener(t, () => { stroke = null; });

    // ---- crop: kept as fractions of the turned photo, so it fits the original whatever its size
    function ratio() { // width / height, or 0 for any
      if (E.ratio === 'free') return 0;
      const [w, h] = turned();
      if (E.ratio === 'orig') return w / h;
      return E.tall ? 1 / Number(E.ratio) : Number(E.ratio);
    }
    function paintCrop() {
      const { x, y, w, h } = E.crop;
      Object.assign(cropBox.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` });
      cropBox.classList.toggle('whole', w > 0.9999 && h > 0.9999);
      const [W, H] = turned();
      eq('.ed-size').textContent = w > 0.9999 && h > 0.9999 ? 'Drag the corners or edges of the photo to crop it.' : `Keeping ${Math.round(w * 100)}% × ${Math.round(h * 100)}% of the photo${ratio() ? '' : ` (${(w * W / (h * H)).toFixed(2)} : 1)`}. Drag inside to move it.`;
    }
    // The biggest crop of the chosen shape, around the middle of the current one.
    function fitCrop() {
      const r = ratio();
      if (!r) return paintCrop();
      const [W, H] = turned(), w = Math.min(1, r * H / W), h = Math.min(1, W / (r * H)), c = E.crop;
      E.crop = { x: clamp(c.x + c.w / 2 - w / 2, 0, 1 - w), y: clamp(c.y + c.h / 2 - h / 2, 0, 1 - h), w, h };
      paintCrop();
    }
    let drag = null;
    cropBox.addEventListener('pointerdown', (e) => {
      if (busy || !e.isPrimary) return;
      e.preventDefault();
      cropBox.setPointerCapture(e.pointerId);
      const f = frame.getBoundingClientRect(), h = e.target.dataset.h || '';
      drag = { x: e.clientX, y: e.clientY, W: f.width, H: f.height, c: { ...E.crop }, h, hx: h.includes('e') ? 1 : h.includes('w') ? -1 : 0, hy: h.includes('s') ? 1 : h.includes('n') ? -1 : 0 };
    });
    cropBox.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const { c, W, H, h, hx, hy } = drag, dx = (e.clientX - drag.x) / W, dy = (e.clientY - drag.y) / H;
      edDirty = true;
      if (!h) { E.crop = { ...c, x: clamp(c.x + dx, 0, 1 - c.w), y: clamp(c.y + dy, 0, 1 - c.h) }; return paintCrop(); }
      const min = 0.05, r = ratio() * H / W; // the shape, in fractions
      // The side or corner opposite the one being dragged stays put; with a fixed shape, an edge grows both ways from the middle.
      const roomX = hx > 0 ? 1 - c.x : hx < 0 ? c.x + c.w : 2 * Math.min(c.x + c.w / 2, 1 - c.x - c.w / 2);
      const roomY = hy > 0 ? 1 - c.y : hy < 0 ? c.y + c.h : 2 * Math.min(c.y + c.h / 2, 1 - c.y - c.h / 2);
      let w = clamp(c.w + hx * dx, min, hx ? roomX : 1), ht = clamp(c.h + hy * dy, min, hy ? roomY : 1);
      if (r) {
        if (hx && hy) w = Math.max(w, ht * r); else if (hy) w = ht * r;
        w = Math.min(w, roomX, roomY * r); ht = w / r;
      }
      E.crop = { w, h: ht, x: hx > 0 ? c.x : hx < 0 ? c.x + c.w - w : r ? c.x + c.w / 2 - w / 2 : c.x, y: hy > 0 ? c.y : hy < 0 ? c.y + c.h - ht : r ? c.y + c.h / 2 - ht / 2 : c.y };
      paintCrop();
    });
    for (const t of ['pointerup', 'pointercancel']) cropBox.addEventListener(t, () => { drag = null; });

    // Pressing Auto again puts the sliders back as they were.
    let auto = null; // { was, now } the light and colour settings before and after
    const sameAdj = (a, b) => ADJUST.every(([k]) => (a[k] || 0) === (b[k] || 0));
    const autoOn = () => Boolean(auto && E && sameAdj(E.adj, auto.now));
    function autoPress() {
      if (autoOn()) { E.adj = auto.was; auto = null; status(''); }
      else {
        const now = autoAdjust(base.data, canvas.width, canvas.height, E.crop);
        if (!Object.keys(now).length) return status('This photo already looks balanced, so Auto changed nothing.');
        auto = { was: { ...E.adj }, now }; E.adj = { ...now };
        status('');
      }
      edDirty = true; paintControls(); render();
    }
    ed.addEventListener('input', (e) => {
      const typed = e.target.dataset.num, k = e.target.dataset.adj || typed;
      if (!k || !src) return;
      let v = Number(e.target.value);
      if (typed) { // half-typed ("-") waits; too much counts as the most there is
        if (e.target.value === '' || !Number.isFinite(v)) return;
        const step = Number(e.target.step);
        v = clamp(Number((Math.round(v / step) * step).toFixed(1)), Number(e.target.min), Number(e.target.max));
      }
      v = fromShown(k, v);
      if (k === 'brush') { brushSize = v; return paintControls(); }
      if (OWN.includes(k)) E[k] = v; else E.adj[k] = v;
      edDirty = true; paintControls();
      if (k === 'blur' && v && !mask) return void needMask();
      if (k === 'tilt') { frame.classList.add('level'); clearTimeout(levelTimer); levelTimer = setTimeout(() => frame.classList.remove('level'), 1200); }
      if (k === 'tilt' || k === 'blur') rebaseSoon(); else render();
    });
    let levelTimer = null;
    // Typing the numbers is off until it is ticked, and remembered on this device. While off they only show the value.
    const typing = eq('input[data-e="typing"]');
    const setTyping = (on) => { typing.checked = on; ed.classList.toggle('typing', on); ed.querySelectorAll('[data-num]').forEach((n) => { n.disabled = !on; }); };
    typing.addEventListener('change', () => { setTyping(typing.checked); try { localStorage.setItem('ptp_ed_typing', typing.checked ? '1' : '0'); } catch { /* private mode */ } });
    let typingWas = false; try { typingWas = localStorage.getItem('ptp_ed_typing') === '1'; } catch { /* private mode */ }
    setTyping(typingWas);
    ed.addEventListener('focusin', (e) => { if (e.target.dataset.num) e.target.select(); });
    ed.addEventListener('focusout', (e) => { if (e.target.dataset.num && E) setTimeout(() => { if (E) paintControls(); }); }); // shows what is used
    // Double-click a slider to put it back.
    ed.addEventListener('dblclick', (e) => { const k = (e.target.matches('.ed-slider') ? e.target.querySelector('[data-adj]') : e.target).dataset.adj; if (!k || !src || k === 'brush') return; if (OWN.includes(k)) E[k] = k === 'strength' ? 100 : 0; else E.adj[k] = 0; paintControls(); rebaseSoon(); });
    ed.addEventListener('change', (e) => {
      if (e.target.dataset.e !== 'ratio' || !src) return;
      const [w, h] = turned();
      E.ratio = e.target.value; E.tall = h > w; edDirty = true;
      paintControls(); fitCrop();
    });
    const cmp = eq('[data-e="compare"]');
    cmp.addEventListener('pointerdown', () => render(true));
    for (const t of ['pointerup', 'pointerleave', 'pointercancel']) cmp.addEventListener(t, () => render());
    cmp.addEventListener('contextmenu', (e) => e.preventDefault());
    ed.addEventListener('click', (e) => {
      const f = e.target.closest('[data-filter]')?.dataset.filter, a = e.target.closest('[data-e]')?.dataset.e;
      if (a === 'close') return leaveEditor();
      if (!src || busy) return;
      const b = e.target.closest('[data-brush]')?.dataset.brush, look = looks.find((l) => l.id === e.target.closest('[data-look]')?.dataset.look), un = e.target.closest('[data-unlook]')?.dataset.unlook;
      if (b) return setBrush(brush === b ? '' : b);
      if (un) return void dropLook(un);
      if (look) { E.filter = FILTERS.some(([n]) => n === look.filter) ? look.filter : 'none'; E.strength = look.strength; E.adj = { ...look.adj }; edDirty = true; paintControls(); return render(); }
      if (a === 'savelook') return void saveLook();
      if (a === 'auto') return autoPress();
      if (f) { E.filter = f; E.strength = 100; edDirty = true; paintControls(); render(); }
      else if (a === 'flip') { E.tall = !E.tall; edDirty = true; fitCrop(); }
      else if (a === 'rotate') {
        const { x, y, w, h } = E.crop;
        E.rot = (E.rot + 1) % 4; E.crop = { x: 1 - y - h, y: x, w: h, h: w }; E.tall = !E.tall; edDirty = true;
        rebase();
      } else if (a === 'reset') { E = fresh(); auto = null; edDirty = false; mask = null; setBrush(''); paintControls(); rebase(); }
      else if (a === 'save') save();
    });

    // ---- the full-size original, with the same changes
    // RAW and TIFF files can't be opened by a browser: those are saved from the preview.
    const NO_DECODE = /\.(cr2|cr3|nef|arw|dng|raf|orf|rw2|tiff?)$/i;
    const smallCanvas = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);
    async function original(it, alive, status) {
      const res = await fetch(fileUrl(it, { download: '1', edited: '1' }));
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || 'The photo could not be downloaded. Please try again.'); }
      const total = Number(res.headers.get('content-length')) || 0, parts = [], reader = res.body.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!alive()) { reader.cancel(); return null; }
        parts.push(value); got += value.length;
        status(total ? `Getting the full-size photo… ${Math.round(got / total * 100)}%` : 'Getting the full-size photo…');
      }
      const blob = new Blob(parts, { type: /\.jpe?g$/i.test(it.name) ? 'image/jpeg' : res.headers.get('content-type') || '' });
      if (window.createImageBitmap) try { return await createImageBitmap(blob); } catch { /* try the other way */ }
      const url = URL.createObjectURL(blob), img = new Image();
      try { img.src = url; await img.decode(); return img; } catch { return null; } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
    }
    // For the other tools (studio.js): the full-size original, or the preview where the browser can't open the file.
    async function fullSize(it, alive, say) {
      const pic = NO_DECODE.test(it.name) ? null : await original(it, alive, say);
      if (!alive()) return null;
      if (pic) return { pic, small: false };
      if (NO_DECODE.test(it.name)) postLog({ kind: 'edit', id: it.linkId, path: it.path });
      return { pic: await loadImage(previewUrl(it), 3, alive), small: true };
    }
    async function save() {
      if (!(await app.mayDownload()) || !item || busy) return;
      const mine = edToken, alive = () => mine === edToken, it = item;
      busy = true; paintControls(); status('Getting the full-size photo…');
      let pic = null, note = '';
      try {
        await window.PtpSignature?.load(); // before anything is paid for
        if (!NO_DECODE.test(it.name)) pic = await original(it, alive, status);
        if (!alive()) return;
        const [pw, ph] = turned(src);
        // Not readable here, or its shape doesn't match what was edited: use the preview, and say so.
        if (pic) { const [w, h] = turned(pic); if (Math.abs(w / h - pw / ph) > 0.02 * pw / ph) { pic.close?.(); pic = null; } }
        if (!pic && E.blur && !unmarked().u) throw new Error('This file can’t be opened at full size here, so it can’t be saved with a blurred background. Set the blur to 0 to save it.');
        if (!pic) { pic = src; note = ` This kind of file can't be edited at full size, so it was saved at preview size${unmarked().u ? '' : ', with the watermark'}.`; if (NO_DECODE.test(it.name)) postLog({ kind: 'edit', id: it.linkId, path: it.path }); }
        status('Applying your changes…'); await wait(30);
        const [W0, H0] = turned(pic), c = E.crop;
        let k = 1;
        if (smallCanvas) k = Math.min(1, Math.sqrt(16.7e6 / (W0 * c.w * H0 * c.h))); // iPhones and iPads can't draw more than this at once
        if (k < 1) note = ' It was made a little smaller, as this device can\'t edit photos that large.';
        const W = W0 * k, H = H0 * k, w = Math.max(1, Math.round(W * c.w)), h = Math.max(1, Math.round(H * c.h));
        const out = document.createElement('canvas'), g = out.getContext('2d', { willReadFrequently: true });
        out.width = w; out.height = h;
        const place = [E.rot, W, H, Math.round(W * c.x), Math.round(H * c.y), E.tilt];
        if (E.blur && mask) drawBlurred(g, pic, mask, E.blur, ...place); else drawTurned(g, pic, ...place);
        // Phil's text in the corner: cropped off or never there, then it is added when the colours are done (signature.js).
        const [dw, dh] = E.rot % 2 ? [H, W] : [W, H], pw0 = pic.naturalWidth || pic.width, ph0 = pic.naturalHeight || pic.height;
        const mark = window.PtpSignature?.check(g, pic, turnMatrix(...place).scaleSelf(dw / pw0, dh / ph0), Boolean(E.blur && mask));
        if (pic !== src) pic.close?.();
        const r = recipe(E.adj, E.filter, E.strength), rows = 256;
        if (r) for (let y = 0; y < h; y += rows) {
          const d = g.getImageData(0, y, w, Math.min(rows, h - y));
          applyRecipe(d.data, d.data, r);
          g.putImageData(d, 0, y);
          if (y / rows % 4 === 3) { status(`Applying your changes… ${Math.round(y / h * 100)}%`); await wait(0); if (!alive()) return; }
        }
        window.PtpSignature?.put(g, mark);
        const blob = await new Promise((done) => out.toBlob(done, 'image/jpeg', 0.95));
        out.width = out.height = 1;
        if (!alive()) return;
        if (!blob) throw new Error('This device ran out of memory for a photo this large. Try cropping it more.');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${it.name.replace(/\.[^.]+$/, '')} (edited).jpg`;
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        edDirty = false;
        status(`Saved ${w} × ${h} pixels to your downloads.${note}`);
        app.downloaded();
      } catch (err) {
        if (alive()) status(err.message || 'The photo could not be saved.', true);
      } finally {
        if (alive()) { busy = false; paintControls(); }
      }
    }

    const api = { openShow, openCustom, openEditor, media, onPop };
    Object.assign(api, window.PtpStudio?.create(app, { el, play, prefs, goodSecs, savePrefs, media, fullSize, loadImage, previewUrl, fileUrl, loadLooks, recipe, applyRecipe, openLayer, closeLayer, newCanvas, FILTERS, smallCanvas, byDate, icons: I }));
    return api;
  }

  // ================================================================ sliders on touch screens
  // A browser moves a slider as soon as a finger lands on it, even when the finger is only scrolling past. Here the
  // slider itself takes no touches (styles.css, .touch-sliders): its row does. Up or down scrolls, only a sideways drag
  // changes the value, by as much as the finger moves, and a tap changes nothing.
  document.documentElement.classList.add('touch-sliders');
  let hold = null; // { id, row, input, x, y, from: value when the drag began, or null until it is one }
  addEventListener('pointerdown', (e) => {
    if (hold && e.isPrimary) hold = null;
    const row = e.target.closest?.('.ed-slider');
    if (!row || !e.isPrimary || e.button || !matchMedia('(pointer: coarse)').matches || e.target.closest('input')) return;
    const input = row.querySelector('input[type="range"]');
    if (input && !input.disabled) hold = { id: e.pointerId, row, input, x: e.clientX, y: e.clientY, from: null };
  });
  addEventListener('pointermove', (e) => {
    if (!hold || e.pointerId !== hold.id) return;
    const dx = e.clientX - hold.x, dy = e.clientY - hold.y, i = hold.input;
    if (hold.from === null) {
      if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) { hold = null; return; } // scrolling
      if (Math.abs(dx) < 8) return;
      hold.from = Number(i.value); hold.x = e.clientX;
      try { hold.row.setPointerCapture(e.pointerId); } catch { /* the finger is gone already */ }
      return;
    }
    const was = i.value;
    i.value = hold.from + dx / Math.max(1, i.clientWidth - 16) * (Number(i.max) - Number(i.min)); // 16: about the width of the knob
    if (i.value !== was) i.dispatchEvent(new Event('input', { bubbles: true }));
  });
  for (const t of ['pointerup', 'pointercancel']) addEventListener(t, (e) => {
    if (!hold || e.pointerId !== hold.id) return;
    const { input, from } = hold; hold = null;
    if (from !== null) input.dispatchEvent(new Event('change', { bubbles: true }));
  });

  window.PtpPremium = { create, recipe, applyRecipe, autoAdjust };
})();

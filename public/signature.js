// Phil's photos carry "Phil Tang Photos" in the bottom right corner. A photo edited on the site must keep it: this looks whether
// the text is (still) there, and adds it where it isn't, in the same place and size for the photo's size. Everything
// happens in the visitor's browser. The text is a picture (wm/corner.png, scripts/make-signature.js), as phones lack the font.
//
// Finding it: the corner is made small, only its fine detail is kept, and the text is slid over it at several sizes. The
// score (-1 to 1) was 0.60 and up on 297 photos with the text, and below 0.28 on 13 without it and on 104 with that corner cut off.
(() => {
  'use strict';
  const TEXT = { w: 1280, h: 163, right: 144, bottom: 190 }; // on a photo of 4000 × 6000, measured on 151 of Phil's
  const SMALL = 8, FOUND = 0.35; // looked at 8 times smaller than that
  const BOX = { w: 1920, h: 528 }; // the part of the corner that is looked at
  const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const sizeOf = (p) => [p.naturalWidth || p.width, p.naturalHeight || p.height];
  const unit = (w, h) => Math.min(Math.max(w, h) / 6000, Math.min(w, h) / 4000); // for shapes other than 2:3 the text stays in proportion to the tighter side

  // The mean of the (2r+1)² pixels around each one.
  function smooth(d, w, h, r) {
    const o = new Float32Array(w * h), I = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) { let s = 0; for (let x = 0; x < w; x++) { s += d[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + s; } }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = Math.max(0, x - r), b = Math.min(w, x + r + 1), c = Math.max(0, y - r), e = Math.min(h, y + r + 1);
      o[y * w + x] = (I[e * (w + 1) + b] - I[c * (w + 1) + b] - I[e * (w + 1) + a] + I[c * (w + 1) + a]) / ((b - a) * (e - c));
    }
    return o;
  }
  function detail(d, w, h, r) { const m = smooth(d, w, h, r), o = new Float32Array(w * h); for (let i = 0; i < o.length; i++) o[i] = Math.max(-40, Math.min(40, d[i] - m[i])); return o; }
  // `alpha`: the text at w × h. Its detail, made so that a sum of products gives the score.
  function template(alpha, w, h, r) {
    const pad = Math.ceil(r / 2), W = w + pad * 2, H = h + pad * 2, a = new Float32Array(W * H);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) a[(y + pad) * W + x + pad] = alpha[y * w + x] * 0.5;
    const t = detail(a, W, H, r); let m = 0, n = 0;
    for (const v of t) m += v; m /= t.length;
    for (let i = 0; i < t.length; i++) { t[i] -= m; n += t[i] * t[i]; }
    n = Math.sqrt(n) || 1; for (let i = 0; i < t.length; i++) t[i] /= n;
    return { t, w: W, h: H, pad };
  }
  function scoreAt(d, W, T, ox, oy) {
    let s = 0, e = 0;
    for (let y = 0; y < T.h; y++) for (let x = 0, i = (oy + y) * W + ox, j = y * T.w; x < T.w; x++, i++, j++) { const v = d[i]; s += v * T.t[j]; e += v * v; }
    return s / Math.sqrt(e + 1e4);
  }
  // The best place of the text in the detail `d` (W × H): { score, x, y, w, h } of the letters.
  function search(d, W, H, templates) {
    let best = { score: -1 };
    for (const T of templates) {
      if (T.w > W || T.h > H) continue;
      let k = [-1, 0, 0];
      for (let oy = 0; oy + T.h <= H; oy += 2) for (let ox = 0; ox + T.w <= W; ox += 2) { const s = scoreAt(d, W, T, ox, oy); if (s > k[0]) k = [s, ox, oy]; }
      for (let oy = Math.max(0, k[2] - 1); oy <= Math.min(H - T.h, k[2] + 1); oy++) for (let ox = Math.max(0, k[1] - 1); ox <= Math.min(W - T.w, k[1] + 1); ox++) {
        const s = scoreAt(d, W, T, ox, oy);
        if (s > best.score) best = { score: s, x: ox + T.pad, y: oy + T.pad, w: T.w - T.pad * 2, h: T.h - T.pad * 2 };
      }
    }
    return best;
  }

  // ---- in the page
  let art = null, sizes = null;
  async function load() {
    for (let i = 0; !art; i++) {
      const img = new Image();
      try { img.src = '/wm/corner.png' + (i ? `?again=${i}` : ''); await img.decode(); art = img; } catch {
        if (i >= 3) throw new Error('A part of the editor could not be loaded. Please check your connection and try again.');
        await new Promise((r) => setTimeout(r, 600 * (i + 1)));
      }
    }
  }
  // Made smaller by halves, so no thin line gets lost.
  function shrink(pic, x, y, w, h, W, H) {
    let c = canvasOf(Math.min(w, W * 2), Math.min(h, H * 2)), g = c.getContext('2d', { willReadFrequently: true });
    if (w > W * 4) { const big = canvasOf(W * 4, H * 4), b = big.getContext('2d'); b.imageSmoothingQuality = 'high'; b.drawImage(pic, x, y, w, h, 0, 0, big.width, big.height); g.drawImage(big, 0, 0, c.width, c.height); big.width = 1; } else { g.imageSmoothingQuality = 'high'; g.drawImage(pic, x, y, w, h, 0, 0, c.width, c.height); }
    const out = canvasOf(W, H), o = out.getContext('2d', { willReadFrequently: true });
    o.imageSmoothingQuality = 'high'; o.drawImage(c, 0, 0, out.width, out.height); c.width = 1;
    return o.getImageData(0, 0, out.width, out.height).data;
  }
  function letters(w, h, r) { const px = shrink(art, 0, 0, art.naturalWidth, art.naturalHeight, w, h), a = new Float32Array(w * h); for (let i = 0; i < a.length; i++) a[i] = px[i * 4 + 3]; return template(a, w, h, r); }
  function greyDetail(pic, x, y, w, h, W, H, r) { const px = shrink(pic, x, y, w, h, W, H), d = new Float32Array(W * H); for (let i = 0; i < d.length; i++) d[i] = px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114; return detail(d, W, H, r); }

  // The text in a photo, { x, y, w, h } in its pixels, or null. Tried bigger and smaller too: on a photo Phil cropped before
  // he added it, it can have another size.
  function find(pic) {
    const [pw, ph] = sizeOf(pic), u = Math.max(pw, ph) / 6000;
    sizes ||= [0.85, 0.89, 0.93, 0.97, 1, 1.05, 1.1].map((k) => letters(Math.round(TEXT.w / SMALL * k), Math.round(TEXT.h / SMALL * k), 4));
    for (const f of [1, 0.76, 1.3, 1.7]) {
      const s = u * f, w = Math.min(pw, Math.round(BOX.w * s)), h = Math.min(ph, Math.round(BOX.h * s)), W = Math.round(w / s / SMALL), H = Math.round(h / s / SMALL);
      if (W < 100 || H < 20) continue;
      const b = search(greyDetail(pic, pw - w, ph - h, w, h, W, H, 4), W, H, sizes), k = w / W;
      if (b.score >= FOUND) return { x: pw - w + b.x * k, y: ph - h + b.y * h / H, w: b.w * k, h: b.h * h / H, score: b.score };
    }
    return null;
  }
  // The same place, to about a pixel: needed to paint over what is left of the text, or to draw exactly over it.
  function refine(pic, b) {
    const [pw, ph] = sizeOf(pic), W = 640, k = b.w / W, m = 24, x0 = Math.max(0, Math.round(b.x - m * k)), y0 = Math.max(0, Math.round(b.y - m * k));
    const w = Math.min(pw - x0, Math.round(b.w + 2 * m * k)), h = Math.min(ph - y0, Math.round(b.h + 2 * m * k)), rw = Math.round(w / k), rh = Math.round(h / k), d = greyDetail(pic, x0, y0, w, h, rw, rh, 12);
    let best = { score: -1 };
    for (const z of [0.96, 0.97, 0.98, 0.99, 1, 1.01, 1.02, 1.03, 1.04]) {
      const T = letters(Math.round(W * z), Math.round(W * z * TEXT.h / TEXT.w), 12);
      if (T.w > rw || T.h > rh) continue;
      const lim = (v, n) => Math.max(0, Math.min(n, v));
      let at = [lim(Math.round((b.x - x0) / k + (W - W * z) / 2) - T.pad, rw - T.w), lim(Math.round((b.y - y0) / k) - T.pad, rh - T.h)], s = scoreAt(d, rw, T, ...at);
      for (const step of [6, 3, 1]) for (let moved = true; moved;) {
        moved = false;
        for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
          const x = at[0] + dx, y = at[1] + dy;
          if (x < 0 || y < 0 || x + T.w > rw || y + T.h > rh) continue;
          const v = scoreAt(d, rw, T, x, y); if (v > s) { s = v; at = [x, y]; moved = true; }
        }
      }
      if (s > best.score) best = { score: s, x: x0 + (at[0] + T.pad) * w / rw, y: y0 + (at[1] + T.pad) * h / rh, w: (T.w - T.pad * 2) * w / rw, h: (T.h - T.pad * 2) * h / rh };
    }
    return best.score > b.score * 0.6 ? best : b;
  }

  const under = (m, b) => [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]].map(([x, y]) => m.transformPoint(new DOMPoint(x, y)));
  function drawText(g, m, b) { g.save(); g.setTransform(m); g.imageSmoothingQuality = 'high'; g.drawImage(art, b.x, b.y, b.w, b.h); g.restore(); }

  // Half a text left at the edge of a crop: painted over with the colours around the letters and the texture just above them.
  function clean(g, m, b) {
    const pts = under(m, b), cw = g.canvas.width, ch = g.canvas.height, size = Math.hypot(pts[2].x - pts[0].x, pts[2].y - pts[0].y); // the height of the text here
    const up = Math.round(size * 1.35), pad = Math.ceil(size * 0.3), x0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.x))) - pad), x1 = Math.min(cw, Math.ceil(Math.max(...pts.map((p) => p.x))) + pad);
    const top = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y))) - pad), y1 = Math.min(ch, Math.ceil(Math.max(...pts.map((p) => p.y))) + pad), y0 = Math.max(0, top - up), w = x1 - x0, h = y1 - y0;
    if (w < 1 || h < 1) return;
    const mc = canvasOf(w, h), mg = mc.getContext('2d', { willReadFrequently: true });
    drawText(mg, new DOMMatrix().translateSelf(-x0, -y0).multiplySelf(m), b);
    const a = mg.getImageData(0, 0, w, h).data, ink = new Float32Array(w * h); mc.width = 1;
    for (let i = 0; i < ink.length; i++) ink[i] = a[i * 4 + 3] > 20 ? 1 : 0;
    const wide = smooth(ink, w, h, Math.max(1, Math.round(size / 50))), img = g.getImageData(x0, y0, w, h), px = img.data, keep = new Float32Array(w * h);
    for (let i = 0; i < keep.length; i++) keep[i] = wide[i] > 0.001 ? 0 : 1;
    // Colours: the mean of the pixels around that are not text, from as near as there are enough of them.
    const radii = [0.08, 0.16, 0.32, 0.7].map((k) => Math.max(2, Math.round(size * k))), counts = radii.map((r) => smooth(keep, w, h, r)), r1 = radii[0];
    for (let c = 0; c < 3; c++) {
      const v = new Float32Array(w * h), only = new Float32Array(w * h);
      for (let i = 0; i < v.length; i++) { v[i] = px[i * 4 + c]; only[i] = v[i] * keep[i]; }
      const near = radii.map((r) => smooth(only, w, h, r)), soft = smooth(v, w, h, r1);
      for (let i = 0; i < v.length; i++) if (!keep[i]) {
        const n = counts.findIndex((q) => q[i] > 0.12), k = n < 0 ? radii.length - 1 : n, j = i - up * w;
        if (counts[k][i] > 0) px[i * 4 + c] = near[k][i] / counts[k][i] + (j >= 0 && keep[j] ? v[j] - soft[j] : 0);
      }
    }
    g.putImageData(img, x0, y0);
  }

  // Call when the photo is on the canvas `g`, before its colours are changed. `pic`: the photo itself; `m`: where its pixels
  // land on the canvas; `blurred`: the background was made soft, and the text with it. Gives what `put` has to draw, or null when the text is
  // still there in full.
  function check(g, pic, m, blurred = false) {
    const { width: w, height: h } = g.canvas, u = unit(w, h), edge = 2;
    const corner = { m: new DOMMatrix(), b: { x: w - (TEXT.right + TEXT.w) * u, y: h - (TEXT.bottom + TEXT.h) * u, w: TEXT.w * u, h: TEXT.h * u } };
    let b = find(pic);
    if (!b) return corner;
    const pts = under(m, b), inside = (p) => p.x >= -edge && p.y >= -edge && p.x <= w + edge && p.y <= h + edge;
    if (pts.every(inside)) return blurred ? { m, b: refine(pic, b) } : null;
    if (!blurred && Math.max(...pts.map((p) => p.x)) > 0 && Math.max(...pts.map((p) => p.y)) > 0 && Math.min(...pts.map((p) => p.x)) < w && Math.min(...pts.map((p) => p.y)) < h) clean(g, m, refine(pic, b));
    return corner;
  }
  const put = (g, mark) => { if (mark) drawText(g, mark.m, mark.b); return Boolean(mark); };
  window.PtpSignature = { load, find, check, put };
})();

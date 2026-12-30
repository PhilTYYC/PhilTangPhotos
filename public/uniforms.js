// For the Find window (faces.js), in its background workers (find-worker.js): finds the people in a picture (public/vendor/mediapipe) and describes the colours
// of what each one wears, so that uniforms can be compared. Everything stays in this browser.
(() => {
  'use strict';
  const newCanvas = (w, h) => (typeof document === 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));
  let detector = null, cutter = null; // finds people; tells a person from what is around them
  function load() {
    return (detector ||= (async () => {
      const v = '/vendor/mediapipe/', { ObjectDetector, ImageSegmenter } = await import(v + 'vision_bundle.mjs'), wasm = { wasmLoaderPath: v + 'vision_wasm_internal.js', wasmBinaryPath: v + 'vision_wasm_internal.wasm' };
      cutter = await ImageSegmenter.createFromOptions(wasm, { baseOptions: { modelAssetPath: v + 'selfie.tflite', delegate: 'CPU' }, runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true });
      return ObjectDetector.createFromOptions(wasm,
        { baseOptions: { modelAssetPath: v + 'efficientdet_lite0.tflite', delegate: 'CPU' }, runningMode: 'IMAGE', scoreThreshold: 0.3, maxResults: 40, categoryAllowlist: ['person'] });
    })().catch((e) => { detector = null; console.error(e); throw new Error('The uniform search could not be loaded. Please try again.'); }));
  }

  // ---- colours, in a space where equal distances look about equally different (CIE Lab)
  const lin = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  function lab(r, g, b) {
    const R = lin[r], G = lin[g], B = lin[b];
    const x = f((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.9505), y = f(0.2126 * R + 0.7152 * G + 0.0722 * B), z = f((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.089);
    // In shade a colour gets darker and fainter together: evened out here, so navy and maroon stay apart and a jersey looks
    // the same in sun and shade. (Nearly black stays black.)
    const l = 116 * y - 16, k = (66 / (Math.max(l, 14) + 16)) * Math.min(1, l / 8);
    return [l, 500 * (x - y) * k, 200 * (y - z) * k];
  }
  // How much of each colour there is: a box of 5 lightness × 13 × 13 hue cells. Lightness is coarse, as sun and shade change it.
  const NL = 5, NC = 13, STEP = 14, CELLS = NL * NC * NC;
  function add(hist, l, a, b, w) { // shared between the nearest cells, so a small shift in colour is a small change
    const p = [Math.max(0, Math.min(NL - 1.001, l / 25)), Math.max(0, Math.min(NC - 1.001, a / STEP + 6)), Math.max(0, Math.min(NC - 1.001, b / STEP + 6))];
    const i = p.map(Math.floor), t = p.map((v, k) => v - i[k]);
    for (let n = 0; n < 8; n++) {
      const x = n & 1, y = (n >> 1) & 1, z = n >> 2;
      hist[(i[0] + x) * NC * NC + (i[1] + y) * NC + i[2] + z] += w * (x ? t[0] : 1 - t[0]) * (y ? t[1] : 1 - t[1]) * (z ? t[2] : 1 - t[2]);
    }
  }
  function soften(h) { // spreads each cell a little into its neighbours, for differences in light
    for (const [n, step] of [[NL, NC * NC], [NC, NC], [NC, 1]]) {
      const from = h.slice();
      for (let i = 0; i < CELLS; i++) { const k = Math.floor(i / step) % n; h[i] = from[i] * 0.5 + from[k ? i - step : i] * 0.25 + from[k < n - 1 ? i + step : i] * 0.25; }
    }
    return h;
  }
  const pack = (h) => { let s = 0; for (const v of h) s += v; return Uint8Array.from(h, (v) => Math.round(Math.sqrt(v / (s || 1)) * 255)); };

  const probe = newCanvas(60, 60);
  const pg = probe.getContext('2d', { willReadFrequently: true });
  // Describes one person's top. Colours that are as common just beside the person (grass, a gym floor, the wall) count for less.
  function describe(pic, box, quick) { // quick: without the main colours
    const tall = Math.max(0, Math.min(1, (box.h / box.w - 1.3) / 1.1)), y0 = 0.38 - 0.2 * tall, y1 = 0.9 - 0.38 * tall; // a whole person, or only the upper half
    const read = (x, y, w, h) => { pg.fillStyle = '#000'; pg.fillRect(0, 0, 60, 60); pg.drawImage(pic, x, y, Math.max(1, w), Math.max(1, h), 0, 0, 60, 60); return pg.getImageData(0, 0, 60, 60).data; };
    const top = box.y + box.h * y0, high = box.h * (y1 - y0), side = box.w * 0.18, beside = new Float32Array(CELLS);
    for (const x of [box.x - side, box.x + box.w]) {
      const from = Math.max(0, x), to = Math.min(pic.width, x + side);
      if (to - from < 2) continue;
      const p = read(from, top, to - from, high);
      for (let i = 0; i < p.length; i += 16) add(beside, ...lab(p[i], p[i + 1], p[i + 2]), 1);
    }
    const p = read(box.x + box.w * 0.2, top, box.w * 0.6, high), px = [], raw = new Float32Array(CELLS);
    for (let y = 0; y < 60; y++) for (let x = 0; x < 60; x++) {
      const i = (y * 60 + x) * 4, c = lab(p[i], p[i + 1], p[i + 2]), mid = Math.exp(-(((x - 29.5) / 24) ** 2));
      px.push([c, mid, y]); add(raw, ...c, mid);
    }
    const sum = (h) => h.reduce((a, b) => a + b, 0) || 1, ns = sum(beside), nr = sum(raw);
    const cell = ([l, a, b]) => Math.max(0, Math.min(NL - 1, Math.round(l / 25))) * NC * NC + Math.max(0, Math.min(NC - 1, Math.round(a / STEP + 6))) * NC + Math.max(0, Math.min(NC - 1, Math.round(b / STEP + 6)));
    const all = new Float32Array(CELLS), upper = new Float32Array(CELLS), lower = new Float32Array(CELLS), seen = new Map();
    for (const [c, mid, y] of px) {
      const k = cell(c), here = raw[k] / nr, there = beside[k] / ns;
      let w = mid * Math.max(0.15, here / (here + there + 1e-6)); // half when it is as common beside them
      const hue = Math.atan2(c[2], c[1]), much = Math.hypot(c[1], c[2]);
      if (much > 10 && much < 42 && hue > 0.45 && hue < 1.25 && c[0] > 30 && c[0] < 88) w *= 0.4; // likely skin
      add(all, ...c, w); add(y < 30 ? upper : lower, ...c, w);
      seen.set(k, (seen.get(k) || 0) + w);
    }
    return { d: [pack(soften(all)), pack(soften(upper)), pack(soften(lower)), clothes(pic, box)], ...(quick ? {} : { colours: main(p, seen, px, cell) }) };
  }
  // The colours of only their clothes, for uniforms seen from the side, bent over or on the ground, where much of the box is a
  // mat, a floor or skin: the person cut out from what is around them, without the skin.
  const SIDE = 128, small = newCanvas(SIDE, SIDE), sg = small.getContext('2d', { willReadFrequently: true });
  const around = newCanvas(256, 256), ag = around.getContext('2d', { willReadFrequently: true });
  const across = Float32Array.from({ length: SIDE }, (_, x) => Math.exp(-(((x - 63.5) / 52) ** 2)));
  function clothes(pic, box) {
    const px = box.w * 0.15, py = box.h * 0.08; // a little of what is around them helps the cutting out
    ag.fillStyle = sg.fillStyle = '#000'; ag.fillRect(0, 0, 256, 256); sg.fillRect(0, 0, SIDE, SIDE);
    ag.drawImage(pic, box.x - px, box.y - py, box.w + 2 * px, box.h + 2 * py, 0, 0, 256, 256);
    sg.drawImage(pic, box.x, box.y, box.w, box.h, 0, 0, SIDE, SIDE);
    const res = cutter.segment(around), conf = res.confidenceMasks.at(-1), mask = conf.getAsFloat32Array(), W = conf.width, H = conf.height, p = sg.getImageData(0, 0, SIDE, SIDE).data;
    const tall = Math.max(0, Math.min(1, (box.h / box.w - 1.3) / 1.1)), y0 = SIDE * 0.14 * tall, y1 = SIDE * (0.95 - 0.35 * tall); // someone upright: not the head, nor what is below the shorts
    const bare = new Float32Array(CELLS), hist = new Float32Array(CELLS);
    let sum = 0;
    for (let y = 0; y < y1; y++) for (let x = 0; x < SIDE; x++) {
      const on = Math.max(0, Math.min(1, (mask[Math.min(H - 1, Math.floor((0.08 + (y + 0.5) / SIDE) / 1.16 * H)) * W + Math.min(W - 1, Math.floor((0.15 + (x + 0.5) / SIDE) / 1.3 * W))] - 0.4) / 0.3));
      if (!on) continue;
      const i = (y * SIDE + x) * 4, c = lab(p[i], p[i + 1], p[i + 2]), hue = Math.atan2(c[2], c[1]), much = Math.hypot(c[1], c[2]);
      add(bare, ...c, on);
      if (y < y0 || (much > 8 && much < 46 && hue > 0.4 && hue < 1.3 && c[0] > 25 && c[0] < 92)) continue; // likely skin
      add(hist, ...c, on * across[x]); sum += on * across[x];
    }
    res.close?.();
    return pack(soften(sum < 200 ? bare : hist)); // hardly any clothes seen: all of the person
  }
  // The same numbers in few bytes, for "Prepare photo search": most are 0, so a row of those becomes 0 and how many (up to
  // 255). Undone by `expand` in faces.js.
  function squeeze(d) {
    const out = [];
    let zeros = 0;
    const flush = () => { if (zeros) out.push(0, zeros); zeros = 0; };
    for (const part of d) for (const v of part) if (v) { flush(); out.push(v); } else if (++zeros === 255) flush();
    flush();
    return Uint8Array.from(out);
  }
  // The two or three main colours, to show which uniform was picked.
  function main(p, seen, px, cell) {
    const best = [...seen].sort((a, b) => b[1] - a[1]), out = [], total = best.reduce((s, [, v]) => s + v, 0);
    for (const [k, w] of best) {
      if (out.length >= 3 || (out.length && w < total * 0.07)) break;
      let n = 0; const c = [0, 0, 0];
      px.forEach(([v], i) => { if (cell(v) === k) { n++; for (let j = 0; j < 3; j++) c[j] += p[i * 4 + j]; } });
      const rgb = c.map((v) => Math.round(v / n));
      if (!out.some((o) => Math.hypot(...o.map((v, j) => v - rgb[j])) < 60)) out.push(rgb);
    }
    return out.map((c) => `rgb(${c.join(',')})`);
  }

  // Every person in a picture: { x, y, w, h (fractions), d, colours }. `areas`: the parts to look at, the whole picture first.
  // keep: squeezed instead of d and colours.
  async function find(det, pic, areas, keep) {
    const W = pic.width, H = pic.height, boxes = [], cut = [];
    for (const [ax, ay, aw, ah] of areas) {
      const k = Math.min(1, 960 / Math.max(aw, ah)), c = newCanvas(Math.round(aw * k), Math.round(ah * k));
      const g = c.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(pic, ax, ay, aw, ah, 0, 0, c.width, c.height);
      for (const r of det.detect(c).detections) {
        const o = r.boundingBox, x = Math.max(0, ax + o.originX / k), y = Math.max(0, ay + o.originY / k), b = { x, y, w: Math.min(W, ax + (o.originX + o.width) / k) - x, h: Math.min(H, ay + (o.originY + o.height) / k) - y };
        // Cut off by the edge of this part (not of the picture): another part usually shows them whole.
        const e = aw * 0.015;
        const partly = (ax > 0 && b.x < ax + e) || (ay > 0 && b.y < ay + e) || (ax + aw < W && b.x + b.w > ax + aw - e) || (ay + ah < H && b.y + b.h > ay + ah - e);
        if (b.h < 44 || b.w < 16 || boxes.some((z) => same(z, b))) continue;
        if (partly) { if (r.categories[0].score >= 0.5) cut.push(b); } else boxes.push(b);
      }
      c.width = c.height = 1;
      if (typeof document !== 'undefined') await new Promise((r) => setTimeout(r, 0));
    }
    // Never seen whole: the largest cut-off view of that person will do.
    const inside = (a, z) => Math.max(0, Math.min(a.x + a.w, z.x + z.w) - Math.max(a.x, z.x)) * Math.max(0, Math.min(a.y + a.h, z.y + z.h) - Math.max(a.y, z.y)) / (a.w * a.h);
    for (const b of cut.sort((p, q) => q.w * q.h - p.w * p.h)) if (!boxes.some((z) => inside(b, z) > 0.4)) boxes.push(b);
    return boxes.map((b) => ({ x: b.x / W, y: b.y / H, w: b.w / W, h: b.h / H, ...(keep ? { top: squeeze(describe(pic, b, true).d) } : describe(pic, b)) }));
  }
  function same(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return w > 0 && h > 0 && w * h / (a.w * a.h + b.w * b.h - w * h) > 0.5; // players often overlap: only nearly the same box counts
  }
  self.PtpUniforms = { load, find };
})();

// Finds the faces in a picture and describes them, for "Find a person or team" (faces.js). Used by the background workers
// (find-worker.js), several at once, and by the page itself where a browser can't do this in a worker.
// Everything stays on this device; nothing about a face is sent anywhere.
(() => {
  'use strict';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const MODELS = '/vendor/face-api';
  const inWorker = typeof document === 'undefined';
  const newCanvas = (w, h) => (inWorker ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h }));
  // The face library only knows pages and Node: in a worker it is shown just enough of a page to start.
  function pretendPage() {
    self.window = self;
    self.document = { createElement: (n) => { if (n !== 'canvas') throw new Error(`No <${n}> in a worker.`); return new OffscreenCanvas(1, 1); } };
    self.HTMLCanvasElement = OffscreenCanvas; self.CanvasRenderingContext2D = OffscreenCanvasRenderingContext2D;
    self.HTMLImageElement ||= class {}; self.HTMLVideoElement ||= class {};
  }
  let engine = null;
  // roomy: a computer, not a phone or tablet.
  function loadEngine(roomy = false) {
    return (engine ||= (async () => {
      if (!self.faceapi && inWorker) { pretendPage(); importScripts(`${MODELS}/face-api.js`); }
      if (!self.faceapi) await new Promise((ok, no) => {
        const s = document.createElement('script');
        s.src = `${MODELS}/face-api.js`; s.onload = ok; s.onerror = () => { s.remove(); no(new Error('The face search could not be loaded. Please try again.')); };
        document.head.append(s);
      });
      const f = self.faceapi;
      // Give graphics memory back above this much, instead of keeping it for the next picture: phones run out. A computer
      // has room, and giving it back all the time makes every look about five times slower.
      f.tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', (roomy ? self.PtpRoomMB || 768 : 96) * 1024 * 1024);
      await begin(f);
      return f;
    })().catch((e) => { engine = null; throw e; }));
  }
  const nets = (f) => [f.nets.ssdMobilenetv1, f.nets.faceLandmark68Net, f.nets.faceRecognitionNet];
  // A phone or tablet can take the graphics chip away (short of memory, another app opened). Nothing fails then: every
  // photo just seems to have no faces until the page is reloaded. So that is noticed, and the engine started again.
  let gone = false, chip = null;
  const lost = () => gone || Boolean(chip?.isContextLost());
  async function begin(f) {
    try { await f.tf.setBackend('webgl'); } catch { await f.tf.setBackend('cpu'); }
    await f.tf.ready();
    gone = false; chip = f.tf.getBackend() === 'webgl' ? f.tf.backend().gpgpu.gl : null;
    const mine = chip;
    mine?.canvas.addEventListener('webglcontextlost', () => { if (chip === mine) gone = true; });
    await Promise.all(nets(f).map((n) => n.loadFromUri(MODELS)));
  }
  async function restart(f) {
    const { factory, priority } = f.tf.engine().registryFactory.webgl;
    for (const n of nets(f)) try { n.dispose(false); } catch { /* it went with the chip */ }
    try { f.tf.removeBackend('webgl'); } catch { /* same */ }
    if (!f.tf.engine().registryFactory.webgl) f.tf.registerBackend('webgl', factory, priority);
    await begin(f);
  }
  const overlap = (a, b) => {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? w * h / Math.min(a.w * a.h, b.w * b.h) : 0;
  };
  // Every face in a picture: { x, y, w, h (fractions of the picture), d (what it is compared by) }. The whole picture is
  // looked at, then (close) its parts, enlarged: that finds the small faces in team and game photos.
  function parts(pic, close) {
    const W = pic.width, H = pic.height, side = Math.min(W, H), areas = [[0, 0, W, H]], n = Math.ceil(Math.max(W, H) / side - 0.05);
    // Squares of the full height (or width): they show everyone larger, and a watermark hides large players in the whole picture.
    for (let i = 0; n > 1 && i < n; i++) { const at = Math.round((Math.max(W, H) - side) * i / (n - 1)); areas.push(W > H ? [at, 0, side, side] : [0, at, side, side]); }
    if (close) {
      const s = Math.round(side * 0.66), xs = Math.max(2, Math.ceil(W / s)), ys = Math.max(2, Math.ceil(H / s));
      for (let j = 0; j < ys; j++) for (let i = 0; i < xs; i++) areas.push([Math.round((W - s) * i / (xs - 1)), Math.round((H - s) * j / (ys - 1)), s, s]);
    }
    return areas;
  }
  const findFaces = (f, pic, areas, keep) => careful(f, () => facesIn(f, pic, areas, keep));
  async function careful(f, work) {
    for (let n = 0; ; n++) {
      if (lost()) await restart(f);
      let out = null, bad = null, done = false;
      // Taken away halfway, the answer never comes: stop waiting for it.
      const untilLost = async () => { while (!done && !lost()) await wait(250); };
      try { out = await Promise.race([work(), untilLost()]); } catch (e) { bad = e; }
      done = true;
      if (!lost()) { if (bad) throw bad; return out; }
      if (n >= 2) throw new Error('This device ran out of graphics memory. Close other apps or tabs, reload the page and try again.');
      await wait(400);
    }
  }
  // Is a face clear enough to compare? Blurry people in the background, ears, hair and helmets count as faces to the finder,
  // and all look alike to the comparison: that made most of the wrong matches (measured on 352 of the site's photos, a
  // third of the pairs of different people; 3% among clear faces). The face is turned upright at a set size; then its
  // edges must be sharp enough, and its eyes far enough apart (they aren't on an ear, or on a face turned far away).
  // Faces that look down or up have few sharp edges (eyes closed or in the shade), and turning them upright enlarges them
  // more. So a softer one is good too, when the finder is fairly sure of it and eyes, nose and mouth are where they belong.
  // Measured on 310 photos: a quarter more faces, and not more wrong matches at the setting a search starts with.
  const eyes = newCanvas(112, 112);
  const eg = eyes.getContext('2d', { willReadFrequently: true });
  const PLACES = [[38.3, 51.7], [73.5, 51.5], [56, 71.7], [41.5, 92.4], [70.7, 92.2]]; // eyes, nose, corners of the mouth
  function isClear(from, box, marks, score) {
    const mean = (a, z) => { let x = 0, y = 0; for (let i = a; i < z; i++) { x += marks[i].x; y += marks[i].y; } return [x / (z - a), y / (z - a)]; };
    const at = [mean(36, 42), mean(42, 48), mean(30, 31), mean(48, 49), mean(54, 55)];
    const wide = Math.hypot(at[1][0] - at[0][0], at[1][1] - at[0][1]);
    if (wide <= box.width * 0.25) return false;
    const mid = (l, k) => l.reduce((s, p) => s + p[k] / 5, 0), sx = mid(at, 0), sy = mid(at, 1), dx = mid(PLACES, 0), dy = mid(PLACES, 1);
    let a = 0, b = 0, s = 0;
    at.forEach(([x, y], i) => { const X = x - sx, Y = y - sy, U = PLACES[i][0] - dx, V = PLACES[i][1] - dy; a += X * U + Y * V; b += X * V - Y * U; s += X * X + Y * Y; });
    if (!s) return false;
    a /= s; b /= s;
    if (sharpness(from, a, b, sx, sy, dx, dy) > 40) return true;
    if (!(score > 0.6)) return false;
    const [l, r, nose, m1, m2] = at, ex = (r[0] - l[0]) / wide, ey = (r[1] - l[1]) / wide, ox = (l[0] + r[0]) / 2, oy = (l[1] + r[1]) / 2;
    const down = ([x, y]) => ((y - oy) * ex - (x - ox) * ey) / wide, side = ([x, y]) => ((x - ox) * ex + (y - oy) * ey) / wide; // from between the eyes, in eye distances
    const mouth = down([(m1[0] + m2[0]) / 2, (m1[1] + m2[1]) / 2]), at3 = down(nose) / mouth;
    if (!(mouth > 0.55 && mouth < 1.9 && at3 > 0.12 && at3 < 1 && Math.abs(side(nose)) < 0.6)) return false;
    const k = Math.min(1, (PLACES[1][0] - PLACES[0][0]) / wide / Math.hypot(a, b)); // enlarged by its eyes only
    return sharpness(from, a * k, b * k, sx, sy, dx, dy) > 12;
  }
  function sharpness(from, a, b, sx, sy, dx, dy) {
    eg.setTransform(1, 0, 0, 1, 0, 0); eg.fillStyle = '#000'; eg.fillRect(0, 0, 112, 112);
    eg.setTransform(a, b, -b, a, dx - a * sx + b * sy, dy - b * sx - a * sy); eg.imageSmoothingQuality = 'high'; eg.drawImage(from, 0, 0);
    const p = eg.getImageData(0, 0, 112, 112).data, g = new Float32Array(12544);
    for (let i = 0; i < 12544; i++) g[i] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2];
    let n = 0, sum = 0, sq = 0;
    for (let y = 1; y < 111; y++) for (let x = 1; x < 111; x++) { const i = y * 112 + x, v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - 112] - g[i + 112]; n++; sum += v; sq += v * v; }
    return sq / n - (sum / n) ** 2;
  }
  // Part of a picture as a canvas, at most `most` pixels on its longest side.
  function cut(pic, x, y, w, h, most) {
    const k = Math.min(1, most / Math.max(w, h)), c = newCanvas(Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))), g = c.getContext('2d');
    g.imageSmoothingQuality = 'medium'; g.drawImage(pic, x, y, w, h, 0, 0, c.width, c.height);
    return c;
  }
  // Faces are looked for in a copy of the size the finder works at, then each is cut out of the picture itself: a full-size
  // photo costs little more than a small one, and its faces keep all their detail.
  // keep ("Prepare photo search"): gives small pictures of the clear ones (jpg) instead of what they are compared by.
  async function facesIn(f, pic, areas, keep = false) {
    const W = pic.width, H = pic.height;
    const out = [], opts = new f.SsdMobilenetv1Options({ minConfidence: 0.45, maxResults: 60 });
    for (const [x, y, w, h] of areas) {
      const small = cut(pic, x, y, w, h, 512), k = w / small.width, fresh = [];
      for (const r of await f.detectAllFaces(small, opts)) {
        const l = Math.max(0, x + r.box.x * k), t = Math.max(0, y + r.box.y * k), b = { x: l, y: t, width: Math.min(W, x + r.box.right * k) - l, height: Math.min(H, y + r.box.bottom * k) - t };
        const face = { x: b.x / W, y: b.y / H, w: b.width / W, h: b.height / H };
        if (w < W && b.width > w * 0.6) continue; // in an enlarged part: such a big face shows in the whole picture, so this is an empty wall or floor
        if (b.width < 18 || b.height < 18 || out.some((o) => overlap(o, face) > 0.5)) continue; // too small to compare, or found already
        const near = cut(pic, b.x, b.y, b.width, b.height, 224), found = await f.nets.faceLandmark68Net.detectLandmarks(near);
        const marks = new f.FaceLandmarks68(found.relativePositions, new f.Dimensions(b.width, b.height), new f.Point(b.x, b.y));
        // With plenty of room around it: turned upright it reaches past the box, and black corners would look like sharp edges.
        const m = Math.max(b.width, b.height) * 0.8, rx = Math.max(0, b.x - m), ry = Math.max(0, b.y - m), rw = Math.min(W, b.x + b.width + m) - rx, rh = Math.min(H, b.y + b.height + m) - ry;
        const round = cut(pic, rx, ry, rw, rh, 720), q = round.width / rw;
        face.clear = isClear(round, { width: b.width * q }, marks.positions.map((p) => ({ x: (p.x - rx) * q, y: (p.y - ry) * q })), r.score);
        const u = marks.align(null, { useDlibAlignment: true }), ux = Math.max(0, u.x), uy = Math.max(0, u.y);
        fresh.push([face, cut(pic, ux, uy, Math.max(1, Math.min(W, u.right) - ux), Math.max(1, Math.min(H, u.bottom) - uy), 150)]);
        out.push(face);
      }
      if (keep) { for (const [face, c] of fresh) if (face.clear) face.jpg = await (await jpeg(c)).arrayBuffer(); continue; }
      const d = await describe(f, fresh.map((x) => x[1]));
      fresh.forEach(([face], i) => { face.d = d[i]; });
    }
    return out;
  }
  const jpeg = (c) => (c.convertToBlob ? c.convertToBlob({ type: 'image/jpeg', quality: 0.92 }) : new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.92)));
  // What faces are compared by. Four at once, always four: quicker than one by one, and a new number would have to be
  // prepared for each time.
  async function describe(f, pics) {
    const out = [];
    for (let i = 0; i < pics.length; i += 4) {
      const some = pics.slice(i, i + 4), d = await f.nets.faceRecognitionNet.computeFaceDescriptor([0, 1, 2, 3].map((j) => some[j] || some[0]));
      some.forEach((_, j) => out.push(d[j]));
    }
    return out;
  }
  // The same for faces prepared ahead of time (src/faceprep.js): small JPEGs, up to 150 pixels. There are thousands of these,
  // so the pixels go straight in, past the library's own canvases, and two lots of four are on their way at a time: about
  // four times quicker, with the same answers.
  const SIDE = 150, small = newCanvas(SIDE, SIDE), sg = small.getContext('2d', { willReadFrequently: true });
  async function known(f, jpegs) {
    const { tf } = f, net = f.nets.faceRecognitionNet, one = SIDE * SIDE * 3;
    const pics = await Promise.all(jpegs.map((x) => createImageBitmap(new Blob([x], { type: 'image/jpeg' }))));
    const lot = async (at) => {
      const some = pics.slice(at, at + 4), px = new Float32Array(4 * one);
      some.forEach((b, i) => {
        const k = SIDE / Math.max(b.width, b.height), w = b.width * k, h = b.height * k; // in the middle, black around it, as the library does
        sg.fillStyle = '#000'; sg.fillRect(0, 0, SIDE, SIDE); sg.drawImage(b, (SIDE - w) / 2, (SIDE - h) / 2, w, h);
        const { data } = sg.getImageData(0, 0, SIDE, SIDE);
        for (let p = 0, o = i * one; p < data.length; p += 4) { px[o++] = data[p]; px[o++] = data[p + 1]; px[o++] = data[p + 2]; }
      });
      const input = tf.tensor4d(px, [4, SIDE, SIDE, 3]), result = net.forwardInput({ toBatchTensor: () => input.clone() });
      try { const d = await result.data(); return some.map((_, i) => d.slice(i * 128, i * 128 + 128)); } finally { input.dispose(); result.dispose(); }
    };
    // The limit for phones is just too low for this: the memory would be given back and asked for again all the time, four
    // times slower. It needs about 140 MB, or 195 after looking for faces (so faces.js starts a new worker), and doesn't grow.
    const KEY = 'WEBGL_DELETE_TEXTURE_THRESHOLD', env = tf.env(), was = env.get(KEY);
    env.set(KEY, Math.max(was, 220 * 1024 * 1024));
    try {
      return await careful(f, async () => {
        const out = [], going = [];
        for (let at = 0; at < pics.length; at += 4) {
          const p = lot(at); p.catch(() => {}); going.push(p);
          if (going.length >= 2) out.push(...await going.shift());
        }
        for (const p of going) out.push(...await p);
        return out;
      });
    } finally { env.set(KEY, was); for (const b of pics) b.close(); }
  }
  self.PtpFaces = { load: loadEngine, find: findFaces, describe: known, parts, graphics: () => self.faceapi?.tf.getBackend() || '' };
})();

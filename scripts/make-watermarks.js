// Pre-draws the "Phil Tang Photos" watermark (MV Boli) at every angle from 1° to 89°, as transparent PNGs
// in public/wm/. The Worker can't render fonts, so it picks the PNG that matches each photo's diagonal
// and lays it over the photo with Cloudflare Images.
//
// Two sets: public/wm/<angle>.png is the text once (small grid thumbnails), and public/wm/tile/<angle>.png is the
// text repeated in rows along that diagonal over a whole photo of that shape (the viewer's larger previews).
// Cloudflare Images allows only 10 steps per picture, so the repeats are drawn here, not one by one in the Worker.
//
//   node scripts/make-watermarks.js        (needs `sharp`, and the MV Boli font — on Windows it's already installed)
//
// Re-run after changing WATERMARK_TEXT, then bump WM_VERSION in src/watermark.js so cached previews are redrawn.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sharp = require('sharp');

const TEXT = process.env.WATERMARK_TEXT || 'Phil Tang Photos';
const FONT_FILE = [process.env.WATERMARK_FONT_FILE, 'C:\\Windows\\Fonts\\mvboli.ttf', '/usr/share/fonts/truetype/mvboli.ttf'].find((f) => f && fs.existsSync(f));
if (!FONT_FILE) { console.error('MV Boli font not found. Set WATERMARK_FONT_FILE to its .ttf file.'); process.exit(1); }
const OUT = path.join(__dirname, '..', 'public', 'wm');
const TW = 1900; // text width the PNGs are drawn at; the Worker scales them to each photo
const TH = Math.round(TW / 5.5);
const PAD = Math.max(1, Math.round(TH / 28));
// Repeated pattern: each copy's text is TILE_TEXT of the photo's diagonal; copies sit TILE_ALONG text lengths apart
// along a row, rows TILE_ACROSS text lengths apart, and every other row shifts half a step, like bricks.
// The pattern's text is a little stronger than the single mark's (TILE_ALPHA: white and shadow opacity, in %).
const TILE_DIAG = 2600, TILE_TEXT = 0.45, TILE_ALONG = 1.35, TILE_ACROSS = 0.42;
const SINGLE_ALPHA = [34, 22], TILE_ALPHA = [43, 28];

// Centres [x, y] of the copies that show on a W × H photo whose diagonal is at `angle` degrees.
function tileLayout(W, H, angle, textLen) {
  const t = (angle * Math.PI) / 180;
  const ux = Math.cos(t), uy = -Math.sin(t); // along the text: bottom-left to top-right
  const vx = Math.sin(t), vy = Math.cos(t);  // across the rows
  const along = textLen * TILE_ALONG, across = textLen * TILE_ACROSS;
  const half = textLen / 2, pad = textLen / 8; // the letters are about textLen / 5.5 tall
  const n = Math.ceil(Math.hypot(W, H) / Math.min(along, across)) + 1;
  const seen = (cx, cy) => { // any point along the text on the photo
    for (let k = -1; k <= 1; k += 0.25) {
      const x = cx + ux * half * k, y = cy + uy * half * k;
      if (x > -pad && x < W + pad && y > -pad && y < H + pad) return true;
    }
    return false;
  };
  const out = [];
  for (let j = -n; j <= n; j++) {
    const shift = (j & 1) ? along / 2 : 0;
    for (let i = -n; i <= n; i++) {
      const s = i * along + shift, r = j * across;
      const cx = W / 2 + ux * s + vx * r, cy = H / 2 + uy * s + vy * r;
      if (seen(cx, cy)) out.push([cx, cy]);
    }
  }
  return out;
}

const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const text = (color, alpha) => sharp({ text: {
  text: `<span foreground="${color}" fgalpha="${alpha}%">${esc(TEXT)}</span>`,
  font: 'MV Boli', fontfile: FONT_FILE, width: TW, height: TH, rgba: true, align: 'centre',
} }).png().toBuffer();

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // White text with a soft dark shadow, at the given opacities.
  const makeLayer = async ([lightA, darkA]) => {
    const [light, dark] = await Promise.all([text('#ffffff', lightA), text('#000000', darkA)]);
    const lm = await sharp(light).metadata();
    const buf = await sharp({ create: { width: lm.width + PAD * 2, height: lm.height + PAD * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: dark, left: PAD * 2, top: PAD * 2 }, { input: light, left: 0, top: 0 }]).png().toBuffer();
    return { buf, m: lm };
  };
  const { buf: layer, m } = await makeLayer(SINGLE_ALPHA);
  const { buf: tileLayer } = await makeLayer(TILE_ALPHA);
  const sizes = { textWidth: m.width, angles: {} };
  for (let a = 1; a <= 89; a++) {
    const { data, info } = await sharp(layer).rotate(-a, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png({ compressionLevel: 9, palette: true }).toBuffer({ resolveWithObject: true });
    fs.writeFileSync(path.join(OUT, `${a}.png`), data);
    sizes.angles[a] = [info.width, info.height];
  }
  fs.writeFileSync(path.join(__dirname, '..', 'src', 'watermark-sizes.json'), JSON.stringify(sizes));
  console.log(`Wrote 89 watermark images to ${OUT} (text ${m.width}px wide).`);

  // The repeated pattern, one per angle: a photo of that shape, TILE_DIAG pixels corner to corner.
  const TILE_OUT = path.join(OUT, 'tile');
  fs.mkdirSync(TILE_OUT, { recursive: true });
  for (let a = 1; a <= 89; a++) {
    const t = (a * Math.PI) / 180;
    const W = Math.round(TILE_DIAG * Math.cos(t)), H = Math.max(8, Math.round(TILE_DIAG * Math.sin(t)));
    const textLen = TILE_DIAG * TILE_TEXT;
    const [rw, rh] = sizes.angles[a];
    const ow = Math.max(1, Math.round(rw * textLen / sizes.textWidth)), oh = Math.max(1, Math.round(rh * textLen / sizes.textWidth));
    const rotated = await sharp(tileLayer).rotate(-a, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const copy = await sharp(rotated).resize(ow, oh).png().toBuffer();
    // Drawn on a canvas one copy larger all round (copies may hang off the edges), then the photo's area is cut out.
    const spots = tileLayout(W, H, a, textLen).map(([cx, cy]) => ({ input: copy, left: Math.round(cx - ow / 2) + ow, top: Math.round(cy - oh / 2) + oh }));
    const big = await sharp({ create: { width: W + ow * 2, height: H + oh * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite(spots).png().toBuffer();
    const data = await sharp(big).extract({ left: ow, top: oh, width: W, height: H }).png({ compressionLevel: 9, palette: true }).toBuffer();
    fs.writeFileSync(path.join(TILE_OUT, `${a}.png`), data);
  }
  console.log(`Wrote 89 repeated-pattern images to ${TILE_OUT}.`);
})();

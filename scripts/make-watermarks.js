// Pre-draws the "Phil Tang Photos" watermark (MV Boli) at every angle from 1° to 89°, as transparent PNGs
// in public/wm/. The Worker can't render fonts, so it picks the PNG that matches each photo's diagonal
// and lays it over the photo with Cloudflare Images.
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
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

const text = (color, alpha) => sharp({ text: {
  text: `<span foreground="${color}" fgalpha="${alpha}%">${esc(TEXT)}</span>`,
  font: 'MV Boli', fontfile: FONT_FILE, width: TW, height: TH, rgba: true, align: 'centre',
} }).png().toBuffer();

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const [light, dark] = await Promise.all([text('#ffffff', 34), text('#000000', 22)]);
  const m = await sharp(light).metadata();
  const layer = await sharp({ create: { width: m.width + PAD * 2, height: m.height + PAD * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: dark, left: PAD * 2, top: PAD * 2 }, { input: light, left: 0, top: 0 }]).png().toBuffer();
  const sizes = { textWidth: m.width, angles: {} };
  for (let a = 1; a <= 89; a++) {
    const { data, info } = await sharp(layer).rotate(-a, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png({ compressionLevel: 9, palette: true }).toBuffer({ resolveWithObject: true });
    fs.writeFileSync(path.join(OUT, `${a}.png`), data);
    sizes.angles[a] = [info.width, info.height];
  }
  fs.writeFileSync(path.join(__dirname, '..', 'src', 'watermark-sizes.json'), JSON.stringify(sizes));
  console.log(`Wrote 89 watermark images to ${OUT} (text ${m.width}px wide).`);
})();

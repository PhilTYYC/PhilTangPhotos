// Burns a diagonal "Phil Tang Photos" watermark into preview images (thumbnails and the viewer's large image).
// Original downloads are never touched.
//
// Needs the `sharp` package. Without it, previews are served unmarked and a warning is logged once.
// Font: MV Boli. Set WATERMARK_FONT_FILE in .env to a .ttf path if it isn't at the Windows default location.
'use strict';

const fs = require('node:fs');

const TEXT = process.env.WATERMARK_TEXT || 'Phil Tang Photos';
const FONT_FILE = [process.env.WATERMARK_FONT_FILE, 'C:\\Windows\\Fonts\\mvboli.ttf', '/usr/share/fonts/truetype/mvboli.ttf']
  .find((f) => f && fs.existsSync(f));
const FONT = FONT_FILE ? 'MV Boli' : 'sans-serif';
/** Changes whenever the look changes, so cached previews are redrawn. */
const VERSION = `wm2-${FONT}-${TEXT}`;

let sharp = null;
try { sharp = require('sharp'); } catch {
  console.warn('Watermark: the "sharp" package is not installed, so previews are shown without a watermark. Run: npm install sharp');
}
if (sharp && !FONT_FILE) console.warn('Watermark: MV Boli font file not found; using a plain font. Set WATERMARK_FONT_FILE in .env.');

const pangoEscape = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Text renders once per size, then is reused.
const textCache = new Map();
async function renderText(w, h, color, alphaPct) {
  const key = `${w}x${h}|${color}|${alphaPct}`;
  if (textCache.has(key)) return textCache.get(key);
  const opts = {
    text: `<span foreground="${color}" fgalpha="${alphaPct}%">${pangoEscape(TEXT)}</span>`,
    font: FONT, width: w, height: h, rgba: true, align: 'centre',
  };
  if (FONT_FILE) opts.fontfile = FONT_FILE;
  const buf = await sharp({ text: opts }).png().toBuffer();
  if (textCache.size > 50) textCache.clear();
  textCache.set(key, buf);
  return buf;
}

/** Returns the JPEG with the watermark drawn corner to corner (bottom-left to top-right). */
async function addWatermark(jpeg) {
  if (!sharp) return jpeg;
  try {
    const img = sharp(jpeg);
    const { width: W, height: H } = await img.metadata();
    if (!W || !H || W < 60 || H < 60) return jpeg;
    const angle = -Math.atan2(H, W) * 180 / Math.PI; // follow the image's own diagonal
    const diag = Math.hypot(W, H);
    const tw = Math.round(diag * 0.72);
    const th = Math.max(12, Math.round(tw / 5.5));
    const pad = Math.max(1, Math.round(th / 28));

    // Soft dark shadow under light text, so it shows on bright and dark photos alike.
    const [light, dark] = await Promise.all([renderText(tw, th, '#ffffff', 34), renderText(tw, th, '#000000', 22)]);
    const meta = await sharp(light).metadata();
    const layer = await sharp({ create: { width: meta.width + pad * 2, height: meta.height + pad * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: dark, left: pad * 2, top: pad * 2 }, { input: light, left: 0, top: 0 }])
      .png().toBuffer();
    let rotated = await sharp(layer).rotate(angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const rm = await sharp(rotated).metadata();
    if (rm.width > W || rm.height > H) {
      rotated = await sharp(rotated).resize(W, H, { fit: 'inside' }).png().toBuffer();
    }
    return await img.composite([{ input: rotated, gravity: 'centre' }]).jpeg({ quality: 86, mozjpeg: true }).toBuffer();
  } catch (err) {
    console.warn('Watermark failed; serving the preview without it:', err.message);
    return jpeg;
  }
}

module.exports = { addWatermark, VERSION, enabled: Boolean(sharp) };

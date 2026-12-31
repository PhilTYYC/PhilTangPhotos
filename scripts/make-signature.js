// Draws the "Phil Tang Photos" text that Phil's photos carry in the bottom right corner (MV Boli, white) as one transparent
// PNG, public/wm/corner.png, trimmed to the letters. public/signature.js looks for it in photos and adds it where it is missing;
// visitors' devices don't have the font. Size: as on a 4000 × 6000 photo.
//
//   node scripts/make-signature.js        (needs `sharp` and the MV Boli font, like make-watermarks.js)
'use strict';
const path = require('node:path');
const sharp = require('sharp');
const FONT_FILE = process.env.WATERMARK_FONT_FILE || 'C:\\Windows\\Fonts\\mvboli.ttf';
const WIDTH = 1280; // of the letters, on a photo of 4000 × 6000: measured on the photos themselves
(async () => {
  const big = await sharp({ text: { text: '<span foreground="#ffffff">Phil Tang Photos</span>', font: 'MV Boli 100', fontfile: FONT_FILE, dpi: 300, rgba: true } }).png().toBuffer();
  const cut = await sharp(big).trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 1 }).png().toBuffer();
  const out = await sharp(cut).resize({ width: WIDTH }).png({ compressionLevel: 9 }).toFile(path.join(__dirname, '..', 'public', 'wm', 'corner.png'));
  console.log(`corner.png ${out.width} × ${out.height}, ${out.size} bytes`);
})();

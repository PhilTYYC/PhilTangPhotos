// Burns the diagonal "Phil Tang Photos" watermark into preview images (thumbnails and the viewer's large image),
// using the Cloudflare Images binding. Original downloads are never touched.
//
// The text is pre-drawn in MV Boli at every angle by scripts/make-watermarks.js; this picks the drawing that follows
// the photo's own diagonal (bottom-left to top-right). Small grid thumbnails get the text once, across the middle
// (public/wm/<angle>.png); the larger previews the viewer shows get it repeated in rows along that same diagonal,
// over the whole photo (public/wm/tile/<angle>.png, stretched to the photo's size).
import SIZES from './watermark-sizes.json';

/** Change these whenever the look changes, so cached previews are redrawn: the single mark, and the repeated one. */
export const WM_VERSION = 'wm4-mvboli';
export const WM_TILED_VERSION = 'wm6-tiled';

/** Returns a JPEG Response with the watermark drawn on, or throws. `tiled` repeats it across the photo. */
export async function addWatermark(env, bytes, origin, { tiled = false } = {}) {
  const info = await env.IMAGES.info(streamOf(bytes));
  const W = info.width, H = info.height;
  if (!W || !H || W < 60 || H < 60) return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });

  const angle = Math.min(89, Math.max(1, Math.round(Math.atan2(H, W) * 180 / Math.PI)));
  const overlay = await env.ASSETS.fetch(new URL(tiled ? `/wm/tile/${angle}.png` : `/wm/${angle}.png`, origin));
  if (!overlay.ok) throw new Error(`watermark ${tiled ? 'tile/' : ''}${angle}.png missing (${overlay.status})`);

  let size, spot;
  if (tiled) {
    // Made for exactly this shape (to the nearest degree), so it covers the photo edge to edge.
    size = { width: W, height: H, fit: 'cover' };
    spot = { left: 0, top: 0 };
  } else {
    const [rw, rh] = SIZES.angles[angle];
    const scale = (Math.hypot(W, H) * 0.72) / SIZES.textWidth;
    let ow = rw * scale, oh = rh * scale;
    const fit = Math.min(1, W / ow, H / oh);
    ow = Math.max(1, Math.round(ow * fit)); oh = Math.max(1, Math.round(oh * fit));
    size = { width: ow };
    spot = { left: Math.round((W - ow) / 2), top: Math.round((H - oh) / 2) };
  }
  const result = await env.IMAGES.input(streamOf(bytes))
    .draw(env.IMAGES.input(overlay.body).transform(size), spot)
    .output({ format: 'image/jpeg', quality: 86 });
  return result.response();
}

function streamOf(bytes) {
  return new Response(bytes).body;
}

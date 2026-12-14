// Burns the diagonal "Phil Tang Photos" watermark into preview images (thumbnails and the viewer's large image),
// using the Cloudflare Images binding. Original downloads are never touched.
//
// The text is pre-drawn in MV Boli at every angle (public/wm/1.png … 89.png, made by scripts/make-watermarks.js);
// this picks the one that follows the photo's own diagonal (bottom-left to top-right) and scales it to fit.
import SIZES from './watermark-sizes.json';

/** Changes whenever the look changes, so cached previews are redrawn. */
export const WM_VERSION = 'wm4-mvboli';

/** Returns a JPEG Response with the watermark drawn on, or throws. */
export async function addWatermark(env, bytes, origin) {
  const info = await env.IMAGES.info(streamOf(bytes));
  const W = info.width, H = info.height;
  if (!W || !H || W < 60 || H < 60) return new Response(bytes, { headers: { 'Content-Type': 'image/jpeg' } });

  const angle = Math.min(89, Math.max(1, Math.round(Math.atan2(H, W) * 180 / Math.PI)));
  const [rw, rh] = SIZES.angles[angle];
  const scale = (Math.hypot(W, H) * 0.72) / SIZES.textWidth;
  let ow = rw * scale, oh = rh * scale;
  const fit = Math.min(1, W / ow, H / oh);
  ow = Math.max(1, Math.round(ow * fit)); oh = Math.max(1, Math.round(oh * fit));

  const overlay = await env.ASSETS.fetch(new URL(`/wm/${angle}.png`, origin));
  if (!overlay.ok) throw new Error(`watermark ${angle}.png missing (${overlay.status})`);
  const result = await env.IMAGES.input(streamOf(bytes))
    .draw(env.IMAGES.input(overlay.body).transform({ width: ow }), {
      left: Math.round((W - ow) / 2),
      top: Math.round((H - oh) / 2),
    })
    .output({ format: 'image/jpeg', quality: 86 });
  return result.response();
}

function streamOf(bytes) {
  return new Response(bytes).body;
}

// One of the background workers of "Find a person or team" (faces.js): opens photos and finds the faces or uniforms in them.
// In: { id, mode: 'face' | 'uniform', blob, close, roomy }. Out: { id, got } or { id, error }. Nothing leaves this device.
// keep: small pictures of the faces instead (prepare.js). faces: those pictures, to be described for a search.
// Several can be sent at once: they are opened side by side, and looked at one after the other.
'use strict';
importScripts('/face-core.js' + self.location.search, '/uniforms.js' + self.location.search);
const tool = { face: self.PtpFaces, uniform: self.PtpUniforms };
let line = Promise.resolve();
self.onmessage = async ({ data: { id, mode, blob, close, roomy, keep, faces } }) => {
  let pic = null;
  const before = line; let done;
  line = new Promise((r) => { done = r; });
  try {
    const ready = tool[mode].load(roomy); ready.catch(() => {});
    if (blob) try { pic = await createImageBitmap(blob); } catch { return self.postMessage({ id, unreadable: true }); }
    const f = await ready;
    if (faces) { await before; return self.postMessage({ id, got: await self.PtpFaces.describe(f, faces) }); }
    if (!blob) return self.postMessage({ id, got: mode === 'face' ? self.PtpFaces.graphics() : '' });
    await before;
    const got = await tool[mode].find(f, pic, self.PtpFaces.parts(pic, close), keep);
    self.postMessage({ id, got });
  } catch (e) { self.postMessage({ id, error: String(e?.message || e) }); } finally { pic?.close(); before.then(done); }
};

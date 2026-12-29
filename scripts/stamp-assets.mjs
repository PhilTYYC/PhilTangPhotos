// Adds ?v=<fingerprint of the file> to the stylesheet and script addresses in the HTML pages, so each deploy
// gives changed files new addresses and no browser or Cloudflare data centre keeps serving an old or damaged copy.
// Run before every deploy (npm run deploy does it).
import fs from 'fs';
import crypto from 'crypto';
const files = ['public/index.html', 'public/admin.html', 'public/previews.html'];
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync('public' + p)).digest('hex').slice(0, 10);
// The search's background workers are started by faces.js, so their fingerprint goes in there.
const parts = crypto.createHash('sha256').update(['find-worker', 'face-core', 'uniforms'].map((n) => fs.readFileSync(`public/${n}.js`)).join('\n')).digest('hex').slice(0, 10);
const faces = fs.readFileSync('public/faces.js', 'utf8'), stamped = faces.replace(/const PARTS = '[^']*'/, `const PARTS = '?v=${parts}'`);
if (stamped !== faces) fs.writeFileSync('public/faces.js', stamped);
for (const f of files) {
  const before = fs.readFileSync(f, 'utf8');
  const after = before.replace(/((?:href|src)=")(\/[^"?]+\.(?:css|js))(?:\?v=[0-9a-f]+)?"/g, (m, a, p) => fs.existsSync('public' + p) ? `${a}${p}?v=${hash(p)}"` : m);
  if (after !== before) fs.writeFileSync(f, after);
}
console.log('stamped', files.join(', '));

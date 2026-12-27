// Adds ?v=<fingerprint of the file> to the stylesheet and script addresses in the HTML pages, so each deploy
// gives changed files new addresses and no browser or Cloudflare data centre keeps serving an old or damaged copy.
// Run before every deploy (npm run deploy does it).
import fs from 'fs';
import crypto from 'crypto';
const files = ['public/index.html', 'public/admin.html', 'public/previews.html'];
const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync('public' + p)).digest('hex').slice(0, 10);
for (const f of files) {
  const before = fs.readFileSync(f, 'utf8');
  const after = before.replace(/((?:href|src)=")(\/[^"?]+\.(?:css|js))(?:\?v=[0-9a-f]+)?"/g, (m, a, p) => fs.existsSync('public' + p) ? `${a}${p}?v=${hash(p)}"` : m);
  if (after !== before) fs.writeFileSync(f, after);
}
console.log('stamped', files.join(', '));

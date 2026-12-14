// Turns the old Node server's data/ files into SQL for the D1 database:
//   node scripts/export-to-d1.js            -> writes d1-import.sql (keep it private: it has visitor emails)
// Then load it (after `npm run db:migrate`):
//   npx wrangler d1 execute phil-tang-photos --remote --file d1-import.sql
// Run it once, into an empty database. Encrypted values (album and email passwords) only work if the Worker's
// SESSION_SECRET is the same one the Node server used.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DATA = path.join(__dirname, '..', 'data');
const OUT = path.join(__dirname, '..', 'd1-import.sql');
const read = (f, fallback) => { try { return fs.readFileSync(path.join(DATA, f), 'utf8'); } catch { return fallback; } };
const jsonl = (f) => read(f, '').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const q = (v) => (v === undefined || v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const sql = [];

// Albums
const cleanTeams = (list) => { const seen = new Set(), out = []; for (const t of list) { const v = typeof t === 'string' ? t.trim() : ''; if (v && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); out.push(v); } } return out; };
const links = JSON.parse(read('links.json', '[]'));
for (const l of links) {
  if ('homeTeam' in l || 'awayTeam' in l) { l.teams = cleanTeams([...(l.teams || []), l.homeTeam, l.awayTeam]); delete l.homeTeam; delete l.awayTeam; }
  sql.push(`INSERT INTO links (id, data) VALUES (${q(l.id)}, ${q(JSON.stringify(l))});`);
}

// Settings
const settings = read('settings.json', '');
if (settings.trim()) sql.push(`INSERT INTO docs (name, value) VALUES ('settings', ${q(JSON.stringify(JSON.parse(settings)))});`);

// Visitors
const visitors = JSON.parse(read('visitors.json', '{}'));
for (const [email, v] of Object.entries(visitors)) {
  sql.push(`INSERT INTO visitors (email, first_seen, last_seen, last_verified, verified_count, blocked, blocked_at) VALUES (${[
    email, v.firstSeen, v.lastSeen, v.lastVerified, v.verifiedCount || 0, v.blocked ? 1 : 0, v.blockedAt].map(q).join(', ')});`);
}

// Activity
const activity = jsonl('activity.jsonl');
for (const e of activity) {
  sql.push(`INSERT INTO activity (t, email, type, link_id, album, path, ip) VALUES (${[e.t, e.email, e.type, e.linkId || '', e.album || '', e.path || '', e.ip || ''].map(q).join(', ')});`);
}

// Credits ledger
const ledger = jsonl('credits.jsonl');
for (const e of ledger) {
  const fileKey = e.linkId ? `${e.linkId}|${String(e.path || '').toLowerCase()}` : null;
  sql.push(`INSERT OR IGNORE INTO credits (t, email, kind, delta, link_id, album, path, file_key, ref, amount, currency, note, why) VALUES (${[
    e.t, e.email, e.kind, e.delta || 0, e.linkId, e.album, e.path, fileKey, e.ref, e.amount, e.currency, e.note, e.why].map(q).join(', ')});`);
}

fs.writeFileSync(OUT, sql.join('\n') + '\n');
console.log(`Wrote ${OUT}: ${links.length} albums, ${settings.trim() ? 1 : 0} settings, ${Object.keys(visitors).length} visitors, ${activity.length} activity rows, ${ledger.length} credit entries.`);

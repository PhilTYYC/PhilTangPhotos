// Backups of the site's data (the D1 database), emailed to the configured "Send from" address.
//
//  * Every night at midnight Alberta time (hourly cron in wrangler.jsonc), and from "Email a backup now" in the admin page.
//  * The same cron also writes an hourly copy to Dropbox when that is connected (src/dropbox-backup.js).
//  * One JSON file per table: albums (links), settings, visitors, activity, downloads ledger (credits), allowances.
//    Files over 1 MB are gzipped. Skipped: sign-in codes and rate limits (short-lived) the preview index (rebuilds itself)
//    and prepared faces (can be made again).
//  * Saved passwords and Stripe keys inside settings stay encrypted with the Worker's SESSION_SECRET secret.
import { loadSettings } from './settings.js';
import { checkPayments, watchPayments } from './stripe.js';
import { purgeOrphans } from './previews.js';
import { purgeFaces } from './faceprep.js';
import { sendMail, mailReady } from './mail.js';
import { runDropboxBackup, isConnected } from './dropbox-backup.js';
import { runAlerts } from './alerts.js';

const TZ = 'America/Edmonton';
const TABLES = [
  ['links', 'albums'],
  ['docs', 'settings'],
  ['visitors', 'visitors'],
  ['activity', 'activity'],
  ['credits', 'downloads-ledger'],
  ['allowances', 'allowances'],
  ['subscriptions', 'subscriptions'],
  ['favorites', 'favorites'],
  ['collections', 'collections'],
  ['collection_items', 'collection-files'],
  ['collection_shares', 'collection-shares'],
  ['looks', 'looks'],
  ['tags', 'team-tags'],
  ['teams', 'teams'],
  ['album_alerts', 'album-alerts'],
  ['news_subs', 'news-subscribers'],
  ['news', 'news'],
  ['terms_versions', 'terms-versions'],
  ['terms_agreed', 'terms-agreed'],
  ['support_orgs', 'supported-organizations'],
  ['donations', 'donations'],
];
const GZIP_OVER = 1024 * 1024;

export const localParts = (d = new Date()) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(d).map((p) => [p.type, p.value]));

export async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export const human = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** Every backed-up table's rows, keyed by table name. Albums and settings (stored as JSON text) come out as real JSON. */
export async function dumpTables(env) {
  const out = {};
  for (const [table] of TABLES) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${table}`).all();
    out[table] = table === 'links' || table === 'docs'
      ? results.map((r) => { try { return { ...r, [table === 'links' ? 'data' : 'value']: JSON.parse(r.data ?? r.value) }; } catch { return r; } })
      : results;
  }
  return out;
}

/** Every table as its own JSON file (for the email). */
export async function buildBackup(env) {
  const p = localParts();
  const stamp = `${p.year}-${p.month}-${p.day}`;
  const files = [], counts = [];
  const all = await dumpTables(env);
  for (const [table, name] of TABLES) {
    const rows = all[table], results = rows;
    let data = new TextEncoder().encode(JSON.stringify({ table, exported: new Date().toISOString(), rows }, null, 1));
    let filename = `ptp-${stamp}-${name}.json`, contentType = 'application/json';
    if (data.length > GZIP_OVER) { data = await gzip(data); filename += '.gz'; contentType = 'application/gzip'; }
    files.push({ filename, contentType, data });
    counts.push([name, results.length, data.length]);
  }
  return { stamp, files, counts };
}

/** Build and email a backup. Throws (with .status 503) if email isn't set up. */
export async function sendBackup(env, settings) {
  settings ||= await loadSettings(env);
  const s = settings.getSmtp();
  if (!mailReady(env, settings)) {
    const e = new Error('Email isn\'t set up, so the backup can\'t be sent. Fill in Email settings first.');
    e.status = 503;
    throw e;
  }
  const { stamp, files, counts } = await buildBackup(env);
  const total = files.reduce((n, f) => n + f.data.length, 0);
  const lines = counts.map(([name, rows, size]) => `${name}: ${rows} rows (${human(size)})`);
  await sendMail(env, settings, {
    to: s.inbox,
    subject: `Phil Tang Photos backup ${stamp}`,
    text: `Backup of the Phil Tang Photos data, ${stamp}.\n\n${lines.join('\n')}\n\nSaved passwords and Stripe keys in the settings file are encrypted with the Worker's SESSION_SECRET.\nKeep this email: it is everything needed to rebuild the site's database.`,
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;color:#222"><p>Backup of the Phil Tang Photos data, <b>${stamp}</b>.</p>
      <ul>${lines.map((l) => `<li>${l}</li>`).join('')}</ul>
      <p style="color:#666;font-size:13px">Saved passwords and Stripe keys in the settings file are encrypted with the Worker's SESSION_SECRET.
      Keep this email: it is everything needed to rebuild the site's database.</p></div>`,
    attachments: files,
  });
  console.log(`Backup ${stamp} emailed to ${s.inbox}: ${files.length} files, ${human(total)}`);
  return { to: s.inbox, files: files.length, size: human(total) };
}

/** Sends one email about albums or news from the site's address, or null while email isn't set up. */
export function mailer(env, settings) {
  const s = settings.getSmtp();
  return mailReady(env, settings) ? (m) => sendMail(env, settings, { ...(s.inbox !== s.from ? { replyTo: s.inbox } : {}), ...m }, { bulk: true }) : null;
}
/** Emails about new albums, and news (src/alerts.js). Nothing is marked as sent while email isn't set up. */
async function sendAlerts(env) {
  const send = mailer(env, await loadSettings(env));
  if (send) await runAlerts(env, send);
}

/** Cron, every hour on the hour: Dropbox copy (if connected); at midnight Alberta time also the email. */
export async function runScheduled(event, env, ctx) {
  if (event.cron === '*/2 * * * *') {
    ctx.waitUntil(watchPayments(env, loadSettings).catch((e) => console.error('payment watch failed', e.message)));
    ctx.waitUntil(sendAlerts(env).catch((e) => console.error('album alerts failed', e.message)));
    return;
  }
  const now = new Date(event.scheduledTime);
  const hour = localParts(now).hour;
  ctx.waitUntil((async () => {
    const settings = await loadSettings(env);
    await checkPayments(env, settings).catch((e) => console.error('payment check failed', e.message));
    if (await isConnected(env)) await runDropboxBackup(env, settings, { now }).catch(() => {}); // logged + recorded inside
    if (hour === '00') await sendBackup(env, settings).catch((e) => console.error('nightly backup email failed', e));
    await purgeOrphans(env).catch((e) => console.warn('clearing unused previews failed', e.message)); // a batch an hour
    await purgeFaces(env).catch((e) => console.warn('clearing prepared faces failed', e.message));
  })());
}

// Hourly backups of the site's data to a Dropbox *app folder*.
//
//  * Uses its own Dropbox app ("App folder" access, permissions files.metadata.read + files.content.write), so this
//    token can only write inside Apps/<app name>/ and can never touch the photo folders.
//  * Connected from the admin page: app key + secret, then a one-time code from Dropbox, swapped here for a refresh
//    token. Stored encrypted (with SESSION_SECRET) in the D1 `docs` row 'dropbox_backup'.
//  * Each hour: /hourly/ptp-YYYY-MM-DD-HH00.json.gz (Alberta time). At midnight also /daily/ptp-YYYY-MM-DD.json.gz.
//    Hourly copies older than 48 hours and daily copies older than 30 days are deleted.
//  * The result of the last run is kept in the `docs` row 'backup_status' for the admin page.
import { dumpTables, localParts, gzip, human } from './backup.js';

const CONFIG_DOC = 'dropbox_backup';
const STATUS_DOC = 'backup_status';
const KEEP_HOURLY_MS = 48 * 3600e3;
const KEEP_DAILY_MS = 30 * 24 * 3600e3;

const readDoc = async (env, name) => {
  const row = await env.DB.prepare('SELECT value FROM docs WHERE name = ?1').bind(name).first();
  try { return JSON.parse(row?.value || 'null'); } catch { return null; }
};
const writeDoc = (env, name, value) => env.DB.prepare(
  'INSERT INTO docs (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value',
).bind(name, JSON.stringify(value)).run();
const deleteDoc = (env, name) => env.DB.prepare('DELETE FROM docs WHERE name = ?1').bind(name).run();

export const authorizeUrl = (appKey) =>
  `https://www.dropbox.com/oauth2/authorize?${new URLSearchParams({ client_id: appKey, response_type: 'code', token_access_type: 'offline' })}`;

class BackupError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function tokenCall(params) {
  const res = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  if (!res.ok) throw new BackupError(400, json.error_description || json.error || `Dropbox said ${res.status}`);
  return json;
}

let cached = { key: '', value: '', exp: 0 }; // per Worker instance
async function accessToken(env, settings) {
  const cfg = await readDoc(env, CONFIG_DOC);
  if (!cfg?.refreshEnc) throw new BackupError(400, 'Dropbox backup is not connected.');
  if (cached.key === cfg.refreshEnc && cached.exp > Date.now() + 60_000) return cached.value;
  const appSecret = settings.decrypt(cfg.appSecretEnc), refresh = settings.decrypt(cfg.refreshEnc);
  if (!appSecret || !refresh) throw new BackupError(400, 'The saved Dropbox backup keys can\'t be read (was SESSION_SECRET changed?). Connect again.');
  const j = await tokenCall({ grant_type: 'refresh_token', refresh_token: refresh, client_id: cfg.appKey, client_secret: appSecret });
  cached = { key: cfg.refreshEnc, value: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.value;
}

async function rpc(token, endpoint, payload) {
  const res = await fetch(`https://api.dropboxapi.com/2/${endpoint}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new BackupError(502, `Dropbox ${endpoint}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
async function upload(token, path, bytes) {
  const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': JSON.stringify({ path, mode: 'overwrite', mute: true }) },
    body: bytes,
  });
  if (!res.ok) throw new BackupError(502, `Dropbox upload: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/** Admin "Connect": check the code with Dropbox, then save the app key, secret and refresh token (encrypted). */
export async function connect(env, settings, { appKey, appSecret, code }) {
  appKey = String(appKey || '').trim(); appSecret = String(appSecret || '').trim(); code = String(code || '').trim();
  if (!appKey || !appSecret || !code) throw new BackupError(400, 'Enter the app key, app secret and the code from Dropbox.');
  const j = await tokenCall({ grant_type: 'authorization_code', code, client_id: appKey, client_secret: appSecret });
  if (!j.refresh_token) throw new BackupError(400, 'Dropbox didn\'t return a refresh token. Use the "Get a code" link here (it asks for offline access).');
  // Make sure it is an app-folder app that can write, before saving it.
  const probe = `/.ptp-connect-check`;
  try {
    await upload(j.access_token, probe, new TextEncoder().encode('ok'));
    await rpc(j.access_token, 'files/delete_v2', { path: probe });
    await rpc(j.access_token, 'files/list_folder', { path: '' });
  } catch (e) {
    throw new BackupError(400, `Connected, but the app can't write and list files. In the Dropbox app's Permissions tab tick files.metadata.read and files.content.write, Submit, then get a new code. (${e.message})`);
  }
  await writeDoc(env, CONFIG_DOC, { appKey, appSecretEnc: settings.encrypt(appSecret), refreshEnc: settings.encrypt(j.refresh_token), connectedAt: new Date().toISOString() });
  cached = { key: '', value: '', exp: 0 };
}

export async function disconnect(env, settings) {
  try { await rpc(await accessToken(env, settings), 'auth/token/revoke', null); } catch { /* best effort */ }
  await deleteDoc(env, CONFIG_DOC);
  cached = { key: '', value: '', exp: 0 };
}

export async function status(env) {
  const cfg = await readDoc(env, CONFIG_DOC);
  return { connected: Boolean(cfg?.refreshEnc), appKey: cfg?.appKey || '', connectedAt: cfg?.connectedAt || null,
    last: (await readDoc(env, STATUS_DOC))?.dropbox || null };
}

async function prune(token, folder, keepMs) {
  let list;
  try { list = await rpc(token, 'files/list_folder', { path: folder }); } catch { return 0; } // folder not there yet
  const entries = [...list.entries];
  while (list.has_more) { list = await rpc(token, 'files/list_folder/continue', { cursor: list.cursor }); entries.push(...list.entries); }
  const cutoff = Date.now() - keepMs;
  const old = entries.filter((e) => e['.tag'] === 'file' && Date.parse(e.server_modified) < cutoff);
  for (const e of old) await rpc(token, 'files/delete_v2', { path: e.path_lower });
  return old.length;
}

/** Write one backup now (and the daily copy at midnight), then remove old ones. Records the result for the admin page. */
export async function runDropboxBackup(env, settings, { now = new Date(), daily } = {}) {
  const started = Date.now();
  try {
    const token = await accessToken(env, settings);
    const p = localParts(now);
    const tables = await dumpTables(env);
    const bytes = await gzip(new TextEncoder().encode(JSON.stringify({ site: 'Phil Tang Photos', exported: now.toISOString(), timeZone: 'America/Edmonton', tables })));
    const hourly = `/hourly/ptp-${p.year}-${p.month}-${p.day}-${p.hour}00.json.gz`;
    await upload(token, hourly, bytes);
    const files = [hourly];
    if (daily ?? p.hour === '00') {
      const d = `/daily/ptp-${p.year}-${p.month}-${p.day}.json.gz`;
      await upload(token, d, bytes);
      files.push(d);
    }
    const removed = (await prune(token, '/hourly', KEEP_HOURLY_MS)) + (await prune(token, '/daily', KEEP_DAILY_MS));
    const result = { ok: true, t: now.toISOString(), files, size: human(bytes.length), removed, ms: Date.now() - started };
    await writeDoc(env, STATUS_DOC, { dropbox: result });
    console.log(`Dropbox backup: ${files.join(', ')} (${result.size}), removed ${removed} old`);
    return result;
  } catch (e) {
    const result = { ok: false, t: now.toISOString(), error: e.message };
    await writeDoc(env, STATUS_DOC, { dropbox: result }).catch(() => {});
    console.error('Dropbox backup failed', e);
    throw e;
  }
}

export const isConnected = async (env) => Boolean((await readDoc(env, CONFIG_DOC))?.refreshEnc);

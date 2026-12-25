// A small SMTP client over Cloudflare's TCP sockets (Workers can't run nodemailer).
// Supports implicit TLS (port 465, "secure") and STARTTLS (port 587), AUTH PLAIN / LOGIN.
import { connect } from 'cloudflare:sockets';
import { Buffer } from 'node:buffer';

const TIMEOUT_MS = 15000;
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const wrap76 = (s) => s.replace(/.{1,76}/g, '$&\r\n');
const encodeWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

export class SmtpError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

class Conn {
  constructor(socket) { this.attach(socket); this.buf = ''; }
  attach(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.decoder = new TextDecoder();
  }
  async reply() {
    // A reply is one or more lines "250-…" ending with "250 …".
    const lines = [];
    for (;;) {
      let nl;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).replace(/\r$/, '');
        this.buf = this.buf.slice(nl + 1);
        lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) return { code: Number(line.slice(0, 3)), text: lines.map((l) => l.slice(4)).join('\n'), lines };
      }
      const { value, done } = await this.reader.read();
      if (done) throw new SmtpError('The mail server closed the connection.');
      this.buf += this.decoder.decode(value, { stream: true });
    }
  }
  async send(line) { await this.writer.write(new TextEncoder().encode(line + '\r\n')); }
  async cmd(line, ok, shown = line) {
    await this.send(line);
    const r = await this.reply();
    if (!ok.includes(r.code)) throw new SmtpError(`${shown.split(' ')[0]} failed: ${r.code} ${r.text}`, r.code);
    return r;
  }
  async close() {
    try { await this.send('QUIT'); } catch { /* ignore */ }
    try { this.reader.releaseLock(); this.writer.releaseLock(); await this.socket.close(); } catch { /* ignore */ }
  }
}

function withTimeout(promise, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new SmtpError(`${what} timed out.`)), TIMEOUT_MS); })])
    .finally(() => clearTimeout(t));
}

async function open(cfg) {
  const socket = connect({ hostname: cfg.host, port: Number(cfg.port) || 465 }, { secureTransport: cfg.secure ? 'on' : 'starttls', allowHalfOpen: false });
  const c = new Conn(socket);
  const greet = await c.reply();
  if (greet.code !== 220) throw new SmtpError(`Server said: ${greet.code} ${greet.text}`, greet.code);
  const helo = 'EHLO philtangphotos';
  let ehlo = await c.cmd(helo, [250]);
  if (!cfg.secure) {
    if (!/^STARTTLS/im.test(ehlo.text)) throw new SmtpError('The mail server does not offer STARTTLS on this port. Tick "secure" for port 465.');
    await c.cmd('STARTTLS', [220]);
    c.reader.releaseLock(); c.writer.releaseLock();
    c.attach(c.socket.startTls());
    c.buf = '';
    ehlo = await c.cmd(helo, [250]);
  }
  if (cfg.user) {
    const auth = (ehlo.text.match(/^AUTH[ =](.*)$/im)?.[1] || '').toUpperCase().split(/\s+/);
    if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
      await c.cmd(`AUTH PLAIN ${b64(`\0${cfg.user}\0${cfg.pass}`)}`, [235], 'AUTH');
    } else {
      await c.cmd('AUTH LOGIN', [334]);
      await c.cmd(b64(cfg.user), [334], 'AUTH');
      await c.cmd(b64(cfg.pass), [235], 'AUTH');
    }
  }
  return c;
}

/** Connect and sign in, then hang up. Throws SmtpError on failure. */
export async function verify(cfg) {
  const c = await withTimeout(open(cfg), 'Connecting to the mail server');
  await c.close();
}

/** Send one message with a plain-text and an HTML part. `replyTo` (optional) is where replies go.
 *  `headers` (optional): more header lines, by name. `attachments` (optional): [{ filename, contentType, data: Uint8Array | string }]. */
export async function sendMail(cfg, { fromName, from, to, replyTo, subject, text, html, attachments = [], headers = {} }) {
  const c = await withTimeout(open(cfg), 'Connecting to the mail server');
  try {
    await withTimeout((async () => {
      await c.cmd(`MAIL FROM:<${from}>`, [250]);
      await c.cmd(`RCPT TO:<${to}>`, [250, 251]);
      await c.cmd('DATA', [354]);
      const boundary = 'ptp-' + crypto.randomUUID();
      const outer = 'ptpm-' + crypto.randomUUID();
      const attParts = attachments.flatMap((a) => [
        `--${outer}`,
        `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${a.filename}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${a.filename}"`,
        '',
        wrap76(Buffer.from(a.data).toString('base64')),
      ]);
      const domain = (from.split('@')[1] || 'localhost').replace(/[^a-z0-9.-]/gi, '');
      const msg = [
        `From: ${fromName ? `"${encodeWord(fromName).replace(/"/g, '')}" ` : ''}<${from}>`,
        `To: <${to}>`,
        ...(replyTo ? [`Reply-To: <${replyTo}>`] : []),
        `Subject: ${encodeWord(subject)}`,
        `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
        `Message-ID: <${crypto.randomUUID()}@${domain}>`,
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        'MIME-Version: 1.0',
        ...(attachments.length ? [`Content-Type: multipart/mixed; boundary="${outer}"`, '', `--${outer}`] : []),
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrap76(b64(text)),
        `--${boundary}`,
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        wrap76(b64(html)),
        `--${boundary}--`,
        ...(attachments.length ? [...attParts, `--${outer}--`] : []),
        '',
      ].join('\r\n').replace(/^\./gm, '..'); // dot-stuffing
      await c.cmd(msg + '\r\n.', [250], 'DATA');
    })(), 'Sending the email');
  } finally {
    await c.close();
  }
}

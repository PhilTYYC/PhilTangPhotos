// Plays AVI clips that browsers can't: Motion-JPEG video (what older digital cameras such as Fujifilm FinePix record)
// with PCM or IMA-ADPCM sound. The file streams in; each frame is a JPEG drawn on a canvas, the sound goes through
// Web Audio and sets the clock. Other AVI codecs get a message pointing to the Download button.
(() => {
  'use strict';

  // ---------------------------------------------------------------- standard JPEG Huffman tables
  // Many Motion-JPEG cameras leave these out of each frame ("AVI1"), and a browser won't draw a JPEG without them.
  const DHT = (() => {
    const t = [
      [0x00, [0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0], [0,1,2,3,4,5,6,7,8,9,10,11]],
      [0x01, [0,3,1,1,1,1,1,1,1,1,1,0,0,0,0,0], [0,1,2,3,4,5,6,7,8,9,10,11]],
      [0x10, [0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,0x7d], [
        0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,
        0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
        0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,
        0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
        0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,
        0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
        0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa]],
      [0x11, [0,2,1,2,4,4,3,4,7,5,4,4,0,1,2,0x77], [
        0x00,0x01,0x02,0x03,0x11,0x04,0x05,0x21,0x31,0x06,0x12,0x41,0x51,0x07,0x61,0x71,0x13,0x22,0x32,0x81,0x08,0x14,0x42,0x91,
        0xa1,0xb1,0xc1,0x09,0x23,0x33,0x52,0xf0,0x15,0x62,0x72,0xd1,0x0a,0x16,0x24,0x34,0xe1,0x25,0xf1,0x17,0x18,0x19,0x1a,0x26,
        0x27,0x28,0x29,0x2a,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,
        0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x82,0x83,0x84,0x85,0x86,0x87,
        0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,
        0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,
        0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,0xf9,0xfa]],
    ];
    const body = [];
    for (const [cls, bits, vals] of t) body.push(cls, ...bits, ...vals);
    const len = body.length + 2;
    return new Uint8Array([0xff, 0xc4, len >> 8, len & 255, ...body]);
  })();

  // A frame as a JPEG the browser can draw: adds the standard tables when the frame has none.
  function jpegBlob(b) {
    let p = 2;
    while (p + 4 <= b.length && b[p] === 0xff) {
      const m = b[p + 1];
      if (m === 0xc4) return new Blob([b], { type: 'image/jpeg' });
      if (m === 0xda) break;
      p += 2 + ((b[p + 2] << 8) | b[p + 3]);
    }
    return new Blob([b.subarray(0, 2), DHT, b.subarray(2)], { type: 'image/jpeg' });
  }

  // ---------------------------------------------------------------- sound decoders
  const IMA_STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,
    190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,
    2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,
    24623,27086,29794,32767];
  const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8];

  // Returns one Float32Array per channel, or null for sound it can't decode.
  function decodeSound(fmt, b) {
    const ch = fmt.channels;
    if (fmt.tag === 1 && (fmt.bits === 8 || fmt.bits === 16)) {
      const bps = fmt.bits / 8, n = Math.floor(b.length / (bps * ch));
      const out = Array.from({ length: ch }, () => new Float32Array(n));
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      for (let i = 0, o = 0; i < n; i++) for (let c = 0; c < ch; c++, o += bps) {
        out[c][i] = bps === 1 ? (b[o] - 128) / 128 : dv.getInt16(o, true) / 32768;
      }
      return out;
    }
    if (fmt.tag === 0x11 && fmt.bits === 4 && fmt.block) {
      const per = fmt.samplesPerBlock || ((fmt.block - 4 * ch) * 8) / (4 * ch) + 1;
      const blocks = Math.floor(b.length / fmt.block);
      const out = Array.from({ length: ch }, () => new Float32Array(blocks * per));
      for (let k = 0; k < blocks; k++) {
        const base = k * fmt.block;
        const pred = [], idx = [];
        for (let c = 0; c < ch; c++) {
          const h = base + 4 * c;
          pred[c] = (b[h] | (b[h + 1] << 8)) << 16 >> 16;
          idx[c] = Math.min(88, b[h + 2]);
          out[c][k * per] = pred[c] / 32768;
        }
        // After the headers: 4 bytes (8 samples) per channel in turn.
        let p = base + 4 * ch, s = 1;
        while (s < per && p < base + fmt.block) {
          for (let c = 0; c < ch; c++) {
            for (let j = 0; j < 8; j++) {
              const nib = (b[p + (j >> 1)] >> ((j & 1) * 4)) & 15;
              const step = IMA_STEP[idx[c]];
              let d = step >> 3;
              if (nib & 4) d += step;
              if (nib & 2) d += step >> 1;
              if (nib & 1) d += step >> 2;
              pred[c] = Math.max(-32768, Math.min(32767, pred[c] + (nib & 8 ? -d : d)));
              idx[c] = Math.max(0, Math.min(88, idx[c] + IMA_INDEX[nib & 7]));
              if (s + j < per) out[c][k * per + s + j] = pred[c] / 32768;
            }
            p += 4;
          }
          s += 8;
        }
      }
      return out;
    }
    return null;
  }

  const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const fmtTime = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const ICON = {
    play: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
    sound: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
    muted: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor"/><path d="m16 9 5 6M21 9l-5 6"/></svg>',
    full: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  };

  // ---------------------------------------------------------------- the player
  // create(url) returns the player element; call el.destroy() when it's taken off the page.
  function create(url, { autoplay = true } = {}) {
    const el = document.createElement('div');
    el.className = 'avi-player loading';
    el.innerHTML = `
      <canvas width="640" height="480"></canvas>
      <button class="avi-big" type="button" aria-label="Play">${ICON.play}</button>
      <div class="avi-msg" hidden></div>
      <div class="avi-controls">
        <button class="avi-play" type="button" aria-label="Play">${ICON.play}</button>
        <span class="avi-time">0:00 / 0:00</span>
        <input class="avi-seek" type="range" min="0" max="1" step="0.01" value="0" aria-label="Position">
        <button class="avi-mute" type="button" aria-label="Mute">${ICON.sound}</button>
        <button class="avi-full" type="button" aria-label="Full screen">${ICON.full}</button>
      </div>`;
    const q = (s) => el.querySelector(s);
    const canvas = q('canvas'), g = canvas.getContext('2d');
    const playBtn = q('.avi-play'), big = q('.avi-big'), seek = q('.avi-seek'), timeEl = q('.avi-time'), muteBtn = q('.avi-mute');

    // File data and what has been found in it.
    let buf = new Uint8Array(0), got = 0, total = 0, done = false, dead = false, failed = false;
    let pos = 12, streamN = -1, frameDur = 1 / 30, totalFrames = 0;
    const streams = []; // { type: 'vids'|'auds', handler, compression, fmt }
    let vStream = -1, aStream = -1, headerDone = false;
    const frames = []; // [offset, length] into buf
    let sound = null, soundLen = 0, rate = 0, soundCh = 0; // decoded sound, grown as it arrives
    const ctrl = new AbortController();

    // Playback clock: mediaTime = base + (clock() - started) while playing.
    let ac = null, gain = null, playing = false, waiting = false, base = 0, started = 0, ended = false, muted = false;
    let schedAt = 0; const sources = [];
    const clock = () => (ac && aStream >= 0 ? ac.currentTime : performance.now() / 1000);
    const now = () => (playing && !waiting ? base + clock() - started : base);
    const duration = () => (totalFrames || frames.length) * frameDur;
    const loadedTime = () => frames.length * frameDur;

    function message(text) {
      const m = q('.avi-msg');
      m.textContent = text; m.hidden = false;
      el.classList.add('failed'); el.classList.remove('loading');
      failed = true; pause(); el.dispatchEvent(new Event('failed'));
    }

    // ---------------------------------------------- reading the file
    function grow(need) {
      if (need <= buf.length) return;
      const nb = new Uint8Array(Math.max(need, buf.length * 2, 1 << 20));
      nb.set(buf.subarray(0, got));
      buf = nb;
    }
    async function download() {
      let tries = 0;
      while (!done && !dead) {
        try {
          const res = await fetch(url, { signal: ctrl.signal, headers: got ? { Range: `bytes=${got}-` } : {} });
          if (!res.ok && res.status !== 206) {
            const data = await res.json().catch(() => ({}));
            return message(data.error || 'This video could not be loaded.');
          }
          if (!total) {
            total = Number(res.headers.get('content-length')) || 0;
            if (total) grow(total);
          }
          const reader = res.body.getReader();
          for (;;) {
            const { done: end, value } = await reader.read();
            if (end) break;
            grow(got + value.length);
            buf.set(value, got);
            got += value.length;
            tries = 0;
            parse();
            if (failed) { ctrl.abort(); return; }
          }
          done = !total || got >= total;
          if (!done && ++tries > 6) return message('The video stopped loading. Check your connection and try again.');
        } catch (e) {
          if (dead || e.name === 'AbortError') return;
          if (++tries > 6) return message('The video stopped loading. Check your connection and try again.');
          await new Promise((r) => setTimeout(r, 400 * tries));
        }
      }
      parse();
      totalFrames = frames.length; // the real count, now that it has all arrived
      if (!headerDone || vStream < 0 || !frames.length) message('This video could not be read. Use Download to watch it.');
      tick();
    }

    // Walks the RIFF chunks as far as the data has arrived. LISTs are stepped into, so their chunks read in order.
    function parse() {
      if (got < 12 || failed) return;
      if (pos === 12 && (fourcc(buf, 0) !== 'RIFF' || fourcc(buf, 8) !== 'AVI ')) return message('This file is not an AVI video. Use Download to watch it.');
      while (pos + 8 <= got) {
        const id = fourcc(buf, pos), size = u32(buf, pos + 4);
        if (id === 'LIST' || id === 'RIFF') {
          if (pos + 12 > got) return;
          const kind = fourcc(buf, pos + 8);
          if (kind === 'movi' && !headerDone) startMovie();
          if (failed) return;
          if (kind === 'INFO') { if (pos + 8 + size > got) return; pos += 8 + size + (size & 1); }
          else pos += 12;
          continue;
        }
        if (id === 'idx1' || id === 'ix00' || id === 'ix01' || id === 'JUNK' || id === 'indx') {
          // Big and not needed: skip without waiting for the bytes (only possible once they exist, as buf is sequential).
          if (pos + 8 + size > got) return;
          pos += 8 + size + (size & 1); continue;
        }
        if (pos + 8 + size > got) return;
        const d = pos + 8;
        if (id === 'avih') { frameDur = u32(buf, d) / 1e6 || frameDur; totalFrames = u32(buf, d + 16); }
        else if (id === 'strh') {
          streamN++;
          const scale = u32(buf, d + 20), r = u32(buf, d + 24);
          streams[streamN] = { type: fourcc(buf, d), handler: fourcc(buf, d + 4).toUpperCase() };
          if (streams[streamN].type === 'vids' && scale && r) { frameDur = scale / r; totalFrames = u32(buf, d + 32) || totalFrames; }
        } else if (id === 'strf' && streams[streamN]) {
          const s = streams[streamN];
          if (s.type === 'vids') { s.compression = fourcc(buf, d + 16).toUpperCase(); s.w = u32(buf, d + 4); s.h = Math.abs(u32(buf, d + 8) | 0); }
          if (s.type === 'auds') s.fmt = { tag: u16(buf, d), channels: u16(buf, d + 2), rate: u32(buf, d + 4), block: u16(buf, d + 12), bits: u16(buf, d + 14), samplesPerBlock: size >= 20 ? u16(buf, d + 18) : 0 };
        } else if (headerDone && size) {
          const n = parseInt(id.slice(0, 2), 10), tp = id.slice(2);
          if (n === vStream && (tp === 'dc' || tp === 'db')) frames.push([d, size]);
          else if (n === aStream && tp === 'wb') addSound(buf.subarray(d, d + size));
        }
        pos += 8 + size + (size & 1);
      }
    }

    function startMovie() {
      headerDone = true;
      vStream = streams.findIndex((s) => s && s.type === 'vids');
      if (vStream < 0) return message('This AVI file has no picture. Use Download to open it.');
      const v = streams[vStream];
      const codec = v.compression || v.handler;
      if (!/^(MJPG|AVRN|LJPG|JPEG|DMB1|MJPA|JPGL)$/.test(codec)) {
        return message(`This video uses the ${codec.trim() || 'unknown'} format, which can't play here. Use Download to watch it.`);
      }
      if (v.w && v.h) { canvas.width = v.w; canvas.height = v.h; el.style.setProperty('--ar', `${v.w} / ${v.h}`); el.style.setProperty('--ar-n', String(v.w / v.h)); }
      aStream = streams.findIndex((s) => s && s.type === 'auds' && s.fmt && decodeSound(s.fmt, new Uint8Array(0)));
      if (aStream >= 0) {
        const f = streams[aStream].fmt;
        rate = f.rate; soundCh = Math.min(2, f.channels);
        sound = Array.from({ length: soundCh }, () => new Float32Array(rate * 10));
      } else {
        muteBtn.hidden = true;
      }
      el.classList.remove('loading');
      if (autoplay) play(); else updateUi();
    }

    function addSound(chunk) {
      const dec = decodeSound(streams[aStream].fmt, chunk);
      if (!dec) return;
      const n = dec[0].length;
      if (soundLen + n > sound[0].length) {
        sound = sound.map((a) => { const b = new Float32Array(Math.max(soundLen + n, a.length * 2)); b.set(a.subarray(0, soundLen)); return b; });
      }
      for (let c = 0; c < soundCh; c++) sound[c].set(dec[c] || dec[0], soundLen);
      soundLen += n;
    }

    // ---------------------------------------------- sound playback
    function stopSound() { for (const s of sources.splice(0)) { try { s.stop(); } catch { /* not started */ } } }
    function scheduleSound() {
      if (!ac || aStream < 0 || !playing || waiting) return;
      const ahead = 1.0, block = Math.round(rate * 0.25);
      while (true) {
        const t = now();
        const from = Math.max(Math.round(schedAt * rate), 0);
        if (schedAt > t + ahead || from >= soundLen) break;
        const n = Math.min(block, soundLen - from);
        if (n <= 0) break;
        const ab = ac.createBuffer(soundCh, n, rate);
        for (let c = 0; c < soundCh; c++) ab.copyToChannel(sound[c].subarray(from, from + n), c);
        const src = ac.createBufferSource();
        src.buffer = ab; src.connect(gain);
        const when = started + (from / rate - base);
        if (when >= ac.currentTime - 0.01) src.start(Math.max(when, ac.currentTime));
        else { const skip = ac.currentTime - when; if (skip < n / rate) src.start(ac.currentTime, skip); }
        sources.push(src);
        src.onended = () => { const i = sources.indexOf(src); if (i >= 0) sources.splice(i, 1); };
        schedAt = (from + n) / rate;
      }
    }

    // ---------------------------------------------- play / pause / seek
    async function play() {
      if (failed || dead) return;
      if (ended || now() >= duration() - frameDur / 2) { base = 0; ended = false; }
      if (aStream >= 0) {
        if (!ac) {
          ac = new (window.AudioContext || window.webkitAudioContext)();
          gain = ac.createGain(); gain.gain.value = muted ? 0 : 1; gain.connect(ac.destination);
        }
        try { await ac.resume(); } catch { /* blocked */ }
        if (ac.state !== 'running') { // the browser wants a click first
          playing = false; updateUi(); return;
        }
      }
      playing = true; waiting = false; started = clock(); schedAt = base;
      scheduleSound(); updateUi(); tick();
    }
    function pause() {
      if (playing) base = now();
      playing = false; waiting = false;
      stopSound(); updateUi();
    }
    function seekTo(t) {
      const was = playing;
      pause();
      base = Math.max(0, Math.min(t, Math.max(0, loadedTime() - frameDur)));
      ended = false; shown = -1;
      if (was) play(); else draw(true);
    }

    // ---------------------------------------------- drawing frames
    let shown = -1, decoding = false, raf = 0;
    function draw(force) {
      const i = Math.min(Math.floor(now() / frameDur + 1e-6), frames.length - 1);
      if (i < 0 || decoding || (i === shown && !force)) return;
      const [o, len] = frames[i];
      decoding = true;
      createImageBitmap(jpegBlob(buf.subarray(o, o + len))).then((bmp) => {
        if (!dead) {
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
            canvas.width = bmp.width; canvas.height = bmp.height; el.style.setProperty('--ar', `${bmp.width} / ${bmp.height}`); el.style.setProperty('--ar-n', String(bmp.width / bmp.height));
          }
          g.drawImage(bmp, 0, 0);
        }
        bmp.close && bmp.close();
        shown = i;
      }).catch(() => { shown = i; }).finally(() => { decoding = false; });
    }
    function tick() {
      cancelAnimationFrame(raf);
      if (dead) return;
      const t = now();
      if (playing) {
        if (!waiting && !done && t > loadedTime() - frameDur) { // caught up with the download: wait for more
          base = t; waiting = true; stopSound(); el.classList.add('loading');
        } else if (waiting && (done || loadedTime() > base + 1.5)) {
          waiting = false; el.classList.remove('loading'); started = clock(); schedAt = base; scheduleSound();
        } else if (done && t >= duration()) {
          base = duration(); playing = false; ended = true; stopSound(); el.dispatchEvent(new Event('ended'));
        }
        scheduleSound();
      }
      draw(false);
      updateTime();
      if (playing) raf = requestAnimationFrame(tick);
      else updateUi();
    }

    // ---------------------------------------------- controls
    let seeking = false;
    function updateTime() {
      const d = duration();
      timeEl.textContent = `${fmtTime(now())} / ${fmtTime(d)}`;
      seek.max = String(d || 1);
      if (!seeking) seek.value = String(now());
      const pct = d ? Math.min(100, (loadedTime() / d) * 100) : 0;
      seek.style.setProperty('--loaded', `${pct}%`);
      seek.style.setProperty('--played', `${d ? Math.min(100, (now() / d) * 100) : 0}%`);
    }
    function updateUi() {
      const label = playing ? 'Pause' : 'Play';
      playBtn.innerHTML = playing ? ICON.pause : ICON.play;
      playBtn.setAttribute('aria-label', label); playBtn.title = label;
      big.hidden = playing || failed || el.classList.contains('loading') && !headerDone;
      el.classList.toggle('playing', playing);
      updateTime();
    }
    const toggle = () => (playing ? pause() : play());
    playBtn.addEventListener('click', toggle);
    big.addEventListener('click', play);
    canvas.addEventListener('click', toggle);
    seek.addEventListener('input', () => { seeking = true; seekTo(Number(seek.value)); });
    seek.addEventListener('change', () => { seeking = false; });
    muteBtn.addEventListener('click', () => {
      muted = !muted;
      if (gain) gain.gain.value = muted ? 0 : 1;
      muteBtn.innerHTML = muted ? ICON.muted : ICON.sound;
      muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    });
    q('.avi-full').addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); e.stopPropagation(); toggle(); }
    });
    // The controls fade while it plays; a move or touch brings them back.
    let idle = 0;
    const wake = () => { el.classList.remove('idle'); clearTimeout(idle); idle = setTimeout(() => { if (playing) el.classList.add('idle'); }, 2500); };
    el.addEventListener('pointermove', wake); el.addEventListener('pointerdown', wake);

    el.play = play; el.pause = pause; el.seekTo = seekTo; el.picture = canvas; // for the video tools (studio.js)
    el.destroy = () => {
      dead = true; playing = false;
      ctrl.abort(); stopSound(); cancelAnimationFrame(raf); clearTimeout(idle);
      if (ac) ac.close().catch(() => {});
      buf = new Uint8Array(0);
    };
    // Test hook: the player's state.
    el.aviState = () => ({ got, total, done, frames: frames.length, totalFrames, frameDur, playing, waiting, ended, time: now(), shown, sound: aStream >= 0 ? { rate, soundCh, soundLen, sources: sources.length } : null, failed, codec: vStream >= 0 ? streams[vStream].compression : null });

    updateUi();
    download();
    return el;
  }

  window.AviPlayer = { create };
})();

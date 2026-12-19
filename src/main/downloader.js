// Fast downloader: splits files into several parts (HTTP Range) and downloads
// them in parallel through the browser session (cookies/login are kept).
// Falls back to Chromium's normal download when the server doesn't support ranges.
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const MIN_SPLIT_SIZE = 4 * 1024 * 1024; // splitting isn't worth it below 4 MB

function sanitize(name) {
  return (name || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+$/, '').slice(0, 200) || 'download';
}

// Referer like a real browser (strict-origin-when-cross-origin): full page address only for the same site,
// only the origin for other servers. A full cross-site referrer makes Chromium block the request (ERR_BLOCKED_BY_CLIENT).
function refererFor(url, ref) {
  if (!ref || !/^https?:/.test(ref)) return {};
  try {
    const u = new URL(url), r = new URL(ref);
    if (r.protocol === 'https:' && u.protocol === 'http:') return {};
    return { Referer: u.origin === r.origin ? r.href.split('#')[0] : r.origin + '/' };
  } catch { return {}; }
}

function uniquePath(dir, name) {
  let p = path.join(dir, name);
  if (!fs.existsSync(p) && !fs.existsSync(p + '.kerndl')) return p;
  const ext = path.extname(name), base = path.basename(name, ext);
  for (let i = 1; i < 10000; i++) {
    p = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(p) && !fs.existsSync(p + '.kerndl')) return p;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

const EXT = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a', 'audio/ogg': '.ogg', 'audio/webm': '.weba', 'audio/wav': '.wav', 'image/jpeg': '.jpg', 'image/png': '.png',
  'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'image/svg+xml': '.svg', 'application/pdf': '.pdf', 'application/zip': '.zip' };
function withExtension(name, headers) {
  if (/\.[a-z0-9]{2,5}$/i.test(name)) return name;
  const type = String(headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  return name + (EXT[type] || '');
}
function filenameFromHeaders(headers, url, hint) {
  const named = filenameFromHeaders0(headers, url);
  // generic names like "videoplayback" or "download" -> use the hint (e.g. page title) if we have one
  const base = hint && (/^(download|videoplayback|video|media|file|index)(\.\w+)?$/i.test(named) || !/\./.test(named)) ? hint : named;
  return withExtension(base, headers);
}
function filenameFromHeaders0(headers, url) {
  const cd = headers.get('content-disposition') || '';
  let m = cd.match(/filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i);
  if (m) { try { return decodeURIComponent(m[1].trim().replace(/^"|"$/g, '')); } catch {} }
  m = cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  if (m) return m[1].trim();
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    if (last) return last;
  } catch {}
  return 'download';
}

class Downloader extends EventEmitter {
  constructor(getSettings) {
    super();
    this.getSettings = getSettings;
    this.items = new Map(); // id -> item
  }

  // finished downloads are kept across restarts (like Chrome); running ones can't continue after a restart
  persist(file) {
    this._file = file;
    let saved = [];
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    for (const d of Array.isArray(saved) ? saved : []) {
      if (!d?.id || !['completed', 'failed', 'cancelled'].includes(d.state)) continue;
      this.items.set(d.id, { ...d, speed: 0, connections: 0, missing: d.state === 'completed' && !!d.savePath && !fs.existsSync(d.savePath) });
    }
  }
  saveHistory(now = false) {
    if (!this._file) return;
    clearTimeout(this._saveT);
    const write = () => {
      const done = [...this.items.values()].filter(i => ['completed', 'failed', 'cancelled'].includes(i.state))
        .sort((a, b) => b.started - a.started).slice(0, 200).map(i => { const p = this._public(i); delete p.missing; return p; });
      try { fs.writeFileSync(this._file + '.tmp', JSON.stringify(done)); fs.renameSync(this._file + '.tmp', this._file); } catch {}
    };
    if (now) write(); else this._saveT = setTimeout(write, 1000);
  }

  list() {
    return [...this.items.values()].map(i => this._public(i)).sort((a, b) => b.started - a.started);
  }

  _public(i) {
    return {
      id: i.id, url: i.url, filename: i.filename, savePath: i.savePath, total: i.total,
      received: i.received, state: i.state, speed: i.speed, connections: i.connections,
      started: i.started, error: i.error || '', engine: i.engine, missing: !!i.missing,
    };
  }

  _emit(i) {
    const now = Date.now();
    if (i.state === i._lastState && now - (i._lastEmit || 0) < 250) {
      if (!i._emitT) i._emitT = setTimeout(() => { i._emitT = null; this._emit(i); }, 250 - (now - (i._lastEmit || 0)));
      return;
    }
    clearTimeout(i._emitT); i._emitT = null;
    i._lastState = i.state; i._lastEmit = now;
    this.emit('update', this._public(i));
    if (['completed', 'failed', 'cancelled'].includes(i.state)) this.saveHistory();
  }
  // shown in the downloads panel right away, while Kernel checks the server
  _placeholder(url, filename, total = 0) {
    const id = crypto.randomUUID();
    const i = { id, url, filename: filename || 'download', savePath: '', total, received: 0, state: 'progressing', speed: 0,
      connections: 1, started: Date.now(), engine: 'kern', _ctrls: [], _last: { t: Date.now(), b: 0 }, starting: true };
    this.items.set(id, i);
    this._emit(i);
    return i;
  }

  // Checks whether the server supports partial downloads. Returns {size, name} or null.
  async probe(ses, url, referrer, hint = '') {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    try {
      this.beforeFetch?.(url);
      const res = await ses.fetch(url, { headers: { Range: 'bytes=0-0', ...refererFor(url, referrer) }, signal: ctrl.signal, redirect: 'follow' });
      const cr = res.headers.get('content-range');
      try { await res.body?.cancel(); } catch {}
      if (res.status !== 206 || !cr) return null;
      const m = cr.match(/\/(\d+)$/);
      if (!m) return null;
      return { size: Number(m[1]), name: filenameFromHeaders(res.headers, res.url || url, hint), finalUrl: res.url || url };
    } catch { return null; }
    finally { clearTimeout(t); }
  }

  // Called from main.js on 'will-download' (savePath is already set synchronously there).
  // Decides: download in parallel ourselves or let Chromium continue.
  async handleChromiumItem(ses, item, referrer, savePath) {
    const s = this.getSettings();
    const url = item.getURL();
    const total = item.getTotalBytes();
    const tryFast = s.fastDownloads && /^https?:/.test(url) && total >= MIN_SPLIT_SIZE;
    // the download starts right away (it used to wait up to 4 s for the server check below)
    const i = this._trackChromium(item, savePath);
    if (!tryFast) return;
    // meanwhile: does the server allow several connections? Then switch to the parallel engine,
    // in the same entry - but only while little has arrived yet (otherwise Chromium simply finishes)
    let info = null;
    try { info = await this.probe(ses, url, referrer); } catch {}
    if (!info || info.size < MIN_SPLIT_SIZE || item.getState() !== 'progressing' || i.state !== 'progressing') return;
    if (item.getReceivedBytes() > info.size * 0.3) return;
    i._switching = true;
    try { item.cancel(); } catch {}
    this.startSegmented(ses, { url: info.finalUrl, size: info.size, savePath, referrer, id: i.id });
  }

  _trackChromium(item, savePath, reuseId) {
    const id = reuseId || crypto.randomUUID();
    const i = { id, url: item.getURL(), filename: path.basename(savePath), savePath, total: item.getTotalBytes(), received: item.getReceivedBytes(),
      state: 'progressing', speed: 0, connections: 1, started: Date.now(), engine: 'chromium', _item: item, _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    let resumeTries = 0, lastGood = Date.now();
    item.on('updated', (_e, state) => {
      if (i._switching) return;
      if (state === 'progressing' && item.getReceivedBytes() > i.received) { lastGood = Date.now(); resumeTries = 0; }
      // connection dropped (hotspot, Wi-Fi): continue where it stopped, for up to 3 minutes
      if (state === 'interrupted' && item.canResume() && Date.now() - lastGood < 180000) {
        const delay = Math.min(15000, 1000 * 2 ** resumeTries++);
        setTimeout(() => { try { if (item.getState() === 'interrupted') item.resume(); } catch {} }, delay);
      }
      i.received = item.getReceivedBytes();
      i.total = item.getTotalBytes();
      i.state = item.isPaused() ? 'paused' : state === 'interrupted' ? 'interrupted' : 'progressing';
      this._speed(i);
      this._emit(i);
    });
    item.once('done', (_e, state) => {
      if (i._switching) return; // handed over to the parallel engine
      i.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed';
      i.received = item.getReceivedBytes();
      i.speed = 0;
      this._emit(i);
      if (i.state === 'completed') this.emit('completed', this._public(i));
    });
    this._emit(i);
    return i;
  }

  _speed(i) {
    const now = Date.now();
    const dt = now - i._last.t;
    if (dt >= 500) {
      const inst = ((i.received - i._last.b) * 1000) / dt;
      i.speed = i.speed ? i.speed * 0.6 + inst * 0.4 : inst;
      i._last = { t: now, b: i.received };
    }
  }

  // Direct download of a URL (e.g. from the media panel)
  async download(ses, url, { filename, saveDir, referrer, hint } = {}) {
    const s = this.getSettings();
    hint = hint ? sanitize(hint).slice(0, 120) : '';
    // visible in the panel immediately
    let guess = filename || hint; try { guess = guess || decodeURIComponent(new URL(url).pathname.split('/').pop()); } catch {}
    const ph = this._placeholder(url, guess || 'download');
    if (s.fastDownloads) {
      const info = await this.probe(ses, url, referrer, hint);
      if (ph.state === 'cancelled') return ph.id;
      if (info && info.size >= MIN_SPLIT_SIZE) {
        return this.startSegmented(ses, { url: info.finalUrl, size: info.size, filename: sanitize(filename || info.name), saveDir, referrer, id: ph.id });
      }
    }
    return this.startSingle(ses, { url, filename, saveDir, referrer, hint, id: ph.id });
  }

  // Simple stream download (for small files / without range support)
  async startSingle(ses, { url, filename, saveDir, referrer, hint, id: reuseId }) {
    const id = reuseId || crypto.randomUUID();
    const i = { id, url, filename: filename || 'download', savePath: '', total: 0, received: 0, state: 'progressing', speed: 0,
      connections: 1, started: Date.now(), engine: 'kern', _ctrls: [], _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    this._emit(i);
    let dog = null;
    try {
      const ctrl = new AbortController(); i._ctrls.push(ctrl);
      // no answer / no data for 20 s -> fail with a clear message instead of hanging forever
      let lastData = Date.now(), stalled = false;
      dog = setInterval(() => { if (Date.now() - lastData > 20000) { stalled = true; ctrl.abort(); } }, 1000);
      ctrl.signal.addEventListener('abort', () => { if (stalled) i.error = 'The server stopped responding'; });
      this.beforeFetch?.(url);
      const res = await ses.fetch(url, { headers: refererFor(url, referrer), signal: ctrl.signal });
      lastData = Date.now();
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const name = sanitize(filename || filenameFromHeaders(res.headers, res.url || url, hint));
      i.savePath = uniquePath(saveDir, name); i.filename = path.basename(i.savePath);
      i.total = Number(res.headers.get('content-length')) || 0;
      const tmp = i.savePath + '.kerndl';
      const fh = await fsp.open(tmp, 'w');
      try {
        for await (const chunk of res.body) {
          lastData = Date.now();
          await fh.write(chunk);
          i.received += chunk.length;
          this._speed(i); this._emit(i);
        }
      } finally { await fh.close(); }
      await fsp.rename(tmp, i.savePath);
      i.state = 'completed'; i.speed = 0; this._emit(i);
      this.emit('completed', this._public(i));
    } catch (e) {
      if (i.state !== 'cancelled') { i.state = 'failed'; i.error = i.error || String(e.message || e); }
      i.speed = 0; this._emit(i);
      try { if (i.savePath) await fsp.unlink(i.savePath + '.kerndl'); } catch {}
    } finally { clearInterval(dog); }
    return id;
  }

  // Parallel download in parts (like IDM / aria2):
  //  - starts with a few big parts, and every connection that finishes takes over half of the biggest remaining
  //    part ("work stealing") -> no waiting for one slow connection at the end
  //  - a connection that delivers nothing for 15 s, or is far slower than the others, is replaced by a fresh one
  //  - the server says "too many connections" (429/503) -> Kernel simply continues with fewer
  //  - data is written in 1 MB blocks (fewer disk writes), always exactly where it belongs; pause/resume keeps it
  startSegmented(ses, { url, size, filename, saveDir, referrer, savePath, id: reuseId }) {
    const id = reuseId || crypto.randomUUID();
    savePath = savePath || uniquePath(saveDir, sanitize(filename));
    const i = { id, url, filename: path.basename(savePath), savePath, total: size, received: 0, state: 'progressing', speed: 0,
      connections: 0, started: Date.now(), engine: 'kern', _parts: [{ start: 0, end: size - 1, pos: 0 }], _ctrls: [], _ses: ses,
      _referrer: referrer, _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    this._emit(i);
    this._runSegmented(i);
    return id;
  }

  _maxConns(i) {
    const s = this.getSettings();
    const want = Math.max(1, Math.min(32, Number(s.downloadConnections) || 12));
    // no point in many connections for small files: at least ~2 MB per connection
    return Math.max(1, Math.min(want, Math.floor(i.total / (2 * 1024 * 1024)) || 1, i._connCap || 32));
  }

  // next piece of work: an idle part, otherwise the second half of the part with the most work left
  // (judged by time left, so slow connections hand over more). Returns 'wait' in the end game.
  _nextPart(i) {
    const idle = i._parts.find(p => !p.active && p.pos <= p.end);
    if (idle) return idle;
    const now = Date.now();
    const rate = (p) => p._got / Math.max(0.5, (now - p._t0) / 1000) || 1;
    let big = null, bigT = 0;
    for (const p of i._parts) {
      if (!p.active || p.pos > p.end) continue;
      const t = (p.end - p.pos + 1) / rate(p);
      if (t > bigT) { big = p; bigT = t; }
    }
    const MIN = 256 * 1024;
    if (big && big.end - big.pos >= 2 * MIN) {
      // the slower the current connection, the more of its rest goes to the new one
      const best = Math.max(...i._parts.filter(p => p.active).map(rate));
      const share = Math.min(0.85, Math.max(0.5, 1 - rate(big) / (rate(big) + best)));
      const mid = big.end - Math.floor((big.end - big.pos) * share);
      const part = { start: mid + 1, end: big.end, pos: mid + 1, _got: 0, _t0: now };
      big.end = mid;
      i._parts.push(part);
      return part;
    }
    // end game: a connection that stalls (3 s without data) or crawls holds up the finish -> take its rest over
    if (big && (now - big._lastData > 3000 || rate(big) < 0.2 * Math.max(...i._parts.filter(p => p.active).map(rate)))) {
      big._kick = true; big._ctrl?.abort();
    }
    return big ? 'wait' : null;
  }

  // one byte range: a direct connection first (no per-server limit, cookies + referrer carried over),
  // the browser's own network stack if that doesn't work (proxies, special certificates)
  async _openRange(i, p, signal) {
    const headers = { Range: `bytes=${p.pos}-${p.end}`, 'Accept-Encoding': 'identity', ...refererFor(i.url, i._referrer) };
    if (i._transport !== 'chromium') {
      try {
        return await globalThis.fetch(i.url, { signal, redirect: 'follow',
          headers: { ...headers, 'User-Agent': i._ua || '', ...(i._cookie ? { Cookie: i._cookie } : {}) } });
      } catch (e) {
        if (signal.aborted) throw e;
        i._transport = 'chromium'; i._connCap = Math.min(i._connCap || 32, 6);
      }
    }
    this.beforeFetch?.(i.url);
    return i._ses.fetch(i.url, { headers, signal });
  }

  async _runSegmented(i) {
    const tmp = i.savePath + '.kerndl';
    let fh;
    try {
      const existed = fs.existsSync(tmp);
      fh = await fsp.open(tmp, existed ? 'r+' : 'w');
      if (!existed || (await fh.stat()).size !== i.total) await fh.truncate(i.total);
      i.state = 'progressing'; i._ctrls = []; i._fatal = null;
      if (i._ua === undefined) {
        i._ua = i._ses.getUserAgent();
        try { i._cookie = (await i._ses.cookies.get({ url: i.url })).map(c => `${c.name}=${c.value}`).join('; '); } catch { i._cookie = ''; }
      }
      for (const p of i._parts) { p.active = false; p._failed = 0; p._giveUp = false; }
      i.received = i._parts.reduce((a, p) => a + (p.pos - p.start), 0);
      const tick = setInterval(() => { this._speed(i); i.connections = i._parts.filter(p => p.active).length; this._emit(i); }, 300);
      const worker = async () => {
        for (;;) {
          if (i.state !== 'progressing' || i._fatal) return;
          const p = this._nextPart(i);
          if (!p) return;
          if (p === 'wait') { await new Promise(r => setTimeout(r, 150)); continue; }
          p.active = true;
          try { await this._runPart(i, p, fh); } finally { p.active = false; }
          if (p._giveUp) { p._giveUp = false; return; } // this connection was refused: one connection fewer
        }
      };
      try {
        // start the connections one after another (a burst of 16 at once makes some servers refuse)
        const workers = [];
        for (let n = 0; n < this._maxConns(i); n++) {
          workers.push(worker());
          if (n < this._maxConns(i) - 1) await new Promise(r => setTimeout(r, 50));
          if (i.state !== 'progressing') break;
        }
        await Promise.all(workers);
        // a refused/failed connection may have left work behind: finish it with one connection
        for (let n = 0; n < 10 && i.state === 'progressing' && !i._fatal && i._parts.some(p => p.pos <= p.end); n++) {
          await new Promise(r => setTimeout(r, 1000 * n));
          await worker();
        }
      } finally { clearInterval(tick); }
      if (i._fatal) throw i._fatal;
      if (i.state !== 'progressing') throw new Error('stopped');
      if (i._parts.some(p => p.pos <= p.end)) throw new Error('Download incomplete');
      await fh.close(); fh = null;
      await fsp.rename(tmp, i.savePath);
      i.state = 'completed'; i.speed = 0; i.received = i.total; i.connections = 0;
      this._emit(i);
      this.emit('completed', this._public(i));
    } catch (e) {
      try { await fh?.close(); } catch {}
      i.connections = 0;
      if (i.state === 'paused') { i.speed = 0; this._emit(i); return; }
      if (i.state === 'cancelled') { try { await fsp.unlink(tmp); } catch {} this._emit(i); return; }
      i.state = 'failed'; i.error = String(e.message || e); i.speed = 0; this._emit(i);
    }
  }

  async _runPart(i, p, fh) {
    const BLOCK = 1024 * 1024;
    while (p.pos <= p.end && i.state === 'progressing' && !i._fatal) {
      const ctrl = new AbortController(); i._ctrls.push(ctrl);
      p._ctrl = ctrl; p._kick = false; p._got = 0; p._t0 = Date.now(); p._lastData = Date.now();
      let buf = [], bufLen = 0, bufStart = p.pos, lastData = Date.now(), slow = false;
      // write what has arrived (never past the end of the part: another connection may have taken the rest)
      const flush = async () => {
        if (!bufLen) return;
        const data = Buffer.concat(buf, bufLen); buf = []; bufLen = 0;
        const len = Math.max(0, Math.min(data.length, p.end - bufStart + 1));
        if (len) await fh.write(data, 0, len, bufStart);
        bufStart += len;
      };
      // watchdog: no data for 15 s -> drop this connection and reconnect
      const dog = setInterval(() => {
        const now = Date.now();
        if (now - lastData > 15000) { slow = true; ctrl.abort(); return; }
        // (no killing of merely slow connections: on a busy line that only restarts TCP and loses speed;
        //  the end game in _nextPart takes over the rest of a slow connection when it matters)
      }, 1000);
      try {
        const res = await this._openRange(i, p, ctrl.signal);
        if (res.status === 429 || res.status === 503 || res.status === 403 && i._parts.filter(x => x.active).length > 1) {
          // too many connections for this server: this one stops, the others carry on
          try { await res.body?.cancel(); } catch {}
          i._connCap = Math.max(1, i._parts.filter(x => x.active).length - 1);
          p._giveUp = true; return;
        }
        if (res.status !== 206) throw new Error('Server returned HTTP ' + res.status + ' instead of 206');
        lastData = Date.now();
        for await (const chunk of res.body) {
          lastData = Date.now();
          const room = p.end - p.pos + 1;
          if (room <= 0) break;
          const c = chunk.length > room ? chunk.subarray(0, room) : chunk;
          buf.push(Buffer.from(c.buffer, c.byteOffset, c.length)); bufLen += c.length;
          p.pos += c.length; i.received += c.length; p._got += c.length; p._lastData = lastData; i._lastAnyData = lastData;
          if (bufLen >= BLOCK) await flush();
          if (p.pos > p.end) break;
        }
        await flush();
        if (p.pos > p.end) ctrl.abort(); // part done (it may have been shortened): close the connection
        p._failed = 0;
      } catch (e) {
        await flush().catch(() => {});
        // keep counting exactly what is on disk
        if (bufStart < p.pos) { i.received -= p.pos - bufStart; p.pos = bufStart; }
        if (i.state !== 'progressing') return;
        if (p._kick) return;  // another connection takes over the rest of this part
        if (slow) continue;   // replaced a stalled/slow connection: reconnect right away
        p._failed = (p._failed || 0) + 1;
        // hotspot / Wi-Fi dropouts: keep trying as long as the connection came back within the last 3 minutes
        if (p._failed > 8 && Date.now() - (i._lastAnyData || i.started) > 180000) { i._fatal = e; return; }
        await new Promise(r => setTimeout(r, Math.min(8000, 500 * 2 ** (p._failed - 1)))); // then continue from the last byte
      } finally {
        clearInterval(dog);
        i._ctrls = i._ctrls.filter(c => c !== ctrl);
      }
    }
  }

  pause(id) {
    const i = this.items.get(id); if (!i) return;
    if (i._item) { i._item.pause(); return; }
    if (i.state !== 'progressing' || !i._parts) return;
    i.state = 'paused';
    i._ctrls.forEach(c => c.abort());
    this._emit(i);
  }

  resume(id) {
    const i = this.items.get(id); if (!i) return;
    if (i._item) { if (i._item.canResume()) i._item.resume(); return; }
    if (!i._parts || !['paused', 'failed'].includes(i.state)) return;
    i.received = i._parts.reduce((a, p) => a + (p.pos - p.start), 0);
    i.error = '';
    this._runSegmented(i);
  }

  cancel(id) {
    const i = this.items.get(id); if (!i) return;
    if (i._item) { i._item.cancel(); return; }
    if (i._proc) { i.state = 'cancelled'; i.speed = 0; try { i._proc.kill(); } catch {} this._emit(i); return; }
    const wasPaused = i.state === 'paused' || i.state === 'failed';
    i.state = 'cancelled'; i.speed = 0;
    (i._ctrls || []).forEach(c => c.abort());
    if (wasPaused && i.savePath) fsp.unlink(i.savePath + '.kerndl').catch(() => {});
    this._emit(i);
  }

  clearFinished() {
    for (const [id, i] of this.items) if (!['progressing', 'paused'].includes(i.state)) this.items.delete(id);
    this.saveHistory(true);
  }

  hasActive() { return [...this.items.values()].some(i => i.state === 'progressing'); }
}

module.exports = { Downloader, sanitize, uniquePath };

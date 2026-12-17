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

  list() {
    return [...this.items.values()].map(i => this._public(i)).sort((a, b) => b.started - a.started);
  }

  _public(i) {
    return {
      id: i.id, url: i.url, filename: i.filename, savePath: i.savePath, total: i.total,
      received: i.received, state: i.state, speed: i.speed, connections: i.connections,
      started: i.started, error: i.error || '', engine: i.engine,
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
    if (!tryFast) return this._trackChromium(item, savePath);
    // big file: shown at once; meanwhile check whether the server allows several connections
    item.pause();
    const ph = this._placeholder(url, path.basename(savePath), total);
    let info = null;
    try { info = await this.probe(ses, url, referrer); } catch {}
    if (ph.state === 'cancelled') { try { item.cancel(); } catch {} return; }
    if (info && info.size >= MIN_SPLIT_SIZE && item.getState() !== 'cancelled') {
      item.cancel();
      this.startSegmented(ses, { url: info.finalUrl, size: info.size, savePath, referrer, id: ph.id });
      return;
    }
    if (item.getState() !== 'cancelled') item.resume();
    this._trackChromium(item, savePath, ph.id);
  }

  _trackChromium(item, savePath, reuseId) {
    const id = reuseId || crypto.randomUUID();
    const i = { id, url: item.getURL(), filename: path.basename(savePath), savePath, total: item.getTotalBytes(), received: item.getReceivedBytes(),
      state: 'progressing', speed: 0, connections: 1, started: Date.now(), engine: 'chromium', _item: item, _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    item.on('updated', (_e, state) => {
      i.received = item.getReceivedBytes();
      i.total = item.getTotalBytes();
      i.state = item.isPaused() ? 'paused' : state === 'interrupted' ? 'interrupted' : 'progressing';
      this._speed(i);
      this._emit(i);
    });
    item.once('done', (_e, state) => {
      i.state = state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed';
      i.received = item.getReceivedBytes();
      i.speed = 0;
      this._emit(i);
      if (i.state === 'completed') this.emit('completed', this._public(i));
    });
    this._emit(i);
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
    try {
      const ctrl = new AbortController(); i._ctrls.push(ctrl);
      this.beforeFetch?.(url);
      const res = await ses.fetch(url, { headers: refererFor(url, referrer), signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const name = sanitize(filename || filenameFromHeaders(res.headers, res.url || url, hint));
      i.savePath = uniquePath(saveDir, name); i.filename = path.basename(i.savePath);
      i.total = Number(res.headers.get('content-length')) || 0;
      const tmp = i.savePath + '.kerndl';
      const fh = await fsp.open(tmp, 'w');
      try {
        for await (const chunk of res.body) {
          await fh.write(chunk);
          i.received += chunk.length;
          this._speed(i); this._emit(i);
        }
      } finally { await fh.close(); }
      await fsp.rename(tmp, i.savePath);
      i.state = 'completed'; i.speed = 0; this._emit(i);
      this.emit('completed', this._public(i));
    } catch (e) {
      if (i.state !== 'cancelled') { i.state = 'failed'; i.error = String(e.message || e); }
      i.speed = 0; this._emit(i);
      try { if (i.savePath) await fsp.unlink(i.savePath + '.kerndl'); } catch {}
    }
    return id;
  }

  // Parallel download in parts
  startSegmented(ses, { url, size, filename, saveDir, referrer, savePath, id: reuseId }) {
    const s = this.getSettings();
    const conns = Math.max(1, Math.min(32, Number(s.downloadConnections) || 8));
    const id = reuseId || crypto.randomUUID();
    savePath = savePath || uniquePath(saveDir, sanitize(filename));
    const partSize = Math.ceil(size / conns);
    const parts = [];
    for (let k = 0; k < conns; k++) {
      const start = k * partSize;
      const end = Math.min(size - 1, start + partSize - 1);
      if (start <= end) parts.push({ start, end, pos: start });
    }
    const i = { id, url, filename: path.basename(savePath), savePath, total: size, received: 0, state: 'progressing', speed: 0,
      connections: parts.length, started: Date.now(), engine: 'kern', _parts: parts, _ctrls: [], _ses: ses, _referrer: referrer,
      _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    this._emit(i);
    this._runSegmented(i);
    return id;
  }

  async _runSegmented(i) {
    const tmp = i.savePath + '.kerndl';
    let fh;
    try {
      const existed = fs.existsSync(tmp);
      fh = await fsp.open(tmp, existed ? 'r+' : 'w');
      if (!existed || (await fh.stat()).size !== i.total) await fh.truncate(i.total);
      i.state = 'progressing'; i._ctrls = [];
      const tick = setInterval(() => { this._speed(i); this._emit(i); }, 300);
      try {
        await Promise.all(i._parts.map(p => this._runPart(i, p, fh)));
      } finally { clearInterval(tick); }
      await fh.close(); fh = null;
      await fsp.rename(tmp, i.savePath);
      i.state = 'completed'; i.speed = 0; i.received = i.total;
      this._emit(i);
      this.emit('completed', this._public(i));
    } catch (e) {
      try { await fh?.close(); } catch {}
      if (i.state === 'paused') { i.speed = 0; this._emit(i); return; }
      if (i.state === 'cancelled') { try { await fsp.unlink(tmp); } catch {} this._emit(i); return; }
      i.state = 'failed'; i.error = String(e.message || e); i.speed = 0; this._emit(i);
    }
  }

  async _runPart(i, p, fh) {
    let attempts = 0;
    while (p.pos <= p.end) {
      if (i.state !== 'progressing') throw new Error('stopped');
      const ctrl = new AbortController(); i._ctrls.push(ctrl);
      try {
        this.beforeFetch?.(i.url);
        const res = await i._ses.fetch(i.url, {
          headers: { Range: `bytes=${p.pos}-${p.end}`, ...refererFor(i.url, i._referrer) },
          signal: ctrl.signal,
        });
        if (res.status !== 206) throw new Error('Server returned HTTP ' + res.status + ' instead of 206');
        for await (const chunk of res.body) {
          const buf = Buffer.from(chunk);
          const len = Math.min(buf.length, p.end - p.pos + 1);
          await fh.write(buf, 0, len, p.pos);
          p.pos += len; i.received += len;
          if (p.pos > p.end) break;
        }
        attempts = 0;
      } catch (e) {
        if (i.state !== 'progressing') throw e;
        if (++attempts > 5) throw e;
        await new Promise(r => setTimeout(r, 600 * attempts)); // wait briefly, then continue from the last position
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
  }

  hasActive() { return [...this.items.values()].some(i => i.state === 'progressing'); }
}

module.exports = { Downloader, sanitize, uniquePath };

// Schneller Downloader: teilt Dateien in mehrere Abschnitte (HTTP Range) und lädt
// sie parallel über die Browser-Session (Cookies/Login bleiben erhalten).
// Fällt automatisch auf Chromiums normalen Download zurück, wenn der Server keine Ranges kann.
const { EventEmitter } = require('events');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const MIN_SPLIT_SIZE = 4 * 1024 * 1024; // unter 4 MB lohnt sich Aufteilen nicht

function sanitize(name) {
  return (name || 'download').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+$/, '').slice(0, 200) || 'download';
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

function filenameFromHeaders(headers, url) {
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

  _emit(i) { this.emit('update', this._public(i)); }

  // Prüft, ob der Server Teil-Downloads kann. Liefert {size, name} oder null.
  async probe(ses, url, referrer) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await ses.fetch(url, { headers: { Range: 'bytes=0-0', ...(referrer ? { Referer: referrer } : {}) }, signal: ctrl.signal, redirect: 'follow' });
      const cr = res.headers.get('content-range');
      try { await res.body?.cancel(); } catch {}
      if (res.status !== 206 || !cr) return null;
      const m = cr.match(/\/(\d+)$/);
      if (!m) return null;
      return { size: Number(m[1]), name: filenameFromHeaders(res.headers, res.url || url), finalUrl: res.url || url };
    } catch { return null; }
    finally { clearTimeout(t); }
  }

  // Wird von main.js aus 'will-download' aufgerufen (savePath ist dort bereits synchron gesetzt).
  // Entscheidet: selbst parallel laden oder Chromium weitermachen lassen.
  async handleChromiumItem(ses, item, referrer, savePath) {
    const s = this.getSettings();
    const url = item.getURL();
    const total = item.getTotalBytes();
    const tryFast = s.fastDownloads && /^https?:/.test(url) && (total === 0 || total >= MIN_SPLIT_SIZE);
    if (tryFast) {
      item.pause();
      const info = await this.probe(ses, url, referrer);
      if (info && info.size >= MIN_SPLIT_SIZE && item.getState() !== 'cancelled') {
        item.cancel();
        this.startSegmented(ses, { url: info.finalUrl, size: info.size, savePath, referrer });
        return;
      }
      if (item.getState() !== 'cancelled') item.resume();
    }
    this._trackChromium(item, savePath);
  }

  _trackChromium(item, savePath) {
    const id = crypto.randomUUID();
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

  // Direkter Download einer URL (z. B. aus dem Medien-Panel)
  async download(ses, url, { filename, saveDir, referrer } = {}) {
    const s = this.getSettings();
    if (s.fastDownloads) {
      const info = await this.probe(ses, url, referrer);
      if (info && info.size >= MIN_SPLIT_SIZE) {
        return this.startSegmented(ses, { url: info.finalUrl, size: info.size, filename: sanitize(filename || info.name), saveDir, referrer });
      }
    }
    return this.startSingle(ses, { url, filename, saveDir, referrer });
  }

  // Einfacher Stream-Download (für kleine Dateien / ohne Range-Support)
  async startSingle(ses, { url, filename, saveDir, referrer }) {
    const id = crypto.randomUUID();
    const i = { id, url, filename: filename || 'download', savePath: '', total: 0, received: 0, state: 'progressing', speed: 0,
      connections: 1, started: Date.now(), engine: 'kern', _ctrls: [], _last: { t: Date.now(), b: 0 } };
    this.items.set(id, i);
    this._emit(i);
    try {
      const ctrl = new AbortController(); i._ctrls.push(ctrl);
      const res = await ses.fetch(url, { headers: referrer ? { Referer: referrer } : {}, signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const name = sanitize(filename || filenameFromHeaders(res.headers, res.url || url));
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

  // Parallel-Download in Abschnitten
  startSegmented(ses, { url, size, filename, saveDir, referrer, savePath }) {
    const s = this.getSettings();
    const conns = Math.max(1, Math.min(32, Number(s.downloadConnections) || 8));
    const id = crypto.randomUUID();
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
        const res = await i._ses.fetch(i.url, {
          headers: { Range: `bytes=${p.pos}-${p.end}`, ...(i._referrer ? { Referer: i._referrer } : {}) },
          signal: ctrl.signal,
        });
        if (res.status !== 206) throw new Error('Server lieferte HTTP ' + res.status + ' statt 206');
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
        await new Promise(r => setTimeout(r, 600 * attempts)); // kurz warten, dann ab letzter Position weiter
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

// Media detection: collects all videos, audio and images a page loads, per tab.
// For streaming sites (YouTube, X, TikTok, HLS/m3u8 ...) yt-dlp is used.
const { app, net, webContents } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitize } = require('./downloader');

const STREAM_MIME = /mpegurl|dash\+xml/i;
const SEGMENT = /\.(ts|m4s|m4a\?.*range=|aac)(\?|$)|video\/mp2t|\/range\/|[?&]range=\d/i;
const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v|avi|flv|ogv)(\?|$)/i;
const AUDIO_EXT = /\.(mp3|m4a|ogg|opus|wav|flac)(\?|$)/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg)(\?|$)/i;
// sites where yt-dlp works much better than a direct download
const YTDLP_SITES = /(^|\.)(youtube\.com|youtu\.be|twitter\.com|x\.com|tiktok\.com|instagram\.com|facebook\.com|twitch\.tv|vimeo\.com|reddit\.com|dailymotion\.com|soundcloud\.com|bilibili\.com|streamable\.com|kick\.com|pinterest\.\w+)$/i;

function header(headers, name) {
  if (!headers) return '';
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name) return String(headers[k][0] || '');
  return '';
}

class MediaSniffer {
  constructor(getSettings, downloader) {
    this.getSettings = getSettings;
    this.downloader = downloader;
    this.byTab = new Map(); // webContentsId -> Map(url -> media)
    this.listeners = new Set();
  }

  // Network search only when enabled (setting or media panel open). Off = no hook at all, zero cost.
  attach(ses) {
    this.sessions = this.sessions || new Set();
    this.sessions.add(ses);
    this._apply(ses);
  }
  setEnabled(on) {
    if (this.enabled === on) return;
    this.enabled = on;
    for (const ses of this.sessions || []) this._apply(ses);
  }
  _apply(ses) {
    if (!this.enabled) { ses.webRequest.onResponseStarted(null); return; }
    ses.webRequest.onResponseStarted((d) => {
      if (!d.webContentsId) return;
      if (d.resourceType === 'mainFrame') return;
      const wc = webContents.fromId(d.webContentsId);
      if (!wc || !/^https?:/.test(wc.getURL())) return; // not for internal pages / browser UI
      const mime = header(d.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
      const url = d.url;
      if (SEGMENT.test(url) || mime === 'video/mp2t') return;
      if (/googlevideo\.com\/videoplayback/.test(url)) return; // YouTube segments -> yt-dlp
      let type = null;
      if (STREAM_MIME.test(mime) || /\.m3u8(\?|$)/i.test(url)) type = 'stream';
      else if (mime.startsWith('video/') || VIDEO_EXT.test(url)) type = 'video';
      else if (mime.startsWith('audio/') || AUDIO_EXT.test(url)) type = 'audio';
      else if (mime.startsWith('image/') || (d.resourceType === 'image' && IMAGE_EXT.test(url))) type = 'image';
      if (!type) return;
      let size = Number(header(d.responseHeaders, 'content-length')) || 0;
      const cr = header(d.responseHeaders, 'content-range').match(/\/(\d+)$/);
      if (cr) size = Number(cr[1]);
      if (type === 'image' && size && size < this.getSettings().mediaMinImageKB * 1024) return;
      if (type === 'image' && /svg/.test(mime) && size < 50000) return;
      this.add(d.webContentsId, { url, type, mime, size, source: 'network' });
    });
  }

  add(tabId, m) {
    if (!/^https?:/.test(m.url)) return;
    let map = this.byTab.get(tabId);
    if (!map) { map = new Map(); this.byTab.set(tabId, map); }
    const existing = map.get(m.url);
    if (existing) {
      let changed = false;
      if (m.size && !existing.size) existing.size = m.size;
      if (m.duration && !existing.duration) { existing.duration = m.duration; changed = true; }
      if (changed) this._notify(tabId);
      return;
    }
    if (map.size > 600) return;
    map.set(m.url, { id: crypto.randomUUID(), name: this._name(m.url, m.mime), ...m, found: Date.now() });
    this._notify(tabId);
  }

  // elements the content script found in the DOM (img/video/source)
  addFromDom(tabId, items) {
    for (const it of items || []) {
      if (!it || typeof it.url !== 'string') continue;
      if (it.type === 'image' && it.w && it.h && it.w * it.h < 120 * 120) continue;
      if (it.type === 'image' && /\.svg(\?|$)/i.test(it.url)) continue; // logos/icons
      this.add(tabId, { url: it.url, type: it.type, mime: '', size: 0, source: 'page', w: it.w, h: it.h, poster: it.poster, duration: Number(it.duration) || 0 });
    }
  }

  _name(url, mime) {
    try {
      let n = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'medium');
      if (!/\.\w{2,5}$/.test(n) && mime) {
        const ext = mime.split('/')[1]?.replace('jpeg', 'jpg').replace(/^x-/, '').split('+')[0];
        if (ext && ext.length < 6) n += '.' + ext;
      }
      return sanitize(n);
    } catch { return 'medium'; }
  }

  _notify(tabId) {
    clearTimeout(this['_t' + tabId]);
    this['_t' + tabId] = setTimeout(() => this.listeners.forEach(fn => fn(tabId)), 250);
  }
  onChange(fn) { this.listeners.add(fn); }

  // videos/audio whose length isn't known yet (each asked only once)
  needDuration(tabId) {
    const out = [];
    for (const m of this.byTab.get(tabId)?.values() || []) {
      if ((m.type === 'video' || m.type === 'audio') && !m.duration && !m._durAsked) { m._durAsked = true; out.push({ url: m.url, type: m.type }); }
    }
    return out;
  }
  setDuration(tabId, url, seconds) {
    const m = this.byTab.get(tabId)?.get(url);
    if (!m) return;
    m._durAsked = true;
    if (seconds > 0 && !m.duration) { m.duration = Math.round(seconds); this._notify(tabId); }
  }

  list(tabId) { return [...(this.byTab.get(tabId)?.values() || [])].sort((a, b) => order(a) - order(b) || (b.size || 0) - (a.size || 0)); }
  count(tabId) { return this.byTab.get(tabId)?.size || 0; }
  reset(tabId) { this.byTab.delete(tabId); this._notify(tabId); }
  forget(tabId) { this.byTab.delete(tabId); }

  static siteNeedsYtDlp(pageUrl) {
    try { return YTDLP_SITES.test(new URL(pageUrl).hostname); } catch { return false; }
  }

  // ---------------- yt-dlp ----------------
  binDir() { return path.join(app.getPath('userData'), 'bin'); }

  findTool(name) {
    const s = this.getSettings();
    const exe = process.platform === 'win32' ? name + '.exe' : name;
    const candidates = [];
    if (name === 'yt-dlp' && s.ytDlpPath) candidates.push(s.ytDlpPath);
    candidates.push(path.join(this.binDir(), exe));
    for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
    return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || '';
  }

  ytDlpStatus() { return { ytDlp: this.findTool('yt-dlp'), ffmpeg: this.findTool('ffmpeg') }; }

  async installYtDlp() {
    const file = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`;
    fs.mkdirSync(this.binDir(), { recursive: true });
    const res = await net.fetch(url);
    if (!res.ok) throw new Error('Download failed: HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    const dest = path.join(this.binDir(), file);
    fs.writeFileSync(dest, buf, { mode: 0o755 });
    return dest;
  }

  // Downloads a page/URL with yt-dlp and reports progress in the downloads panel.
  ytDlpDownload(pageUrl, { saveDir, audioOnly = false, referrer = '' } = {}) {
    const bin = this.findTool('yt-dlp');
    if (!bin) throw new Error('yt-dlp is not installed. Install it in Settings → Downloads & media.');
    const ffmpeg = this.findTool('ffmpeg');
    const args = ['--newline', '--no-playlist', '--no-mtime', '-P', saveDir, '-o', '%(title).150B [%(id)s].%(ext)s',
      '--progress-template', 'download:KERN %(progress.downloaded_bytes)s %(progress.total_bytes|progress.total_bytes_estimate|0)s %(progress.speed|0)s',
      '--print', 'after_move:KERNFILE %(filepath)s', '--concurrent-fragments', String(Math.max(1, Math.min(16, this.getSettings().downloadConnections || 8)))];
    if (referrer) args.push('--referer', referrer);
    if (ffmpeg) {
      args.push('--ffmpeg-location', path.dirname(ffmpeg));
      if (audioOnly) args.push('-x', '--audio-format', 'mp3');
      else args.push('-f', 'bv*+ba/b', '--merge-output-format', 'mp4');
    } else {
      args.push('-f', audioOnly ? 'ba[ext=m4a]/ba/b' : 'b[ext=mp4]/b');
    }
    args.push(pageUrl);

    const id = crypto.randomUUID();
    const i = { id, url: pageUrl, filename: 'Preparing …', savePath: '', total: 0, received: 0, state: 'progressing',
      speed: 0, connections: 1, started: Date.now(), engine: 'yt-dlp', error: '' };
    const proc = spawn(bin, args, { windowsHide: true });
    i._proc = proc;
    this.downloader.items.set(id, i);
    const emit = () => this.downloader._emit(i);
    emit();
    let errBuf = '';
    const onLine = (line) => {
      line = line.trim();
      let m;
      if ((m = line.match(/^KERN (\S+) (\S+) (\S+)/))) {
        i.received = Number(m[1]) || i.received; i.total = Math.round(Number(m[2])) || i.total; i.speed = Number(m[3]) || 0; emit();
      } else if ((m = line.match(/^KERNFILE (.+)$/))) {
        i.savePath = m[1]; i.filename = path.basename(m[1]); emit();
      } else if ((m = line.match(/\[download\] Destination: (.+)$/))) {
        i.filename = path.basename(m[1]); emit();
      } else if ((m = line.match(/\[Merger\] Merging formats into "(.+)"$/))) {
        i.filename = path.basename(m[1]); i.savePath = m[1]; emit();
      }
    };
    let outBuf = '';
    proc.stdout.on('data', (d) => { outBuf += d; const lines = outBuf.split(/\r?\n/); outBuf = lines.pop(); lines.forEach(onLine); });
    proc.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-2000); });
    proc.on('close', (code) => {
      if (outBuf) onLine(outBuf);
      if (i.state === 'cancelled') return emit();
      if (code === 0) { i.state = 'completed'; i.received = i.total || i.received; this.downloader.emit('completed', this.downloader._public(i)); }
      else { i.state = 'failed'; i.error = (errBuf.match(/ERROR:.*$/m) || [errBuf.trim().split('\n').pop() || 'yt-dlp error ' + code])[0]; }
      i.speed = 0; emit();
    });
    proc.on('error', (e) => { i.state = 'failed'; i.error = e.message; emit(); });
    return id;
  }
}

function order(m) { return { video: 0, stream: 1, audio: 2, image: 3 }[m.type] ?? 9; }

module.exports = { MediaSniffer };

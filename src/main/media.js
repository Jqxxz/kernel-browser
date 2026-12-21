// Media detection: collects all videos, audio and images a page loads, per tab.
// For streaming sites (YouTube, X, TikTok, HLS/m3u8 ...) yt-dlp is used.
const { app, net, webContents } = require('electron');
const { spawn, execFile } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitize } = require('./downloader');
const { getDomain } = require('tldts-experimental');

const STREAM_MIME = /mpegurl|dash\+xml/i;
const SEGMENT = /\.(ts|m4s|m4a\?.*range=|aac)(\?|$)|video\/mp2t|\/range\/|[?&]range=\d/i;
const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v|avi|flv|ogv)(\?|$)/i;
const AUDIO_EXT = /\.(mp3|m4a|ogg|opus|wav|flac)(\?|$)/i;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp|svg)(\?|$)/i;
// sites where yt-dlp works much better than a direct download
// (yt-dlp knows ~1800 sites; these show "This video" right away, every other page once it plays a video)
const YTDLP_SITES = new RegExp('(^|\\.)(' + ['youtube\\.com', 'youtu\\.be', 'twitter\\.com', 'x\\.com', 'tiktok\\.com', 'instagram\\.com', 'facebook\\.com', 'fb\\.watch',
  'twitch\\.tv', 'kick\\.com', 'vimeo\\.com', 'reddit\\.com', 'dailymotion\\.com', 'soundcloud\\.com', 'bandcamp\\.com', 'mixcloud\\.com', 'bilibili\\.(com|tv)',
  'streamable\\.com', 'pinterest\\.\\w+', 'threads\\.(net|com)', 'bsky\\.app', 'snapchat\\.com', 'linkedin\\.com', 'tumblr\\.com', 'imgur\\.com', '9gag\\.com',
  'rumble\\.com', 'odysee\\.com', 'bitchute\\.com', 'trovo\\.live', 'medal\\.tv', 'loom\\.com', 'ted\\.com', 'archive\\.org', 'newgrounds\\.com',
  'vk\\.com', 'vkvideo\\.ru', 'ok\\.ru', 'rutube\\.ru', 'nicovideo\\.jp', 'weibo\\.com', 'douyin\\.com', 'kuaishou\\.com',
  'ardmediathek\\.de', 'zdf\\.de', 'arte\\.tv', '3sat\\.de', 'daserste\\.de', 'tagesschau\\.de', 'br\\.de', 'swr\\.de', 'ndr\\.de', 'wdr\\.de', 'mdr\\.de',
  'funk\\.net', 'orf\\.at', 'srf\\.ch', 'bbc\\.co\\.uk', 'cbc\\.ca', 'abc\\.net\\.au', 'nytimes\\.com', 'cnn\\.com'].join('|') + ')$', 'i');
// copy-protected (DRM) services: their videos are encrypted, no downloader may or can save them
const DRM_SITES = /(^|\.)(netflix\.com|disneyplus\.com|primevideo\.com|hulu\.com|max\.com|hbomax\.com|paramountplus\.com|peacocktv\.com|tv\.apple\.com|music\.apple\.com|spotify\.com|tidal\.com|deezer\.com|crunchyroll\.com|dazn\.com|wowtv\.de|sky\.(de|com)|rtlplus\.com|joyn\.(de|at|ch)|magentatv\.de|waipu\.tv|zattoo\.com)$/i;
const DRM_MSG = 'This service copy-protects its videos (DRM), like Netflix, Disney+ or Prime Video. No downloader may save them, Kernel included.';
function friendly(msg) {
  msg = String(msg || '');
  if (/DRM/i.test(msg)) return DRM_MSG;
  if (/Unsupported URL|No video (formats|could be found)|no suitable/i.test(msg)) return 'No downloadable video found on this page.';
  if (/sign ?in|log ?in|login|cookies|members[- ]only|private video|age[- ]restrict|confirm your age/i.test(msg)) return 'This video needs you to be signed in. Sign in on the site in Kernel, then try again.';
  return msg;
}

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
      this.add(d.webContentsId, { url, type, mime, size, source: 'network', ref: d.referrer || '' }); // ref: the player frame (needed as referer)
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
      if (m.height && !existing.height) { existing.height = m.height; changed = true; }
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
      this.add(tabId, { url: it.url, type: it.type, mime: '', size: 0, source: 'page', w: it.w, h: it.h, poster: it.poster, duration: Number(it.duration) || 0, height: Number(it.height) || 0 });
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
      if ((m.type === 'video' || m.type === 'audio') && (!m.duration || (m.type === 'video' && !m.height)) && !m._durAsked) { m._durAsked = true; out.push({ url: m.url, type: m.type }); }
    }
    return out;
  }
  setDuration(tabId, url, seconds, height = 0) {
    const m = this.byTab.get(tabId)?.get(url);
    if (!m) return;
    m._durAsked = true;
    let changed = false;
    if (seconds > 0 && !m.duration) { m.duration = Math.round(seconds); changed = true; }
    if (height > 0 && !m.height) { m.height = Math.round(height); changed = true; }
    if (changed) this._notify(tabId);
  }

  // best quality first; YouTube's own video fragments (googlevideo) are left out – they're pieces, not videos
  list(tabId) {
    return [...(this.byTab.get(tabId)?.values() || [])]
      .filter(visible)
      .sort((a, b) => order(a) - order(b) || (b.height || 0) - (a.height || 0) || (b.size || 0) - (a.size || 0));
  }
  count(tabId) { let n = 0; for (const m of this.byTab.get(tabId)?.values() || []) if (visible(m)) n++; return n; }
  reset(tabId) { this.byTab.delete(tabId); this._notify(tabId); }
  forget(tabId) { this.byTab.delete(tabId); }

  static siteNeedsYtDlp(pageUrl) {
    try { return YTDLP_SITES.test(new URL(pageUrl).hostname); } catch { return false; }
  }
  static drmSite(pageUrl) {
    try { const u = new URL(pageUrl); return DRM_SITES.test(u.hostname) || (/(^|\.)amazon\.[a-z.]+$/.test(u.hostname) && /\/gp\/video\//.test(u.pathname)); } catch { return false; }
  }

  // The site's cookies for yt-dlp, so videos behind a sign-in work (only the sites involved, temp file deleted after use)
  async cookieFile(ses, urls) {
    if (!ses) return '';
    const doms = new Set(urls.map(u => { try { const h = new URL(u).hostname; return getDomain(h) || h; } catch { return ''; } }).filter(Boolean));
    const keep = (await ses.cookies.get({})).filter(c => { const h = c.domain.replace(/^\./, ''); return doms.has(getDomain(h) || h); });
    if (!keep.length) return '';
    const f = path.join(os.tmpdir(), 'kern-ck-' + crypto.randomUUID() + '.txt');
    fs.writeFileSync(f, ['# Netscape HTTP Cookie File', ...keep.map(c => [c.domain, c.domain.startsWith('.') ? 'TRUE' : 'FALSE', c.path || '/',
      c.secure ? 'TRUE' : 'FALSE', Math.round(c.expirationDate || 0), c.name, c.value].join('\t'))].join('\n') + '\n', { mode: 0o600 });
    return f;
  }
  // shared options: same cookies and browser identity as the tab
  async _netArgs({ ses, urls = [], referrer = '' }) {
    const args = [], ck = await this.cookieFile(ses, urls).catch(() => '');
    if (ck) args.push('--cookies', ck);
    if (ses) args.push('--user-agent', ses.getUserAgent());
    if (referrer) args.push('--referer', referrer);
    return { args, done: () => { if (ck) fs.rm(ck, { force: true }, () => {}); } };
  }

  // ---------------- yt-dlp ----------------
  binDir() { return path.join(app.getPath('userData'), 'bin'); }
  // yt-dlp + FFmpeg ship with Kernel (resources/bin; build/bin when run from source)
  bundledDir() { return app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(app.getAppPath(), 'build', 'bin'); }
  // sites change often: the bundled yt-dlp is copied into userData/bin and updated there once a week
  async freshen() {
    const mine = path.join(this.binDir(), 'yt-dlp.exe'), mark = path.join(this.binDir(), '.ytdlp-checked'), b = path.join(this.bundledDir(), 'yt-dlp.exe');
    try { if (Date.now() - fs.statSync(mark).mtimeMs < 7 * 864e5) return; } catch {}
    fs.mkdirSync(this.binDir(), { recursive: true });
    if (!fs.existsSync(mine) && fs.existsSync(b)) fs.copyFileSync(b, mine);
    if (!fs.existsSync(mine)) return;
    await new Promise(r => execFile(mine, ['-U'], { windowsHide: true, timeout: 180000 }, () => r()));
    fs.writeFileSync(mark, '');
  }

  findTool(name) {
    const s = this.getSettings();
    const exe = process.platform === 'win32' ? name + '.exe' : name;
    const candidates = [];
    if (name === 'yt-dlp' && s.ytDlpPath) candidates.push(s.ytDlpPath);
    candidates.push(path.join(this.binDir(), exe), path.join(this.bundledDir(), exe));
    for (const dir of (process.env.PATH || '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, exe));
    return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || '';
  }

  ytDlpStatus() { return { ytDlp: this.findTool('yt-dlp'), ffmpeg: this.findTool('ffmpeg') }; }

  // FFmpeg joins the separate video and audio streams that sites use for everything above ~360p.
  // Official yt-dlp build (shared, ~90 MB download), unpacked into userData/bin once.
  async installFfmpeg(onProgress = () => {}) {
    if (this._ffInstall) return this._ffInstall;
    this._ffInstall = (async () => {
      const url = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl-shared.zip';
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-ffmpeg-'));
      try {
        const res = await net.fetch(url);
        if (!res.ok) throw new Error('Download failed: HTTP ' + res.status);
        const total = Number(res.headers.get('content-length')) || 0;
        const zip = path.join(tmp, 'ffmpeg.zip');
        const out = fs.createWriteStream(zip);
        let got = 0, last = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value.length;
          if (!out.write(Buffer.from(value))) await new Promise(r => out.once('drain', r));
          if (Date.now() - last > 300) { last = Date.now(); onProgress(got, total); }
        }
        await new Promise((r, j) => out.end(e => e ? j(e) : r()));
        onProgress(total || got, total || got, 'unpack');
        // Windows' own tar (bsdtar, reads zip); PowerShell as a fallback
        const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
        const run = (cmd, args) => new Promise((r, j) => execFile(cmd, args, { windowsHide: true, timeout: 300000 }, e => e ? j(e) : r()));
        try { await run(sysTar, ['-xf', zip, '-C', tmp]); }
        catch {
          await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${tmp.replace(/'/g, "''")}' -Force`])
            .catch(e => { throw new Error('Unpacking failed: ' + e.message); });
        }
        const top = fs.readdirSync(tmp).find(n => fs.statSync(path.join(tmp, n)).isDirectory());
        const bin = path.join(tmp, top || '', 'bin');
        if (!fs.existsSync(path.join(bin, 'ffmpeg.exe'))) throw new Error('ffmpeg.exe missing in the download');
        fs.mkdirSync(this.binDir(), { recursive: true });
        for (const f of fs.readdirSync(bin)) fs.copyFileSync(path.join(bin, f), path.join(this.binDir(), f));
        return path.join(this.binDir(), 'ffmpeg.exe');
      } finally {
        fs.rm(tmp, { recursive: true, force: true }, () => {});
        this._ffInstall = null;
      }
    })();
    return this._ffInstall;
  }

  // Which qualities does this video have? (yt-dlp -J, cached for 10 minutes)
  // { referrer, ses, page }: cookies/identity of the tab's session, page = the tab's address
  ytDlpFormats(pageUrl, { referrer = '', ses = null, page = '', timeout = 60000 } = {}) {
    const bin = this.findTool('yt-dlp');
    if (!bin) return Promise.reject(Object.assign(new Error('yt-dlp is not installed'), { code: 'NO_YTDLP' }));
    if (MediaSniffer.drmSite(page || pageUrl)) return Promise.reject(new Error(DRM_MSG));
    this._fmtCache = this._fmtCache || new Map();
    const key = pageUrl + ' ' + referrer, hit = this._fmtCache.get(key);
    if (hit && hit.t > Date.now() - 600000) return hit.p;
    const p = this._netArgs({ ses, urls: [pageUrl, page], referrer }).then(({ args: net, done }) => new Promise((resolve, reject) => {
      execFile(bin, ['-J', '--no-playlist', '--no-warnings', ...net, pageUrl], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
        done();
        if (err && !/^\s*\{/.test(stdout)) return reject(new Error(friendly((String(stderr).match(/ERROR:.*$/m) || [err.killed ? 'No downloadable video found on this page.' : err.message])[0].replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, ''))));
        try { resolve(qualityOptions(JSON.parse(stdout), !!this.findTool('ffmpeg'))); }
        catch (e) { reject(new Error('Could not read the video formats')); }
      });
    }));
    this._fmtCache.set(key, { t: Date.now(), p });
    p.catch(() => this._fmtCache.delete(key));
    return p;
  }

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
  // height: the chosen quality (e.g. 1080); 0/undefined = best available
  async ytDlpDownload(pageUrl, { saveDir, audioOnly = false, referrer = '', height = 0, ses = null, page = '' } = {}) {
    const bin = this.findTool('yt-dlp');
    if (!bin) throw new Error('yt-dlp is not installed. Install it in Settings → Downloads & media.');
    const ffmpeg = this.findTool('ffmpeg');
    const h = Math.max(0, Math.round(Number(height) || 0));
    const name = audioOnly ? '%(title).150B.%(ext)s' : '%(title).150B (%(height)sp).%(ext)s';
    const args = ['--newline', '--no-playlist', '--no-mtime', '-P', saveDir, '-o', name,
      '--progress-template', 'download:KERN %(progress.downloaded_bytes)s %(progress.total_bytes|progress.total_bytes_estimate|0)s %(progress.speed|0)s',
      '--retries', '20', '--fragment-retries', '50', '--retry-sleep', 'exp=1:20', // hotspot dropouts
      '--print', 'after_move:KERNFILE %(filepath)s', '--concurrent-fragments', String(Math.max(1, Math.min(16, this.getSettings().downloadConnections || 8)))];
    const net = await this._netArgs({ ses, urls: [pageUrl, page], referrer });
    args.push(...net.args);
    const hf = h ? `[height<=${h}]` : '';
    if (ffmpeg) {
      args.push('--ffmpeg-location', path.dirname(ffmpeg));
      if (audioOnly) args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
      // the chosen resolution, H.264 + AAC preferred (plays everywhere), merged into one MP4
      else args.push('-f', `bv*${hf}+ba/b${hf}/bv*+ba/b`, '-S', `${h ? 'res:' + h : 'res'},vcodec:h264,acodec:m4a`, '--merge-output-format', 'mp4');
    } else {
      args.push('-f', audioOnly ? 'ba[ext=m4a]/ba/b' : `b${hf}[ext=mp4]/b${hf}/b`);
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
      net.done();
      if (outBuf) onLine(outBuf);
      if (i.state === 'cancelled') return emit();
      if (code === 0) { i.state = 'completed'; i.received = i.total || i.received; this.downloader.emit('completed', this.downloader._public(i)); }
      else { i.state = 'failed'; i.error = friendly((errBuf.match(/ERROR:.*$/m) || [errBuf.trim().split('\n').pop() || 'yt-dlp error ' + code])[0].replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '')); }
      i.speed = 0; emit();
    });
    proc.on('error', (e) => { net.done(); i.state = 'failed'; i.error = e.message; emit(); });
    return id;
  }
}

// YouTube's video fragments (googlevideo) and its embed pages aren't downloadable files – the quality picker covers those
function visible(m) {
  const h = hostOf(m.url);
  if (/(^|\.)googlevideo\.com$/.test(h)) return false;
  if ((m.type === 'video' || m.type === 'audio') && /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/.test(h)) return false;
  return true;
}
function hostOf(u) { try { return new URL(u).hostname; } catch { return ''; } }
function order(m) { return { video: 0, stream: 1, audio: 2, image: 3 }[m.type] ?? 9; }

// yt-dlp's format list -> one entry per resolution, best first
function qualityOptions(j, hasFfmpeg) {
  const fm = (j.formats || []).filter(f => f.protocol !== 'mhtml' && !/storyboard/i.test(f.format_note || ''));
  const isVideo = f => f.vcodec && f.vcodec !== 'none' && f.height;
  const isCombined = f => isVideo(f) && f.acodec && f.acodec !== 'none';
  const sizeOf = f => f.filesize || f.filesize_approx || (f.tbr && j.duration ? f.tbr * 125 * j.duration : 0);
  const audios = fm.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  const bestAudio = audios.sort((a, b) => (/^mp4a/.test(b.acodec) - /^mp4a/.test(a.acodec)) || (b.abr || 0) - (a.abr || 0))[0];
  const heights = [...new Set(fm.filter(isVideo).map(f => f.height))].sort((a, b) => b - a);
  const options = [];
  for (const h of heights) {
    const at = fm.filter(f => isVideo(f) && f.height === h);
    const combined = at.filter(isCombined);
    const needsMerge = !combined.length;
    const pick = (!hasFfmpeg && combined.length ? combined : at)
      .sort((a, b) => (/^avc/.test(b.vcodec) - /^avc/.test(a.vcodec)) || (b.tbr || 0) - (a.tbr || 0))[0];
    const fps = Math.max(...at.map(f => f.fps || 0));
    let size = sizeOf(pick);
    if (size && !isCombined(pick) && bestAudio) size += sizeOf(bestAudio);
    const label = h >= 2160 ? '4K' : h >= 1440 ? '1440p' : `${h}p`;
    options.push({ height: h, label: label + (fps > 30 ? Math.round(fps) : ''), tag: h >= 2160 ? 'Ultra HD' : h >= 720 ? 'HD' : '', size: Math.round(size), needsMerge, codec: (pick.vcodec || '').split('.')[0] });
  }
  return {
    title: j.title || '', duration: j.duration || 0, thumbnail: j.thumbnail || '', hasFfmpeg,
    options: options.slice(0, 8),
    audio: bestAudio ? { size: Math.round(sizeOf(bestAudio)), format: hasFfmpeg ? 'MP3' : (bestAudio.ext || 'm4a').toUpperCase() } : null,
  };
}

module.exports = { MediaSniffer };

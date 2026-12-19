// File converter (kernel://convert): video/audio via FFmpeg in the background.
// Images, compression and PDF pages are converted in the page itself (canvas / PDF.js) and only saved here.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { uniquePath, sanitize } = require('./downloader');

// target -> [file extension, FFmpeg arguments]; br = bitrate in kbit/s chosen in the page
const TARGETS = {
  mp3: ['mp3', (br) => ['-vn', '-c:a', 'libmp3lame', '-b:a', `${br}k`]],
  m4a: ['m4a', (br) => ['-vn', '-c:a', 'aac', '-b:a', `${br}k`]],
  ogg: ['ogg', (br) => ['-vn', '-c:a', 'libvorbis', '-b:a', `${br}k`]],
  opus: ['opus', (br) => ['-vn', '-c:a', 'libopus', '-b:a', `${Math.min(br, 256)}k`]],
  wav: ['wav', () => ['-vn', '-c:a', 'pcm_s16le']],
  flac: ['flac', () => ['-vn', '-c:a', 'flac']],
  mp4: ['mp4', () => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart']],
  webm: ['webm', () => ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '33', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-c:a', 'libopus', '-b:a', '128k']],
  gif: ['gif', () => ['-vf', 'fps=12,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', '-an']],
};

class Converter {
  constructor(media, saveDir) {
    this.media = media;          // finds / installs FFmpeg
    this.saveDir = saveDir;      // () => downloads folder
    this.jobs = new Map();       // id -> child process
  }

  tools() { return { ffmpeg: !!this.media.findTool('ffmpeg'), dir: this.saveDir() }; }

  // one file through FFmpeg; onProgress(0..1)
  convertMedia(id, input, target, bitrate, onProgress) {
    const ffmpeg = this.media.findTool('ffmpeg');
    if (!ffmpeg) return Promise.reject(new Error('FFmpeg is not installed'));
    if (!TARGETS[target]) return Promise.reject(new Error('Unknown format'));
    if (typeof input !== 'string' || !fs.existsSync(input)) return Promise.reject(new Error('File not found'));
    const [ext, argsFor] = TARGETS[target];
    const br = Math.max(64, Math.min(320, Math.round(Number(bitrate) || 192)));
    const base = sanitize(path.basename(input).replace(/\.[^.]+$/, '')) || 'converted';
    let out = uniquePath(this.saveDir(), `${base}.${ext}`);
    if (path.resolve(out) === path.resolve(input)) out = uniquePath(this.saveDir(), `${base} (converted).${ext}`);
    const tmp = out + '.kernconv'; // Kernel's own temp name: leftovers are cleaned up on the next start
    const args = ['-hide_banner', '-nostdin', '-y', '-i', input, ...argsFor(br), '-progress', 'pipe:1', '-nostats', '-f', ext === 'm4a' ? 'mp4' : ext === 'opus' ? 'ogg' : ext, tmp];
    return new Promise((resolve, reject) => {
      const p = spawn(ffmpeg, args, { windowsHide: true });
      this.jobs.set(id, p);
      let duration = 0, err = '';
      p.stderr.on('data', (d) => {
        err = (err + d).slice(-4000);
        if (!duration) { const m = /Duration: (\d+):(\d+):(\d+\.?\d*)/.exec(err); if (m) duration = +m[1] * 3600 + +m[2] * 60 + +m[3]; }
      });
      let buf = '';
      p.stdout.on('data', (d) => {
        buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
        for (const l of lines) {
          const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
          if (m && duration) onProgress?.(Math.min(0.99, Number(m[1]) / 1e6 / duration));
        }
      });
      p.on('error', (e) => { this.jobs.delete(id); reject(e); });
      p.on('close', (code) => {
        this.jobs.delete(id);
        if (p._cancelled) { try { fs.rmSync(tmp, { force: true }); } catch {} return reject(new Error('Cancelled')); }
        if (code !== 0) {
          try { fs.rmSync(tmp, { force: true }); } catch {}
          const msg = (err.trim().split(/\r?\n/).filter(l => !/^\s/.test(l)).pop() || `FFmpeg error ${code}`);
          return reject(new Error(/does not contain any stream|Output file .* does not contain|matches no streams/i.test(err) ? 'This file has no audio to convert' : msg.slice(0, 200)));
        }
        try { fs.renameSync(tmp, out); } catch (e) { return reject(e); }
        onProgress?.(1);
        resolve({ path: out, size: fs.statSync(out).size });
      });
    });
  }

  cancel(id) { const p = this.jobs.get(id); if (p) { p._cancelled = true; try { p.kill(); } catch {} } }

  // result of an image / PDF conversion made in the page
  save(name, bytes, folder) {
    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) throw new Error('No data');
    let dir = this.saveDir();
    if (folder) { dir = path.join(dir, sanitize(String(folder)).slice(0, 120) || 'Converted'); fs.mkdirSync(dir, { recursive: true }); }
    const file = uniquePath(dir, sanitize(String(name)).slice(0, 180) || 'converted');
    fs.writeFileSync(file, Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes));
    return { path: file, size: fs.statSync(file).size };
  }
}

module.exports = { Converter };

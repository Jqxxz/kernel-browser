// Puts yt-dlp and FFmpeg into build/bin before packaging, so Kernel ships with them (no install step for users).
// Skips files that are already there; delete build/bin to fetch fresh versions.
const fs = require('fs'), path = require('path'), os = require('os'), { execFileSync } = require('child_process');
const BIN = path.join(__dirname, '..', 'build', 'bin');
const get = async (url, dest) => {
  const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
};
(async () => {
  fs.mkdirSync(BIN, { recursive: true });
  if (!fs.existsSync(path.join(BIN, 'yt-dlp.exe'))) {
    console.log('fetching yt-dlp …');
    await get('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe', path.join(BIN, 'yt-dlp.exe'));
  }
  if (!fs.existsSync(path.join(BIN, 'ffmpeg.exe'))) {
    console.log('fetching FFmpeg …');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kern-ff-')), zip = path.join(tmp, 'ff.zip');
    await get('https://github.com/yt-dlp/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl-shared.zip', zip);
    execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', tmp]);
    const top = fs.readdirSync(tmp).find(n => fs.statSync(path.join(tmp, n)).isDirectory());
    const src = path.join(tmp, top, 'bin');
    for (const f of fs.readdirSync(src)) if (f !== 'ffplay.exe') fs.copyFileSync(path.join(src, f), path.join(BIN, f)); // ffplay: a player, not needed
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  for (const f of ['yt-dlp.exe', 'ffmpeg.exe', 'ffprobe.exe']) if (!fs.existsSync(path.join(BIN, f))) throw new Error(f + ' missing');
  console.log('tools ready in build/bin');
})().catch(e => { console.error(e.message); process.exit(1); });

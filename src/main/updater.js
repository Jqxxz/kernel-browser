// Updates: checks the latest version on GitHub Releases, downloads the app ZIP, replaces the files after quitting
// and restarts Kernel. Source is in package.json -> "kernelUpdate": { "repo": "owner/repo", "asset": "Kernel-win-x64.zip" }.
const { app } = require('electron');
const fs = require('fs');
// original-fs: treats app.asar in the update folder as a normal file (otherwise delete/check fails)
const ofs = require('original-fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

// Windows' own tar.exe (libarchive) unpacks .7z when it has LZMA support (Windows 11): ~30 % smaller download than .zip
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
let can7z = null;
function tarReads7z() {
  if (can7z === null) { try { can7z = /liblzma/.test(require('child_process').execFileSync(TAR, ['--version'], { windowsHide: true, timeout: 5000 }).toString()); } catch { can7z = false; } }
  return can7z;
}

function config() {
  try { return require(path.join(app.getAppPath(), 'package.json')).kernelUpdate || {}; } catch { return {}; }
}
// "1.2.10" > "1.2.9"
function newer(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0); }
  return false;
}

async function check() {
  const cfg = config();
  const current = app.getVersion();
  if (!cfg.repo) return { current, configured: false };
  const res = await globalThis.fetch(`https://api.github.com/repos/${cfg.repo}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Kernel-Updater' }, signal: AbortSignal.timeout(15000) });
  if (res.status === 404) return { current, configured: true, available: false };
  if (!res.ok) throw new Error('Update server not responding (' + res.status + ')');
  const rel = await res.json();
  const latest = String(rel.tag_name || '').replace(/^v/, '');
  const as = rel.assets || [];
  const asset = (tarReads7z() && as.find(a => /\.7z$/i.test(a.name))) || as.find(a => a.name === (cfg.asset || 'Kernel-win-x64.zip')) || as.find(a => /\.zip$/i.test(a.name));
  return { current, configured: true, latest, available: !!latest && newer(latest, current) && !!asset, notes: String(rel.body || '').slice(0, 2000),
    url: asset?.browser_download_url || '', size: asset?.size || 0 };
}

let busy = false;
async function install(info, onProgress) {
  if (busy) throw new Error('An update is already running');
  if (!app.isPackaged) throw new Error('Updates only work in the installed app');
  if (!info?.url || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(info.url)) throw new Error('Invalid update file');
  busy = true;
  try {
    const work = path.join(os.tmpdir(), 'kernel-update');
    ofs.rmSync(work, { recursive: true, force: true });
    ofs.mkdirSync(work, { recursive: true });
    const zip = path.join(work, /\.7z$/i.test(info.url) ? 'update.7z' : 'update.zip');
    const res = await globalThis.fetch(info.url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60000) });
    if (!res.ok) throw new Error('Download failed (' + res.status + ')');
    const total = Number(res.headers.get('content-length')) || info.size || 0;
    const out = fs.createWriteStream(zip);
    let got = 0;
    for await (const chunk of res.body) { out.write(chunk); got += chunk.length; onProgress?.(total ? got / total : 0); }
    await new Promise(r => out.end(r));
    const dest = path.join(work, 'new');
    ofs.mkdirSync(dest, { recursive: true });
    const [cmd, args] = /\.7z$/.test(zip) ? [TAR, ['-xf', zip, '-C', dest]]
      : ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`]];
    await new Promise((res2, rej) => execFile(cmd, args, { windowsHide: true, timeout: 10 * 60000 }, e => e ? rej(new Error('Unpacking failed')) : res2()));
    // the ZIP may contain the app directly or in a subfolder
    let src = dest;
    if (!ofs.existsSync(path.join(src, 'Kernel.exe'))) { const sub = ofs.readdirSync(dest).map(d => path.join(dest, d)).find(d => ofs.existsSync(path.join(d, 'Kernel.exe'))); if (sub) src = sub; }
    if (!ofs.existsSync(path.join(src, 'Kernel.exe'))) throw new Error('Update file contains no Kernel.exe');
    const target = path.dirname(process.execPath);
    // small script: wait until Kernel has exited, replace files, restart Kernel
    const script = path.join(work, 'apply.cmd');
    fs.writeFileSync(script, [
      '@echo off',
      `:wait`,
      `tasklist /FI "PID eq ${process.pid}" | find "${process.pid}" >nul && (timeout /t 1 /nobreak >nul & goto wait)`,
      `robocopy "${src}" "${target}" /MIR /XF *.ico /R:5 /W:1 /NFL /NDL /NJH /NJS /NP >nul`,
      // /XF *.ico keeps the user's shortcut icons next to Kernel.exe - but the logo inside the app must come along
      `robocopy "${path.join(src, 'resources')}" "${path.join(target, 'resources')}" *.ico /R:5 /W:1 /NFL /NDL /NJH /NJS /NP >nul`,
      `start "" "${path.join(target, 'Kernel.exe')}"`,
    ].join('\r\n'));
    spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 300);
  } finally { busy = false; }
}

module.exports = { check, install, newer };

// Updates: prüft die neueste Version bei GitHub Releases, lädt das ZIP der App, ersetzt die Dateien nach dem Beenden
// und startet Kernel neu. Quelle steht in package.json -> "kernelUpdate": { "repo": "besitzer/repo", "asset": "Kernel-win-x64.zip" }.
const { app } = require('electron');
const fs = require('fs');
// original-fs: behandelt app.asar im Update-Ordner als normale Datei (sonst schlägt Löschen/Prüfen fehl)
const ofs = require('original-fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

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
  if (!res.ok) throw new Error('Update-Server antwortet nicht (' + res.status + ')');
  const rel = await res.json();
  const latest = String(rel.tag_name || '').replace(/^v/, '');
  const asset = (rel.assets || []).find(a => a.name === (cfg.asset || 'Kernel-win-x64.zip')) || (rel.assets || []).find(a => /\.zip$/i.test(a.name));
  return { current, configured: true, latest, available: !!latest && newer(latest, current) && !!asset, notes: String(rel.body || '').slice(0, 2000),
    url: asset?.browser_download_url || '', size: asset?.size || 0 };
}

let busy = false;
async function install(info, onProgress) {
  if (busy) throw new Error('Update läuft bereits');
  if (!app.isPackaged) throw new Error('Updates gehen nur in der installierten App');
  if (!info?.url || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//.test(info.url)) throw new Error('Ungültige Update-Datei');
  busy = true;
  try {
    const work = path.join(os.tmpdir(), 'kernel-update');
    ofs.rmSync(work, { recursive: true, force: true });
    ofs.mkdirSync(work, { recursive: true });
    const zip = path.join(work, 'update.zip');
    const res = await globalThis.fetch(info.url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60000) });
    if (!res.ok) throw new Error('Download fehlgeschlagen (' + res.status + ')');
    const total = Number(res.headers.get('content-length')) || info.size || 0;
    const out = fs.createWriteStream(zip);
    let got = 0;
    for await (const chunk of res.body) { out.write(chunk); got += chunk.length; onProgress?.(total ? got / total : 0); }
    await new Promise(r => out.end(r));
    const dest = path.join(work, 'new');
    await new Promise((res2, rej) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dest}' -Force`], { windowsHide: true, timeout: 10 * 60000 }, e => e ? rej(new Error('Entpacken fehlgeschlagen')) : res2()));
    // ZIP darf die App direkt oder in einem Unterordner enthalten
    let src = dest;
    if (!ofs.existsSync(path.join(src, 'Kernel.exe'))) { const sub = ofs.readdirSync(dest).map(d => path.join(dest, d)).find(d => ofs.existsSync(path.join(d, 'Kernel.exe'))); if (sub) src = sub; }
    if (!ofs.existsSync(path.join(src, 'Kernel.exe'))) throw new Error('Update-Datei enthält kein Kernel.exe');
    const target = path.dirname(process.execPath);
    // kleines Skript: warten bis Kernel zu ist, Dateien ersetzen, Kernel neu starten
    const script = path.join(work, 'apply.cmd');
    fs.writeFileSync(script, [
      '@echo off',
      `:wait`,
      `tasklist /FI "PID eq ${process.pid}" | find "${process.pid}" >nul && (timeout /t 1 /nobreak >nul & goto wait)`,
      `robocopy "${src}" "${target}" /MIR /XF Kernel.ico /R:5 /W:1 /NFL /NDL /NJH /NJS /NP >nul`,
      `start "" "${path.join(target, 'Kernel.exe')}"`,
    ].join('\r\n'));
    spawn('cmd.exe', ['/c', script], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 300);
  } finally { busy = false; }
}

module.exports = { check, install, newer };

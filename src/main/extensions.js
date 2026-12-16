// Erweiterungen aus dem Chrome Web Store: herunterladen (CRX), entpacken, in die Sitzung laden.
// Electron unterstützt nur einen Teil der Chrome-Erweiterungs-Schnittstellen – einfache Erweiterungen laufen,
// große (z. B. Passwort-Manager) teils nur eingeschränkt.
const { app, session } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const ID_RE = /^[a-p]{32}$/;
const dir = () => path.join(app.getPath('userData'), 'extensions');
const listFile = () => path.join(dir(), 'extensions.json');

function readList() { try { return JSON.parse(fs.readFileSync(listFile(), 'utf8')); } catch { return []; } }
function writeList(l) { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(listFile(), JSON.stringify(l, null, 1)); }

// "https://chromewebstore.google.com/detail/name/<id>" oder nur die ID
function parseStoreId(input) {
  const s = String(input || '').trim();
  if (ID_RE.test(s)) return s;
  const m = s.match(/(?:chromewebstore\.google\.com\/detail|chrome\.google\.com\/webstore\/detail)\/(?:[^/?#]+\/)?([a-p]{32})/);
  return m ? m[1] : null;
}

// Erweiterungs-ID aus öffentlichem Schlüssel (wie Chrome): SHA-256, erste 16 Bytes, Hex 0-f -> a-p
function idFromKey(pub) {
  return crypto.createHash('sha256').update(pub).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)));
}
// minimaler Protobuf-Leser für den CRX3-Kopf: Feld 2/3 = Schlüsselnachweise, darin Feld 1 = öffentlicher Schlüssel
function crx3Keys(header) {
  const keys = [];
  const read = (buf, cb) => {
    let i = 0;
    const varint = () => { let r = 0, sh = 0, b; do { b = buf[i++]; r += (b & 0x7f) * 2 ** sh; sh += 7; } while (b & 0x80); return r; };
    while (i < buf.length) {
      const tag = varint(); const field = Math.floor(tag / 8), type = tag & 7;
      if (type === 2) { const len = varint(); cb(field, buf.subarray(i, i + len)); i += len; }
      else if (type === 0) varint();
      else if (type === 5) i += 4;
      else if (type === 1) i += 8;
      else break;
    }
  };
  read(header, (f, v) => { if (f === 2 || f === 3) read(v, (f2, v2) => { if (f2 === 1) keys.push(v2); }); });
  return keys;
}
function unpackCrx(buf, storeId) {
  if (buf.subarray(0, 4).toString() !== 'Cr24') throw new Error('Keine gültige Erweiterungsdatei');
  const version = buf.readUInt32LE(4);
  let zip, key = null;
  if (version === 3) {
    const hl = buf.readUInt32LE(8);
    const header = buf.subarray(12, 12 + hl);
    zip = buf.subarray(12 + hl);
    key = crx3Keys(header).find(k => idFromKey(k) === storeId) || null;
  } else if (version === 2) {
    const pl = buf.readUInt32LE(8), sl = buf.readUInt32LE(12);
    key = buf.subarray(16, 16 + pl);
    zip = buf.subarray(16 + pl + sl);
  } else throw new Error('Unbekanntes Erweiterungsformat');
  return { zip, key };
}
function unzip(zipFile, dest) {
  return new Promise((res, rej) => {
    const ps = `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${dest.replace(/'/g, "''")}' -Force`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 60000 }, (err) => err ? rej(new Error('Entpacken fehlgeschlagen')) : res());
  });
}

async function load(entry) {
  const ses = session.defaultSession;
  const ext = await ses.extensions.loadExtension(entry.path, { allowFileAccess: true });
  entry.id = ext.id; entry.name = ext.name; entry.version = ext.version;
  return ext;
}

async function install(input) {
  const storeId = parseStoreId(input);
  if (!storeId) throw new Error('Bitte einen Link aus dem Chrome Web Store oder eine Erweiterungs-ID eingeben');
  const url = `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${process.versions.chrome}&acceptformat=crx2,crx3&x=id%3D${storeId}%26installsource%3Dondemand%26uc`;
  // Node-eigener Download (die Chromium-Sitzung bricht bei Googles CRX-Servern teils ab)
  const res = await globalThis.fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(90000) });
  if (!res.ok) throw new Error('Download fehlgeschlagen (' + res.status + ')');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 100) throw new Error('Erweiterung nicht gefunden');
  const { zip, key } = unpackCrx(buf, storeId);
  const target = path.join(dir(), storeId);
  const tmpZip = path.join(os.tmpdir(), `kernel-ext-${storeId}-${Date.now()}.zip`);
  fs.writeFileSync(tmpZip, zip);
  // alte Version entfernen
  const list = readList();
  const old = list.find(e => e.storeId === storeId);
  if (old?.id) { try { session.defaultSession.extensions.removeExtension(old.id); } catch {} }
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  try { await unzip(tmpZip, target); } finally { try { fs.unlinkSync(tmpZip); } catch {} }
  // Ordner mit "_" (außer _locales) sind in entpackten Erweiterungen verboten
  for (const f of fs.readdirSync(target)) if (f.startsWith('_') && f !== '_locales') fs.rmSync(path.join(target, f), { recursive: true, force: true });
  const mf = path.join(target, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(mf, 'utf8').replace(/^﻿/, ''));
  if (key && !manifest.key) { manifest.key = key.toString('base64'); fs.writeFileSync(mf, JSON.stringify(manifest, null, 1)); }
  const entry = { storeId, path: target, enabled: true, installed: Date.now(), mv: manifest.manifest_version };
  await load(entry);
  writeList([...list.filter(e => e.storeId !== storeId), entry]);
  return info(entry);
}

function info(e) {
  let manifest = {};
  try { manifest = JSON.parse(fs.readFileSync(path.join(e.path, 'manifest.json'), 'utf8').replace(/^﻿/, '')); } catch {}
  const action = manifest.action || manifest.browser_action || {};
  const icons = { ...(manifest.icons || {}), ...(typeof action.default_icon === 'object' ? action.default_icon : {}) };
  const best = Object.keys(icons).sort((a, b) => Number(b) - Number(a))[0];
  let iconUrl = '';
  if (e.id) iconUrl = best ? `chrome-extension://${e.id}/${icons[best]}` : typeof action.default_icon === 'string' ? `chrome-extension://${e.id}/${action.default_icon}` : '';
  let name = e.name || manifest.name || e.storeId;
  return { storeId: e.storeId, id: e.id, name, version: e.version || manifest.version, enabled: e.enabled !== false,
    popup: e.id && action.default_popup ? `chrome-extension://${e.id}/${action.default_popup}` : '',
    options: e.id && (manifest.options_page || manifest.options_ui?.page) ? `chrome-extension://${e.id}/${manifest.options_page || manifest.options_ui.page}` : '',
    icon: iconUrl };
}

async function loadAll() {
  const list = readList();
  for (const e of list) {
    if (e.enabled === false || !fs.existsSync(e.path)) continue;
    try { await load(e); } catch (err) { e.error = String(err.message || err); }
  }
  writeList(list);
}
function list() { return readList().map(info); }
async function setEnabled(storeId, on) {
  const l = readList(); const e = l.find(x => x.storeId === storeId); if (!e) return;
  e.enabled = !!on;
  if (on) await load(e); else if (e.id) { try { session.defaultSession.extensions.removeExtension(e.id); } catch {} }
  writeList(l);
}
function remove(storeId) {
  const l = readList(); const e = l.find(x => x.storeId === storeId); if (!e) return;
  if (e.id) { try { session.defaultSession.extensions.removeExtension(e.id); } catch {} }
  fs.rmSync(e.path, { recursive: true, force: true });
  writeList(l.filter(x => x.storeId !== storeId));
}

module.exports = { parseStoreId, install, loadAll, list, setEnabled, remove };

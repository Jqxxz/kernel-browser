// Import aus Firefox (und Ablegern wie LibreWolf, Waterfox, Floorp, Zen):
// Passwörter (logins.json + key4.db, ohne Hauptpasswort), Lesezeichen und Verlauf (places.sqlite).
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const FAMILY = [
  ['Firefox', ['Mozilla', 'Firefox']], ['LibreWolf', ['librewolf']], ['Waterfox', ['Waterfox']],
  ['Floorp', ['Floorp']], ['Zen', ['zen']],
];

function firefoxProfiles() {
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const out = [];
  for (const [name, parts] of FAMILY) {
    const base = path.join(roaming, ...parts);
    const dir = path.join(base, 'Profiles');
    if (!fs.existsSync(dir)) continue;
    // Namen aus profiles.ini, sonst Ordnername
    const names = {};
    try {
      let cur = {};
      for (const line of fs.readFileSync(path.join(base, 'profiles.ini'), 'utf8').split(/\r?\n/)) {
        if (/^\[/.test(line)) cur = {};
        const m = line.match(/^(\w+)=(.*)$/); if (!m) continue;
        cur[m[1]] = m[2];
        if (cur.Path && cur.Name) names[path.basename(cur.Path)] = cur.Name;
      }
    } catch {}
    for (const p of fs.readdirSync(dir)) {
      const pdir = path.join(dir, p);
      if (!fs.existsSync(path.join(pdir, 'places.sqlite')) && !fs.existsSync(path.join(pdir, 'logins.json'))) continue;
      out.push({ browser: name, profile: names[p] || p.replace(/^[^.]+\./, ''), dir: pdir, kind: 'firefox' });
    }
  }
  return out;
}

// ---------- minimaler DER-Leser ----------
function der(buf, pos = 0) {
  const tag = buf[pos]; let len = buf[pos + 1]; let off = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[off + i]; off += n; }
  const node = { tag, start: off, end: off + len, buf };
  if (tag === 0x30 || tag === 0x31) { node.kids = []; for (let p = off; p < off + len;) { const k = der(buf, p); node.kids.push(k); p = k.end; } }
  return node;
}
const val = (n) => n.buf.subarray(n.start, n.end);
const int = (n) => val(n).reduce((a, b) => a * 256 + b, 0);
function oid(n) {
  const b = val(n); const parts = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
  return parts.join('.');
}

// PBES2 (PBKDF2-SHA256 + AES-256-CBC) – Format aktueller Firefox-Profile
function pbes2(blob, globalSalt) {
  const root = der(blob);
  const alg = root.kids[0];
  if (oid(alg.kids[0]) !== '1.2.840.113549.1.5.13') throw new Error('altes Firefox-Profil (bitte CSV-Export nutzen)');
  const kdf = alg.kids[1].kids[0].kids[1];
  const salt = val(kdf.kids[0]), iter = int(kdf.kids[1]), keyLen = int(kdf.kids[2]);
  const ivRaw = val(alg.kids[1].kids[1].kids[1]);
  const pw = crypto.createHash('sha1').update(globalSalt).digest(); // Hauptpasswort leer
  const key = crypto.pbkdf2Sync(pw, salt, iter, keyLen, 'sha256');
  const iv = ivRaw.length === 16 ? ivRaw : Buffer.concat([Buffer.from([0x04, 0x0e]), ivRaw]);
  const d = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([d.update(val(root.kids[1])), d.final()]);
}

function openCopy(file) {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = path.join(os.tmpdir(), `kernel-ff-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try { fs.copyFileSync(file, tmp); } catch (e) { const err = new Error('locked'); err.code = e.code; throw err; }
  for (const ext of ['-wal']) { try { if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, tmp + ext); } catch {} }
  const db = new DatabaseSync(tmp, { readOnly: true });
  return { db, done: () => { try { db.close(); } catch {} for (const x of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + x); } catch {} } } };
}

function masterKey(profileDir) {
  const { db, done } = openCopy(path.join(profileDir, 'key4.db'));
  try {
    const meta = db.prepare("SELECT item1, item2 FROM metaData WHERE id = 'password'").get();
    const globalSalt = Buffer.from(meta.item1);
    const check = pbes2(Buffer.from(meta.item2), globalSalt);
    if (!check.toString('latin1').startsWith('password-check')) throw new Error('Firefox hat ein Hauptpasswort – bitte CSV-Export nutzen');
    for (const r of db.prepare('SELECT a11 FROM nssPrivate').all()) {
      if (!r.a11) continue;
      try { return pbes2(Buffer.from(r.a11), globalSalt); } catch {}
    }
    throw new Error('kein Schlüssel gefunden');
  } finally { done(); }
}
function decryptField(b64, key) {
  const root = der(Buffer.from(b64, 'base64'));
  const alg = root.kids[1];
  const algo = oid(alg.kids[0]);
  const iv = val(alg.kids[1]);
  const ct = val(root.kids[2]);
  const d = algo === '1.2.840.113549.3.7' ? crypto.createDecipheriv('des-ede3-cbc', key.subarray(0, 24), iv)
    : crypto.createDecipheriv('aes-256-cbc', key.subarray(0, 32), iv);
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
}

function countPasswords(profileDir) {
  try { return JSON.parse(fs.readFileSync(path.join(profileDir, 'logins.json'), 'utf8')).logins.filter(l => /^https?:/.test(l.hostname)).length; }
  catch { return 0; }
}
function readPasswords(profileDir) {
  const file = path.join(profileDir, 'logins.json');
  if (!fs.existsSync(file)) return { list: [], locked: 0 };
  const logins = JSON.parse(fs.readFileSync(file, 'utf8')).logins || [];
  const key = masterKey(profileDir);
  const list = []; let locked = 0;
  for (const l of logins) {
    if (!/^https?:/.test(l.hostname || '')) continue;
    try { list.push({ origin: l.hostname, username: decryptField(l.encryptedUsername, key), password: decryptField(l.encryptedPassword, key) }); }
    catch { locked++; }
  }
  return { list, locked };
}

function readBookmarks(profileDir) {
  const { db, done } = openCopy(path.join(profileDir, 'places.sqlite'));
  try {
    const folders = new Map(db.prepare('SELECT id, title, parent, guid FROM moz_bookmarks WHERE type = 2').all().map(f => [f.id, f]));
    const folderPath = (id) => {
      const parts = []; let f = folders.get(id); let top = null;
      while (f) { if (/_{2,}$/.test(f.guid || '')) { top = f.guid; break; } parts.unshift(f.title || ''); f = folders.get(f.parent); }
      const p = parts.filter(Boolean).join('/');
      return top === 'toolbar_____' ? p : ['Weitere', p].filter(Boolean).join('/');
    };
    return db.prepare('SELECT b.title, p.url, b.parent FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1').all()
      .filter(r => /^https?:/.test(r.url)).map(r => ({ title: r.title || r.url, url: r.url, folder: folderPath(r.parent) }));
  } finally { done(); }
}
function countBookmarks(profileDir) { try { return readBookmarks(profileDir).length; } catch { return 0; } }

function readHistory(profileDir, limit = 5000) {
  const { db, done } = openCopy(path.join(profileDir, 'places.sqlite'));
  try {
    return db.prepare('SELECT url, title, last_visit_date / 1000 AS t FROM moz_places WHERE last_visit_date IS NOT NULL AND hidden = 0 ORDER BY last_visit_date DESC LIMIT ?').all(limit)
      .filter(r => /^https?:/.test(r.url)).map(r => ({ url: r.url, title: r.title || r.url, time: Number(r.t) })).reverse();
  } finally { done(); }
}
function countHistory(profileDir) {
  try { const { db, done } = openCopy(path.join(profileDir, 'places.sqlite')); try { return Math.min(5000, db.prepare('SELECT COUNT(*) n FROM moz_places WHERE last_visit_date IS NOT NULL AND hidden = 0').get().n); } finally { done(); } }
  catch { return 0; }
}
// Angeheftete Kacheln der Firefox-Startseite
function readShortcuts(profileDir) {
  try {
    const m = fs.readFileSync(path.join(profileDir, 'prefs.js'), 'utf8').match(/user_pref\("browser\.newtabpage\.pinned",\s*"((?:[^"\\]|\\.)*)"\)/);
    if (!m) return [];
    return JSON.parse(JSON.parse('"' + m[1] + '"')).filter(x => x && /^https?:/.test(x.url)).map(x => ({ title: x.label || '', url: x.url }));
  } catch { return []; }
}

module.exports = { firefoxProfiles, readPasswords, countPasswords, readBookmarks, countBookmarks, readHistory, countHistory, readShortcuts };

// Import from other browsers.
// Chromium browsers (Brave, Chrome, Edge, Opera, Vivaldi ...): directly from the profile folder –
// passwords (Login Data, AES-GCM with the user's Windows DPAPI key), bookmarks, history, shortcuts.
// Passwords with "App-Bound Encryption" (v20) can't be read this way -> CSV export as fallback.
// Firefox is handled in firefox.js; Bitwarden & co.: CSV.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = []; let row = []; let field = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(x => x !== '')) rows.push(row);
  return rows;
}

function toCsvField(v) {
  v = String(v ?? '');
  return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

// Detects the columns automatically (Chrome/Brave/Edge: name,url,username,password,note;
// Firefox: url,username,password,...; Bitwarden: login_uri,login_username,login_password)
function passwordsFromCsv(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const head = rows[0].map(h => h.trim().toLowerCase());
  const col = (...names) => head.findIndex(h => names.includes(h));
  const iUrl = col('url', 'login_uri', 'website', 'origin', 'origin_url', 'web site');
  const iUser = col('username', 'login_username', 'user', 'email', 'login');
  const iPass = col('password', 'login_password', 'pass');
  const iNote = col('note', 'notes', 'comment');
  if (iUrl < 0 || iPass < 0) throw new Error('Unknown CSV format – columns "url" and "password" are missing.');
  return rows.slice(1).map(r => ({
    origin: (r[iUrl] || '').trim(),
    username: iUser >= 0 ? r[iUser] || '' : '',
    password: r[iPass] || '',
    note: iNote >= 0 ? r[iNote] || '' : '',
  })).filter(p => /^https?:\/\//i.test(p.origin) || /^[\w.-]+\.\w+/.test(p.origin))
    .map(p => ({ ...p, origin: /^https?:/i.test(p.origin) ? p.origin : 'https://' + p.origin }));
}

function passwordsToCsv(list) {
  const lines = ['name,url,username,password,note'];
  for (const p of list) {
    let host = p.origin; try { host = new URL(p.origin).hostname; } catch {}
    lines.push([host, p.origin, p.username, p.password, p.note].map(toCsvField).join(','));
  }
  return lines.join('\r\n');
}

// ---------- Bookmarks from Chromium browsers ----------
function chromiumProfiles() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const browsers = [
    ['Google Chrome', path.join(local, 'Google', 'Chrome', 'User Data')],
    ['Brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
    ['Microsoft Edge', path.join(local, 'Microsoft', 'Edge', 'User Data')],
    ['Thorium', path.join(local, 'Thorium', 'User Data')],
    ['Chromium', path.join(local, 'Chromium', 'User Data')],
    ['Vivaldi', path.join(local, 'Vivaldi', 'User Data')],
    ['Opera', path.join(roaming, 'Opera Software', 'Opera Stable')],
    ['Opera GX', path.join(roaming, 'Opera Software', 'Opera GX Stable')],
  ];
  const found = [];
  for (const [name, dir] of browsers) {
    if (!fs.existsSync(dir)) continue;
    // Opera stores directly in the folder, the others in Default / Profile N
    if (['Bookmarks', 'History', 'Login Data'].some(f => fs.existsSync(path.join(dir, f)))) { found.push({ browser: name, profile: 'Default', dir }); continue; }
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch {}
    for (const e of entries) {
      if (e !== 'Default' && !/^Profile \d+$/.test(e)) continue;
      const pdir = path.join(dir, e);
      if (['Bookmarks', 'History', 'Login Data', 'Login Data For Account'].some(f => fs.existsSync(path.join(pdir, f)))) {
        let label = e === 'Default' ? 'Default' : e;
        try {
          const prefs = JSON.parse(fs.readFileSync(path.join(pdir, 'Preferences'), 'utf8'));
          if (prefs?.profile?.name) label = prefs.profile.name;
        } catch {}
        found.push({ browser: name, profile: label, dir: pdir });
      }
    }
  }
  return found;
}

function readChromiumBookmarks(profileDir) {
  const data = JSON.parse(fs.readFileSync(path.join(profileDir, 'Bookmarks'), 'utf8'));
  const out = [];
  const walk = (node, folder) => {
    for (const c of node?.children || []) {
      if (c.type === 'url') out.push({ title: c.name, url: c.url, folder });
      else if (c.type === 'folder') walk(c, folder ? folder + '/' + c.name : c.name);
    }
  };
  const roots = data.roots || {};
  walk(roots.bookmark_bar, '');
  walk(roots.other, 'Other');
  return out.filter(b => /^https?:/.test(b.url));
}

// Netscape HTML (export format of all browsers incl. Firefox/Safari)
function bookmarksFromHtml(html) {
  const out = []; const stack = [];
  const re = /<DT><H3[^>]*>([^<]*)<\/H3>|<\/DL>|<DT><A [^>]*HREF="([^"]+)"[^>]*>([^<]*)<\/A>/gi;
  let m;
  const decode = s => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  while ((m = re.exec(html))) {
    if (m[1] !== undefined) stack.push(decode(m[1]));
    else if (m[0].toUpperCase() === '</DL>') stack.pop();
    else if (/^https?:/.test(m[2])) out.push({ url: decode(m[2]), title: decode(m[3] || m[2]), folder: stack.filter(f => !/^(Lesezeichenleiste|Bookmarks bar|Bookmarks Toolbar|Lesezeichen-Symbolleiste|Favorites bar)$/i.test(f)).join('/') });
  }
  return out;
}

// New tab shortcuts (Chrome/Brave/Edge store them in Preferences -> custom_links)
function readChromiumShortcuts(profileDir) {
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, 'Preferences'), 'utf8'));
    const list = prefs?.custom_links?.list || [];
    return list.filter(l => /^https?:/.test(l.url)).map(l => ({ title: String(l.title || '').replace(/^\(\d+\)\s*/, ''), url: l.url }));
  } catch { return []; }
}
// Brave new tab background gradient (color/gradient only, no images)
function readBraveBackground(profileDir) {
  try {
    const prefs = JSON.parse(fs.readFileSync(path.join(profileDir, 'Preferences'), 'utf8'));
    const bg = prefs?.brave?.new_tab_page?.background;
    if (bg && bg.type === 'color' && /^(radial|linear)-gradient\(|^#[0-9a-f]{3,8}$/i.test(bg.selected_value || '')) return bg.selected_value;
  } catch {}
  return '';
}

// ---------- Direct import from Chromium profiles ----------
// SQLite files may be open in the running browser -> read a copy
function openCopy(file) {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = path.join(os.tmpdir(), `kernel-import-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  try { fs.copyFileSync(file, tmp); }
  catch (e) { const err = new Error('locked'); err.code = e.code; throw err; }
  for (const ext of ['-wal', '-journal']) { try { if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, tmp + ext); } catch {} }
  const db = new DatabaseSync(tmp, { readOnly: true });
  return { db, done: () => { try { db.close(); } catch {} for (const x of ['', '-wal', '-journal']) { try { fs.unlinkSync(tmp + x); } catch {} } } };
}
function userDataDirOf(profileDir) {
  return fs.existsSync(path.join(profileDir, 'Local State')) ? profileDir : path.dirname(profileDir);
}
// Windows DPAPI (current user only) via PowerShell; data goes through stdin, not the command line
function dpapiUnprotect(buf) {
  return new Promise((resolve, reject) => {
    const ps = 'Add-Type -AssemblyName System.Security; $i=[Console]::In.ReadToEnd().Trim(); ' +
      '[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($i), $null, "CurrentUser")))';
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000 }, (err, out) => {
      if (err) return reject(err);
      resolve(Buffer.from(String(out).trim(), 'base64'));
    });
    child.stdin.end(buf.toString('base64'));
  });
}
const keyCache = new Map();
async function masterKey(userDataDir) {
  if (keyCache.has(userDataDir)) return keyCache.get(userDataDir);
  const ls = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf8'));
  const enc = Buffer.from(ls?.os_crypt?.encrypted_key || '', 'base64');
  if (enc.subarray(0, 5).toString() !== 'DPAPI') throw new Error('no key');
  const key = await dpapiUnprotect(enc.subarray(5));
  keyCache.set(userDataDir, key);
  return key;
}
function decryptValue(buf, key) {
  const tag3 = buf.subarray(0, 3).toString('latin1');
  if (tag3 !== 'v10' && tag3 !== 'v11') return null; // v20 = app-bound, not readable
  const iv = buf.subarray(3, 15), data = buf.subarray(15, buf.length - 16), tag = buf.subarray(buf.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}
// Chrome stores passwords locally ("Login Data") and for the Google account ("Login Data For Account")
const LOGIN_FILES = ['Login Data', 'Login Data For Account'];
async function readChromiumPasswords(profileDir) {
  const files = LOGIN_FILES.map(f => path.join(profileDir, f)).filter(f => fs.existsSync(f));
  if (!files.length) return { list: [], locked: 0 };
  const key = await masterKey(userDataDirOf(profileDir));
  const list = []; let locked = 0; const seen = new Set();
  for (const file of files) {
    const { db, done } = openCopy(file);
    try {
      for (const r of db.prepare('SELECT origin_url, username_value, password_value FROM logins WHERE blacklisted_by_user = 0').all()) {
        if (!/^https?:/.test(r.origin_url || '')) continue;
        const buf = Buffer.from(r.password_value || []);
        if (!buf.length) continue;
        const id = r.origin_url + '\n' + r.username_value;
        if (seen.has(id)) continue;
        let pw = null; try { pw = decryptValue(buf, key); } catch {}
        if (pw === null) { locked++; continue; }
        seen.add(id);
        list.push({ origin: r.origin_url, username: r.username_value || '', password: pw });
      }
    } finally { done(); }
  }
  return { list, locked };
}
function countChromiumPasswords(profileDir) {
  let n = 0;
  for (const f of LOGIN_FILES) {
    const file = path.join(profileDir, f);
    if (!fs.existsSync(file)) continue;
    try { const { db, done } = openCopy(file); try { n += db.prepare("SELECT COUNT(*) n FROM logins WHERE blacklisted_by_user = 0 AND origin_url LIKE 'http%'").get().n; } finally { done(); } } catch {}
  }
  return n;
}
function countChromiumHistory(profileDir) {
  const file = path.join(profileDir, 'History');
  if (!fs.existsSync(file)) return 0;
  try { const { db, done } = openCopy(file); try { return Math.min(5000, db.prepare('SELECT COUNT(*) n FROM urls WHERE hidden = 0').get().n); } finally { done(); } }
  catch { return 0; }
}
// History: Chrome time = microseconds since 1601
function readChromiumHistory(profileDir, limit = 5000) {
  const file = path.join(profileDir, 'History');
  if (!fs.existsSync(file)) return [];
  const { db, done } = openCopy(file);
  try {
    return db.prepare('SELECT url, title, last_visit_time / 1000 AS t FROM urls WHERE hidden = 0 ORDER BY last_visit_time DESC LIMIT ?').all(limit)
      .filter(r => /^https?:/.test(r.url))
      .map(r => ({ url: r.url, title: r.title || r.url, time: Number(r.t) - 11644473600000 }))
      .reverse();
  } finally { done(); }
}

module.exports = { readChromiumPasswords, countChromiumPasswords, countChromiumHistory, readChromiumHistory, parseCsv, passwordsFromCsv, passwordsToCsv, chromiumProfiles, readChromiumBookmarks, bookmarksFromHtml, readChromiumShortcuts, readBraveBackground };

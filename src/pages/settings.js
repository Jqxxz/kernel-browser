// Kernel – Einstellungsseite
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
let S = {};
let startPerfMode = null;
let startProcLimit = null;

const ICON = {
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  open: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
};
const svg = (n) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICON[n]}</svg>`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
const fmtMB = (kb) => (kb / 1024).toLocaleString('de-DE', { maximumFractionDigits: 0 }) + ' MB';

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 2200);
}

// ---------------- Navigation ----------------
function route() {
  const id = (location.hash || '#general').slice(1);
  const sec = document.getElementById(id) || $('#general');
  $$('section').forEach(s => s.classList.toggle('on', s === sec));
  $$('#nav a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#' + sec.id));
  $('main').scrollTop = 0;
  const loaders = { extensions: loadExt, general: loadDefault, privacy: renderAllow, passwords: loadPasswords, bookmarks: loadBookmarks, import: loadProfiles, performance: loadMemory, about: loadAbout, downloads: () => { loadDlInfo(); loadYtDlp(); } };
  if (id === 'media') { location.hash = '#downloads'; return; }
  loaders[sec.id]?.();
}
window.addEventListener('hashchange', route);

// ---------------- Einstellungen binden ----------------
async function set(key, value) {
  const [a, b] = key.split('.');
  S = await kern.call('set', b ? { [a]: { [b]: value } } : { [key]: value }); render();
}
const getKey = (k) => k.split('.').reduce((o, p) => o?.[p], S);

function render() {
  for (const el of $$('[data-key]')) {
    const k = el.dataset.key, v = getKey(k);
    if (el.classList.contains('seg')) $$('button', el).forEach(b => b.classList.toggle('on', b.dataset.v === String(v)));
    else if (el.type === 'checkbox') el.checked = !!v;
    else if (document.activeElement !== el) el.value = v ?? '';
  }
  for (const el of $$('[data-val]')) el.textContent = S[el.dataset.val];
  for (const el of $$('[data-show]')) { const [k, v] = el.dataset.show.split('='); el.hidden = String(S[k]) !== v; }
  $('#perf-note').hidden = S.performanceMode === startPerfMode && S.maxRendererProcesses === startProcLimit;
  $$('.swatch').forEach(b => b.classList.toggle('on', b.dataset.c.toLowerCase() === String(S.accent).toLowerCase()));
  $('#dl-folder-label').textContent = S.downloadFolder || 'Standard-Downloadordner';
}

function bind() {
  for (const el of $$('[data-key]')) {
    const k = el.dataset.key;
    const num = el.hasAttribute('data-num');
    if (el.classList.contains('seg')) el.addEventListener('click', e => { const b = e.target.closest('button'); if (b) set(k, b.dataset.v); });
    else if (el.type === 'checkbox') el.addEventListener('change', () => set(k, el.checked));
    else if (el.type === 'range') {
      el.addEventListener('input', () => { const v = $(`[data-val="${k}"]`); if (v) v.textContent = el.value; });
      el.addEventListener('change', () => set(k, Number(el.value)));
    } else if (el.type === 'color') el.addEventListener('input', () => set(k, el.value));
    else el.addEventListener('change', () => set(k, num ? Number(el.value) : el.value.trim()));
  }
  // Akzentfarben: ruhig, nicht grell
  const colors = ['#8b7cf6', '#3b82c4', '#2f9d84', '#6b7a8f', '#c2410c', '#d9485f', '#65a30d', '#a1a1aa'];
  const box = $('#accents');
  colors.forEach(c => {
    const b = document.createElement('button');
    b.className = 'swatch'; b.style.background = c; b.dataset.c = c; b.title = c;
    b.onclick = () => set('accent', c);
    box.insertBefore(b, box.lastElementChild);
  });
}

// ---------------- Leistung ----------------
async function loadMemory() {
  const m = await kern.call('memory');
  $('#mem-total').textContent = 'Kernel verbraucht gerade ' + fmtMB(m.totalKB);
  const sleeping = m.tabs.filter(t => t.sleeping).length;
  $('#mem-sub').textContent = `${m.processes} Prozesse · ${m.tabs.length} Tabs, davon ${sleeping} schlafend`;
  $('#mem-list').innerHTML = m.tabs.sort((a, b) => b.memKB - a.memKB).map(t => `
    <div class="mem-row"><span class="t" title="${esc(t.url)}">${esc(t.title)}</span>
    ${t.active ? '<span class="tag">aktiv</span>' : ''}${t.sleeping ? '<span class="tag">schläft</span>' : ''}
    <span class="m">${t.sleeping ? '0 MB' : t.memKB ? fmtMB(t.memKB) : '–'}</span></div>`).join('');
}
$('#mem-refresh').onclick = loadMemory;
$('#sleep-all').onclick = async () => { const n = await kern.call('sleep-all'); toast(n + ' Tabs schlafen gelegt'); setTimeout(loadMemory, 600); };
$('#restart').onclick = () => kern.call('restart');

// ---------------- Downloads ----------------
async function loadDlInfo() { const i = await kern.call('info'); $('#dl-folder-label').textContent = S.downloadFolder || i.downloads; }
$('#pick-folder').onclick = async () => { const f = await kern.call('pick-folder'); if (f) { await set('downloadFolder', f); } };
$('#reset-folder').onclick = async () => { await set('downloadFolder', ''); loadDlInfo(); };

// ---------------- yt-dlp ----------------
async function loadYtDlp() {
  const s = await kern.call('ytdlp-status');
  $('#ytdlp-state').textContent = s.ytDlp ? 'Installiert: ' + s.ytDlp : 'Nicht installiert. Wird für YouTube & Co. gebraucht (freies Open-Source-Tool, ca. 18 MB, von GitHub).';
  $('#ytdlp-install').hidden = !!s.ytDlp;
  $('#ytdlp-update').hidden = !s.ytDlp;
  $('#ffmpeg-state').textContent = s.ffmpeg
    ? 'Gefunden: ' + s.ffmpeg + ' – beste Qualität (Bild + Ton getrennt) und MP3-Umwandlung möglich.'
    : 'Nicht gefunden. Ohne ffmpeg lädt yt-dlp die beste Datei, die Bild und Ton schon zusammen hat (meist bis 720p). Installieren z. B. mit: winget install ffmpeg';
}
$('#ytdlp-install').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Wird geladen …';
  try { await kern.call('ytdlp-install'); toast('yt-dlp installiert'); }
  catch (err) { toast('Fehler: ' + err.message); }
  e.target.disabled = false; e.target.textContent = 'Installieren';
  loadYtDlp();
};
$('#ytdlp-update').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Prüfe …';
  const r = await kern.call('ytdlp-update').catch(err => err.message);
  toast(r || 'Fertig'); e.target.disabled = false; e.target.textContent = 'Aktualisieren';
};
$('#ytdlp-pick').onclick = async () => { const f = await kern.call('pick-file', [{ name: 'Programm', extensions: ['exe'] }]); if (f) { await set('ytDlpPath', f); loadYtDlp(); } };

// ---------------- Passwörter ----------------
let passwords = [];
const revealed = new Set();
async function loadPasswords() {
  passwords = await kern.call('pw-list');
  renderPasswords();
  const never = await kern.call('never-list');
  $('#never-count').textContent = never.length;
  $('#never-list').innerHTML = never.map(h => `<div class="never-row"><span>${esc(h)}</span><button class="btn sm" data-h="${esc(h)}">Entfernen</button></div>`).join('') || '<p class="muted small">Keine.</p>';
  $$('#never-list [data-h]').forEach(b => b.onclick = async () => { await kern.call('never-remove', b.dataset.h); loadPasswords(); });
}
function renderPasswords() {
  const q = $('#pw-search').value.trim().toLowerCase();
  const list = passwords.filter(p => !q || p.origin.toLowerCase().includes(q) || p.username.toLowerCase().includes(q) || (p.note || '').toLowerCase().includes(q));
  $('#pw-count').textContent = passwords.length ? `${passwords.length} gespeicherte Passwörter` + (q ? ` · ${list.length} Treffer` : '') : '';
  const box = $('#pw-list');
  if (!list.length) { box.innerHTML = `<div class="pad muted">${passwords.length ? 'Keine Treffer.' : 'Noch keine Passwörter. Importiere sie aus deinem alten Browser unter „Daten importieren“.'}</div>`; return; }
  box.innerHTML = `<div class="pw pw-head"><span></span><span>Webseite</span><span>Benutzername</span><span>Passwort</span><span></span></div>` +
    list.map(p => {
      const h = host(p.origin);
      const show = revealed.has(p.id);
      return `<div class="pw" data-id="${p.id}">
        <div class="fav"><img src="${esc(p.origin)}/favicon.ico" alt="" data-l="${esc(h[0]?.toUpperCase() || '?')}"></div>
        <div class="site" title="${esc(p.origin)}">${esc(h)}${p.note ? `<div class="muted small" style="font-weight:400">${esc(p.note)}</div>` : ''}</div>
        <div class="user" title="${esc(p.username)}">${esc(p.username) || '<span class="muted">–</span>'}</div>
        <div class="pass">${show ? esc(p.password) : '••••••••••'}</div>
        <div class="acts">
          <button class="ib" data-a="reveal" title="${show ? 'Verbergen' : 'Anzeigen'}">${svg(show ? 'eyeOff' : 'eye')}</button>
          <button class="ib" data-a="copy" title="Passwort kopieren (wird nach 30 s aus der Zwischenablage gelöscht)">${svg('copy')}</button>
          <button class="ib" data-a="copyuser" title="Benutzername kopieren">${svg('copy')}</button>
          <button class="ib" data-a="open" title="Seite öffnen">${svg('open')}</button>
          <button class="ib" data-a="edit" title="Bearbeiten">${svg('edit')}</button>
          <button class="ib" data-a="delete" title="Löschen">${svg('trash')}</button>
        </div></div>`;
    }).join('');
  $$('.pw .fav img', box).forEach(img => img.onerror = () => { img.parentElement.textContent = img.dataset.l; });
  $$('.pw[data-id] .ib', box).forEach(b => b.onclick = () => pwAction(b.closest('.pw').dataset.id, b.dataset.a));
}
async function pwAction(id, a) {
  const p = passwords.find(x => x.id === id); if (!p) return;
  if (a === 'reveal') { revealed.has(id) ? revealed.delete(id) : revealed.add(id); renderPasswords(); }
  if (a === 'copy') { await kern.call('copy', p.password, true); toast('Passwort kopiert'); }
  if (a === 'copyuser') { await kern.call('copy', p.username); toast('Benutzername kopiert'); }
  if (a === 'open') kern.call('open', p.origin);
  if (a === 'edit') openModal(p);
  if (a === 'delete' && confirm(`Passwort für ${host(p.origin)} (${p.username || 'ohne Namen'}) löschen?`)) { await kern.call('pw-delete', id); loadPasswords(); toast('Gelöscht'); }
}
$('#pw-search').addEventListener('input', renderPasswords);
$('#pw-add').onclick = () => openModal(null);
$('#pw-import').onclick = () => importPasswords($('#pw-count'));
$('#pw-export').onclick = async () => { const f = await kern.call('pw-export'); if (f) toast('Exportiert nach ' + f); };
$('#pw-delete-all').onclick = async () => {
  if (!passwords.length) return;
  if (confirm(`Wirklich alle ${passwords.length} Passwörter löschen? Das kann nicht rückgängig gemacht werden.`)) { await kern.call('pw-delete-all'); loadPasswords(); }
};

let editing = null;
function openModal(p) {
  editing = p;
  $('#m-title').textContent = p ? 'Passwort bearbeiten' : 'Passwort hinzufügen';
  $('#m-origin').value = p?.origin || '';
  $('#m-user').value = p?.username || '';
  $('#m-pass').value = p?.password || '';
  $('#m-note').value = p?.note || '';
  $('#m-pass').type = 'password'; $('#m-show').textContent = 'Zeigen';
  $('#modal').hidden = false;
  (p ? $('#m-pass') : $('#m-origin')).focus();
}
$('#m-show').onclick = () => { const f = $('#m-pass'); f.type = f.type === 'password' ? 'text' : 'password'; $('#m-show').textContent = f.type === 'password' ? 'Zeigen' : 'Verbergen'; };
$('#m-gen').onclick = () => {
  const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*-_+=?';
  const a = new Uint32Array(20); crypto.getRandomValues(a);
  $('#m-pass').value = [...a].map(n => chars[n % chars.length]).join('');
  $('#m-pass').type = 'text'; $('#m-show').textContent = 'Verbergen';
};
$('#m-cancel').onclick = () => { $('#modal').hidden = true; };
$('#modal').addEventListener('keydown', e => { if (e.key === 'Escape') $('#modal').hidden = true; });
$('#m-ok').onclick = async () => {
  let origin = $('#m-origin').value.trim();
  if (!origin) return $('#m-origin').focus();
  if (!/^https?:\/\//i.test(origin)) origin = 'https://' + origin;
  try { new URL(origin); } catch { toast('Ungültige Webseite'); return; }
  await kern.call('pw-upsert', { id: editing?.id, origin, username: $('#m-user').value, password: $('#m-pass').value, note: $('#m-note').value });
  $('#modal').hidden = true;
  toast('Gespeichert');
  loadPasswords();
};

async function importPasswords(resultEl) {
  try {
    const r = await kern.call('pw-import');
    if (!r) return;
    const msg = `${r.total} Einträge gelesen · ${r.added} neu · ${r.updated} aktualisiert. Lösche jetzt die CSV-Datei: ${r.file}`;
    resultEl.textContent = msg; resultEl.classList.remove('err');
    toast('Import fertig');
    if (location.hash === '#passwords') loadPasswords();
  } catch (e) { resultEl.textContent = 'Fehler: ' + e.message.replace(/^Error invoking remote method 'page': (Error: )?/, ''); resultEl.classList.add('err'); }
}
$('#imp-pw').onclick = () => importPasswords($('#imp-pw-result'));

// ---------------- Import aus anderen Browsern ----------------
async function loadProfiles() {
  const list = await kern.call('import-sources');
  const box = $('#sources');
  if (!list.length) { box.innerHTML = '<div class="group"><div class="pad muted">Kein anderer Browser gefunden (Chrome, Brave, Edge, Opera, Vivaldi …).</div></div>'; return; }
  const item = (k, label, n) => n ? `<label class="imp-chk"><input type="checkbox" data-k="${k}" checked> ${label} <span class="muted">${n}</span></label>` : '';
  box.innerHTML = list.map((p, i) => {
    const has = p.passwords || p.bookmarks || p.history || p.tiles;
    return `<div class="group imp-src${has ? '' : ' empty'}">
      <div class="opt"><div><b>${esc(p.browser)}</b><p class="muted small">Profil: ${esc(p.profile)}</p></div>
        ${has ? `<button class="btn primary" data-go="${i}">Übernehmen</button>` : '<span class="muted small">Keine Daten gefunden</span>'}</div>
      ${has ? `<div class="pad imp-row">${item('passwords', 'Passwörter', p.passwords)}${item('bookmarks', 'Lesezeichen', p.bookmarks)}${item('history', 'Verlauf', p.history)}${item('tiles', 'Kacheln', p.tiles)}</div>` : ''}
    </div>`;
  }).join('');
  $$('#sources [data-go]').forEach(b => b.onclick = async () => {
    const card = b.closest('.imp-src');
    const src = list[b.dataset.go];
    const what = {};
    $$('[data-k]', card).forEach(c => what[c.dataset.k] = c.checked);
    b.disabled = true; b.textContent = 'Wird übernommen …';
    try {
      const r = await kern.call('import-browser', src.dir, what);
      const parts = [];
      if (what.passwords) parts.push(`${r.passwords} Passwörter neu${r.updated ? `, ${r.updated} aktualisiert` : ''}`);
      if (what.bookmarks) parts.push(`${r.bookmarks} Lesezeichen`);
      if (what.history) parts.push(`${r.history} Verlaufseinträge`);
      if (what.tiles) parts.push(`${r.tiles} Kacheln`);
      let msg = `${src.browser}: ${parts.join(' · ')}.`;
      if (r.locked) msg += ` ${r.locked} Passwörter hat ${src.browser} zusätzlich gesperrt – die bitte als CSV exportieren und unten importieren.`;
      if (r.errors.length) msg += ' ' + r.errors.join(' ');
      $('#imp-result').textContent = msg;
      b.textContent = 'Übernommen ✓';
    } catch (e) { $('#imp-result').textContent = 'Fehler: ' + e.message; b.textContent = 'Übernehmen'; }
    b.disabled = false;
  });
}
$('#imp-html').onclick = async () => {
  const r = await kern.call('import-bookmarks', 'html');
  if (r) $('#imp-bm-result').textContent = `${r.found} Lesezeichen gefunden · ${r.added} neu hinzugefügt.`;
};

// ---------------- Lesezeichen ----------------
let bms = [];
async function loadBookmarks() { bms = await kern.call('bookmarks'); renderBookmarks(); }
function renderBookmarks() {
  const q = $('#bm-search').value.trim().toLowerCase();
  const list = bms.filter(b => !q || b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q) || (b.folder || '').toLowerCase().includes(q));
  $('#bm-list').innerHTML = list.length ? list.map(b => `<div class="bm-row" data-id="${b.id}">
    <div class="t"><div>${esc(b.title)}</div><div class="u">${esc(b.url)}</div></div>
    ${b.folder ? `<span class="folder">${esc(b.folder)}</span>` : ''}
    <button class="ib" data-a="open" title="Öffnen">${svg('open')}</button>
    <button class="ib" data-a="edit" title="Umbenennen">${svg('edit')}</button>
    <button class="ib" data-a="delete" title="Löschen">${svg('trash')}</button></div>`).join('')
    : `<div class="pad muted">${bms.length ? 'Keine Treffer.' : 'Noch keine Lesezeichen. Stern in der Adressleiste klicken oder importieren.'}</div>`;
  $$('#bm-list .ib').forEach(btn => btn.onclick = async () => {
    const b = bms.find(x => x.id === btn.closest('.bm-row').dataset.id);
    if (btn.dataset.a === 'open') kern.call('open', b.url);
    if (btn.dataset.a === 'delete') { await kern.call('bm-delete', b.id); loadBookmarks(); }
    if (btn.dataset.a === 'edit') {
      const row = btn.closest('.bm-row');
      row.innerHTML = `<input type="text" class="grow" value="${esc(b.title)}"><input type="text" class="grow" value="${esc(b.url)}"><input type="text" style="width:120px" placeholder="Ordner" value="${esc(b.folder)}"><button class="btn sm primary">OK</button>`;
      const [t, u, f] = $$('input', row);
      $('button', row).onclick = async () => { await kern.call('bm-update', b.id, { title: t.value, url: u.value, folder: f.value }); loadBookmarks(); };
      t.focus();
    }
  });
}
$('#bm-search').addEventListener('input', renderBookmarks);

// ---------------- Werbeblocker ----------------
function renderAllow() {
  const list = S.adblockAllow || [];
  $('#allow-list').innerHTML = list.length
    ? list.map(h => `<div class="opt"><div>${esc(h)}</div><button class="btn sm" data-h="${esc(h)}">Entfernen</button></div>`).join('')
    : '<div class="pad muted small">Keine Ausnahmen.</div>';
  $$('#allow-list [data-h]').forEach(b => b.onclick = () => set('adblockAllow', list.filter(x => x !== b.dataset.h)).then(renderAllow));
}
$('#adblock-update').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Lädt …';
  try { await kern.call('adblock-update'); toast('Filterlisten aktualisiert'); } catch (err) { toast('Fehler: ' + err.message); }
  e.target.disabled = false; e.target.textContent = 'Jetzt aktualisieren';
};

// ---------------- Datenschutz ----------------
$$('[data-clear]').forEach(b => b.onclick = async () => {
  if (b.dataset.clear === 'clear-cookies' && !confirm('Alle Cookies und Website-Daten löschen? Du wirst auf den meisten Seiten abgemeldet.')) return;
  await kern.call(b.dataset.clear); toast('Gelöscht');
});
$('#reset-all').onclick = async () => { if (confirm('Alle Einstellungen auf Standard zurücksetzen? Passwörter und Lesezeichen bleiben.')) { S = await kern.call('reset'); render(); } };

// ---------------- Über ----------------
async function loadAbout() {
  const i = await kern.call('info');
  $('#about-info').innerHTML = `<p><b>Kernel</b> ${esc(i.version)}</p>
    <p class="muted small">Chromium ${esc(i.chrome)} · Electron ${esc(i.electron)} · Node ${esc(i.node)}</p>
    <p class="muted small">Aktiver Leistungsmodus: ${i.perfModeActive === 'optimized' ? 'Turbo' : 'Normal'} · Passwort-Verschlüsselung: ${i.encryption ? 'aktiv (Windows DPAPI)' : 'NICHT verfügbar'}</p>
    <p class="muted small">Datenordner: <code>${esc(i.userData)}</code></p>`;
}

// ---------------- Start ----------------
document.addEventListener('kern-settings', (e) => {
  S = e.detail;
  if (startPerfMode === null) startPerfMode = S.performanceMode;
  if (startProcLimit === null) startProcLimit = S.maxRendererProcesses;
  render();
});
bind();
(async () => {
  S = await kern.call('settings');
  const i = await kern.call('info');
  startPerfMode = i.perfModeActive;
  if (startProcLimit === null) startProcLimit = S.maxRendererProcesses;
  render();
  route();
})();

// ---------------- Standardbrowser ----------------
async function loadDefault() {
  const r = await kern.call('default-browser').catch(() => null);
  if (!r) return;
  $('#default-state').textContent = r.isDefault ? 'Kernel ist dein Standardbrowser. Links aus anderen Programmen öffnen sich hier.'
    : 'Links aus Discord, Mails usw. öffnen sich noch in einem anderen Browser.';
  $('#make-default').hidden = r.isDefault;
}
$('#make-default').onclick = async () => {
  try {
    await kern.call('make-default');
    $('#default-state').textContent = 'Windows-Einstellungen sind offen: bei „Webbrowser“ bzw. bei HTTP und HTTPS „Kernel“ auswählen.';
    setTimeout(loadDefault, 15000);
  } catch (e) { $('#default-state').textContent = 'Nicht möglich: ' + String(e.message || e).replace(/^.*Error: /, ''); }
};
window.addEventListener('focus', () => { if (location.hash === '' || location.hash === '#general') loadDefault(); });

// ---------------- Erweiterungen ----------------
function renderExt(list) {
  $('#ext-list').innerHTML = list.length ? list.map(e => `<div class="opt" data-id="${esc(e.storeId)}">
      <div class="row" style="gap:12px">${e.icon ? `<img src="${esc(e.icon)}" width="24" height="24" alt="">` : ''}<div><b>${esc(e.name)}</b><p class="muted small">Version ${esc(e.version || '?')}</p></div></div>
      <div class="row">${e.options ? '<button class="btn sm" data-a="options">Optionen</button>' : ''}<button class="btn sm danger" data-a="remove">Entfernen</button>
      <input type="checkbox" class="switch" data-a="toggle" ${e.enabled ? 'checked' : ''}></div></div>`).join('')
    : '<div class="pad muted">Noch keine Erweiterungen installiert.</div>';
  $$('#ext-list [data-a]').forEach(el => {
    const id = el.closest('[data-id]').dataset.id;
    if (el.dataset.a === 'toggle') el.onchange = async () => renderExt(await kern.call('ext-enable', id, el.checked));
    if (el.dataset.a === 'remove') el.onclick = async () => { if (confirm('Erweiterung entfernen?')) renderExt(await kern.call('ext-remove', id)); };
    if (el.dataset.a === 'options') el.onclick = () => kern.call('ext-options', id);
  });
}
async function loadExt() { renderExt(await kern.call('ext-list')); }
$('#ext-add').onclick = async () => {
  const v = $('#ext-url').value.trim(); if (!v) return;
  $('#ext-add').disabled = true; $('#ext-result').textContent = 'Wird installiert …';
  try { const r = await kern.call('ext-install', v); $('#ext-result').textContent = `${r.name} ist installiert.`; $('#ext-url').value = ''; loadExt(); }
  catch (e) { $('#ext-result').textContent = String(e.message || e).replace(/^.*Error: /, ''); }
  $('#ext-add').disabled = false;
};
$('#ext-store').onclick = () => kern.call('open', 'https://chromewebstore.google.com/');

// ---------------- Updates ----------------
$('#upd-check').onclick = async () => {
  const st = $('#upd-state'); $('#upd-install').hidden = true;
  st.textContent = 'Suche …'; $('#upd-check').disabled = true;
  try {
    const r = await kern.call('update-check');
    if (!r.configured) st.textContent = `Version ${r.current}. Es ist noch keine Update-Quelle eingerichtet.`;
    else if (r.available) { st.textContent = `Neue Version ${r.latest} verfügbar (du hast ${r.current}).`; $('#upd-install').hidden = false; }
    else st.textContent = `Kernel ist aktuell (Version ${r.current}).`;
  } catch (e) { st.textContent = String(e.message || e).replace(/^.*Error: /, ''); }
  $('#upd-check').disabled = false;
};
$('#upd-install').onclick = async () => {
  $('#upd-install').disabled = true; $('#upd-state').textContent = 'Lädt Update …';
  try { await kern.call('update-install'); $('#upd-state').textContent = 'Kernel startet gleich neu …'; }
  catch (e) { $('#upd-state').textContent = String(e.message || e).replace(/^.*Error: /, ''); $('#upd-install').disabled = false; }
};

// Kernel – settings page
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
const fmtMB = (kb) => (kb / 1024).toLocaleString('en-US', { maximumFractionDigits: 0 }) + ' MB';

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

// ---------------- Bind settings ----------------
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
  $('#dl-folder-label').textContent = S.downloadFolder || 'Default downloads folder';
}

function bind() {
  $('#debloat').onclick = async () => {
    const b = $('#debloat'); b.disabled = true; b.textContent = 'Debloating …';
    try {
      const r = await kern.call('debloat');
      const parts = [`${r.ramMB} MB memory freed`, `${r.diskMB} MB background data removed`];
      if (r.slept) parts.push(`${r.slept} tab${r.slept > 1 ? 's' : ''} put to sleep`);
      if (r.sniffOff) parts.push('automatic media search turned off');
      $('#debloat-result').textContent = 'Done: ' + parts.join(' · ') + '.';
    } catch (e) { $('#debloat-result').textContent = 'Something went wrong: ' + (e.message || e); }
    finally { b.disabled = false; b.textContent = 'Debloat now'; }
  };
  const net = () => kern.call('net-status').then(n => { if (n) $('#net-note').textContent = (n.rtt ? `Now: ~${n.rtt} ms latency, ${n.downlink} Mbit/s` : 'Now: measuring …') + (n.slow ? ' – active.' : '.'); }).catch(() => {});
  net(); setInterval(net, 5000);
  kern.call('hw').then(h => { if (h) $('#hw-note').textContent = `This computer: ${h.mem} GB memory, ${h.cores} cores${h.lowEnd ? ' – Old PC is recommended.' : '.'}`; }).catch(() => {});
  $('#customize-toolbar').onclick = () => kern.call('customize-toolbar');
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
  // accent colors: calm, not loud
  const colors = ['#8b7cf6', '#3b82c4', '#2f9d84', '#6b7a8f', '#c2410c', '#d9485f', '#65a30d', '#a1a1aa'];
  const box = $('#accents');
  colors.forEach(c => {
    const b = document.createElement('button');
    b.className = 'swatch'; b.style.background = c; b.dataset.c = c; b.title = c;
    b.onclick = () => set('accent', c);
    box.insertBefore(b, box.lastElementChild);
  });
}

// ---------------- Performance ----------------
async function loadMemory() {
  const m = await kern.call('memory');
  $('#mem-total').textContent = 'Kernel is using ' + fmtMB(m.totalKB);
  const sleeping = m.tabs.filter(t => t.sleeping).length;
  $('#mem-sub').textContent = `${m.processes} processes · ${m.tabs.length} tabs, ${sleeping} asleep`;
  $('#mem-list').innerHTML = m.tabs.sort((a, b) => b.memKB - a.memKB).map(t => `
    <div class="mem-row"><span class="t" title="${esc(t.url)}">${esc(t.title)}</span>
    ${t.active ? '<span class="tag">active</span>' : ''}${t.sleeping ? '<span class="tag">asleep</span>' : ''}
    <span class="m">${t.sleeping ? '0 MB' : t.memKB ? fmtMB(t.memKB) : '–'}</span></div>`).join('');
}
$('#mem-refresh').onclick = loadMemory;
$('#sleep-all').onclick = async () => { const n = await kern.call('sleep-all'); toast(n + ' tabs put to sleep'); setTimeout(loadMemory, 600); };
$('#restart').onclick = () => kern.call('restart');

// ---------------- Downloads ----------------
async function loadDlInfo() { const i = await kern.call('info'); $('#dl-folder-label').textContent = S.downloadFolder || i.downloads; }
$('#pick-folder').onclick = async () => { const f = await kern.call('pick-folder'); if (f) { await set('downloadFolder', f); } };
$('#reset-folder').onclick = async () => { await set('downloadFolder', ''); loadDlInfo(); };

// ---------------- yt-dlp ----------------
async function loadYtDlp() {
  const s = await kern.call('ytdlp-status');
  $('#ytdlp-state').textContent = s.ytDlp ? 'Installed: ' + s.ytDlp : 'Not installed. Needed for YouTube & co. (free open-source tool, about 18 MB, from GitHub).';
  $('#ytdlp-install').hidden = !!s.ytDlp;
  $('#ytdlp-update').hidden = !s.ytDlp;
  $('#ffmpeg-state').textContent = s.ffmpeg
    ? 'Found: ' + s.ffmpeg + ' – best quality (separate video + audio) and MP3 conversion available.'
    : 'Not found. Without ffmpeg, yt-dlp downloads the best file that already has video and audio together (usually up to 720p). Install it e.g. with: winget install ffmpeg';
}
$('#ytdlp-install').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Downloading …';
  try { await kern.call('ytdlp-install'); toast('yt-dlp installed'); }
  catch (err) { toast('Error: ' + err.message); }
  e.target.disabled = false; e.target.textContent = 'Install';
  loadYtDlp();
};
$('#ytdlp-update').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Checking …';
  const r = await kern.call('ytdlp-update').catch(err => err.message);
  toast(r || 'Done'); e.target.disabled = false; e.target.textContent = 'Update';
};
$('#ytdlp-pick').onclick = async () => { const f = await kern.call('pick-file', [{ name: 'Program', extensions: ['exe'] }]); if (f) { await set('ytDlpPath', f); loadYtDlp(); } };

// ---------------- Passwords ----------------
let passwords = [];
const revealed = new Set();
async function loadPasswords() {
  passwords = await kern.call('pw-list');
  renderPasswords();
  const never = await kern.call('never-list');
  $('#never-count').textContent = never.length;
  $('#never-list').innerHTML = never.map(h => `<div class="never-row"><span>${esc(h)}</span><button class="btn sm" data-h="${esc(h)}">Remove</button></div>`).join('') || '<p class="muted small">None.</p>';
  $$('#never-list [data-h]').forEach(b => b.onclick = async () => { await kern.call('never-remove', b.dataset.h); loadPasswords(); });
}
function renderPasswords() {
  const q = $('#pw-search').value.trim().toLowerCase();
  const list = passwords.filter(p => !q || p.origin.toLowerCase().includes(q) || p.username.toLowerCase().includes(q) || (p.note || '').toLowerCase().includes(q));
  $('#pw-count').textContent = passwords.length ? `${passwords.length} saved passwords` + (q ? ` · ${list.length} matches` : '') : '';
  const box = $('#pw-list');
  if (!list.length) { box.innerHTML = `<div class="pad muted">${passwords.length ? 'No matches.' : 'No passwords yet. Import them from your old browser under “Import data”.'}</div>`; return; }
  box.innerHTML = `<div class="pw pw-head"><span></span><span>Website</span><span>Username</span><span>Password</span><span></span></div>` +
    list.map(p => {
      const h = host(p.origin);
      const show = revealed.has(p.id);
      return `<div class="pw" data-id="${p.id}">
        <div class="fav"><img src="${esc(p.origin)}/favicon.ico" alt="" data-l="${esc(h[0]?.toUpperCase() || '?')}"></div>
        <div class="site" title="${esc(p.origin)}">${esc(h)}${p.note ? `<div class="muted small" style="font-weight:400">${esc(p.note)}</div>` : ''}</div>
        <div class="user" title="${esc(p.username)}">${esc(p.username) || '<span class="muted">–</span>'}</div>
        <div class="pass">${show ? esc(p.password) : '••••••••••'}</div>
        <div class="acts">
          <button class="ib" data-a="reveal" title="${show ? 'Hide' : 'Show'}">${svg(show ? 'eyeOff' : 'eye')}</button>
          <button class="ib" data-a="copy" title="Copy password (cleared from the clipboard after 30 s)">${svg('copy')}</button>
          <button class="ib" data-a="copyuser" title="Copy username">${svg('copy')}</button>
          <button class="ib" data-a="open" title="Open site">${svg('open')}</button>
          <button class="ib" data-a="edit" title="Edit">${svg('edit')}</button>
          <button class="ib" data-a="delete" title="Delete">${svg('trash')}</button>
        </div></div>`;
    }).join('');
  $$('.pw .fav img', box).forEach(img => img.onerror = () => { img.parentElement.textContent = img.dataset.l; });
  $$('.pw[data-id] .ib', box).forEach(b => b.onclick = () => pwAction(b.closest('.pw').dataset.id, b.dataset.a));
}
async function pwAction(id, a) {
  const p = passwords.find(x => x.id === id); if (!p) return;
  if (a === 'reveal') { revealed.has(id) ? revealed.delete(id) : revealed.add(id); renderPasswords(); }
  if (a === 'copy') { await kern.call('copy', p.password, true); toast('Password copied'); }
  if (a === 'copyuser') { await kern.call('copy', p.username); toast('Username copied'); }
  if (a === 'open') kern.call('open', p.origin);
  if (a === 'edit') openModal(p);
  if (a === 'delete' && confirm(`Delete password for ${host(p.origin)} (${p.username || 'no name'})?`)) { await kern.call('pw-delete', id); loadPasswords(); toast('Deleted'); }
}
$('#pw-search').addEventListener('input', renderPasswords);
$('#pw-add').onclick = () => openModal(null);
$('#pw-import').onclick = () => importPasswords($('#pw-count'));
$('#pw-export').onclick = async () => { const f = await kern.call('pw-export'); if (f) toast('Exported to ' + f); };
$('#pw-delete-all').onclick = async () => {
  if (!passwords.length) return;
  if (confirm(`Really delete all ${passwords.length} passwords? This can't be undone.`)) { await kern.call('pw-delete-all'); loadPasswords(); }
};

let editing = null;
function openModal(p) {
  editing = p;
  $('#m-title').textContent = p ? 'Edit password' : 'Add password';
  $('#m-origin').value = p?.origin || '';
  $('#m-user').value = p?.username || '';
  $('#m-pass').value = p?.password || '';
  $('#m-note').value = p?.note || '';
  $('#m-pass').type = 'password'; $('#m-show').textContent = 'Show';
  $('#modal').hidden = false;
  (p ? $('#m-pass') : $('#m-origin')).focus();
}
$('#m-show').onclick = () => { const f = $('#m-pass'); f.type = f.type === 'password' ? 'text' : 'password'; $('#m-show').textContent = f.type === 'password' ? 'Show' : 'Hide'; };
$('#m-gen').onclick = () => {
  const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*-_+=?';
  const a = new Uint32Array(20); crypto.getRandomValues(a);
  $('#m-pass').value = [...a].map(n => chars[n % chars.length]).join('');
  $('#m-pass').type = 'text'; $('#m-show').textContent = 'Hide';
};
$('#m-cancel').onclick = () => { $('#modal').hidden = true; };
$('#modal').addEventListener('keydown', e => { if (e.key === 'Escape') $('#modal').hidden = true; });
$('#m-ok').onclick = async () => {
  let origin = $('#m-origin').value.trim();
  if (!origin) return $('#m-origin').focus();
  if (!/^https?:\/\//i.test(origin)) origin = 'https://' + origin;
  try { new URL(origin); } catch { toast('Invalid website'); return; }
  await kern.call('pw-upsert', { id: editing?.id, origin, username: $('#m-user').value, password: $('#m-pass').value, note: $('#m-note').value });
  $('#modal').hidden = true;
  toast('Saved');
  loadPasswords();
};

async function importPasswords(resultEl) {
  try {
    const r = await kern.call('pw-import');
    if (!r) return;
    const msg = `${r.total} entries read · ${r.added} new · ${r.updated} updated. Now delete the CSV file: ${r.file}`;
    resultEl.textContent = msg; resultEl.classList.remove('err');
    toast('Import done');
    if (location.hash === '#passwords') loadPasswords();
  } catch (e) { resultEl.textContent = 'Error: ' + e.message.replace(/^Error invoking remote method 'page': (Error: )?/, ''); resultEl.classList.add('err'); }
}
$('#imp-pw').onclick = () => importPasswords($('#imp-pw-result'));

// ---------------- Import from other browsers ----------------
async function loadProfiles() {
  const list = await kern.call('import-sources');
  const box = $('#sources');
  if (!list.length) { box.innerHTML = '<div class="group"><div class="pad muted">No other browser found (Chrome, Brave, Edge, Opera, Vivaldi, Firefox …).</div></div>'; return; }
  const item = (k, label, n) => n ? `<label class="imp-chk"><input type="checkbox" data-k="${k}" checked> ${label} <span class="muted">${n}</span></label>` : '';
  box.innerHTML = list.map((p, i) => {
    const has = p.passwords || p.bookmarks || p.history || p.tiles;
    return `<div class="group imp-src${has ? '' : ' empty'}">
      <div class="opt"><div><b>${esc(p.browser)}</b><p class="muted small">Profile: ${esc(p.profile)}</p></div>
        ${has ? `<button class="btn primary" data-go="${i}">Import</button>` : '<span class="muted small">No data found</span>'}</div>
      ${has ? `<div class="pad imp-row">${item('passwords', 'Passwords', p.passwords)}${item('bookmarks', 'Bookmarks', p.bookmarks)}${item('history', 'History', p.history)}${item('tiles', 'Shortcuts', p.tiles)}</div>` : ''}
    </div>`;
  }).join('');
  $$('#sources [data-go]').forEach(b => b.onclick = async () => {
    const card = b.closest('.imp-src');
    const src = list[b.dataset.go];
    const what = {};
    $$('[data-k]', card).forEach(c => what[c.dataset.k] = c.checked);
    b.disabled = true; b.textContent = 'Importing …';
    try {
      const r = await kern.call('import-browser', src.dir, what);
      const parts = [];
      if (what.passwords) parts.push(`${r.passwords} new passwords${r.updated ? `, ${r.updated} updated` : ''}`);
      if (what.bookmarks) parts.push(`${r.bookmarks} bookmarks`);
      if (what.history) parts.push(`${r.history} history entries`);
      if (what.tiles) parts.push(`${r.tiles} shortcuts`);
      let msg = `${src.browser}: ${parts.join(' · ')}.`;
      if (r.locked) msg += ` ${src.browser} additionally locked ${r.locked} passwords – please export those as CSV and import them below.`;
      if (r.errors.length) msg += ' ' + r.errors.join(' ');
      $('#imp-result').textContent = msg;
      b.textContent = 'Imported ✓';
    } catch (e) { $('#imp-result').textContent = 'Error: ' + e.message; b.textContent = 'Import'; }
    b.disabled = false;
  });
}
$('#imp-html').onclick = async () => {
  const r = await kern.call('import-bookmarks', 'html');
  if (r) $('#imp-bm-result').textContent = `${r.found} bookmarks found · ${r.added} newly added.`;
};

// ---------------- Bookmarks ----------------
let bms = [];
async function loadBookmarks() { bms = await kern.call('bookmarks'); renderBookmarks(); }
function renderBookmarks() {
  const q = $('#bm-search').value.trim().toLowerCase();
  const list = bms.filter(b => !q || b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q) || (b.folder || '').toLowerCase().includes(q));
  $('#bm-list').innerHTML = list.length ? list.map(b => `<div class="bm-row" data-id="${b.id}">
    <div class="t"><div>${esc(b.title)}</div><div class="u">${esc(b.url)}</div></div>
    ${b.folder ? `<span class="folder">${esc(b.folder)}</span>` : ''}
    <button class="ib" data-a="open" title="Open">${svg('open')}</button>
    <button class="ib" data-a="edit" title="Rename">${svg('edit')}</button>
    <button class="ib" data-a="delete" title="Delete">${svg('trash')}</button></div>`).join('')
    : `<div class="pad muted">${bms.length ? 'No matches.' : 'No bookmarks yet. Click the star in the address bar or import them.'}</div>`;
  $$('#bm-list .ib').forEach(btn => btn.onclick = async () => {
    const b = bms.find(x => x.id === btn.closest('.bm-row').dataset.id);
    if (btn.dataset.a === 'open') kern.call('open', b.url);
    if (btn.dataset.a === 'delete') { await kern.call('bm-delete', b.id); loadBookmarks(); }
    if (btn.dataset.a === 'edit') {
      const row = btn.closest('.bm-row');
      row.innerHTML = `<input type="text" class="grow" value="${esc(b.title)}"><input type="text" class="grow" value="${esc(b.url)}"><input type="text" style="width:120px" placeholder="Folder" value="${esc(b.folder)}"><button class="btn sm primary">OK</button>`;
      const [t, u, f] = $$('input', row);
      $('button', row).onclick = async () => { await kern.call('bm-update', b.id, { title: t.value, url: u.value, folder: f.value }); loadBookmarks(); };
      t.focus();
    }
  });
}
$('#bm-search').addEventListener('input', renderBookmarks);

// ---------------- Ad blocker ----------------
function renderAllow() {
  const list = S.adblockAllow || [];
  $('#allow-list').innerHTML = list.length
    ? list.map(h => `<div class="opt"><div>${esc(h)}</div><button class="btn sm" data-h="${esc(h)}">Remove</button></div>`).join('')
    : '<div class="pad muted small">No exceptions.</div>';
  $$('#allow-list [data-h]').forEach(b => b.onclick = () => set('adblockAllow', list.filter(x => x !== b.dataset.h)).then(renderAllow));
}
$('#adblock-update').onclick = async (e) => {
  e.target.disabled = true; e.target.textContent = 'Loading …';
  try { await kern.call('adblock-update'); toast('Filter lists updated'); } catch (err) { toast('Error: ' + err.message); }
  e.target.disabled = false; e.target.textContent = 'Update now';
};

// ---------------- Privacy ----------------
$$('[data-clear]').forEach(b => b.onclick = async () => {
  if (b.dataset.clear === 'clear-cookies' && !confirm('Delete all cookies and site data? You will be signed out of most sites.')) return;
  await kern.call(b.dataset.clear); toast('Cleared');
});
$('#reset-all').onclick = async () => { if (confirm('Reset all settings to default? Passwords and bookmarks stay.')) { S = await kern.call('reset'); render(); } };

// ---------------- About ----------------
async function loadAbout() {
  const i = await kern.call('info');
  $('#about-info').innerHTML = `<p><b>Kernel</b> ${esc(i.version)}</p>
    <p class="muted small">Chromium ${esc(i.chrome)} · Electron ${esc(i.electron)} · Node ${esc(i.node)}</p>
    <p class="muted small">Active performance mode: ${i.perfModeActive === 'optimized' ? 'Turbo' : 'Normal'} · Password encryption: ${i.encryption ? 'active (Windows DPAPI)' : 'NOT available'}</p>
    <p class="muted small">Data folder: <code>${esc(i.userData)}</code></p>`;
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

// ---------------- Default browser ----------------
async function loadDefault() {
  const r = await kern.call('default-browser').catch(() => null);
  if (!r) return;
  $('#default-state').textContent = r.isDefault ? 'Kernel is your default browser. Links from other programs open here.'
    : 'Links from Discord, emails etc. still open in another browser.';
  $('#make-default').hidden = r.isDefault;
}
$('#make-default').onclick = async () => {
  try {
    await kern.call('make-default');
    $('#default-state').textContent = 'Windows Settings is open: choose “Kernel” under “Web browser” or for HTTP and HTTPS.';
    setTimeout(loadDefault, 15000);
  } catch (e) { $('#default-state').textContent = 'Not possible: ' + String(e.message || e).replace(/^.*Error: /, ''); }
};
window.addEventListener('focus', () => { if (location.hash === '' || location.hash === '#general') loadDefault(); });

// ---------------- Extensions ----------------
function renderExt(list) {
  $('#ext-list').innerHTML = list.length ? list.map(e => `<div class="opt" data-id="${esc(e.storeId)}">
      <div class="row" style="gap:12px">${e.icon ? `<img src="${esc(e.icon)}" width="24" height="24" alt="">` : ''}<div><b>${esc(e.name)}</b><p class="muted small">Version ${esc(e.version || '?')}</p></div></div>
      <div class="row">${e.options ? '<button class="btn sm" data-a="options">Options</button>' : ''}<button class="btn sm danger" data-a="remove">Remove</button>
      <input type="checkbox" class="switch" data-a="toggle" ${e.enabled ? 'checked' : ''}></div></div>`).join('')
    : '<div class="pad muted">No extensions installed yet.</div>';
  $$('#ext-list [data-a]').forEach(el => {
    const id = el.closest('[data-id]').dataset.id;
    if (el.dataset.a === 'toggle') el.onchange = async () => renderExt(await kern.call('ext-enable', id, el.checked));
    if (el.dataset.a === 'remove') el.onclick = async () => { if (confirm('Remove extension?')) renderExt(await kern.call('ext-remove', id)); };
    if (el.dataset.a === 'options') el.onclick = () => kern.call('ext-options', id);
  });
}
async function loadExt() { renderExt(await kern.call('ext-list')); }
$('#ext-add').onclick = async () => {
  const v = $('#ext-url').value.trim(); if (!v) return;
  $('#ext-add').disabled = true; $('#ext-result').textContent = 'Installing …';
  try { const r = await kern.call('ext-install', v); $('#ext-result').textContent = `${r.name} is installed.`; $('#ext-url').value = ''; loadExt(); }
  catch (e) { $('#ext-result').textContent = String(e.message || e).replace(/^.*Error: /, ''); }
  $('#ext-add').disabled = false;
};
$('#ext-store').onclick = () => kern.call('open', 'https://chromewebstore.google.com/');

// ---------------- Updates ----------------
$('#upd-check').onclick = async () => {
  const st = $('#upd-state'); $('#upd-install').hidden = true;
  st.textContent = 'Checking …'; $('#upd-check').disabled = true;
  try {
    const r = await kern.call('update-check');
    if (!r.configured) st.textContent = `Version ${r.current}. No update source is set up yet.`;
    else if (r.available) { st.textContent = `New version ${r.latest} available (you have ${r.current}).`; $('#upd-install').hidden = false; }
    else st.textContent = `Kernel is up to date (version ${r.current}).`;
  } catch (e) { st.textContent = String(e.message || e).replace(/^.*Error: /, ''); }
  $('#upd-check').disabled = false;
};
$('#upd-install').onclick = async () => {
  $('#upd-install').disabled = true; $('#upd-state').textContent = 'Downloading update …';
  try { await kern.call('update-install'); $('#upd-state').textContent = 'Kernel is about to restart …'; }
  catch (e) { $('#upd-state').textContent = String(e.message || e).replace(/^.*Error: /, ''); $('#upd-install').disabled = false; }
};

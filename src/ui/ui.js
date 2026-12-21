// Kernel – browser UI
const $ = (s) => document.querySelector(s);
const api = window.kern;
let settings = {};
let bookmarks = [];
let state = { tabs: [], activeId: null, active: null };
let panel = null; // 'downloads' | 'media' | null
const downloads = new Map();
let mediaFilter = 'video';
const MEDIA_MAX = 10; // per category, best first
let addressDirty = false;
const addr = document.getElementById('address');

// ---------------- Helpers ----------------
function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toLocaleString('en-US', { maximumFractionDigits: n < 10 && i > 0 ? 1 : 0 }) + ' ' + u[i];
}
function fmtTime(s) {
  if (!isFinite(s) || s <= 0) return '';
  if (s < 60) return Math.ceil(s) + ' s';
  if (s < 3600) return Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
  return Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min';
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } }
function prettyUrl(u) {
  if (!u) return '';
  if (u.startsWith('kernel://newtab')) return '';
  if (u.startsWith('kernel://error')) { try { return new URL(u).searchParams.get('url') || u; } catch {} }
  return u;
}

// ---------------- Theme / appearance ----------------
const darkMq = matchMedia('(prefers-color-scheme: dark)');
function applySettings(s) {
  settings = s;
  const root = document.documentElement;
  const dark = s.theme === 'dark' || (s.theme === 'system' && darkMq.matches);
  // own frame colour: the shades for tabs, address bar and borders are mixed from it, text black or white by brightness
  const fc = /^#[0-9a-f]{6}$/i.test(s.frameColor || '') ? s.frameColor : '';
  const n = fc ? parseInt(fc.slice(1), 16) : 0, light = fc && (0.299 * (n >> 16) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) > 150;
  root.dataset.theme = fc ? (light ? 'light' : 'dark') : dark ? 'dark' : 'light';
  const mix = (pct) => `color-mix(in srgb, ${fc} ${100 - pct}%, ${light ? '#000' : '#fff'})`;
  for (const [k, v] of [['--bg', fc], ['--surface', fc], ['--tab-on', fc && mix(14)], ['--omni', fc && mix(8)], ['--omni-hover', fc && mix(12)],
    ['--field', fc && mix(4)], ['--border', fc && mix(18)]]) v ? root.style.setProperty(k, v) : root.style.removeProperty(k);
  root.dataset.perf = s.performanceMode || 'optimized';
  root.dataset.material = ['mica', 'acrylic'].includes(s.frameMaterial) ? s.frameMaterial : 'none';
  // own CSS for the browser frame (advanced customizing)
  let uc = document.getElementById('user-css');
  if (!uc) { uc = document.createElement('style'); uc.id = 'user-css'; document.head.appendChild(uc); }
  if (uc.textContent !== (s.customCssBrowser || '')) uc.textContent = s.customCssBrowser || '';
  root.style.setProperty('--accent', s.accent);
  const tb = s.toolbar || {};
  $('#media-btn').dataset.off = tb.media === false ? '1' : '';
  for (const [id, on] of Object.entries(toolbarShown(s))) {
    const el = $('#' + id);
    el.classList.toggle('is-off', !on);
    if (id !== 'media-btn') el.hidden = !on && !customizing;
  }
  applyLayout(s);
  api.call('engine').then(setEngine);
  renderBookmarks();
  if (state.active) renderToolbar();
  reportLayout();
}
darkMq.addEventListener('change', () => applySettings(settings));

// search engine icon in the address bar
function setEngine(e) {
  $('#engine-btn img').src = e.icon;
  $('#engine-btn').title = 'Searching with ' + e.name + ' – click to change';
  addr.placeholder = 'Search with ' + e.name + ' or enter address';
}
function updateSearching() {
  const a = state.active;
  const empty = !a || a.url.startsWith('kernel://newtab');
  $('#omnibox').classList.toggle('searching', empty || document.activeElement === addr);
}
$('#engine-btn').addEventListener('mousedown', (e) => e.preventDefault());
$('#engine-btn').onclick = () => api.call('engine-menu');

// ---------------- Layout: where tabs and toolbar sit ----------------
// toolbar items that can be moved (data-tb) and which of them can be hidden (setting key)
const TB_ITEMS = ['back', 'forward', 'reload', 'home', 'omnibox', 'media-btn', 'ext-btn', 'pw-btn', 'shot-btn', 'link-btn', 'dl-btn', 'menu-btn'];
const TB_TOGGLE = { 'home': 'showHomeButton', 'media-btn': 'toolbar.media', 'ext-btn': 'toolbar.extensions', 'pw-btn': 'toolbar.passwords',
  'shot-btn': 'toolbar.screenshot', 'link-btn': 'toolbar.copyLink', 'dl-btn': 'toolbar.downloads' };
function toolbarShown(s) {
  const tb = s.toolbar || {};
  return { 'home': !!s.showHomeButton, 'media-btn': tb.media !== false, 'ext-btn': tb.extensions !== false, 'pw-btn': tb.passwords !== false,
    'shot-btn': tb.screenshot !== false, 'link-btn': tb.copyLink !== false, 'dl-btn': tb.downloads !== false };
}
for (const id of TB_ITEMS) $('#' + id).dataset.tb = id;
let customizing = false;
function applyLayout(s) {
  const root = document.documentElement;
  const tabsPos = ['left', 'right'].includes(s.tabsPosition) ? s.tabsPosition : 'top';
  const toolPos = s.toolbarPosition === 'bottom' ? 'bottom' : 'top';
  root.dataset.tabs = tabsPos;
  root.dataset.toolbar = toolPos;
  root.dataset.density = s.density === 'compact' ? 'compact' : 'normal';
  const chrome = $('#chrome'), tabbar = $('#tabbar'), toolbar = $('#toolbar'), side = $('#sidebar');
  if (tabsPos === 'top') { if (tabbar.parentElement !== chrome) chrome.insertBefore(tabbar, $('#titlebar').nextSibling); }
  else if (tabbar.parentElement !== side) side.appendChild(tabbar);
  side.hidden = tabsPos === 'top';
  if (toolPos === 'bottom') { if (toolbar.parentElement !== $('#bottombar')) $('#bottombar').appendChild(toolbar); }
  else if (toolbar.parentElement !== chrome) chrome.insertBefore(toolbar, tabbar.parentElement === chrome ? tabbar.nextSibling : $('#titlebar').nextSibling);
  $('#titlebar').hidden = !(tabsPos !== 'top' && toolPos === 'bottom');
  // button order
  const order = Array.isArray(s.toolbarOrder) && s.toolbarOrder.length ? s.toolbarOrder : TB_ITEMS;
  const ids = [...order.filter(id => TB_ITEMS.includes(id)), ...TB_ITEMS.filter(id => !order.includes(id))];
  for (const id of ids) toolbar.appendChild($('#' + id));
  renderCustomizeBar();
  fitTabs();
  reportLayout();
}

// ---------------- Report layout to the main process ----------------
function reportLayout() {
  const root = document.documentElement;
  const top = Math.round($('#chrome').getBoundingClientRect().height);
  const bottom = Math.round($('#bottombar').getBoundingClientRect().height);
  const sideW = $('#sidebar').hidden ? 0 : Math.round($('#sidebar').getBoundingClientRect().width);
  const left = root.dataset.tabs === 'left' ? sideW : 0;
  const rightSide = root.dataset.tabs === 'right' ? sideW : 0;
  root.style.setProperty('--chrome-h', top + 'px');
  root.style.setProperty('--bottom-h', bottom + 'px');
  const p = $('#panel');
  p.style.top = top + 'px'; p.style.bottom = bottom + 'px'; p.style.right = rightSide + 'px';
  const o = $('#omnibox').getBoundingClientRect();
  const first = $('#chrome').firstElementChild && [...$('#chrome').children].find(el => !el.hidden);
  const overlayH = first ? Math.round(first.getBoundingClientRect().height) : 38;
  api.call('layout', { top, bottom, left, right: rightSide + (panel ? 340 : 0), overlayH,
    omni: { x: Math.round(o.left), y: Math.round(o.top), w: Math.round(o.width), h: Math.round(o.height) } });
}
{ const ro = new ResizeObserver(reportLayout); ro.observe($('#chrome')); ro.observe($('#bottombar')); ro.observe($('#sidebar')); }

// ---------------- Customize mode ----------------
function setCustomizing(on) {
  customizing = !!on;
  document.documentElement.classList.toggle('customizing', customizing);
  $('#customizebar').hidden = !customizing;
  for (const id of TB_ITEMS) $('#' + id).draggable = customizing;
  if (!customizing) api.call('focus-page');
  applySettings(settings);
}
function renderCustomizeBar() {
  for (const seg of document.querySelectorAll('.cz-seg')) {
    const v = settings[seg.dataset.set] || seg.querySelector('button').dataset.v;
    seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
  }
}
function saveSetting(key, value) {
  const [a, b] = key.split('.');
  return api.call('set-settings', b ? { [a]: { ...(settings[a] || {}), [b]: value } } : { [key]: value });
}
document.querySelectorAll('.cz-seg').forEach(seg => seg.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (b) saveSetting(seg.dataset.set, b.dataset.v);
}));
$('#cz-done').onclick = () => setCustomizing(false);
$('#cz-reset').onclick = () => api.call('set-settings', { toolbarOrder: [], tabsPosition: 'top', toolbarPosition: 'top', density: 'normal' });
api.on('customize', (on) => setCustomizing(on !== false));
// in customize mode a click shows/hides a button instead of using it
$('#toolbar').addEventListener('click', (e) => {
  if (!customizing) return;
  e.preventDefault(); e.stopPropagation();
  const item = e.target.closest('[data-tb]');
  const key = item && TB_TOGGLE[item.dataset.tb];
  if (key) saveSetting(key, !toolbarShown(settings)[item.dataset.tb]);
}, true);
$('#toolbar').addEventListener('mousedown', (e) => { if (customizing && e.target.closest('#omnibox')) e.preventDefault(); }, true);
// drag & drop to reorder
let dragTb = null;
$('#toolbar').addEventListener('dragstart', (e) => {
  const item = e.target.closest && e.target.closest('[data-tb]');
  if (!customizing || !item) return;
  dragTb = item; item.classList.add('dragging-tb');
  e.dataTransfer.setData('kern/tb', item.dataset.tb); e.dataTransfer.effectAllowed = 'move';
});
const clearDrop = () => document.querySelectorAll('.drop-before, .drop-after').forEach(el => el.classList.remove('drop-before', 'drop-after'));
$('#toolbar').addEventListener('dragover', (e) => {
  if (!dragTb) return;
  e.preventDefault();
  const item = e.target.closest('[data-tb]');
  clearDrop();
  if (!item || item === dragTb) return;
  const r = item.getBoundingClientRect();
  item.classList.add(e.clientX < r.left + r.width / 2 ? 'drop-before' : 'drop-after');
});
$('#toolbar').addEventListener('drop', (e) => {
  if (!dragTb) return;
  e.preventDefault();
  const item = e.target.closest('[data-tb]');
  if (item && item !== dragTb) {
    const r = item.getBoundingClientRect();
    item.parentElement.insertBefore(dragTb, e.clientX < r.left + r.width / 2 ? item : item.nextSibling);
    saveSetting('toolbarOrder', [...$('#toolbar').querySelectorAll(':scope > [data-tb]')].map(el => el.dataset.tb));
  }
});
document.addEventListener('dragend', () => { if (dragTb) dragTb.classList.remove('dragging-tb'); dragTb = null; clearDrop(); });
// right-click on the toolbar background: layout menu
$('#toolbar').addEventListener('contextmenu', (e) => {
  if (e.target.closest('#omnibox')) return;
  e.preventDefault(); api.call('layout-menu');
});
$('#titlebar').addEventListener('contextmenu', (e) => { e.preventDefault(); api.call('layout-menu'); });
$('#tabbar').addEventListener('contextmenu', (e) => { if (e.target.closest('.tab, #newtab')) return; e.preventDefault(); api.call('layout-menu'); });

// ---------------- Tabs ----------------
function renderTabs() {
  const wrap = $('#tabs');
  const existing = new Map([...wrap.children].map(el => [Number(el.dataset.id), el]));
  const ids = new Set(state.tabs.map(t => t.id));
  for (const [id, el] of existing) if (!ids.has(id)) el.remove();

  state.tabs.forEach((t, i) => {
    let el = existing.get(t.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tab'; el.dataset.id = t.id; el.draggable = true; el.setAttribute('role', 'tab');
      el.innerHTML = '<span class="fav"></span><span class="title"></span><span class="snd icon-btn small" hidden></span><button class="close icon-btn small" data-icon="x" title="Close tab (Ctrl+W)"></button>';
      el.addEventListener('mousedown', (e) => { if (e.button === 0 && !e.target.closest('.close, .snd')) api.call('activate', t.id); });
      el.addEventListener('auxclick', (e) => { if (e.button === 1 && !el.classList.contains('pinned')) api.call('close', t.id); });
      el.addEventListener('contextmenu', (e) => { e.preventDefault(); api.call('tab-menu', t.id); });
      el.querySelector('.close').addEventListener('click', (e) => { e.stopPropagation(); api.call('close', t.id); });
      el.querySelector('.snd').addEventListener('click', (e) => { e.stopPropagation(); api.call('mute', t.id); });
      el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('kern/tab', String(t.id)); el.classList.add('dragging'); });
      el.addEventListener('dragend', () => el.classList.remove('dragging'));
      el.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('kern/tab')) e.preventDefault(); });
      el.addEventListener('drop', (e) => {
        const from = Number(e.dataTransfer.getData('kern/tab'));
        const to = state.tabs.findIndex(x => x.id === Number(el.dataset.id));
        if (from && to >= 0) api.call('move-tab', from, to);
      });
    }
    if (wrap.children[i] !== el) wrap.insertBefore(el, wrap.children[i] || null);
    // unchanged tab -> no DOM work (the tab list is sent many times while pages load)
    const sig = [t.id === state.activeId, t.sleeping, t.private, t.pinned, t.title, t.url, t.loading, t.favicon, t.audible, t.muted].join('\u0001');
    if (el._sig === sig) return;
    el._sig = sig;
    el.classList.toggle('active', t.id === state.activeId);
    el.classList.toggle('sleeping', t.sleeping);
    el.classList.toggle('private', !!t.private);
    el.classList.toggle('pinned', !!t.pinned);
    el.title = t.title + (t.sleeping ? '\n(asleep – saving memory)' : '');
    const title = t.url.startsWith('kernel://newtab') ? (t.private ? 'Private tab' : 'New tab') : (t.title || t.url);
    el.querySelector('.title').textContent = title;
    const fav = el.querySelector('.fav');
    const favKey = t.loading ? 'loading' : t.private && t.url.startsWith('kernel://') ? 'mask' : (t.favicon || (t.url.startsWith('kernel://') ? 'kern' : 'globe'));
    if (fav.dataset.key !== favKey) {
      fav.dataset.key = favKey;
      if (t.loading) fav.innerHTML = '<span class="spinner"></span>';
      else if (t.favicon) { fav.innerHTML = '<img alt="">'; const img = fav.querySelector('img'); img.onerror = () => { fav.innerHTML = icon('globe'); }; img.src = t.favicon; }
      else if (favKey === 'kern' && !t.url.startsWith('kernel://settings')) fav.innerHTML = '<img alt="" src="icon.png">';
      else fav.innerHTML = icon(favKey === 'mask' ? 'mask' : t.url.startsWith('kernel://settings') ? 'gear' : 'globe');
    }
    const snd = el.querySelector('.snd');
    snd.hidden = !(t.audible || t.muted);
    snd.dataset.icon = t.muted ? 'mute' : 'volume';
    snd.title = t.muted ? 'Unmute' : 'Mute';
  });
  applyIcons(wrap);
  fitTabs();
}
function fitTabs() {
  if (document.documentElement.dataset.tabs && document.documentElement.dataset.tabs !== 'top') {
    for (const el of $('#tabs').children) el.classList.remove('narrow');
    return;
  }
  const n = state.tabs.length || 1;
  const avail = $('#tabbar').clientWidth - 200;
  const w = Math.min(220, Math.max(36, avail / n));
  for (const el of $('#tabs').children) el.classList.toggle('narrow', w < 72);
}
window.addEventListener('resize', fitTabs);

// ---------------- Toolbar ----------------
function renderToolbar() {
  const a = state.active;
  if (!a) return;
  $('#back').disabled = !a.canBack;
  $('#forward').disabled = !a.canForward;
  const reload = $('#reload');
  reload.dataset.icon = a.loading ? 'stop' : 'reload';
  reload.title = a.loading ? 'Stop loading (Esc)' : 'Reload (F5)';
  applyIcons($('#toolbar'));
  // never touch the address bar while you're in it: pages like YouTube keep changing their address,
  // which used to drop the selection so typing got appended to the old URL
  if (document.activeElement !== addr) {
    const v = prettyUrl(a.url);
    if (addr.value !== v) addr.value = v;
    addressDirty = false;
  } else if (!addressDirty) {
    const v = prettyUrl(a.url);
    const all = addr.selectionStart === 0 && addr.selectionEnd === addr.value.length;
    if (addr.value !== v) { addr.value = v; if (all) addr.select(); }
  }
  const sec = $('#security');
  const internal = a.url.startsWith('kernel://');
  sec.dataset.icon = internal ? 'info' : a.secure ? 'lock' : 'unlock';
  sec.classList.toggle('insecure', !a.secure && !internal);
  sec.title = internal ? 'Internal page' : a.secure ? 'Connection is secure' : 'Connection is NOT secure';
  applyIcons($('#omnibox'));
  $('#private-badge').hidden = !a.private;
  const tr = a.translate || {};
  const tb = $('#translate-btn');
  tb.hidden = !(tr.offer || tr.on);
  tb.classList.toggle('on', !!tr.on);
  tb.title = tr.on ? 'Translated – click for options' : 'Translate this page';
  const at = state.tabs.find(x => x.id === state.activeId);
  $('#titlebar-text').textContent = a.url.startsWith('kernel://newtab') ? 'Kernel' : ((at && at.title) || prettyUrl(a.url) || 'Kernel');
  document.body.classList.toggle('is-private', !!a.private);
  $('#loadbar').classList.toggle('on', !!a.loading);
  const sh = $('#shield-btn');
  sh.hidden = internal; $('#media-btn').hidden = internal || $('#media-btn').dataset.off === '1';
  $('#omnibox .sep').hidden = internal;
  $('#link-btn').disabled = internal;
  $('#shot-btn').disabled = internal && !a.url.startsWith('kernel://settings');
  updateSearching();
  sh.dataset.icon = a.shield === 'on' ? 'shield' : 'shieldOff';
  sh.classList.toggle('dim', a.shield !== 'on');
  sh.title = a.shield === 'disabled' ? 'Ad blocker is off' : a.shield === 'off' ? 'Ad blocker off on this site' : `Ad blocker: ${a.blocked} blocked`;
  const bc = sh.querySelector('.count');
  bc.hidden = a.shield !== 'on' || !a.blocked; bc.textContent = a.blocked > 99 ? '99+' : a.blocked;
  applyIcons($('#toolbar'));
  $('#star').classList.toggle('on', a.bookmarked);
  $('#star').hidden = internal;
  $('#zoom-badge').textContent = a.zoom !== 100 ? a.zoom + ' %' : '';
  const c = $('#media-btn .count');
  c.hidden = !a.mediaCount; c.textContent = a.mediaCount > 99 ? '99+' : a.mediaCount;
  // password infobar
  const p = a.passwordPrompt;
  $('#infobar').hidden = !p;
  if (p) $('#info-text').textContent = (p.update ? 'Update password for ' : 'Save password for ') + p.host + (p.username ? ' (' + p.username + ')' : '') + '?';
  if (panel === 'media') renderMedia();
}

$('#newtab').onclick = async () => { await api.call('new-tab'); addr.focus(); };
$('#tabbar').addEventListener('dblclick', (e) => { if (e.target === $('#tabbar') || e.target.classList.contains('drag-space')) api.call('new-tab'); });
$('#back').onclick = () => api.call('back');
$('#forward').onclick = () => api.call('forward');
$('#reload').onclick = () => api.call(state.active?.loading ? 'stop' : 'reload');
$('#home').onclick = () => api.call('home');
$('#star').onclick = () => api.call('bookmark');
$('#zoom-badge').onclick = () => api.call('zoom', 0);
$('#menu-btn').onclick = () => api.call('main-menu');
$('#media-btn').onclick = () => togglePanel('media');
$('#shield-btn').onclick = () => api.call('shield-menu');
$('#newtab').addEventListener('contextmenu', (e) => { e.preventDefault(); api.call('new-private'); });

// short notices (screenshot saved etc.)
let noticeT = null;
function notice({ text, action, path, cmd, arg, ms }) {
  $('#notice-text').textContent = text;
  const b = $('#notice-action');
  b.hidden = !action; b.textContent = action || '';
  b.onclick = () => { if (cmd) api.call(cmd, arg); else if (path) api.call('show-file', path); hideNotice(); };
  $('#notice').hidden = false;
  clearTimeout(noticeT); noticeT = setTimeout(hideNotice, ms || 4000);
}
function hideNotice() { $('#notice').hidden = true; }
$('#notice-close').onclick = hideNotice;
$('#dl-btn').onclick = () => togglePanel('downloads');
$('#pw-btn').onclick = () => api.call('passwords');
$('#ext-btn').onclick = () => { const r = $('#ext-btn').getBoundingClientRect(); api.call('ext-menu', { x: r.left, y: r.top, w: r.width, h: r.height }); };
$('#shot-btn').onclick = () => api.call('screenshot');
$('#translate-btn').onclick = () => { const r = $('#translate-btn').getBoundingClientRect(); api.call('translate-menu', { x: r.left, y: r.top, w: r.width, h: r.height }); };
$('#link-btn').onclick = () => api.call('copy-link');
$('#bm-all').onclick = () => api.call('open-settings', 'bookmarks');

// address bar with inline completion from history + bookmarks
let suggestSeq = 0;
let addrBlurAt = 0;
addr.addEventListener('focus', () => {
  updateSearching();
  if (addressDirty && Date.now() - addrBlurAt < 500) return; // focus only came back briefly (suggestion window) -> don't select
  setTimeout(() => addr.select(), 0);
});
let lastTyped = '';
addr.addEventListener('input', async (e) => {
  addressDirty = true;
  lastTyped = addr.value;
  if (addr.value.trim()) api.call('suggest-open', addr.value); else api.call('suggest-hide');
  if (e.inputType && (e.inputType.startsWith('delete') || e.inputType === 'insertFromPaste')) return;
  const typed = addr.value;
  if (!typed || /\s/.test(typed) || addr.selectionStart !== typed.length) return;
  const seq = ++suggestSeq;
  const s = await api.call('suggest', typed);
  if (seq !== suggestSeq || addr.value !== typed || !s) return;
  const lower = typed.toLowerCase().replace(/^https?:\/\/(www\.)?/, '');
  if (!s.toLowerCase().startsWith(lower) || s.length <= lower.length) return;
  addr.value = typed + s.slice(lower.length);
  addr.setSelectionRange(typed.length, addr.value.length);
});
addr.addEventListener('keydown', async (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const v = await api.call('suggest-move', e.key === 'ArrowDown' ? 1 : -1);
    addr.value = v ?? lastTyped;
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (await api.call('suggest-go', e.altKey)) { addressDirty = false; return; }
    const v = addr.value.trim();
    if (!v) return;
    addressDirty = false;
    if (e.altKey) api.call('new-tab', v); else api.call('navigate', v);
  } else if (e.key === 'Escape') {
    api.call('suggest-hide');
    addressDirty = false;
    addr.value = prettyUrl(state.active?.url);
    api.call('focus-page');
  }
});
addr.addEventListener('blur', () => {
  addrBlurAt = Date.now();
  setTimeout(() => { if (document.activeElement !== addr) api.call('suggest-hide'); }, 180);
  updateSearching(); if (!addr.value.trim()) { addressDirty = false; addr.value = prettyUrl(state.active?.url); } });

// ---------------- Password infobar ----------------
$('#pw-save').onclick = () => api.call('pw-save', state.activeId);
$('#pw-never').onclick = () => api.call('pw-never', state.activeId);
$('#pw-dismiss').onclick = () => api.call('pw-dismiss', state.activeId);

// ---------------- Find on page ----------------
const findInput = $('#find-input');
function openFind() { $('#findbar').hidden = false; findInput.focus(); findInput.select(); if (findInput.value) api.call('find', findInput.value); }
function closeFind() { $('#findbar').hidden = true; $('#find-count').textContent = ''; api.call('find-stop'); api.call('focus-page'); }
findInput.addEventListener('input', () => { if (findInput.value) api.call('find', findInput.value); else { api.call('find-stop'); $('#find-count').textContent = ''; } });
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') api.call('find', findInput.value, !e.shiftKey, true);
  if (e.key === 'Escape') closeFind();
});
$('#find-next').onclick = () => findInput.value && api.call('find', findInput.value, true, true);
$('#find-prev').onclick = () => findInput.value && api.call('find', findInput.value, false, true);
$('#find-close').onclick = closeFind;

// ---------------- Bookmarks bar ----------------
function renderBookmarks() {
  const bar = $('#bookmarksbar');
  bar.hidden = !settings.showBookmarksBar || !bookmarks.length;
  if (bar.hidden) return;
  const root = bookmarks.filter(b => !b.folder).slice(0, 60);
  const folders = [...new Set(bookmarks.filter(b => b.folder).map(b => b.folder.split('/')[0]))];
  const items = $('#bm-items');
  items.innerHTML = '';
  for (const f of folders) {
    const el = document.createElement('button');
    el.className = 'bm'; el.innerHTML = icon('folder') + `<span>${esc(f)}</span>`;
    el.onclick = () => api.call('open-settings', 'bookmarks');
    el.title = f + ' – open in settings';
    items.appendChild(el);
  }
  for (const b of root) {
    const el = document.createElement('button');
    el.className = 'bm'; el.title = b.title + '\n' + b.url;
    el.innerHTML = `<img alt="" src="${esc(new URL(b.url).origin)}/favicon.ico"><span>${esc(b.title || hostOf(b.url))}</span>`;
    el.querySelector('img').onerror = function () { this.replaceWith(document.createRange().createContextualFragment(icon('globe'))); };
    el.onclick = (e) => api.call(e.ctrlKey ? 'open-url' : 'navigate', b.url, e.ctrlKey);
    el.onauxclick = (e) => { if (e.button === 1) api.call('open-url', b.url, true); };
    items.appendChild(el);
  }
}

// ---------------- Side panel ----------------
function togglePanel(name) {
  if (name === 'downloads-open') { if (panel !== 'downloads') name = 'downloads'; else return; }
  panel = panel === name ? null : name;
  $('#panel').hidden = !panel;
  $('#panel-downloads').hidden = panel !== 'downloads';
  $('#panel-media').hidden = panel !== 'media';
  $('#panel-title').textContent = panel === 'downloads' ? 'Downloads' : 'Media on this page';
  $('#dl-btn').classList.toggle('active-panel', panel === 'downloads');
  $('#media-btn').classList.toggle('active-panel', panel === 'media');
  if (panel === 'downloads') loadDownloads();
  api.call('media-panel', panel === 'media');
  if (panel === 'media') { api.call('media-scan'); renderMedia(); renderSniff(); }
  reportLayout();
}
$('#panel-close').onclick = () => togglePanel(panel);

// Downloads
async function loadDownloads() {
  downloads.clear();
  for (const d of await api.call('downloads')) downloads.set(d.id, d);
  renderDownloads();
}
function renderDownloads() {
  const list = $('#dl-list');
  const items = [...downloads.values()].sort((a, b) => b.started - a.started);
  $('#dl-empty').hidden = items.length > 0;
  const keep = new Set(items.map(d => d.id));
  for (const el of [...list.children]) if (!keep.has(el.dataset.id)) el.remove();
  items.forEach((d, i) => {
    let el = list.querySelector(`[data-id="${d.id}"]`);
    if (!el) { el = document.createElement('div'); el.className = 'dl'; el.dataset.id = d.id; }
    if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    const pct = d.total ? Math.min(100, (d.received / d.total) * 100) : 0;
    let meta = '';
    const err = d.state === 'failed' || d.state === 'interrupted';
    if (d.state === 'progressing') {
      meta = `${fmtBytes(d.received)}${d.total ? ' of ' + fmtBytes(d.total) : ''} · ${fmtBytes(d.speed)}/s`;
      if (d.total && d.speed) meta += ' · ' + fmtTime((d.total - d.received) / d.speed) + ' left';
      if (d.connections > 1) meta += ` · ${d.connections} connections`;
      if (d.engine === 'yt-dlp') meta += ' · yt-dlp';
    } else if (d.state === 'paused') meta = `Paused · ${fmtBytes(d.received)}${d.total ? ' of ' + fmtBytes(d.total) : ''}`;
    else if (d.state === 'completed') meta = d.missing ? 'File deleted' : `${fmtBytes(d.total || d.received)} · Done`;
    else if (d.state === 'cancelled') meta = 'Cancelled';
    else meta = 'Failed' + (d.error ? ': ' + d.error : '');
    const acts = [];
    if (d.state === 'progressing' && d.engine !== 'yt-dlp') acts.push(['pause', 'Pause']);
    if (d.state === 'paused' || (d.state === 'failed' && d.engine === 'kern' && d.connections > 1)) acts.push(['resume', 'Resume']);
    if (d.state === 'progressing' || d.state === 'paused') acts.push(['cancel', 'Cancel']);
    if (d.state === 'completed' && !d.missing) acts.push(['open', 'Open'], ['show', 'Show in folder']);
    if (d.state === 'completed' && !d.missing && /\.(mp4|webm|m4v)$/i.test(d.filename || '')) acts.push(['bg', 'Use as background']);
    el.className = 'dl' + (d.state === 'completed' ? ' done' : '');
    el.innerHTML = `<div class="name" title="${esc(d.savePath || d.url)}">${esc(d.filename)}</div>
      <div class="meta${err ? ' err' : ''}">${esc(meta)}</div>
      ${d.state === 'progressing' || d.state === 'paused' ? `<div class="bar${d.total ? '' : ' indeterminate'}"><i style="width:${pct}%"></i></div>` : ''}
      <div class="acts">${acts.map(([a, l]) => `<button class="link" data-a="${a}">${l}</button>`).join('')}</div>`;
    el.querySelectorAll('[data-a]').forEach(b => b.onclick = () => api.call('dl-' + b.dataset.a, d.id));
    if (d.state === 'completed') el.querySelector('.name').onclick = () => api.call('dl-open', d.id);
  });
  updateDlRing();
}
function updateDlRing() {
  const active = [...downloads.values()].filter(d => d.state === 'progressing');
  const ring = $('#dl-btn .ring');
  ring.hidden = !active.length;
  if (!active.length) return;
  const total = active.reduce((a, d) => a + (d.total || 0), 0);
  const got = active.reduce((a, d) => a + (d.total ? d.received : 0), 0);
  ring.querySelector('circle').style.strokeDashoffset = String(100.5 * (1 - (total ? got / total : 0.1)));
}
$('#dl-folder').onclick = () => api.call('dl-folder');
$('#dl-clear').onclick = async () => { await api.call('dl-clear'); loadDownloads(); };

// Media
function fmtDuration(s) {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
let mediaSeq = 0;
async function renderMedia() {
  const seq = ++mediaSeq;
  const items = await api.call('media-list');
  if (seq !== mediaSeq) return;
  const a = state.active || {};
  // "This video" entry: whole-page video via yt-dlp (YouTube & co., streams, players that load on click)
  const pageVideo = !!a.ytdlpSite || items.some(m => m.type === 'stream');
  $('#media-page').hidden = !(pageVideo && mediaFilter === 'video');
  if (pageVideo) {
    const at = state.tabs.find(x => x.id === state.activeId);
    $('#page-video-title').textContent = (at && at.title) || hostOf(a.url || '') || 'This video';
    $('#page-video-title').title = a.url || '';
  }
  if (ytQualityFor && ytQualityFor !== a.url) { $('#yt-quality').hidden = true; ytQualityFor = ''; setYtStatus(''); }
  const cat = (m) => m.type === 'stream' ? 'video' : m.type;
  for (const b of $('#media-filter').querySelectorAll('button')) {
    const n = items.filter(m => cat(m) === b.dataset.f).length + (b.dataset.f === 'video' && pageVideo ? 1 : 0);
    b.querySelector('.n').textContent = n ? (n > MEDIA_MAX ? MEDIA_MAX + '+' : n) : '';
  }
  const filtered = items.filter(m => cat(m) === mediaFilter).slice(0, MEDIA_MAX);
  $('#media-empty').hidden = filtered.length > 0 || (mediaFilter === 'video' && pageVideo);
  const what = { video: 'videos', image: 'images', audio: 'audio' }[mediaFilter];
  $('#media-empty').textContent = settings.mediaSniffer ? `No ${what} found yet. Play a video briefly and it will show up here.`
    : `No ${what} found. Play the video briefly, then press Scan again.`;
  $('#media-all').hidden = mediaFilter !== 'image' || !filtered.length;
  $('#media-rescan').hidden = !!settings.mediaSniffer;
  const list = $('#media-list');
  // rebuild only when something really changed (no flicker, no wasted work)
  const sig = mediaFilter + '|' + filtered.map(m => m.id + ':' + (m.duration || 0) + ':' + (m.height || 0) + ':' + (m.size || 0)).join(',');
  if (list.dataset.sig === sig) return;
  list.dataset.sig = sig;
  list.innerHTML = '';
  for (const m of filtered) {
    const el = document.createElement('div');
    el.className = 'media';
    const label = { video: 'Video', image: 'Image', audio: 'Audio', stream: 'Stream (m3u8)' }[m.type];
    const dims = m.w && m.h ? ` · ${m.w}×${m.h}` : m.height ? ` · ${m.height >= 2160 ? '4K' : m.height + 'p'}` : '';
    const len = m.duration ? fmtDuration(m.duration) : '';
    el.innerHTML = `<div class="thumb">${m.type === 'image' ? '' : icon(m.type)}${len ? `<span class="len">${len}</span>` : ''}</div>
      <div class="info"><div class="name" title="${esc(m.url)}">${esc(m.name)}</div><div class="meta">${label}${len ? ' · ' + len : ''}${m.size ? ' · ' + fmtBytes(m.size) : ''}${dims}</div></div>
      <button class="icon-btn small" title="Download" data-icon="download"></button>`;
    if (m.type === 'image') el.querySelector('.thumb').style.backgroundImage = `url("${m.url.replace(/"/g, '%22')}")`;
    else if (m.poster) el.querySelector('.thumb').style.backgroundImage = `url("${m.poster.replace(/"/g, '%22')}")`;
    el.querySelector('button').onclick = () => api.call('media-download', m.url);
    list.appendChild(el);
  }
  applyIcons(list);
}
$('#media-filter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  mediaFilter = b.dataset.f;
  $('#media-filter').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  renderMedia();
});
function renderSniff() {
  const on = !!settings.mediaSniffer;
  $('#sniff-toggle').checked = on;
  $('#sniff-state').textContent = on ? 'Looks for videos and images on every page.' : 'Off – saves performance. Kernel looks once when you open this panel; use Scan again for new items.';
  $('#media-rescan').hidden = on;
}
$('#sniff-toggle').onchange = (e) => { api.call('media-auto', e.target.checked); settings.mediaSniffer = e.target.checked; renderSniff(); };
$('#media-all').onclick = () => api.call('media-download-all', 'image');
$('#media-rescan').onclick = () => { $('#media-list').dataset.sig = ''; api.call('media-scan'); };
// Quality picker: downloading "This video" lists the resolutions the video really has
var ytQualityFor = '';
function setYtStatus(text) { $('#yt-status').textContent = text || 'This video · choose quality'; }
$('#page-video button').onclick = async () => {
  const box = $('#yt-quality'), btn = $('#page-video button');
  const url = (state.active || {}).url || '';
  if (!box.hidden && ytQualityFor === url) { box.hidden = true; return; }
  setYtStatus('Checking available qualities …');
  btn.disabled = true;
  let info = null;
  try { info = await api.call('ytdlp-formats'); }
  catch (e) { setYtStatus('Could not read this video: ' + String(e.message || e).replace(/^Error invoking remote method[^:]*: (Error: )?/, '')); }
  finally { btn.disabled = false; }
  if (!info) return;
  setYtStatus('');
  ytQualityFor = url;
  renderQuality(info);
};
function renderQuality(info) {
  const box = $('#yt-quality');
  box.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'q-head';
  head.textContent = 'Choose quality' + (info.duration ? ' · ' + fmtDuration(info.duration) : '');
  box.appendChild(head);
  const row = (label, tag, size, note, onClick) => {
    const b = document.createElement('button');
    b.className = 'q-opt';
    b.innerHTML = `<span class="q-label">${esc(label)}</span>${tag ? `<span class="q-tag">${esc(tag)}</span>` : ''}<span class="q-note">${esc(note)}</span><span class="q-size">${size ? '~' + fmtBytes(size) : ''}</span>`;
    b.onclick = () => { box.hidden = true; onClick(); };
    box.appendChild(b);
  };
  if (!info.options.length) row('Best available', '', 0, '', () => api.call('ytdlp', { height: 0 }));
  for (const o of info.options) {
    row(o.label, o.tag, o.size, o.needsMerge && !info.hasFfmpeg ? 'needs FFmpeg' : '', () => api.call('ytdlp', { height: o.height, needsMerge: o.needsMerge }));
  }
  if (info.audio) row('Audio only', info.audio.format, info.audio.size, '', () => api.call('ytdlp', { audio: true }));
  if (!info.hasFfmpeg && info.options.some(o => o.needsMerge)) {
    const p = document.createElement('p');
    p.className = 'muted small';
    p.textContent = 'Qualities marked "needs FFmpeg" come as separate video and sound. Kernel installs FFmpeg once (about 90 MB) when you pick one.';
    box.appendChild(p);
  }
  box.hidden = false;
}
api.on('ytdlp-progress', (text) => setYtStatus(text));

// ---------------- Events from the main process ----------------
api.on('tabs', (s) => { state = s; renderTabs(); renderToolbar(); });
api.on('settings', applySettings);
api.on('bookmarks', (b) => { bookmarks = b; renderBookmarks(); });
api.on('download', (d) => { downloads.set(d.id, d); if (panel === 'downloads') renderDownloads(); else updateDlRing(); });
api.on('downloads-reset', loadDownloads);
api.on('toggle-panel', togglePanel);
api.on('focus-address', () => { addr.focus(); addr.select(); });
api.on('find-open', openFind);
api.on('find-result', (r) => { $('#find-count').textContent = r.total ? `${r.active} of ${r.total}` : 'No matches'; });
api.on('fullscreen', (on) => { document.documentElement.dataset.fs = on ? 'html' : ''; if (!on) reportLayout(); });
api.on('window-fullscreen', (on) => { document.documentElement.dataset.fs = on ? '1' : ''; });
api.on('toast', notice);
api.on('media-changed', () => { if (panel === 'media') renderMedia(); });
// connection quality as Chromium measures it -> Kernel's slow-connection (hotspot) mode
{
  const nc = navigator.connection;
  const report = () => api.call('net-quality', { rtt: nc.rtt, downlink: nc.downlink, type: nc.effectiveType });
  if (nc) { nc.addEventListener('change', report); setTimeout(report, 4000); setInterval(report, 60000); }
}

(async () => {
  applyIcons();
  const init = await api.call('init');
  setEngine(init.engine);
  bookmarks = init.bookmarks;
  applySettings(init.settings);
  loadDownloads();
})();

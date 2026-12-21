// New tab: clock, own shortcuts, background gallery
const $ = (s) => document.querySelector(s);
let S = {};
// widget positions: defined first, settings may be applied before the end of this file has run
const WDEF = { clock: { x: 50, y: 24, s: 1 }, search: { x: 50, y: 42, s: 1 }, sites: { x: 50, y: 62, s: 1 }, note: { x: 50, y: 88, s: 1 },
  weather: { x: 88, y: 12, s: 1 }, photo: { x: 14, y: 72, s: 1 }, calendar: { x: 12, y: 30, s: 1 }, countdown: { x: 50, y: 80, s: 1 }, text: { x: 50, y: 8, s: 1 } };
let wposLive = null, arranging = false;
let tiles = [];       // [{id,title,url}]
let favicons = {};
let editing = null;
let cat = 'Popular';

const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

// ---------------- Clock ----------------
let fmtTime = null;
const fmtDate = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
function tick() {
  const d = new Date();
  const h24 = S.newTabClock24h !== false, sec = !!S.newTabClockSeconds;
  if (!fmtTime || fmtTime.h24 !== h24 || fmtTime.sec !== sec) {
    fmtTime = new Intl.DateTimeFormat('en-US', { hour: h24 ? '2-digit' : 'numeric', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}), hourCycle: h24 ? 'h23' : 'h12' });
    fmtTime.h24 = h24; fmtTime.sec = sec;
  }
  $('#time').textContent = fmtTime.format(d);
  if (!$('#analog').hasAttribute('hidden')) {
    const h = d.getHours() % 12, m = d.getMinutes(), sec = d.getSeconds();
    $('#hh').setAttribute('transform', `rotate(${(h + m / 60) * 30} 50 50)`);
    $('#mh').setAttribute('transform', `rotate(${(m + sec / 60) * 6} 50 50)`);
    $('#sh').setAttribute('transform', `rotate(${sec * 6} 50 50)`);
  }
  renderCountdown(d); tickPhoto();
  $('#date').textContent = fmtDate.format(d);
  const h = d.getHours(), name = (S.newTabName || '').trim();
  $('#greet').textContent = (h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + (name ? ', ' + name : '');
  // next update exactly at the next second / minute (no timer running more often than needed)
  const ms = sec ? 1000 - d.getMilliseconds() + 10 : 60000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 20;
  clearTimeout(tick.t); tick.t = setTimeout(tick, ms);
}

// ---------------- Background ----------------
function applyBg() {
  const v = S.newTabBackground || '#000000';
  const bg = $('#bg');
  const live = v === 'live', image = v === 'image' || live;
  bg.style.backgroundImage = v === 'image' ? `url("kernel://newtab/bg?${S.newTabBgStamp || ''}")` : 'none';
  bg.style.backgroundColor = image ? '#000' : v;
  const vid = $('#bgvid'), want = live ? `kernel://newtab/live?${S.newTabBgStamp || ''}` : '';
  if (vid.dataset.src !== want) { vid.dataset.src = want; if (want) { vid.src = want; vid.hidden = false; if (!document.hidden) vid.play().catch(() => {}); } else { vid.pause(); vid.removeAttribute('src'); vid.load(); vid.hidden = true; } }
  $('#dim').style.opacity = image ? (S.newTabDim ?? 25) / 100 : 0;
  // blur: scaled up a bit so the blurred edges stay outside the window
  const blur = image ? Number(S.newTabBlur) || 0 : 0;
  bg.style.filter = blur ? `blur(${blur}px)` : ''; bg.style.inset = blur ? `-${blur * 2}px` : '';
  $('#dim-range').value = S.newTabDim ?? 25; $('#dim-val').textContent = (S.newTabDim ?? 25) + ' %';
  markSelected();
}
function markSelected() {
  for (const b of document.querySelectorAll('.wp')) {
    const on = b.dataset.color ? S.newTabBackground === b.dataset.color
      : b.dataset.live ? S.newTabBackground === 'live' && S.newTabLive?.id === b.dataset.live
      : b.dataset.id ? S.newTabBackground === 'image' && S.newTabWallpaper === b.dataset.id
      : S.newTabBackground === 'image' && !S.newTabWallpaper;
    b.classList.toggle('on', on);
  }
}
// ---------- Gallery (wallhaven.cc) ----------
let whCats = [], whPage = 1, whLast = 1, whQuery = '', whSeq = 0;
let galleryMode = 'images', liveCats = [];
$('#drawer-tabs').onclick = (e) => {
  const b = e.target.closest('button'); if (!b || b.dataset.m === galleryMode) return;
  galleryMode = b.dataset.m;
  $('#drawer-tabs').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  $('#wh-q').placeholder = galleryMode === 'live' ? 'Search live wallpapers, e.g. porsche, rain, anime …' : 'Search images, e.g. porsche, ocean, bleach …';
  cat = 'Popular'; whQuery = '';
  $('#gal-src').textContent = galleryMode === 'live' ? 'Live wallpapers: desktophut.com' : 'Images: wallhaven.cc';
  renderCats(); renderGallery();
};
async function renderCats() {
  if (galleryMode === 'live' && !liveCats.length) liveCats = await kern.call('live-sites').catch(() => []);
  if (!whCats.length) whCats = await kern.call('wallhaven-cats').catch(() => []);
  const box = $('#cats'); box.innerHTML = '';
  for (const c of galleryMode === 'live' ? liveCats : [...whCats, 'Colors']) {
    const b = document.createElement('button');
    b.textContent = c; b.classList.toggle('on', !whQuery && c === cat);
    // live: a category opens that DesktopHut category in a new tab
    b.onclick = () => { cat = c; whQuery = ''; $('#wh-q').value = ''; renderCats(); renderGallery(); };
    box.appendChild(b);
  }
}
function wpButton(it) {
  const b = document.createElement('button');
  b.className = 'wp'; b.dataset.id = it.id; b.title = it.res;
  b.style.backgroundColor = it.colors || '#1a1a1f';
  b.style.backgroundImage = `url("${it.thumb}")`;
  b.innerHTML = `<span>${it.res}</span>`;
  b.onclick = async () => {
    if (b.classList.contains('loading')) return;
    b.classList.add('loading');
    try { await kern.call('set-wallpaper', { id: it.id, full: it.full }); }
    catch { b.querySelector('span').textContent = 'Download failed'; }
    b.classList.remove('loading');
  };
  return b;
}
async function renderGallery(more = false) {
  const g = $('#gallery');
  const seq = ++whSeq;
  if (!more) { g.innerHTML = ''; g.scrollTop = 0; whPage = 1; }
  g.querySelector('.more-btn')?.remove();
  if (galleryMode === 'live') return !whQuery && cat === 'My wallpapers' ? renderLive(g) : renderDesktopHut(g, seq, more);
  if (!whQuery && cat === 'Colors') {
    for (const [name, c] of WP_COLORS) {
      const b = document.createElement('button');
      b.className = 'wp color'; b.dataset.color = c; b.style.background = c; b.style.boxShadow = 'inset 0 0 0 1px rgba(255,255,255,.1)';
      b.innerHTML = `<span>${name}</span>`;
      b.onclick = () => kern.call('set', { newTabBackground: c });
      g.appendChild(b);
    }
    if (S.newTabBgStamp && !S.newTabWallpaper) {
      const b = document.createElement('button');
      b.className = 'wp'; b.style.backgroundImage = `url("kernel://newtab/bg?${S.newTabBgStamp}")`;
      b.innerHTML = '<span>Own image</span>';
      b.onclick = () => kern.call('set', { newTabBackground: 'image' });
      g.appendChild(b);
    }
    markSelected();
    return;
  }
  const note = document.createElement('p'); note.className = 'gal-note'; note.textContent = 'Loading …';
  g.appendChild(note);
  try {
    const r = await kern.call('wallhaven', cat, whQuery, whPage);
    if (seq !== whSeq) return;
    note.remove();
    whLast = r.last;
    if (!r.items.length && !more) { note.textContent = 'Nothing found.'; g.appendChild(note); return; }
    for (const it of r.items) g.appendChild(wpButton(it));
    if (whPage < whLast) {
      const m = document.createElement('button');
      m.className = 'btn sm more-btn'; m.textContent = 'Load more';
      m.onclick = () => { whPage++; renderGallery(true); };
      g.appendChild(m);
    }
    markSelected();
  } catch (e) {
    if (seq !== whSeq) return;
    note.textContent = 'Wallhaven is not reachable right now.';
  }
}
// moving backgrounds: the categories above open DesktopHut (a downloaded wallpaper applies itself);
// the grid is your own collection of live wallpapers, like the image gallery
async function renderLive(g) {
  const seq = whSeq;
  const lib = await kern.call('live-library').catch(() => []);
  if (seq !== whSeq) return;
  g.innerHTML = '';
  const tile = (cls, html, onclick) => { const b = document.createElement('button'); b.className = 'wp ' + cls; b.innerHTML = html; b.onclick = onclick; g.appendChild(b); return b; };
  tile('add', '<b>+</b><span>Own video …</span>', () => kern.call('pick-live-video').then(() => renderGallery()));
  tile('add', '<b>↗</b><span>More on DesktopHut</span>', () => kern.call('live-open'));
  for (const it of lib) {
    const name = it.id.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ');
    const b = tile('', `<i class="play">▶</i><i class="del" title="Remove">✕</i><span></span>`, (e) => {
      if (e.target.closest('.del')) { if (confirm('Remove this live wallpaper?')) kern.call('live-delete', it.id).then(() => renderGallery()); return; }
      kern.call('live-use', it.id);
    });
    b.dataset.live = it.id; b.title = name;
    b.querySelector('span').textContent = name;
    if (it.thumb) b.style.backgroundImage = `url("kernel://newtab/livethumb?id=${encodeURIComponent(it.id)}&t=${Math.round(it.t)}")`;
    else makeThumb(it.id, b);
  }
  if (!lib.length) { const p = document.createElement('p'); p.className = 'gal-note'; p.textContent = 'Wallpapers you download from DesktopHut appear here.'; g.appendChild(p); }
  markSelected();
}
// DesktopHut wallpapers, page by page like wallhaven; a click opens the wallpaper on their site,
// download it there and Kernel sets it as background by itself
let dhPage = 1;
async function renderDesktopHut(g, seq, more) {
  if (!more) dhPage = 1;
  const note = document.createElement('p'); note.className = 'gal-note'; note.textContent = 'Loading …'; g.appendChild(note);
  try {
    const r = await kern.call('live-list', cat, whQuery, dhPage);
    if (seq !== whSeq) return;
    note.remove();
    if (!r.items.length && !more) { note.textContent = 'Nothing found.'; g.appendChild(note); return; }
    for (const it of r.items) {
      const b = document.createElement('button');
      b.className = 'wp'; b.title = it.title + '\nOpens on DesktopHut – download it there and it becomes your background';
      b.style.backgroundImage = `url("${it.thumb}")`;
      b.innerHTML = '<i class="play">▶</i><span></span>';
      b.querySelector('span').textContent = it.title;
      b.onclick = () => kern.call('live-open', it.url);
      g.appendChild(b);
    }
    if (r.more) {
      const m = document.createElement('button');
      m.className = 'btn sm more-btn'; m.textContent = 'Load more';
      m.onclick = () => { dhPage++; renderGallery(true); };
      g.appendChild(m);
    }
  } catch {
    if (seq !== whSeq) return;
    note.textContent = 'DesktopHut is not reachable right now.';
  }
}
// preview picture: a frame from the first second of the video, made once and saved
const thumbQueue = [];
function makeThumb(id, tileEl) { thumbQueue.push({ id, tileEl }); if (thumbQueue.length === 1) nextThumb(); }
function nextThumb() {
  const job = thumbQueue[0]; if (!job) return;
  const v = document.createElement('video'); v.muted = true; v.preload = 'auto';
  const done = () => { v.removeAttribute('src'); v.load(); thumbQueue.shift(); nextThumb(); };
  v.onloadeddata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 3); };
  v.onseeked = () => {
    const c = document.createElement('canvas'); c.width = 480; c.height = Math.round(480 * (v.videoHeight / v.videoWidth || 9 / 16));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const url = c.toDataURL('image/jpeg', 0.8);
    job.tileEl.style.backgroundImage = `url("${url}")`;
    kern.call('live-thumb', job.id, url);
    done();
  };
  v.onerror = done;
  v.src = 'kernel://newtab/live?id=' + encodeURIComponent(job.id);
}
const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// start as soon as there is a picture (autoplay alone isn't always enough)
$('#bgvid').addEventListener('loadeddata', () => { const v = $('#bgvid'); if (!document.hidden) v.play().catch(() => {}); });
// the video only plays while the new tab is on screen
document.addEventListener('visibilitychange', () => { const v = $('#bgvid'); if (!v.hidden) { if (document.hidden) v.pause(); else v.play().catch(() => {}); } });

$('#wh-search').addEventListener('submit', (e) => {
  e.preventDefault();
  whQuery = $('#wh-q').value.trim();
  renderCats(); renderGallery();
});
function openDrawer() { $('#drawer').hidden = false; $('#cust').hidden = true; renderCats(); renderGallery(); }
$('#wp-btn').onclick = (e) => { e.stopPropagation(); if ($('#drawer').hidden) openDrawer(); else $('#drawer').hidden = true; };
$('#drawer-close').onclick = () => { $('#drawer').hidden = true; };
$('#bg-image').onclick = () => kern.call('pick-background');
$('#dim-range').oninput = (e) => { $('#dim').style.opacity = e.target.value / 100; $('#dim-val').textContent = e.target.value + ' %'; };
$('#dim-range').onchange = (e) => kern.call('set', { newTabDim: Number(e.target.value) });

// ---------------- Shortcuts ----------------
function iconChain(url) {
  const h = hostOf(url);
  let origin = ''; try { origin = new URL(url).origin; } catch {}
  // min: smaller images count as "not found" (the service returns a placeholder otherwise)
  return [favicons['@' + h] && { src: favicons['@' + h], min: 1 },
    { src: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(h)}&sz=64`, min: 32 },
    (favicons[h] || favicons['www.' + h]) && { src: favicons[h] || favicons['www.' + h], min: 1 },
    { src: origin + '/favicon.ico', min: 1 }].filter(Boolean);
}
async function load(noOffer) {
  const r = await kern.call('shortcuts');
  favicons = r.favicons || {};
  tiles = Array.isArray(r.list) ? r.list : (r.top || []).map(s => ({ title: s.title ? s.title.split(/ [-–|·] /)[0] : hostOf(s.url), url: s.url }));
  render();
  const offer = noOffer ? null : await kern.call('import-offer');
  if (offer) {
    const parts = [offer.passwords && `${offer.passwords} passwords`, offer.bookmarks && `${offer.bookmarks} bookmarks`,
      offer.history && 'history', offer.tiles && `${offer.tiles} shortcuts`].filter(Boolean);
    const list = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
    $('#offer-text').textContent = `Import ${list} from ${offer.browser}?`;
    $('#offer').hidden = false;
    $('#offer-yes').onclick = async () => {
      $('#offer-yes').disabled = true; $('#offer-yes').textContent = 'Importing …';
      const r = await kern.call('import-accept', offer.dir).catch(() => null);
      $('#offer-yes').hidden = true; $('#offer-no').textContent = 'Close'; $('#offer-yes').disabled = false;
      $('#offer-no').onclick = () => { $('#offer').hidden = true; };
      $('#offer-text').textContent = r ? `Imported: ${r.passwords + r.updated} passwords, ${r.bookmarks} bookmarks, ${r.history} history entries, ${r.tiles} shortcuts.`
        + (r.locked ? ` ${r.locked} passwords are additionally locked in ${offer.browser} – you can bring them over via CSV in the settings.` : '')
        + (r.errors.length ? ' ' + r.errors.join(' ') : '') : 'Import failed.';
      load(true);
    };
    $('#offer-no').onclick = () => { kern.call('import-decline'); $('#offer').hidden = true; };
  }
}
function save() { kern.call('shortcuts-set', tiles).then(l => { tiles = l; render(); }); }

function render() {
  const box = $('#sites');
  box.innerHTML = '';
  box.hidden = S.newTabShowShortcuts === false;
  tiles.forEach((s, i) => {
    const a = document.createElement('a');
    a.className = 'site glass'; a.href = s.url; a.title = (s.title ? s.title + '\n' : '') + s.url; a.draggable = true;
    const ic = document.createElement('div'); ic.className = 'ic';
    const letter = () => { ic.textContent = (s.title || hostOf(s.url))[0]?.toUpperCase() || '?'; };
    const chain = iconChain(s.url);
    const img = document.createElement('img'); img.alt = '';
    img.onerror = () => { chain.shift(); if (chain.length) img.src = chain[0].src; else letter(); };
    img.onload = () => { if (img.naturalWidth < chain[0].min) img.onerror(); };
    img.src = chain[0].src; ic.appendChild(img);
    const t = document.createElement('div'); t.className = 't'; t.textContent = s.title || hostOf(s.url);
    const more = document.createElement('button'); more.className = 'more'; more.textContent = '⋯'; more.title = 'Edit';
    more.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openMenu(i, e.clientX, e.clientY); };
    a.append(ic, t, more);
    a.addEventListener('contextmenu', (e) => { e.preventDefault(); openMenu(i, e.clientX, e.clientY); });
    a.addEventListener('dragstart', (e) => { e.dataTransfer.setData('kern/tile', String(i)); a.classList.add('drag'); });
    a.addEventListener('dragend', () => a.classList.remove('drag'));
    a.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('kern/tile')) { e.preventDefault(); a.classList.add('over'); } });
    a.addEventListener('dragleave', () => a.classList.remove('over'));
    a.addEventListener('drop', (e) => {
      e.preventDefault(); a.classList.remove('over');
      const from = Number(e.dataTransfer.getData('kern/tile'));
      if (Number.isNaN(from) || from === i) return;
      const [m] = tiles.splice(from, 1); tiles.splice(i, 0, m); save();
    });
    box.appendChild(a);
  });
  if (tiles.length < 48) {
    const add = document.createElement('a');
    add.className = 'site add'; add.href = '#';
    add.innerHTML = '<div class="ic">+</div><div class="t">Add site</div>';
    add.onclick = (e) => { e.preventDefault(); openDialog(null); };
    box.appendChild(add);
  }
}

function openMenu(i, x, y) {
  const m = $('#menu');
  m.hidden = false; m.dataset.i = i;
  m.style.left = Math.min(x, innerWidth - 200) + 'px'; m.style.top = Math.min(y, innerHeight - 120) + 'px';
}
$('#menu').addEventListener('click', (e) => {
  const a = e.target.closest('button')?.dataset.a; if (!a) return;
  const i = Number($('#menu').dataset.i);
  $('#menu').hidden = true;
  if (a === 'edit') openDialog(i);
  if (a === 'newtab') kern.call('open', tiles[i].url);
  if (a === 'del') { tiles.splice(i, 1); save(); }
});

function openDialog(i) {
  editing = i;
  const s = i === null ? { title: '', url: '' } : tiles[i];
  $('#dlg-title').textContent = i === null ? 'Add site' : 'Edit shortcut';
  $('#dlg-name').value = s.title; $('#dlg-url').value = s.url;
  $('#dlg-del').hidden = i === null;
  $('#dlg').hidden = false;
  (i === null ? $('#dlg-url') : $('#dlg-name')).focus();
}
function closeDialog() { $('#dlg').hidden = true; }
$('#dlg-cancel').onclick = closeDialog;
$('#dlg').addEventListener('mousedown', (e) => { if (e.target.id === 'dlg') closeDialog(); });
$('#dlg-del').onclick = () => { tiles.splice(editing, 1); closeDialog(); save(); };
$('#dlg-form').addEventListener('submit', (e) => {
  e.preventDefault();
  let url = $('#dlg-url').value.trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  try { new URL(url); } catch { $('#dlg-url').focus(); return; }
  const title = $('#dlg-name').value.trim() || hostOf(url).split('.')[0].replace(/^./, c => c.toUpperCase());
  if (editing === null) tiles.push({ title, url }); else tiles[editing] = { ...tiles[editing], title, url };
  closeDialog(); save();
});

// ---------------- Customize ----------------
$('#cust-btn').onclick = async (e) => {
  e.stopPropagation();
  const p = $('#cust');
  p.hidden = !p.hidden; $('#drawer').hidden = true;
  if (p.hidden) return;
  if (!whCats.length) whCats = await kern.call('wallhaven-cats').catch(() => []);
  const dc = $('#daily-cat');
  if (!dc.options.length) { for (const c of whCats) dc.add(new Option(c, c)); dc.value = S.newTabDailyCat || 'Popular'; }
  const box = $('#imports'); box.innerHTML = '';
  for (const src of await kern.call('shortcut-sources')) {
    const b = document.createElement('button');
    b.className = 'btn sm';
    b.textContent = `Import shortcuts from ${src.browser} (${src.count})`;
    b.onclick = async () => {
      const list = await kern.call('shortcuts-import', src.dir);
      const have = new Set(tiles.map(t => t.url));
      for (const s of list) if (!have.has(s.url)) tiles.push(s);
      save(); b.textContent = 'Imported ✓'; b.disabled = true;
    };
    box.appendChild(b);
  }
};
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('#cust, #cust-btn')) $('#cust').hidden = true;
  if (!e.target.closest('#menu')) $('#menu').hidden = true;
  if (!e.target.closest('#drawer, #wp-btn')) $('#drawer').hidden = true;
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDialog(); $('#cust').hidden = true; $('#menu').hidden = true; $('#drawer').hidden = true; } });
// every option in the customize popup: data-set="<setting>" (checkbox, buttons, text, slider)
// "toolbar.media" style keys (browser toolbar buttons) are one value inside an object setting
const setKey = (k, v) => { const [a, b] = k.split('.'); kern.call('set', b ? { [a]: { [b]: v } } : { [k]: v }); };
const getKey = (k) => k.split('.').reduce((o, p) => o?.[p], S);
for (const el of document.querySelectorAll('#cust [data-set]')) {
  const k = el.dataset.set;
  if (el.classList.contains('seg2')) el.onclick = (e) => { const b = e.target.closest('button'); if (b) setKey(k, b.dataset.v === 'true' ? true : b.dataset.v === 'false' ? false : b.dataset.v); };
  else if (el.type === 'checkbox') el.onchange = () => setKey(k, el.checked);
  else if (el.type === 'range') el.oninput = () => { const v = Number(el.value); if (el.nextElementSibling?.classList.contains('val')) el.nextElementSibling.textContent = rangeText(k, v); setKey(k, v); };
  else if (el.type === 'color') el.oninput = () => setKey(k, el.value);
  else el.onchange = () => setKey(k, el.value.trim());
}
$('#arrange-toolbar').onclick = () => { $('#cust').hidden = true; kern.call('customize-toolbar'); };
function renderCust() {
  for (const el of document.querySelectorAll('#cust [data-set]')) {
    const k = el.dataset.set, v = getKey(k);
    if (el.classList.contains('seg2')) el.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === String(v)));
    else if (el.type === 'checkbox') el.checked = !!v;
    else if (document.activeElement !== el) el.value = v ?? '';
    const val = el.nextElementSibling; if (el.type === 'range' && val?.classList.contains('val')) val.textContent = rangeText(k, v);
  }
  for (const el of document.querySelectorAll('#cust [data-need]')) el.classList.toggle('off', !S[el.dataset.need]);
  for (const el of document.querySelectorAll('#cust [data-need-not]')) el.classList.toggle('off', !!S[el.dataset.needNot]);
  for (const el of document.querySelectorAll('#cust [data-need-pos]')) el.classList.toggle('off', (S.newTabPosition || 'top') !== el.dataset.needPos);
  for (const b of document.querySelectorAll('.fontbtn')) { const f = S[b.dataset.font] || ''; b.textContent = fontLabel(f); b.style.fontFamily = fontCss(f) || ''; }
  renderOrder();
}
const rangeText = (k, v) => k === 'newTabColumns' ? (v ? v : 'Auto') : /Opacity|Dim/.test(k) ? v + '%' : k === 'newTabTopSpace' ? v + '%' : v + (/Size|Width|Gap|Radius|Blur|Spacing/.test(k) ? 'px' : '');
const PRESETS = { default: 'Default', serif: 'Serif', mono: 'Mono', rounded: 'Round' };
const fontLabel = (f) => !f ? 'Default' : PRESETS[f] || f;
const cleanFont = (f) => String(f).replace(/["\\;{}<>]/g, '');
const fontCss = (f) => !f || PRESETS[f] ? '' : `"${cleanFont(f)}"`;

// everything that is just a CSS value
function applyDesign() {
  const b = document.body, st = b.style, d = b.dataset;
  const px = (k, v) => st.setProperty(k, v + 'px');
  const cf = S.newTabClockFont || 'default';
  if (PRESETS[cf]) { d.cfont = cf; st.removeProperty('--clock-font'); } else { d.cfont = 'custom'; st.setProperty('--clock-font', `${fontCss(cf)}, "Segoe UI", sans-serif`); }
  if (S.newTabTextFont) { d.tfont = ''; st.setProperty('--nt-font', `${fontCss(S.newTabTextFont)}, "Segoe UI", sans-serif`); } else delete d.tfont;
  if (/^#[0-9a-f]{6}$/i.test(S.newTabTextColor || '')) { d.ttext = ''; st.setProperty('--nt-text', S.newTabTextColor); } else { delete d.ttext; st.removeProperty('--nt-text'); }
  px('--clock-sp', S.newTabClockSpacing ?? 0); px('--date-size', S.newTabDateSize || 15); px('--greet-size', S.newTabGreetSize || 17);
  if (S.newTabShadow === false) d.noshadow = ''; else delete d.noshadow;
  st.setProperty('--top-space', (S.newTabTopSpace ?? 16) + 'vh');
  px('--search-w', S.newTabSearchWidth || 560); st.setProperty('--search-a', (S.newTabSearchOpacity ?? 78) / 100);
  const cols = Number(S.newTabColumns) || 0;
  if (cols) { d.cols = ''; st.setProperty('--cols', `repeat(${cols}, var(--tile-w))`); } else { delete d.cols; st.removeProperty('--cols'); }
  px('--gap', S.newTabGap ?? 8); px('--radius', S.newTabRadius ?? 10);
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(S.newTabTileColor || '');
  st.setProperty('--tile-rgb', m ? m.slice(1).map(h => parseInt(h, 16)).join(',') : '16,16,20'); st.setProperty('--tile-a', (S.newTabTileOpacity ?? 72) / 100);
  if (S.newTabTileLabels === false) d.nolabels = ''; else delete d.nolabels;
  // colors of single elements ('' = default look)
  const hex = (v) => /^#[0-9a-f]{6}$/i.test(v || '') ? v : '';
  const rgba = (v, a) => { const m = /^#(..)(..)(..)$/.exec(hex(v)); return m ? `rgba(${m.slice(1).map(x => parseInt(x, 16)).join(',')},${a})` : ''; };
  $('#date').style.color = hex(S.newTabDateColor); $('#greet').style.color = hex(S.newTabGreetColor);
  $('#q').style.background = rgba(S.newTabSearchBg, (S.newTabSearchOpacity ?? 78) / 100); $('#q').style.color = hex(S.newTabSearchText);
  $('#note').style.background = rgba(S.newTabNoteBg, .78); $('#note').style.color = hex(S.newTabNoteText);
  hex(S.newTabTileText) ? st.setProperty('--tile-text', S.newTabTileText) : st.removeProperty('--tile-text');
  hex(S.newTabIconBg) ? st.setProperty('--icon-bg', S.newTabIconBg) : st.removeProperty('--icon-bg');
  if (hex(S.newTabBackground)) $('#bg-color').value = S.newTabBackground;
  // free placement
  if (S.newTabFree) { d.free = ''; for (const el of document.querySelectorAll('.w')) place(el, wpos(el.dataset.w)); }
  else { delete d.free; for (const el of document.querySelectorAll('.w')) { el.style.left = el.style.top = el.style.transform = ''; } }
  // order of the blocks on the page
  const order = Array.isArray(S.newTabOrder) ? S.newTabOrder : ORDER_DEFAULT;
  ORDER_DEFAULT.forEach(k => { const el = $(ORDER_EL[k]); if (el) el.style.order = Math.max(0, order.indexOf(k)) * 2; });
  $('#offer').style.order = Math.max(0, order.indexOf('sites')) * 2 - 1;
}
const ORDER_DEFAULT = ['clock', 'search', 'sites', 'note'];
const ORDER_EL = { clock: '#clock', search: '#f', sites: '#sites', note: '#note' };
const ORDER_NAME = { clock: 'Clock', search: 'Search box', sites: 'Shortcuts', note: 'Note' };
function renderOrder() {
  const order = Array.isArray(S.newTabOrder) && S.newTabOrder.length === 4 ? S.newTabOrder : ORDER_DEFAULT;
  const box = $('#order'); box.innerHTML = '';
  order.forEach((k, i) => {
    const row = document.createElement('div');
    row.innerHTML = `<span>${ORDER_NAME[k]}</span><button title="Move up" ${i ? '' : 'disabled'}>↑</button><button title="Move down" ${i < 3 ? '' : 'disabled'}>↓</button>`;
    const move = (dir) => { const o = [...order]; [o[i], o[i + dir]] = [o[i + dir], o[i]]; kern.call('set', { newTabOrder: o }); };
    row.children[1].onclick = () => move(-1); row.children[2].onclick = () => move(1);
    box.appendChild(row);
  });
}

// font picker: every font installed on this computer (plus the built-in styles for the clock)
let fontFor = null, fonts = null;
async function loadFonts() {
  if (fonts) return fonts;
  let names = [];
  try { names = [...new Set((await window.queryLocalFonts()).map(f => f.family))]; } catch {}
  if (names.length < 20) names = COMMON_FONTS.filter(f => document.fonts.check(`16px "${f}"`)); // no access to the font list: the usual Windows fonts
  fonts = names.sort((a, b) => a.localeCompare(b));
  return fonts;
}
const COMMON_FONTS = ['Arial', 'Arial Black', 'Bahnschrift', 'Calibri', 'Cambria', 'Candara', 'Cascadia Code', 'Cascadia Mono', 'Comic Sans MS', 'Consolas', 'Constantia',
  'Corbel', 'Courier New', 'Ebrima', 'Franklin Gothic Medium', 'Gabriola', 'Gadugi', 'Georgia', 'Impact', 'Ink Free', 'Javanese Text', 'Leelawadee UI', 'Lucida Console',
  'Lucida Sans Unicode', 'Malgun Gothic', 'Microsoft Himalaya', 'Microsoft JhengHei', 'Microsoft New Tai Lue', 'Microsoft PhagsPa', 'Microsoft Sans Serif',
  'Microsoft Tai Le', 'Microsoft YaHei', 'Microsoft Yi Baiti', 'MingLiU-ExtB', 'Mongolian Baiti', 'MS Gothic', 'MV Boli', 'Myanmar Text', 'Nirmala UI', 'Palatino Linotype',
  'Segoe Fluent Icons', 'Segoe Print', 'Segoe Script', 'Segoe UI', 'Segoe UI Black', 'Segoe UI Emoji', 'Segoe UI Historic', 'Segoe UI Light', 'Segoe UI Semibold',
  'Segoe UI Semilight', 'Segoe UI Variable Display', 'Segoe UI Variable Text', 'SimSun', 'Sitka Text', 'Sylfaen', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana', 'Yu Gothic'];
async function openFontPicker(key) {
  fontFor = key;
  $('#font-for').textContent = key === 'newTabClockFont' ? 'Clock font' : 'Text font';
  $('#cust').scrollTop = 0; $('#fontpick').hidden = false; $('#font-q').value = ''; $('#font-q').focus();
  await loadFonts(); renderFonts();
}
function renderFonts() {
  const q = $('#font-q').value.trim().toLowerCase(), cur = S[fontFor] || '';
  const list = $('#font-list'); list.innerHTML = '';
  const add = (value, label, css) => { const b = document.createElement('button'); b.textContent = label; if (css) b.style.fontFamily = css; b.classList.toggle('on', value === cur || (!value && !cur));
    b.onclick = () => { kern.call('set', { [fontFor]: value }); $('#fontpick').hidden = true; }; list.appendChild(b); };
  if (!q) {
    if (fontFor === 'newTabClockFont') for (const [v, l] of Object.entries(PRESETS)) add(v, l, '');
    else add('', 'Default', '');
    const sec = document.createElement('div'); sec.className = 'sec'; sec.textContent = `${fonts.length} fonts on this computer`; list.appendChild(sec);
  }
  for (const f of fonts) if (!q || f.toLowerCase().includes(q)) add(f, f, `"${cleanFont(f)}"`);
}
$('#font-q').oninput = renderFonts;
$('#font-close').onclick = () => { $('#fontpick').hidden = true; };
for (const b of document.querySelectorAll('.fontbtn')) b.onclick = () => openFontPicker(b.dataset.font);
$('#text-color-reset').onclick = () => kern.call('set', { newTabTextColor: '' });
for (const b of document.querySelectorAll('[data-clear]')) b.onclick = () => kern.call('set', { [b.dataset.clear]: '' });
$('#bg-color').oninput = (e) => kern.call('set', { newTabBackground: e.target.value });

// reset: a dark background with only the clock (shortcuts, note and name are kept, just hidden)
const DESIGN_DEFAULTS = { newTabShowClock: true, newTabClock24h: true, newTabClockSeconds: false, newTabShowDate: false, newTabClockSize: 'm', newTabClockWeight: 'thin',
  newTabClockFont: 'default', newTabClockColor: '', newTabClockSpacing: 0, newTabGreeting: false, newTabShadow: true, newTabTextFont: '', newTabTextColor: '',
  newTabDateSize: 15, newTabGreetSize: 17, newTabPosition: 'center', newTabTopSpace: 16, newTabShowSearch: false, newTabSearchWidth: 560, newTabSearchOpacity: 78,
  newTabShowShortcuts: false, newTabTileStyle: 'cards', newTabTileSize: 'm', newTabColumns: 0, newTabGap: 8, newTabRadius: 10, newTabTileOpacity: 72,
  newTabTileColor: '#101014', newTabTileLabels: true, newTabOrder: ORDER_DEFAULT, newTabShowNote: false, newTabMinimal: false, newTabBlur: 0, newTabDim: 25,
  newTabDateColor: '', newTabGreetColor: '', newTabSearchBg: '', newTabSearchText: '', newTabTileText: '', newTabIconBg: '', newTabNoteBg: '', newTabNoteText: '',
  newTabFree: false, newTabWidgets: {}, newTabBackground: '#000000', newTabDailyWp: false,
  newTabClockStyle: 'digital', newTabWeather: false, newTabCalendar: false, newTabCountdown: false, newTabText: false };
$('#design-reset').onclick = () => { if (confirm('Reset to a dark background with just the clock? Your shortcuts and note are kept, only hidden.')) kern.call('set', DESIGN_DEFAULTS); };
$('#cust-bg').onclick = (e) => { e.stopPropagation(); openDrawer(); };
// only one section open at a time: less to look at
for (const d of document.querySelectorAll('#cust details')) d.addEventListener('toggle', () => { if (d.open) for (const o of document.querySelectorAll('#cust details')) if (o !== d) o.open = false; });
$('#cust-close').onclick = () => { $('#cust').hidden = true; };
// clock color: white, accent color or an own color
$('#clock-color').onclick = (e) => { const b = e.target.closest('button'); if (b) kern.call('set', { newTabClockColor: b.dataset.v }); };
$('#clock-custom').oninput = (e) => kern.call('set', { newTabClockColor: e.target.value });
// note: saved while typing (debounced)
let noteT = null;
$('#note').oninput = () => { const v = $('#note').value.slice(0, 2000); clearTimeout(noteT); noteT = setTimeout(() => { noteT = null; kern.call('set', { newTabNote: v }); }, 400); };
// a new gallery background once a day (category chosen in the popup)
async function dailyBackground() {
  const today = new Date().toDateString();
  if (!S.newTabDailyWp || S.newTabWpDay === today) return;
  await kern.call('set', { newTabWpDay: today }); // only one attempt per day, also if offline
  try {
    const r = await kern.call('wallhaven', S.newTabDailyCat || 'Popular', '', 1 + Math.floor(Math.random() * 5));
    const it = r.items[Math.floor(Math.random() * r.items.length)];
    if (it) await kern.call('set-wallpaper', { id: it.id, full: it.full });
  } catch {}
}
$('#tiles-reset').onclick = () => { if (confirm('Remove all shortcuts?')) { tiles = []; save(); } };

$('#f').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#q').value.trim();
  if (v) kern.call('navigate', v);
});

// theme.js may have sent the settings before this script ran -> fetch them ourselves
let started = false;
async function onSettings(s) {
  const first = !started; started = true;
  S = s;
  renderCust();
  applyDesign();
  const b = document.body.dataset;
  b.pos = S.newTabPosition || 'top'; b.csize = S.newTabClockSize || 'm'; b.cweight = S.newTabClockWeight || 'thin'; b.tiles = S.newTabTileStyle || 'cards';
  $('#greet').hidden = !S.newTabGreeting;
  const analog = S.newTabClockStyle === 'analog';
  $('#analog').toggleAttribute('hidden', !analog); $('#time').hidden = analog; // SVG has no .hidden property $('#sh').style.display = S.newTabClockSeconds ? '' : 'none';
  renderWidgets();
  // own CSS for this page (advanced customizing)
  let uc = document.getElementById('user-css');
  if (!uc) { uc = document.createElement('style'); uc.id = 'user-css'; document.head.appendChild(uc); }
  if (uc.textContent !== (S.customCssNewTab || '')) uc.textContent = S.customCssNewTab || '';
  b.tsize = S.newTabTileSize || 'm';
  if (S.newTabMinimal) b.minimal = ''; else delete b.minimal;
  const cc = S.newTabClockColor || '';
  document.body.style.setProperty('--clock', cc === 'accent' ? S.accent : /^#[0-9a-f]{6}$/i.test(cc) ? cc : '#fff');
  $('#clock-color').querySelectorAll('button').forEach(x => x.classList.toggle('on', x.dataset.v === cc));
  if (/^#/.test(cc)) $('#clock-custom').value = cc;
  $('#note').hidden = !S.newTabShowNote;
  if (document.activeElement !== $('#note') && !noteT) $('#note').value = S.newTabNote || ''; // never over unsaved typing
  if (first) dailyBackground();
  $('#date').hidden = S.newTabShowDate === false;
  $('#clock').hidden = S.newTabShowClock === false;
  if (!$('#clock').hidden) tick();
  $('#f').hidden = !S.newTabShowSearch;
  if (S.newTabShowSearch) { const eng = await kern.call('engine'); $('#engine-ic').src = eng.icon; $('#q').placeholder = 'Search ' + eng.name + ' or enter address'; }
  applyBg();
  if (first) load(); else render();
}
// preloaded tab: update the clock right away when it becomes visible
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#clock').hidden) tick(); });

// ---------------- Movable widgets ----------------
// Each widget (clock, search box, shortcuts, note) can be dragged anywhere and scaled with the mouse wheel.
// Positions are the widget centre in % of the window, so they fit any window size.
function wpos(k) { const all = wposLive || S.newTabWidgets || {}; return { ...WDEF[k], ...(all[k] || {}) }; }
function place(el, p) { el.style.left = p.x + '%'; el.style.top = p.y + '%'; el.style.transform = `translate(-50%, -50%) scale(${p.s})`; }
function startArrange() {
  $('#cust').hidden = true;
  if (!S.newTabFree) {
    // start from where the widgets are now, so nothing jumps
    const pos = {};
    for (const el of document.querySelectorAll('.w')) {
      if (el.hidden) continue;
      const r = el.getBoundingClientRect();
      pos[el.dataset.w] = { x: +((r.left + r.width / 2) / innerWidth * 100).toFixed(2), y: +((r.top + r.height / 2) / innerHeight * 100).toFixed(2), s: 1 };
    }
    wposLive = pos;
    kern.call('set', { newTabFree: true, newTabWidgets: pos });
  }
  arranging = true; document.body.classList.add('editing'); $('#editbar').hidden = false;
}
function stopArrange() { arranging = false; document.body.classList.remove('editing'); $('#editbar').hidden = true; $('#guide-v').hidden = $('#guide-h').hidden = true; }
$('#arrange').onclick = (e) => { e.stopPropagation(); startArrange(); };
$('#edit-done').onclick = stopArrange;
$('#edit-reset').onclick = () => { wposLive = null; kern.call('set', { newTabFree: false, newTabWidgets: {} }); stopArrange(); };
let drag = null, saveT = null;
const saveWidgets = () => { clearTimeout(saveT); saveT = setTimeout(() => kern.call('set', { newTabWidgets: wposLive }), 250); };
document.addEventListener('pointerdown', (e) => {
  if (!arranging) return;
  const el = e.target.closest('.w'); if (!el) return;
  e.preventDefault();
  wposLive = wposLive || { ...(S.newTabWidgets || {}) };
  const p = wpos(el.dataset.w);
  drag = { el, k: el.dataset.w, sx: e.clientX, sy: e.clientY, p };
  el.setPointerCapture(e.pointerId);
});
document.addEventListener('pointermove', (e) => {
  if (!drag) return;
  let x = drag.p.x + (e.clientX - drag.sx) / innerWidth * 100, y = drag.p.y + (e.clientY - drag.sy) / innerHeight * 100;
  // snap to the middle of the window
  const snapX = Math.abs(x - 50) < 1.2, snapY = Math.abs(y - 50) < 1.2;
  if (snapX) x = 50; if (snapY) y = 50;
  $('#guide-v').hidden = !snapX; $('#guide-h').hidden = !snapY;
  const p = { x: Math.max(0, Math.min(100, +x.toFixed(2))), y: Math.max(0, Math.min(100, +y.toFixed(2))), s: drag.p.s };
  wposLive[drag.k] = p; place(drag.el, p);
});
document.addEventListener('pointerup', () => { if (!drag) return; drag = null; $('#guide-v').hidden = $('#guide-h').hidden = true; saveWidgets(); });
document.addEventListener('wheel', (e) => {
  if (!arranging) return;
  const el = e.target.closest('.w'); if (!el) return;
  e.preventDefault();
  wposLive = wposLive || { ...(S.newTabWidgets || {}) };
  const p = wpos(el.dataset.w);
  p.s = Math.max(0.4, Math.min(2.5, +(p.s * (e.deltaY < 0 ? 1.06 : 1 / 1.06)).toFixed(3)));
  wposLive[el.dataset.w] = p; place(el, p); saveWidgets();
}, { passive: false });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && arranging) stopArrange(); });

// ---------------- Widgets: weather, calendar, countdown, own text ----------------
// clock face ticks (once)
{ const g = document.getElementById('ticks'); for (let i = 0; i < 12; i++) { const l = document.createElementNS('http://www.w3.org/2000/svg', 'line'); l.setAttribute('class', 'tick'); l.setAttribute('x1', 50); l.setAttribute('y1', i % 3 ? 8 : 6); l.setAttribute('x2', 50); l.setAttribute('y2', 11); l.setAttribute('transform', `rotate(${i * 30} 50 50)`); g.appendChild(l); } }
const WX = (c, day) => c === 0 ? [day ? '☀' : '☾', 'Clear'] : c <= 2 ? ['⛅', 'Partly cloudy'] : c === 3 ? ['☁', 'Cloudy'] : c <= 48 ? ['≋', 'Fog']
  : c <= 57 ? ['☂', 'Drizzle'] : c <= 67 ? ['☂', 'Rain'] : c <= 77 ? ['❄', 'Snow'] : c <= 82 ? ['☂', 'Showers'] : c <= 86 ? ['❄', 'Snow showers'] : ['⚡', 'Thunderstorm'];
let wxCity = '', wxT = 0;
function renderWidgets() {
  const w = $('#w-weather');
  w.hidden = !S.newTabWeather || !S.newTabWeatherCity;
  if (!w.hidden && (wxCity !== S.newTabWeatherCity || Date.now() - wxT > 20 * 60000)) {
    wxCity = S.newTabWeatherCity; wxT = Date.now();
    if (!w.textContent) w.textContent = 'Loading weather …';
    kern.call('weather', wxCity).then(r => {
      const [sym, txt] = WX(r.code, r.day);
      w.innerHTML = `<span class="sym"></span><div><div class="t"></div><div class="c"></div></div>`;
      w.querySelector('.sym').textContent = sym; w.querySelector('.t').textContent = r.temp + '°';
      w.querySelector('.c').textContent = txt + ' · ' + r.city;
    }).catch(e => { w.textContent = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); wxT = 0; });
  }
  const cal = $('#w-calendar');
  cal.hidden = !S.newTabCalendar;
  if (!cal.hidden) {
    const now = new Date(), y = now.getFullYear(), m = now.getMonth(), first = (new Date(y, m, 1).getDay() + 6) % 7, days = new Date(y, m + 1, 0).getDate();
    let h = `<div class="m">${now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</div><div class="g">` + ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map(x => `<span class="h">${x}</span>`).join('');
    for (let i = 0; i < first; i++) h += '<span class="d out"></span>';
    for (let d = 1; d <= days; d++) h += `<span class="d${d === now.getDate() ? ' today' : ''}">${d}</span>`;
    if (cal.dataset.k !== h) { cal.innerHTML = h + '</div>'; cal.dataset.k = h; }
  }
  $('#w-countdown').hidden = !S.newTabCountdown || !S.newTabCountdownDate;
  renderCountdown(new Date());
  const t = $('#w-text'); t.hidden = !S.newTabText || !S.newTabTextValue; t.textContent = S.newTabTextValue || '';
  renderPhotos();
}
// photo widget: own pictures, slideshow with a fade
let photoI = 0, photoAt = Date.now();
const photoUrl = (id) => 'kernel://newtab/photo?id=' + encodeURIComponent(id);
function renderPhotos() {
  const list = S.newTabPhotoList || [], w = $('#w-photo');
  w.hidden = !S.newTabPhoto || !list.length; w.dataset.frame = S.newTabPhotoFrame || 'rounded';
  if (!w.hidden) { photoI %= list.length; const src = photoUrl(list[photoI]), img = w.querySelector('img'); if (img.getAttribute('src') !== src) img.src = src; }
  const g = $('#photo-grid'), key = list.join();
  if (g.dataset.k === key) return; g.dataset.k = key; g.innerHTML = '';
  for (const id of list) {
    const d = document.createElement('div'); d.className = 'ph';
    const im = document.createElement('img'); im.src = photoUrl(id); im.loading = 'lazy';
    const x = document.createElement('button'); x.className = 'x sm'; x.title = 'Remove'; x.textContent = '✕';
    x.onclick = (e) => { e.stopPropagation(); kern.call('photo-remove', id); };
    d.append(im, x); g.appendChild(d);
  }
}
function tickPhoto() {
  const list = S.newTabPhotoList || [], w = $('#w-photo');
  if (w.hidden || list.length < 2 || Date.now() - photoAt < (Number(S.newTabPhotoSec) || 10) * 1000) return;
  photoAt = Date.now(); const img = w.querySelector('img');
  img.style.opacity = 0;
  setTimeout(() => { photoI = (photoI + 1) % list.length; img.onload = () => { img.style.opacity = 1; }; img.src = photoUrl(list[photoI]); }, 350);
}
$('#photo-add').onclick = (e) => { e.stopPropagation(); kern.call('photo-add'); };

// customize panel: an icon rail on the left switches between the sections
{
  const ICON = { Clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 'Text & fonts': '<path d="M5 7V5h14v2M12 5v14M9 19h6"/>',
    Colors: '<path d="M12 3a9 9 0 1 0 0 18c1 0 1.5-.8 1.5-1.6 0-1.2-1-1.4-1-2.4 0-.9.7-1.5 1.6-1.5H16a5 5 0 0 0 5-5c0-4.1-4-7.5-9-7.5z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7" r="1"/><circle cx="15" cy="7.5" r="1"/>',
    'Search box': '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>', Shortcuts: '<rect x="4" y="4" width="6" height="6" rx="1.5"/><rect x="14" y="4" width="6" height="6" rx="1.5"/><rect x="4" y="14" width="6" height="6" rx="1.5"/><rect x="14" y="14" width="6" height="6" rx="1.5"/>',
    Layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M9 12h12"/>', Widgets: '<rect x="4" y="4" width="7" height="7" rx="2"/><circle cx="17.5" cy="7.5" r="3.5"/><rect x="4" y="13" width="16" height="7" rx="2"/>',
    Browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/>', Background: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
    Advanced: '<path d="M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12"/>' };
  const DESC = { Clock: 'Style, format, font and color of the clock.', 'Text & fonts': 'Fonts for the whole page.', Colors: 'Text, accent and box colors.',
    'Search box': 'Look and position of the search box.', Shortcuts: 'Your sites: look, size and import.', Layout: 'Arrange everything freely or in a column.',
    Widgets: 'Weather, calendar, countdown, text and your own photos.', Browser: 'Theme, glass, transparency, tabs and toolbar.',
    Background: 'Wallpaper, live wallpaper, darken and blur.', Advanced: 'Your own CSS for anything else.' };
  const rail = $('#cust-rail');
  for (const d of document.querySelectorAll('#cust details')) {
    const name = d.querySelector('summary').textContent.trim();
    const p = document.createElement('p'); p.className = 'desc'; p.textContent = DESC[name] || ''; d.querySelector('summary').after(p);
    const b = document.createElement('button'); b.style.cssText = d.getAttribute('style'); b.title = name;
    b.innerHTML = `<span class="ico"><svg viewBox="0 0 24 24">${ICON[name] || ''}</svg></span><span class="nm"></span>`;
    b.querySelector('.nm').textContent = name.replace(' & fonts', '').replace(' box', '');
    b.onclick = () => { d.open = true; $('#cust-body').scrollTop = 0; };
    d.addEventListener('toggle', () => b.classList.toggle('on', d.open));
    b.classList.toggle('on', d.open); rail.appendChild(b);
  }
}
function renderCountdown(now) {
  const c = $('#w-countdown'); if (c.hidden) return;
  const ms = new Date(S.newTabCountdownDate) - now;
  const d = Math.floor(Math.abs(ms) / 864e5), h = Math.floor(Math.abs(ms) % 864e5 / 36e5), min = Math.floor(Math.abs(ms) % 36e5 / 6e4);
  const n = isNaN(ms) ? '–' : ms <= 0 ? 'Now!' : d ? `${d} day${d === 1 ? '' : 's'} ${h} h` : `${h} h ${min} min`;
  c.innerHTML = '<div class="n"></div><div class="l"></div>';
  c.querySelector('.n').textContent = n; c.querySelector('.l').textContent = S.newTabCountdownLabel ? 'until ' + S.newTabCountdownLabel : '';
}

// start last: onSettings uses everything above (let/const declared later would still be uninitialised → black page)
document.addEventListener('kern-settings', (e) => onSettings(e.detail));
if (window.kernTheme?.current) onSettings(window.kernTheme.current);
else kern.call('settings').then(s => { if (!started) onSettings(s); });

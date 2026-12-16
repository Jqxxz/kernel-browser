// Schwebendes Fenster: Vorschläge unter der Adressleiste und Tab-Suche (Strg+Umschalt+A)
const list = document.getElementById('list');
const q = document.getElementById('q');
let data = { mode: 'suggest', items: [], sel: -1 };
let tabSel = 0;

const ICON = {
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg>',
  history: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24"><path d="M12 4l2.5 5.2 5.5.8-4 3.9.9 5.6L12 16.9 7.1 19.5l.9-5.6-4-3.9 5.5-.8z"/></svg>',
  tab: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/></svg>',
  globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3.5 3 14.5 0 18M12 3c-3 3.5-3 14.5 0 18"/></svg>',
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function mark(text, query) {
  const t = esc(text);
  if (!query) return t;
  const i = String(text).toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return t;
  return esc(text.slice(0, i)) + '<b>' + esc(text.slice(i, i + query.length)) + '</b>' + esc(text.slice(i + query.length));
}
function icon(it) {
  if (it.favicon) return `<img src="${esc(it.favicon)}" alt="">`;
  return ICON[it.icon] || ICON.globe;
}

function renderSuggest() {
  list.innerHTML = data.items.map((it, i) => `<div class="row${i === data.sel ? ' sel' : ''}" data-i="${i}">
    <span class="ic">${icon(it)}</span><span class="t">${mark(it.title, data.query)}</span><span class="u">${esc(it.sub || '')}</span>
    ${it.tag ? `<span class="tag">${esc(it.tag)}</span>` : ''}</div>`).join('');
  for (const img of list.querySelectorAll('img')) img.onerror = () => { img.replaceWith(document.createRange().createContextualFragment(ICON.globe)); };
  report();
}

// ---- Tab-Suche ----
function filteredTabs() {
  const f = q.value.trim().toLowerCase();
  return data.items.filter(t => !f || (t.title + ' ' + t.sub).toLowerCase().includes(f));
}
function renderTabs() {
  const items = filteredTabs();
  if (tabSel >= items.length) tabSel = Math.max(0, items.length - 1);
  list.innerHTML = items.length ? items.map((it, i) => `<div class="row${i === tabSel ? ' sel' : ''}" data-id="${it.id}">
    <span class="ic">${icon(it)}</span><span class="t">${mark(it.title, q.value.trim())}</span><span class="u">${esc(it.sub)}</span>
    ${it.tag ? `<span class="tag">${esc(it.tag)}</span>` : ''}</div>`).join('') : '<div class="empty">Kein Tab gefunden</div>';
  for (const img of list.querySelectorAll('img')) img.onerror = () => { img.replaceWith(document.createRange().createContextualFragment(ICON.globe)); };
  list.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  report();
}
q.addEventListener('input', () => { tabSel = 0; renderTabs(); });
q.addEventListener('keydown', (e) => {
  const items = filteredTabs();
  if (e.key === 'ArrowDown') { e.preventDefault(); tabSel = Math.min(items.length - 1, tabSel + 1); renderTabs(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); tabSel = Math.max(0, tabSel - 1); renderTabs(); }
  else if (e.key === 'Enter') { e.preventDefault(); if (items[tabSel]) kern.call('pick-tab', items[tabSel].id); }
  else if (e.key === 'Escape') { e.preventDefault(); kern.call('close'); }
});

// Größe ans Hauptprogramm melden, damit das Fenster genau passt
function report() { requestAnimationFrame(() => kern.call('size', Math.ceil(document.getElementById('box').getBoundingClientRect().height) + 12)); }

list.addEventListener('mousedown', (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  e.preventDefault();
  if (data.mode === 'tabs') kern.call('pick-tab', Number(row.dataset.id));
  else kern.call('pick', Number(row.dataset.i), e.button === 1 || e.ctrlKey);
});
list.addEventListener('mousemove', (e) => {
  const row = e.target.closest('.row'); if (!row || data.mode !== 'tabs') return;
  const items = [...list.querySelectorAll('.row')]; const i = items.indexOf(row);
  if (i !== tabSel) { tabSel = i; items.forEach((r, j) => r.classList.toggle('sel', j === i)); }
});

kern.on((d) => {
  data = d;
  document.documentElement.dataset.theme = d.theme || 'dark';
  if (d.accent) document.documentElement.style.setProperty('--accent', d.accent);
  document.body.classList.toggle('tabs', d.mode === 'tabs');
  if (d.mode === 'tabs') {
    if (d.reset) { q.value = ''; tabSel = 0; }
    renderTabs(); q.focus();
  } else renderSuggest();
});

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function load() {
  const items = await kern.call('history', document.getElementById('q').value.trim());
  const box = document.getElementById('list');
  if (!items.length) { box.innerHTML = '<p class="muted">Kein Verlauf.</p>'; return; }
  let html = '', day = '';
  for (const h of items) {
    const d = new Date(h.time);
    const label = d.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    if (label !== day) { if (day) html += '</div>'; html += `<div class="day">${label}</div><div class="card">`; day = label; }
    let host = ''; try { host = new URL(h.url).hostname.replace(/^www\./, ''); } catch {}
    html += `<div class="item"><time>${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}</time>
      <a href="${esc(h.url)}" title="${esc(h.url)}">${esc(h.title || h.url)}</a><span class="h">${esc(host)}</span>
      <button title="Entfernen" data-u="${esc(h.url)}" data-t="${h.time}">✕</button></div>`;
  }
  box.innerHTML = html + '</div>';
  box.querySelectorAll('button[data-u]').forEach(b => b.onclick = async () => { await kern.call('history-delete', b.dataset.u, Number(b.dataset.t)); load(); });
}
document.getElementById('q').addEventListener('input', () => { clearTimeout(load.t); load.t = setTimeout(load, 200); });
document.getElementById('clear').onclick = async () => { if (confirm('Gesamten Verlauf löschen?')) { await kern.call('clear-history'); load(); } };
load();

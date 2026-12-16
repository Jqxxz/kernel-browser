const p = new URLSearchParams(location.search);
const url = p.get('url') || '';
let host = url; try { host = new URL(url).hostname; } catch {}
document.getElementById('host').textContent = host;
document.getElementById('code').textContent = (p.get('desc') || '') + ' (' + (p.get('code') || '') + ')';
document.title = host + ' – can’t be reached';
document.getElementById('retry').onclick = () => kern.call('navigate', url);

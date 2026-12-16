// Übernimmt Theme/Akzentfarbe aus den Einstellungen für interne Seiten
(function () {
  const mq = matchMedia('(prefers-color-scheme: dark)');
  let current = null;
  function apply(s) {
    current = s; window.kernTheme.current = s;
    const r = document.documentElement;
    r.dataset.theme = s.theme === 'dark' || (s.theme === 'system' && mq.matches) ? 'dark' : 'light';
    r.style.setProperty('--accent', s.accent);
    r.style.setProperty('--radius', s.radius + 'px');
    document.dispatchEvent(new CustomEvent('kern-settings', { detail: s }));
  }
  mq.addEventListener('change', () => current && apply(current));
  window.kernTheme = { apply };
  if (window.kern) { kern.call('settings').then(apply); kern.onSettings(apply); }
})();

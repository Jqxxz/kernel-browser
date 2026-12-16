// Läuft in jedem Tab (isoliert von der Seite). Zwei Aufgaben:
// 1) Interne kernel://-Seiten bekommen ihre API.
// 2) Normale Seiten: Passwörter merken/ausfüllen und Medien im DOM finden.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'kernel:') {
  contextBridge.exposeInMainWorld('kern', {
    call: (action, ...args) => ipcRenderer.invoke('page', action, ...args),
    onSettings: (fn) => ipcRenderer.on('settings', (_e, s) => fn(s)),
  });
} else if (/^https?:$/.test(location.protocol)) {
  // Passkeys: Seiten wie Google fragen beim Laden automatisch nach einem Passkey -> unter Windows springt jedes Mal
  // das Fenster "Hauptschlüssel auswählen" auf. Kernel erlaubt die Passkey-Abfrage nur direkt nach einem Klick des Nutzers.
  try {
    contextBridge.executeInMainWorld({ func: () => {
      const C = window.CredentialsContainer, P = window.PublicKeyCredential;
      if (!C || !P) return;
      const log = []; Object.defineProperty(window, '__kpkLog', { value: log });
      // Zeitpunkt des letzten echten Klicks/Tastendrucks (Webseiten können isTrusted nicht fälschen)
      let lastInput = -1e9;
      const mark = (e) => { if (e.isTrusted) lastInput = performance.now(); };
      window.addEventListener('pointerdown', mark, true);
      window.addEventListener('keydown', mark, true);
      const origGet = C.prototype.get;
      Object.defineProperty(C.prototype, 'get', { configurable: true, writable: true, value: function get(o) {
        if (o && o.publicKey) {
          if (o.mediation === 'conditional') { // stilles Vorschlagen im Eingabefeld: hier nicht möglich -> einfach nie antworten
            log.push('conditional');
            return new Promise((_, rej) => { const sg = o.signal; if (sg) sg.addEventListener('abort', () => rej(sg.reason || new DOMException('Aborted', 'AbortError')), { once: true }); });
          }
          // nur direkt nach einem Klick (z. B. "Passkey verwenden"); automatische Abfragen -> ablehnen wie "Abbrechen"
          if (performance.now() - lastInput > 1000 || !navigator.userActivation || !navigator.userActivation.isActive) {
            log.push('auto-blocked');
            return Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'));
          }
          log.push('user');
        }
        return origGet.call(this, o);
      } });
      if (typeof P.isConditionalMediationAvailable === 'function') P.isConditionalMediationAvailable = () => Promise.resolve(false);
    } });
  } catch {}
  // ---------------- Passwörter ----------------
  const visible = (el) => !!(el && el.offsetParent !== null && !el.disabled && el.type !== 'hidden');
  const pwFields = (root = document) => [...root.querySelectorAll('input[type="password"]')].filter(visible);

  function userFieldFor(pw) {
    const scope = pw.form || document;
    const inputs = [...scope.querySelectorAll('input')].filter(i => visible(i) && /^(text|email|tel|)$/.test(i.type || 'text'));
    // letztes Textfeld VOR dem Passwortfeld
    let best = null;
    for (const i of inputs) if (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) best = i;
    if (best) return best;
    return document.querySelector('input[autocomplete="username"], input[type="email"], input[name*="user" i], input[name*="mail" i], input[id*="user" i], input[id*="mail" i]');
  }

  let lastUser = '';
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t instanceof HTMLInputElement && t.type !== 'password' && /^(text|email|tel)$/.test(t.type) && t.value && t.value.length < 200) {
      if (/user|mail|login|account|name|id/i.test(t.name + t.id + t.autocomplete + t.type)) lastUser = t.value;
    }
  }, true);

  function capture(root) {
    if (!document.querySelector('input[type="password"]')) return; // billig: kein Layout ohne Passwortfeld
    const pw = pwFields(root).find(p => p.value);
    if (!pw) return;
    const all = pwFields(pw.form || document).filter(p => p.value);
    // Registrierung/Passwort ändern: das letzte (neue) Passwort nehmen
    const password = all.length > 1 ? all[all.length - 1].value : pw.value;
    const user = userFieldFor(pw);
    ipcRenderer.send('web:pw-submit', { username: (user && user.value) || lastUser || '', password });
  }
  document.addEventListener('submit', (e) => capture(e.target), true);
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('button, input[type="submit"], [role="button"]');
    if (b) setTimeout(() => capture(b.form || document), 0);
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement && (e.target.type === 'password' || e.target.form?.querySelector('input[type="password"]'))) capture(e.target.form || document);
  }, true);

  // Wert so setzen, dass auch React/Vue/Angular es mitbekommen
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  function fill(el, value) {
    if (!el) return;
    el.focus();
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const loginPw = () => pwFields().filter(p => p.autocomplete !== 'new-password');
  const userOnlyField = () => {
    const u = document.querySelector('input[autocomplete~="username"], input[type="email"], input[name*="user" i], input[name*="login" i], input[id*="user" i], input[name="identifier"]');
    return u && visible(u) && /^(text|email|tel|)$/.test(u.type || 'text') ? u : null;
  };
  // Absenden wie ein Mensch: Anmelde-Knopf im Formular, sonst requestSubmit, sonst Enter
  function submit(field) {
    const scope = field.form || field.closest('form, [role="form"], main, body') || document;
    const btns = [...scope.querySelectorAll('button, input[type="submit"], [role="button"]')].filter(visible);
    const btn = btns.find(b => b.type === 'submit' && !/google|apple|facebook|microsoft|github/i.test(b.textContent || ''))
      || btns.find(b => /^(anmelden|einloggen|login|log in|sign in|weiter|next|continue|fortfahren|submit)$/i.test((b.textContent || b.value || b.getAttribute('aria-label') || '').trim()));
    if (btn) { btn.click(); return; }
    if (field.form) { field.form.requestSubmit ? field.form.requestSubmit() : field.form.submit(); return; }
    for (const type of ['keydown', 'keypress', 'keyup']) field.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  }
  function login(c, doSubmit) {
    const pw = loginPw()[0];
    if (pw) {
      const user = userFieldFor(pw);
      if (user && c.username && user.value !== c.username) fill(user, c.username);
      fill(pw, c.password);
      if (doSubmit) setTimeout(() => submit(pw), 120);
      return;
    }
    const u = userOnlyField();   // mehrstufig (Google, Microsoft ...): erst Benutzername, Passwort-Seite folgt
    if (u) {
      fill(u, c.username);
      if (doSubmit) { ipcRenderer.send('web:pw-chosen', c.username); setTimeout(() => submit(u), 120); }
    }
  }

  // ---------- Anmelde-Popup oben rechts (eigenes, abgeschottetes Shadow-DOM) ----------
  let popup = null, info = null, closedHere = false, autoDone = false;
  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .box { position: fixed; top: 12px; right: 12px; z-index: 2147483647; width: 320px; font: 13px/1.4 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;
      color: #ececf1; background: #16161a; border: 1px solid #2c2c33; border-radius: 12px; box-shadow: 0 12px 32px rgba(0,0,0,.45); overflow: hidden;
      animation: in .16s ease-out; }
    @keyframes in { from { opacity: 0; transform: translateY(-6px); } }
    .hd { display: flex; align-items: center; gap: 9px; padding: 11px 10px 8px 14px; }
    .k { width: 20px; height: 20px; border-radius: 5px; background: #8b7cf6; color: #0c0c0f; font-weight: 800; font-size: 12px; display: grid; place-items: center; flex: none; }
    .t { flex: 1; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .x { width: 26px; height: 26px; border: 0; border-radius: 6px; background: none; color: #9b9ba7; cursor: pointer; font-size: 14px; }
    .x:hover { background: rgba(255,255,255,.08); color: #fff; }
    .list { padding: 0 6px 6px; max-height: 260px; overflow-x: hidden; overflow-y: auto; }
    .acc { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px; border: 0; border-radius: 8px; background: none; color: inherit; text-align: left; cursor: pointer; font: inherit; }
    .acc:hover { background: rgba(255,255,255,.06); }
    .av { width: 28px; height: 28px; border-radius: 50%; background: #2a2a31; display: grid; place-items: center; font-weight: 600; color: #c9c2ff; flex: none; }
    .who { flex: 1; min-width: 0; }
    .u { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .d { color: #9b9ba7; font-size: 12px; letter-spacing: 2px; }
    .go { flex: none; height: 28px; padding: 0 12px; border: 0; border-radius: 7px; background: #8b7cf6; color: #fff; font: 600 12.5px inherit; font-family: inherit; cursor: pointer; }
    .go:hover { filter: brightness(1.1); }
    .fill { flex: none; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: none; color: #9b9ba7; font: 12px inherit; font-family: inherit; cursor: pointer; }
    .fill:hover { color: #fff; background: rgba(255,255,255,.06); }`;
  function closePopup(remember) {
    if (popup) { popup.remove(); popup = null; }
    if (remember) { closedHere = true; ipcRenderer.send('web:pw-dismiss'); }
  }
  function showPopup() {
    if (popup || !info || !document.documentElement) return;
    const host = document.createElement('kernel-login');
    const root = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style'); st.textContent = CSS;
    const box = document.createElement('div'); box.className = 'box';
    const hd = document.createElement('div'); hd.className = 'hd';
    const k = document.createElement('div'); k.className = 'k'; k.textContent = 'K';
    const t = document.createElement('div'); t.className = 't'; t.textContent = 'Anmelden bei ' + info.host;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Schließen';
    x.addEventListener('click', (e) => { if (e.isTrusted) closePopup(true); });
    hd.append(k, t, x);
    const list = document.createElement('div'); list.className = 'list';
    for (const c of info.creds.slice(0, 8)) {
      const row = document.createElement('div'); row.className = 'acc'; row.tabIndex = 0;
      const av = document.createElement('div'); av.className = 'av'; av.textContent = (c.username || '?')[0].toUpperCase();
      const who = document.createElement('div'); who.className = 'who';
      const u = document.createElement('div'); u.className = 'u'; u.textContent = c.username || '(ohne Benutzername)';
      const d = document.createElement('div'); d.className = 'd'; d.textContent = '••••••••';
      who.append(u, d);
      const f = document.createElement('button'); f.className = 'fill'; f.textContent = 'Ausfüllen'; f.title = 'Nur ausfüllen, nicht absenden';
      const go = document.createElement('button'); go.className = 'go'; go.textContent = 'Anmelden';
      // nur echte Klicks des Nutzers – die Webseite selbst kann das nicht auslösen
      f.addEventListener('click', (e) => { if (!e.isTrusted) return; e.stopPropagation(); closePopup(false); login(c, false); });
      go.addEventListener('click', (e) => { if (!e.isTrusted) return; e.stopPropagation(); closePopup(false); login(c, true); });
      row.addEventListener('click', (e) => { if (!e.isTrusted) return; closePopup(false); login(c, true); });
      row.append(av, who, f, go);
      list.appendChild(row);
    }
    box.append(hd, list);
    root.append(st, box);
    document.documentElement.appendChild(host);
    popup = host;
  }
  async function checkLogin() {
    if (closedHere) return;
    const hasPw = loginPw().length > 0;
    if (!hasPw && !userOnlyField()) { closePopup(false); return; }
    if (!info) info = await ipcRenderer.invoke('web:pw-query');
    if (!info || !info.creds.length) return;
    // zweiter Schritt eines Logins, den der Nutzer gerade gestartet hat: Passwort direkt eintragen und absenden
    if (info.auto !== null && hasPw && !autoDone) {
      const c = info.creds.find(x => x.username === info.auto) || (info.creds.length === 1 ? info.creds[0] : null);
      if (c) { autoDone = true; ipcRenderer.send('web:pw-auto-used'); login(c, true); return; }
    }
    if (info.dismissed) return;
    showPopup();
  }

  // ---------------- Medien im DOM ----------------
  const sent = new Set();
  function abs(u) { try { return new URL(u, location.href).href; } catch { return ''; } }
  function biggestSrcset(srcset) {
    let best = '', bw = 0;
    for (const part of (srcset || '').split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      const w = parseFloat(d) || 1;
      if (u && w >= bw) { best = u; bw = w; }
    }
    return best;
  }
  function scanMedia() {
    const out = [];
    const push = (url, type, extra = {}) => {
      url = abs(url);
      if (!/^https?:/.test(url) || sent.has(url)) return;
      sent.add(url); out.push({ url, type, ...extra });
    };
    for (const v of document.querySelectorAll('video, audio')) {
      const type = v.tagName === 'VIDEO' ? 'video' : 'audio';
      const src = v.currentSrc || v.src;
      if (src && !src.startsWith('blob:')) push(src, type, { poster: v.poster ? abs(v.poster) : '' });
      for (const s of v.querySelectorAll('source')) if (s.src && !s.src.startsWith('blob:')) push(s.src, type);
    }
    for (const img of document.images) {
      const big = biggestSrcset(img.srcset) || img.currentSrc || img.src;
      if (img.naturalWidth && img.naturalWidth * img.naturalHeight >= 120 * 120) push(big, 'image', { w: img.naturalWidth, h: img.naturalHeight });
    }
    for (const s of document.querySelectorAll('picture source[srcset]')) push(biggestSrcset(s.srcset), 'image');
    for (const m of document.querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]')) push(m.content, 'video');
    for (const m of document.querySelectorAll('meta[property="og:image"]')) push(m.content, 'image');
    if (out.length) ipcRenderer.send('web:media', out);
  }

  // Leichtgewichtig: kein Dauer-Beobachter. Autofill läuft beim Laden, kurz danach (für SPAs)
  // und wenn ein Login-Feld fokussiert wird. Medien werden nur beim Laden, beim Abspielen
  // und auf Anfrage (Medien-Panel geöffnet) gesammelt.
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 50));
  // Medien nur automatisch suchen, wenn das in Kernel eingeschaltet ist (sonst nur auf Anfrage aus dem Medien-Fenster)
  let mediaAuto = false;
  // Sofort-Links (Turbo): Chromium lädt einen Link schon, während der Mauszeiger darauf ruht (Speculation Rules).
  // Klick -> Seite ist meist schon fertig. Abmelde-/Lösch-/Download-Links werden nie vorgeladen.
  const NO = ['/*logout*', '/*logoff*', '/*signout*', '/*sign-out*', '/*sign_out*', '/*abmelden*', '/*ausloggen*', '/*delete*', '/*remove*',
    '/*unsubscribe*', '/*cart*', '/*checkout*', '/*warenkorb*', '/*download*', '/*.zip', '/*.exe', '/*.pdf'];
  function instantLinks() {
    if (!document.head || document.querySelector('script[data-kernel-rules]')) return;
    const where = { and: [{ href_matches: '/*' }, { not: { href_matches: NO } },
      { not: { selector_matches: '[download], [rel~="nofollow"], [target="_blank"], [data-turbo="false"]' } }] };
    const s = document.createElement('script');
    s.type = 'speculationrules'; s.dataset.kernelRules = '1';
    s.textContent = JSON.stringify({ prerender: [{ where, eagerness: 'moderate' }], prefetch: [{ where, eagerness: 'moderate' }] });
    document.head.appendChild(s);
  }
  ipcRenderer.invoke('web:page-config').then(c => {
    mediaAuto = !!c?.mediaAuto;
    if (c?.instantLinks && window === window.top) {
      if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', instantLinks, { once: true }); else instantLinks();
    }
  }).catch(() => {});
  const run = () => idle(() => { checkLogin(); if (mediaAuto) scanMedia(); }, { timeout: 1500 });
  window.addEventListener('DOMContentLoaded', run, { once: true });
  window.addEventListener('load', () => { run(); setTimeout(checkLogin, 1500); setTimeout(checkLogin, 4000); }, { once: true });
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && (el.type === 'password' || el.type === 'email' || /username/.test(el.autocomplete))) { closedHere = false; checkLogin(); }
  }, true);
  let playT = null;
  document.addEventListener('play', () => { if (!mediaAuto) return; clearTimeout(playT); playT = setTimeout(scanMedia, 400); }, true);
  ipcRenderer.on('kernel:scan-media', () => scanMedia());
}

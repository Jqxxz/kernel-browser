// Runs in every tab (isolated from the page). Two jobs:
// 1) Internal kernel:// pages get their API.
// 2) Normal pages: save/fill passwords and find media in the DOM.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

if (location.protocol === 'kernel:') {
  contextBridge.exposeInMainWorld('kern', {
    call: (action, ...args) => ipcRenderer.invoke('page', action, ...args),
    onSettings: (fn) => ipcRenderer.on('settings', (_e, s) => fn(s)),
    onEvent: (fn) => ipcRenderer.on('kernel:event', (_e, d) => fn(d)),
    // path of a file the user dropped / picked (the converter hands it to FFmpeg)
    filePath: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
  });
} else if (/^https?:$/.test(location.protocol)) {
  // YouTube ad shield: page-world script at document start (before YouTube's own code), like Brave
  if (/(^|\.)youtube\.com$/.test(location.hostname)) {
    try { if (ipcRenderer.sendSync('web:yt-shield')) contextBridge.executeInMainWorld({ func: youtubeShield }); } catch {}
  }
  // Passkeys: sites like Google ask for a passkey automatically on load -> on Windows the
  // "Choose a passkey" window pops up every time. Kernel only allows passkey requests right after a user click.
  try {
    contextBridge.executeInMainWorld({ func: () => {
      const C = window.CredentialsContainer, P = window.PublicKeyCredential;
      if (!C || !P) return;
      const log = []; Object.defineProperty(window, '__kpkLog', { value: log });
      // time of the last real click/key press (web pages can't fake isTrusted)
      let lastInput = -1e9;
      const mark = (e) => { if (e.isTrusted) lastInput = performance.now(); };
      window.addEventListener('pointerdown', mark, true);
      window.addEventListener('keydown', mark, true);
      const origGet = C.prototype.get;
      Object.defineProperty(C.prototype, 'get', { configurable: true, writable: true, value: function get(o) {
        if (o && o.publicKey) {
          if (o.mediation === 'conditional') { // silent autofill suggestion in the input: not possible here -> just never answer
            log.push('conditional');
            return new Promise((_, rej) => { const sg = o.signal; if (sg) sg.addEventListener('abort', () => rej(sg.reason || new DOMException('Aborted', 'AbortError')), { once: true }); });
          }
          // only right after a click (e.g. "Use passkey"); automatic requests -> reject like "Cancel"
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
  // ---------------- Passwords ----------------
  const visible = (el) => !!(el && el.offsetParent !== null && !el.disabled && el.type !== 'hidden');
  const pwFields = (root = document) => [...root.querySelectorAll('input[type="password"]')].filter(visible);

  function userFieldFor(pw) {
    const scope = pw.form || document;
    const inputs = [...scope.querySelectorAll('input')].filter(i => visible(i) && /^(text|email|tel|)$/.test(i.type || 'text'));
    // last text field BEFORE the password field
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
    if (!document.querySelector('input[type="password"]')) return; // cheap: no layout work without a password field
    const pw = pwFields(root).find(p => p.value);
    if (!pw) return;
    const all = pwFields(pw.form || document).filter(p => p.value);
    // sign-up/change password: take the last (new) password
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

  // set the value so React/Vue/Angular notice it too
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
  // submit like a human: sign-in button in the form, else requestSubmit, else Enter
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
    const u = userOnlyField();   // multi-step (Google, Microsoft ...): username first, password page follows
    if (u) {
      fill(u, c.username);
      if (doSubmit) { ipcRenderer.send('web:pw-chosen', c.username); setTimeout(() => submit(u), 120); }
    }
  }

  // ---------- Sign-in popup top right (own, sealed shadow DOM) ----------
  let popup = null, info = null, closedHere = false, autoDone = false, toast = null;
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
    if (remember) closedHere = true;   // only for this page; on the next visit Kernel offers it again
  }
  // small notice in the corner while Kernel signs in automatically
  function signingIn(user) {
    if (toast || !document.documentElement) return;
    const host = document.createElement('kernel-login');
    const root = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style');
    st.textContent = ':host{all:initial}.b{position:fixed;top:12px;right:12px;z-index:2147483647;display:flex;align-items:center;gap:9px;padding:10px 14px;border-radius:10px;' +
      'background:#16161a;border:1px solid #2c2c33;color:#ececf1;font:13px "Segoe UI",system-ui,sans-serif;box-shadow:0 10px 28px rgba(0,0,0,.45)}' +
      '.k{width:18px;height:18px;border-radius:5px;background:#8b7cf6;color:#0c0c0f;font-weight:800;font-size:11px;display:grid;place-items:center}';
    const b = document.createElement('div'); b.className = 'b';
    const k = document.createElement('div'); k.className = 'k'; k.textContent = 'K';
    const t = document.createElement('span'); t.textContent = 'Signing in as ' + (user || 'your account') + ' …';
    b.append(k, t); root.append(st, b);
    document.documentElement.appendChild(host);
    toast = host;
    setTimeout(() => { host.remove(); toast = null; }, 3500);
  }
  function showPopup() {
    if (popup || !info || !document.documentElement) return;
    const host = document.createElement('kernel-login');
    const root = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style'); st.textContent = CSS;
    const box = document.createElement('div'); box.className = 'box';
    const hd = document.createElement('div'); hd.className = 'hd';
    const k = document.createElement('div'); k.className = 'k'; k.textContent = 'K';
    const t = document.createElement('div'); t.className = 't'; t.textContent = 'Sign in to ' + info.host;
    const x = document.createElement('button'); x.className = 'x'; x.textContent = '✕'; x.title = 'Close';
    x.addEventListener('click', (e) => { if (e.isTrusted) closePopup(true); });
    hd.append(k, t, x);
    const list = document.createElement('div'); list.className = 'list';
    for (const c of info.creds.slice(0, 8)) {
      const row = document.createElement('div'); row.className = 'acc'; row.tabIndex = 0;
      const av = document.createElement('div'); av.className = 'av'; av.textContent = (c.username || '?')[0].toUpperCase();
      const who = document.createElement('div'); who.className = 'who';
      const u = document.createElement('div'); u.className = 'u'; u.textContent = c.username || '(no username)';
      const d = document.createElement('div'); d.className = 'd'; d.textContent = '••••••••';
      who.append(u, d);
      const f = document.createElement('button'); f.className = 'fill'; f.textContent = 'Fill'; f.title = 'Fill in only, do not submit';
      const go = document.createElement('button'); go.className = 'go'; go.textContent = 'Sign in';
      // only real user clicks – the web page itself can't trigger this
      const use = (submit) => { closePopup(false); ipcRenderer.send('web:pw-used', c.username); login(c, submit); };
      f.addEventListener('click', (e) => { if (!e.isTrusted) return; e.stopPropagation(); use(false); });
      go.addEventListener('click', (e) => { if (!e.isTrusted) return; e.stopPropagation(); use(true); });
      row.addEventListener('click', (e) => { if (!e.isTrusted) return; use(true); });
      row.append(av, who, f, go);
      list.appendChild(row);
    }
    box.append(hd, list);
    root.append(st, box);
    document.documentElement.appendChild(host);
    popup = host;
  }
  let checking = false;
  async function checkLogin() {
    if (closedHere || checking) return;
    const hasPw = loginPw().length > 0;
    if (!hasPw && !userOnlyField()) { closePopup(false); return; }
    checking = true;
    try {
      if (!info) info = await ipcRenderer.invoke('web:pw-query');
      if (!info || !info.creds.length) return;
      // second step of a login the user just started: fill in the password and submit
      if (info.auto !== null && hasPw && !autoDone) {
        const c = info.creds.find(x => x.username === info.auto) || (info.creds.length === 1 ? info.creds[0] : null);
        if (c) { autoDone = true; ipcRenderer.send('web:pw-auto-used'); login(c, true); return; }
      }
      // automatic: the only saved account (or the one used last) is filled in right away –
      // and Kernel signs in by itself, once. If the same site shows the login again soon after
      // (wrong password, captcha ...), it only fills in and shows the popup: never a login loop.
      const c = info.creds.length === 1 ? info.creds[0] : info.creds.find(x => x.lastUsed) || null;
      if (c && !autoDone) {
        autoDone = true;
        if (info.autoSignIn && !info.recentAuto) {
          ipcRenderer.send('web:pw-auto-submit');
          signingIn(c.username);
          login(c, true);
          return;
        }
        login(c, false);
      }
      showPopup();
    } finally { checking = false; }
  }
  // login forms that appear later (single-page apps, pop-up dialogs): watch the page for a short while
  function watchForLogin(ms = 20000) {
    if (!window.MutationObserver || !document.documentElement) return;
    let t = null;
    const mo = new MutationObserver(() => {
      if (t) return;
      t = setTimeout(() => { t = null; if (document.querySelector('input[type="password"], input[autocomplete~="username"], input[type="email"]')) checkLogin(); }, 300);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => mo.disconnect(), ms);
  }
  ipcRenderer.on('kernel:check-login', () => { closedHere = false; checkLogin(); watchForLogin(10000); });

  // ---------------- Media in the DOM ----------------
  const sent = new Set(), sentDur = new Set();
  let sentHasVideo = false;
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
      if (!/^https?:/.test(url)) return;
      if (sent.has(url)) {
        // length becomes known only after the video's metadata loaded: send it once more
        if (extra.duration && !sentDur.has(url)) { sentDur.add(url); out.push({ url, type, duration: extra.duration, height: extra.height || 0 }); }
        return;
      }
      sent.add(url); if (extra.duration) sentDur.add(url);
      out.push({ url, type, ...extra });
    };
    if (!sentHasVideo && document.querySelector('video')) { sentHasVideo = true; ipcRenderer.send('web:has-video'); }
    for (const v of document.querySelectorAll('video, audio')) {
      const type = v.tagName === 'VIDEO' ? 'video' : 'audio';
      const src = v.currentSrc || v.src;
      const duration = isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration) : 0;
      if (src && !src.startsWith('blob:')) push(src, type, { poster: v.poster ? abs(v.poster) : '', duration, height: v.videoHeight || 0 });
      for (const s of v.querySelectorAll('source')) if (s.src && !s.src.startsWith('blob:')) push(s.src, type, { duration: s.src === src ? duration : 0 });
      if (!duration && !v.__kDur) { v.__kDur = true; v.addEventListener('loadedmetadata', () => scanMedia(), { once: true }); }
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

  // Lightweight: no permanent observer. The sign-in check runs on load, shortly after (for SPAs)
  // and when a login field gets focus. Media is only collected on load, on play
  // and on request (media panel opened).
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 50));
  // only search for media automatically if enabled in Kernel (otherwise only on request from the media panel)
  let mediaAuto = false;
  // Instant links (Turbo): Chromium already loads a link while the pointer rests on it (Speculation Rules).
  // Click -> the page is usually ready. Logout/delete/download links are never preloaded.
  const NO = ['/*logout*', '/*logoff*', '/*signout*', '/*sign-out*', '/*sign_out*', '/*abmelden*', '/*ausloggen*', '/*delete*', '/*remove*',
    '/*unsubscribe*', '/*cart*', '/*checkout*', '/*warenkorb*', '/*download*', '/*.zip', '/*.exe', '/*.pdf'];
  function instantLinks() {
    if (!document.head || document.querySelector('script[data-kernel-rules]')) return;
    const where = { and: [{ href_matches: '/*' }, { not: { href_matches: NO } },
      { not: { selector_matches: '[download], [rel~="nofollow"], [target="_blank"], [data-turbo="false"]' } }] };
    const s = document.createElement('script');
    s.type = 'speculationrules'; s.dataset.kernelRules = '1';
    // prefetch only: prerendered pages are never shown in Electron, they only cost CPU and memory
    s.textContent = JSON.stringify({ prefetch: [{ where, eagerness: 'moderate' }] });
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
  window.addEventListener('DOMContentLoaded', () => watchForLogin(), { once: true });
  document.addEventListener('focusin', (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && (el.type === 'password' || el.type === 'email' || /username/.test(el.autocomplete))) { closedHere = false; checkLogin(); }
  }, true);
  let playT = null;
  document.addEventListener('play', () => { if (!mediaAuto) return; clearTimeout(playT); playT = setTimeout(scanMedia, 400); }, true);
  ipcRenderer.on('kernel:scan-media', () => scanMedia());
  // ---------------- Translate page (in place, like Chrome) ----------------
  // Only text is swapped: layout, links, logins and scripts keep working. Whole paragraphs are translated
  // (links and bold text inside them stay the same elements), what's on screen first, the rest as it
  // comes near the screen. New content (infinite scroll, single-page apps) follows automatically.
  const TR = { on: false, to: 'en', from: '', restore: new Map(), ours: new WeakSet(), units: new WeakSet(), retries: new WeakMap(), val: new WeakMap(),
    pending: new Map(), queue: [], inflight: 0, timer: null, io: null, mo: null, title: null, cache: new Map(), checked: false };
  const TR_SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'TEXTAREA', 'KBD', 'SAMP', 'VAR', 'SVG', 'MATH', 'TEMPLATE', 'CANVAS', 'KERNEL-LOGIN']);
  const TR_INLINE = new Set(['A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'SMALL', 'SUP', 'SUB', 'MARK', 'ABBR', 'CITE', 'Q', 'U', 'S', 'TIME', 'FONT', 'BDI', 'DFN', 'INS', 'DEL']);
  const trSkipCache = new WeakMap();
  function trSkipped(el) {
    if (!el) return true;
    if (trSkipCache.has(el)) return trSkipCache.get(el);
    let r = TR_SKIP.has(el.tagName) || el.isContentEditable || el.getAttribute('translate') === 'no' || el.classList.contains('notranslate');
    if (!r && el.parentElement) r = trSkipped(el.parentElement);
    trSkipCache.set(el, r);
    return r;
  }
  const trWorthy = (s) => { const t = (s || '').trim(); return t.length >= 2 && /\p{L}/u.test(t) || /[぀-鿿가-힯]/.test(t); };
  const trEsc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const trParse = (html) => new DOMParser().parseFromString('<body>' + html, 'text/html').body;
  // a simple inline element: <a>, <b> ... holding only text
  const trSimple = (el) => TR_INLINE.has(el.tagName) && !el.firstElementChild && !trSkipped(el);
  // paragraph-like element whose content is text + simple inline elements -> translated as one piece
  function trUnitOf(textNode) {
    let p = textNode.parentElement;
    if (p && trSimple(p) && p.parentElement) p = p.parentElement;
    if (!p || p === document.body || p.childNodes.length > 60) return null;
    for (const c of p.children) if (!trSimple(c)) return null;
    return p.textContent.length <= 4000 ? p : null;
  }
  // items: something with text to translate. src() = HTML sent to the service, apply(html) puts the result in
  function textItem(n) {
    const v = n.nodeValue, t = v.trim(), lead = v.slice(0, v.indexOf(t)), trail = v.slice(v.indexOf(t) + t.length);
    return { key: n, src: () => trEsc(t), alive: () => n.isConnected && n.nodeValue === v,
      apply: (h) => { const x = lead + trParse(h).textContent + trail; TR.restore.set(n, () => { if (n.isConnected) n.nodeValue = v; }); TR.ours.add(n); TR.val.set(n, x); n.nodeValue = x; } };
  }
  function unitItem(el) {
    const kids = [...el.childNodes];
    const inl = kids.filter(c => c.nodeType === 1);
    const texts = inl.map(c => c.textContent);
    const html = kids.map(c => c.nodeType === 3 ? trEsc(c.nodeValue) : c.nodeType === 1 ? `<${c.tagName.toLowerCase()} i="${inl.indexOf(c)}">${trEsc(c.textContent)}</${c.tagName.toLowerCase()}>` : '').join('');
    return { key: el, src: () => html.trim(), alive: () => el.isConnected && el.childNodes.length === kids.length,
      apply: (h) => {
        const body = trParse(h); const used = new Set(); const out = [];
        for (const c of body.childNodes) {
          if (c.nodeType === 3) { const t = document.createTextNode(c.nodeValue); TR.ours.add(t); out.push(t); }
          else if (c.nodeType === 1 && c.hasAttribute('i')) {
            const k = +c.getAttribute('i'); const orig = inl[k];
            if (!orig || used.has(k)) continue;
            used.add(k); orig.textContent = c.textContent; if (orig.firstChild) TR.ours.add(orig.firstChild); out.push(orig);
          } else if (c.nodeType === 1) { const t = document.createTextNode(c.textContent); TR.ours.add(t); out.push(t); }
        }
        if (used.size !== inl.length) return; // the service lost a link -> keep the original rather than break it
        // keep the spacing around the paragraph as it was
        const first = kids.find(c => c.nodeType === 3), lead = first && first === kids[0] ? first.nodeValue.match(/^\s*/)[0] : '';
        if (lead && out[0]?.nodeType === 3) out[0].nodeValue = lead + out[0].nodeValue.replace(/^\s+/, '');
        TR.restore.set(el, () => { if (!el.isConnected) return; inl.forEach((c, i) => { c.textContent = texts[i]; }); el.replaceChildren(...kids); });
        TR.units.add(el);
        el.replaceChildren(...out);
      } };
  }
  function attrItem(el, a) {
    const v = el.getAttribute(a) || '';
    return { key: el, src: () => trEsc(v.trim()), alive: () => el.isConnected,
      apply: (h) => { TR.restore.set(el, () => el.setAttribute(a, v)); el.setAttribute(a, trParse(h).textContent); } };
  }
  function trCollect(root) {
    if (!TR.on || !root) return;
    const seen = new Set();
    const add = (el, item) => { let l = TR.pending.get(el); if (!l) { l = []; TR.pending.set(el, l); TR.io.observe(el); } l.push(item); };
    const take = (n) => {
      if (TR.ours.has(n) || !trWorthy(n.nodeValue) || trSkipped(n.parentElement)) return;
      const u = trUnitOf(n);
      if (u) { if (!seen.has(u) && !TR.units.has(u) && !TR.restore.has(u)) { seen.add(u); add(u, unitItem(u)); } return; }
      if (!TR.restore.has(n)) add(n.parentElement, textItem(n));
    };
    if (root.nodeType === 3) return take(root);
    if (root.nodeType !== 1 || trSkipped(root)) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) take(n);
    if (root.querySelectorAll) for (const el of root.querySelectorAll('[placeholder]')) if (!TR.restore.has(el) && trWorthy(el.getAttribute('placeholder')) && !trSkipped(el)) add(el, attrItem(el, 'placeholder'));
  }
  // what just came on screen goes to the front of the queue
  function trEnqueue(items) {
    const fresh = [];
    for (const it of items) { const hit = TR.cache.get(it.src()); if (hit !== undefined) { if (hit !== it.src()) it.apply(hit); } else fresh.push(it); }
    if (!fresh.length) return;
    TR.queue = fresh.concat(TR.queue);
    if (!TR.timer) TR.timer = setTimeout(trFlush, 30);
  }
  function trFlush() {
    TR.timer = null;
    while (TR.on && TR.queue.length && TR.inflight < 3) {
      const batch = []; let chars = 0;
      while (TR.queue.length && batch.length < 80 && chars < 4500) { const it = TR.queue.shift(); if (!it.alive()) continue; batch.push(it); chars += it.src().length; }
      if (!batch.length) break;
      const texts = [...new Set(batch.map(it => it.src()))];
      TR.inflight++;
      ipcRenderer.invoke('web:translate', texts, TR.to).then((r) => {
        if (!TR.on || !r) return;
        if (r.error) { trState({ error: r.error }); return; }
        if (!TR.checked) {
          TR.checked = true; TR.from = r.from || TR.from;
          // already in the target language: nothing to do
          if (TR.from && TR.from.split('-')[0] === TR.to.split('-')[0]) { trStop(); trState({ same: true }); return; }
          trState({});
        }
        texts.forEach((t, i) => { if (r.texts[i] != null) TR.cache.set(t, r.texts[i]); });
        for (const it of batch) {
          if (!it.alive()) continue;
          const tr = TR.cache.get(it.src());
          if (tr != null && tr !== it.src()) { try { it.apply(tr); } catch {} }
        }
      }).catch(() => {}).finally(() => { TR.inflight--; if (TR.queue.length && !TR.timer) TR.timer = setTimeout(trFlush, 0); });
    }
  }
  function trState(extra) { ipcRenderer.send('web:translate-state', { on: TR.on, from: TR.from, to: TR.to, ...extra }); }
  function trStart(to) {
    if (TR.on || !document.body) return;
    TR.on = true; TR.to = to || 'en'; TR.checked = false; TR.cache.clear();
    TR.io = new IntersectionObserver((entries) => {
      const items = [];
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        TR.io.unobserve(e.target);
        const l = TR.pending.get(e.target); TR.pending.delete(e.target);
        if (l) items.push(...l);
      }
      if (items.length) trEnqueue(items);
    }, { rootMargin: '1000px 0px' });
    TR.mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'childList') { for (const n of m.addedNodes) if (!TR.ours.has(n) && !(n.nodeType === 1 && TR.units.has(n.parentElement) && TR_INLINE.has(n.tagName))) trCollect(n); }
        else if (m.type === 'characterData') {
          const n = m.target;
          if (TR.val.get(n) === n.nodeValue || (TR.ours.has(n) && !TR.restore.has(n))) continue; // our own change
          if (!trWorthy(n.nodeValue) || trSkipped(n.parentElement)) continue;
          // the page put its own text back (frameworks re-render): translate again, but not endlessly
          const c = (TR.retries.get(n) || 0) + 1; TR.retries.set(n, c);
          if (c <= 3) { TR.restore.delete(n); TR.ours.delete(n); trCollect(n); }
        }
      }
    });
    TR.mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    TR.title = document.title;
    if (trWorthy(document.title)) {
      const v = document.title;
      trEnqueue([{ key: 'title', src: () => trEsc(v.trim()), alive: () => TR.on, apply: (h) => { document.title = trParse(h).textContent; } }]);
    }
    trCollect(document.body);
    trState({ busy: true });
  }
  function trStop() {
    if (!TR.on) return;
    TR.on = false;
    clearTimeout(TR.timer); TR.timer = null; TR.queue = [];
    TR.mo?.disconnect(); TR.io?.disconnect(); TR.pending.clear();
    for (const fn of [...TR.restore.values()].reverse()) { try { fn(); } catch {} }
    TR.restore.clear(); TR.ours = new WeakSet(); TR.units = new WeakSet(); TR.val = new WeakMap();
    if (TR.title != null) document.title = TR.title;
  }
  ipcRenderer.on('kernel:translate', (_e, to) => { if (to) trStart(to); else { trStop(); trState({}); } });
  // page language (for the translate button) + "always translate"
  function pageLang() {
    const l = document.documentElement.getAttribute('lang') || document.querySelector('meta[http-equiv="content-language" i]')?.content || '';
    return l.trim().toLowerCase().split(/[,;\s]/)[0];
  }
  if (window === window.top && /^https?:$/.test(location.protocol)) {
    window.addEventListener('DOMContentLoaded', () => {
      ipcRenderer.invoke('web:page-lang', pageLang()).then((auto) => { if (auto) trStart(auto); }).catch(() => {});
    }, { once: true });
  }

  // length of videos only seen in the network traffic: load just their metadata (a few KB), 3 at a time
  ipcRenderer.on('kernel:media-durations', async (_e, items) => {
    const probe = (it) => new Promise((resolve) => {
      const el = document.createElement(it.type === 'audio' ? 'audio' : 'video');
      let done = false;
      const end = (d) => { if (done) return; done = true; clearTimeout(t); el.removeAttribute('src'); try { el.load(); } catch {} resolve(d); };
      const t = setTimeout(() => end({}), 8000);
      el.preload = 'metadata'; el.muted = true;
      el.onloadedmetadata = () => end({ duration: isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration) : 0, height: el.videoHeight || 0 });
      el.onerror = () => end({});
      el.src = it.url;
    });
    const queue = (items || []).slice(0, 30);
    const worker = async () => {
      for (let it; (it = queue.shift());) {
        const d = await probe(it);
        ipcRenderer.send('web:media-duration', it.url, d.duration || 0, d.height || 0);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  });
}

// ---------------- YouTube ad shield ----------------
// YouTube ad shield. Runs in the page's own world BEFORE YouTube's scripts (injected by web-preload.js
// at document start), the same way Brave applies its YouTube rules natively. Four layers:
//  1. the player data embedded in the page (ytInitialPlayerResponse) is stripped of ads when it is set
//  2. every JSON YouTube parses and every player/next API response is stripped of ad entries
//  3. ad elements in the page (feed ads, banners, overlays) are hidden with CSS
//  4. fallback: if an ad still starts playing, it's muted, skipped to the end and the skip button pressed
function youtubeShield() {
  if (window.__kernelYt) return;
  Object.defineProperty(window, '__kernelYt', { value: true });

  const AD_KEYS = ['adPlacements', 'adSlots', 'playerAds', 'adBreakHeartbeatParams'];
  const hasAds = (o) => o && typeof o === 'object' && AD_KEYS.some(k => k in o);
  function prune(o) {
    if (!o || typeof o !== 'object') return o;
    for (const k of AD_KEYS) if (k in o) delete o[k];
    if (o.playerResponse && typeof o.playerResponse === 'object') prune(o.playerResponse);
    if (Array.isArray(o)) for (const x of o) if (x && x.playerResponse) prune(x.playerResponse);
    return o;
  }

  // keep our wrappers looking native (YouTube checks some functions for tampering)
  const nativeToString = Function.prototype.toString;
  const masks = new WeakMap();
  const mask = (fn, orig) => { masks.set(fn, nativeToString.call(orig)); return fn; };
  Function.prototype.toString = mask(function toString() { return masks.has(this) ? masks.get(this) : nativeToString.call(this); }, nativeToString);

  // 1) player data embedded in the page
  let initial;
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true, enumerable: true,
      get() { return initial; },
      set(v) { initial = prune(v); },
    });
  } catch {}

  // 2a) JSON.parse
  const nativeParse = JSON.parse;
  JSON.parse = mask(function parse(text, reviver) {
    const r = nativeParse.call(this, text, reviver);
    try { if (r && typeof r === 'object' && (hasAds(r) || r.playerResponse)) prune(r); } catch {}
    return r;
  }, nativeParse);

  // 2b) fetch: player / next responses (clicking from video to video)
  const API = /\/youtubei\/v1\/(player|next|reel\/reel_watch_sequence|get_watch)/;
  const nativeFetch = window.fetch;
  window.fetch = mask(async function fetch(input, init) {
    const res = await nativeFetch.apply(this, arguments);
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (API.test(url) && res.ok) {
        const text = await res.clone().text();
        if (/"(adPlacements|playerAds|adSlots)"/.test(text)) {
          const body = JSON.stringify(prune(nativeParse(text)));
          return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
        }
      }
    } catch {}
    return res;
  }, nativeFetch);

  // 2c) XHR (older code paths)
  const XHR = XMLHttpRequest.prototype;
  const nativeOpen = XHR.open;
  XHR.open = mask(function open(method, url) { this.__kUrl = String(url || ''); return nativeOpen.apply(this, arguments); }, nativeOpen);
  for (const prop of ['responseText', 'response']) {
    const d = Object.getOwnPropertyDescriptor(XHR, prop);
    if (!d || !d.get) continue;
    Object.defineProperty(XHR, prop, {
      configurable: true, enumerable: d.enumerable,
      get: mask(function () {
        const v = d.get.call(this);
        try {
          if (this.readyState === 4 && API.test(this.__kUrl || '') && typeof v === 'string' && /"(adPlacements|playerAds|adSlots)"/.test(v)) {
            return JSON.stringify(prune(nativeParse(v)));
          }
          if (this.readyState === 4 && API.test(this.__kUrl || '') && v && typeof v === 'object') return prune(v);
        } catch {}
        return v;
      }, d.get),
    });
  }

  // 3) hide ad elements and YouTube's "ad blockers are not allowed" dialog
  const css = `
    #masthead-ad, ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-banner-promo-renderer, ytd-statement-banner-renderer,
    ytd-promoted-sparkles-web-renderer, ytd-promoted-video-renderer, ytd-display-ad-renderer, ytd-companion-slot-renderer,
    ytd-action-companion-ad-renderer, ytd-player-legacy-desktop-watch-ads-renderer, #player-ads, .ytd-merch-shelf-renderer,
    ytd-rich-item-renderer:has(> #content > ytd-ad-slot-renderer), ytd-reel-video-renderer:has(.ytd-ad-slot-renderer),
    .ytp-ad-overlay-container, .ytp-ad-image-overlay, .ytp-featured-product, ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
    tp-yt-paper-dialog:has(ytd-enforcement-message-view-model), ytd-enforcement-message-view-model { display: none !important; }`;
  const addStyle = () => { const s = document.createElement('style'); s.textContent = css; (document.head || document.documentElement).appendChild(s); };
  if (document.documentElement) addStyle(); else document.addEventListener('DOMContentLoaded', addStyle, { once: true });

  // 4) fallback: an ad slipped through -> mute, jump to its end, press skip
  function skipAd() {
    const player = document.querySelector('#movie_player');
    if (!player || !player.classList.contains('ad-showing')) return;
    const v = player.querySelector('video');
    if (v) {
      v.muted = true;
      try { v.playbackRate = 16; } catch {}
      if (isFinite(v.duration) && v.duration > 0) v.currentTime = v.duration;
    }
    for (const b of document.querySelectorAll('.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, button[id^="skip-button"]')) b.click();
  }
  let watching = null;
  function watchPlayer() {
    const player = document.querySelector('#movie_player');
    if (!player || watching === player) return;
    watching = player;
    new MutationObserver(skipAd).observe(player, { attributes: true, attributeFilter: ['class'] });
    skipAd();
  }
  // the player is created later (also after navigating within YouTube)
  // (looks for at most 30 s: on pages without a player, e.g. the home feed, the next navigation event takes over)
  let tries = 0;
  const iv = setInterval(() => { watchPlayer(); if (watching || ++tries > 60) clearInterval(iv); }, 500);
  document.addEventListener('yt-navigate-finish', () => { watchPlayer(); skipAd(); });
}

// Kernel – Hauptprozess
const { app, BrowserWindow, WebContentsView, ipcMain, session, protocol, net, Menu, dialog, shell, clipboard, nativeTheme, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { Store } = require('./store');
const { Downloader, uniquePath, sanitize } = require('./downloader');
const { MediaSniffer } = require('./media');
const importer = require('./importer');
const firefox = require('./firefox');
const extensions = require('./extensions');
const updater = require('./updater');
let updateInfo = null;
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
let crx = null; // Chrome-Schnittstellen für Erweiterungen (Tabs, Popups, Kontextmenüs ...)
const { AdBlock } = require('./adblock');

const ROOT = path.join(__dirname, '..');
const PAGES = path.join(ROOT, 'pages');

// ------------------------------------------------------------------
// Startschalter (müssen VOR app.ready gesetzt werden)
// ------------------------------------------------------------------
if (process.env.KERN_USERDATA) app.setPath('userData', process.env.KERN_USERDATA);
else {
  // Umbenennung Kern -> Kernel: alte Daten (Passwörter, Lesezeichen, Einstellungen) übernehmen
  const oldDir = path.join(app.getPath('appData'), 'Kern');
  const newDir = app.getPath('userData');
  try { if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) fs.renameSync(oldDir, newDir); } catch {}
}
// alte kern://-Adressen in gespeicherten Daten auf kernel:// umstellen
const fixScheme = (v) => typeof v === 'string' ? v.replace(/^kern:\/\//, 'kernel://') : v;
let early = {};
try { early = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')); } catch {}
const perfMode = early.performanceMode || 'optimized';
// Optimiert: nur Schalter, die auf aktueller Chromium-Version stabil laufen (getestet).
const OPTIMIZED_SWITCHES = process.env.KERN_FLAGS !== undefined
  ? process.env.KERN_FLAGS.split(' ').filter(Boolean).map(f => f.split('='))
  : [['enable-gpu-rasterization'], ['enable-zero-copy'], ['ignore-gpu-blocklist'], ['enable-quic'],
     ['enable-features', 'ParallelDownloading,BackForwardCache,FluentScrollbar,FluentOverlayScrollbar'], ['enable-smooth-scrolling'],
     ['disk-cache-size', String(1024 * 1024 * 1024)]]; // 1 GB Cache: wiederholte Besuche laden fast alles lokal
if (perfMode !== 'optimized') app.commandLine.appendSwitch('enable-features', 'FluentScrollbar,FluentOverlayScrollbar');
if (perfMode === 'optimized') for (const [k, v] of OPTIMIZED_SWITCHES) v ? app.commandLine.appendSwitch(k, v) : app.commandLine.appendSwitch(k);
if (early.ramSaver !== false && Number(early.maxRendererProcesses) > 0) {
  app.commandLine.appendSwitch('renderer-process-limit', String(early.maxRendererProcesses));
}
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling'); // keine Medien-Popups von Windows

protocol.registerSchemesAsPrivileged([
  { scheme: 'kernel', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false } },
]);

if (!app.requestSingleInstanceLock()) { app.quit(); }

// ------------------------------------------------------------------
let store, downloader, media, adblock, win;
let privateSession = null;
const tabs = [];          // { id, view, wc, url, title, favicon, loading, sleeping, lastActive, audible, muted, history }
let activeId = null;
let nextId = 1;
const closedTabs = [];
let layout = { top: 80, right: 0 };
let htmlFullscreen = false;
const pendingPw = new Map(); // tabId -> { origin, username, password, update }
const permissionMemory = new Map();
let mediaPanelOpen = false;
function updateSniffer() { media.setEnabled(!!S().mediaSniffer || mediaPanelOpen); }
const loginPending = new Map(); // webContentsId -> { host, username, until }
const pwDismissed = new Set();  // Hosts, auf denen das Anmelde-Popup in dieser Sitzung geschlossen wurde


const S = () => store.settings;
const saveDir = () => (S().downloadFolder && fs.existsSync(S().downloadFolder)) ? S().downloadFolder : app.getPath('downloads');

// ------------------------------------------------------------------
// Hilfen
// ------------------------------------------------------------------
const ENGINES = {
  google: { name: 'Google', url: 'https://www.google.com/search?q=%s', host: 'google.com' },
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s', host: 'duckduckgo.com' },
  brave: { name: 'Brave Search', url: 'https://search.brave.com/search?q=%s', host: 'search.brave.com' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=%s', host: 'bing.com' },
  startpage: { name: 'Startpage', url: 'https://www.startpage.com/do/search?q=%s', host: 'startpage.com' },
  ecosia: { name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s', host: 'ecosia.org' },
};
const SEARCH = Object.fromEntries(Object.entries(ENGINES).map(([k, v]) => [k, v.url]));
// Kürzel in der Adressleiste: "yt lofi" sucht direkt auf YouTube usw.
const KEYWORDS = {
  yt: 'https://www.youtube.com/results?search_query=%s', g: 'https://www.google.com/search?q=%s', ddg: 'https://duckduckgo.com/?q=%s',
  w: 'https://de.wikipedia.org/w/index.php?search=%s', gh: 'https://github.com/search?q=%s', br: 'https://search.brave.com/search?q=%s',
};
function engineInfo() {
  const key = S().searchEngine;
  if (key === 'custom') { let host = ''; try { host = new URL(S().customSearchUrl.replace('%s', 'x')).hostname; } catch {} return { key, name: host || 'Eigene Suche', icon: `https://icons.duckduckgo.com/ip3/${host}.ico` }; }
  const e = ENGINES[key] || ENGINES.duckduckgo;
  return { key, name: e.name, icon: `https://icons.duckduckgo.com/ip3/${e.host}.ico` };
}
function toUrl(text) {
  text = (text || '').trim();
  if (!text) return S().homePage;
  if (/^(https?|kernel|file|about|data|view-source):/i.test(text)) return text;
  if (/^localhost(:\d+)?(\/|$)/i.test(text) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)) return 'http://' + text;
  if (!/\s/.test(text) && /^[^\s/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(text)) return 'https://' + text;
  const kw = text.match(/^(\w+)\s+(.+)$/);
  if (kw && KEYWORDS[kw[1].toLowerCase()]) return KEYWORDS[kw[1].toLowerCase()].replace('%s', encodeURIComponent(kw[2]));
  const tpl = S().searchEngine === 'custom' ? S().customSearchUrl : (SEARCH[S().searchEngine] || SEARCH.duckduckgo);
  return tpl.replace('%s', encodeURIComponent(text));
}
const isInternal = (url) => typeof url === 'string' && url.startsWith('kernel://');
const tabById = (id) => tabs.find(t => t.id === id);
const tabByWc = (wc) => tabs.find(t => t.wc && t.wc.id === wc.id);
const activeTab = () => tabById(activeId);

function displayUrl(url) { return url; }

// ------------------------------------------------------------------
// Tabs
// ------------------------------------------------------------------
function createView(tab) {
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(ROOT, 'preload', 'web-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      backgroundThrottling: true,
      scrollBounce: false,
      v8CacheOptions: turbo() ? 'bypassHeatCheck' : 'code',
      ...(tab.private ? { partition: 'kernel-private' } : {}),
    },
  });
  view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0c0c0f' : '#ffffff');
  const wc = view.webContents;
  tab.view = view; tab.wc = wc; tab.sleeping = false;
  wireTab(tab);
  if (crx && !tab.private) { try { crx.addTab(wc, win); } catch {} }
  win.contentView.addChildView(view);
  view.setVisible(false);
  return view;
}

// Turbo: ein neuer Tab liegt schon fertig geladen bereit -> Strg+T erscheint sofort
const turbo = () => (store ? S().performanceMode : perfMode) === 'optimized';
let spareTab = null, spareTimer = null;
const isNewTabUrl = (u) => /^kernel:\/\/newtab\/?$/.test(u || '');
function warmSpare(delay = 1500) {
  clearTimeout(spareTimer);
  if (!turbo() || spareTab || !win) return;
  spareTimer = setTimeout(() => {
    if (spareTab || !turbo() || !win) return;
    const t = { id: nextId++, view: null, wc: null, url: 'kernel://newtab/', title: '', favicon: '', loading: false,
      sleeping: false, lastActive: Date.now(), audible: false, muted: false, history: null, private: false, spare: true };
    createView(t);
    t.wc.loadURL(t.url).catch(() => {});
    spareTab = t;
  }, delay);
}
function dropSpare() { if (spareTab) { destroyView(spareTab); spareTab = null; } }
function refreshSpare() { if (spareTab?.wc && !spareTab.wc.isDestroyed()) spareTab.wc.reload(); }

function createTab(url, { active = true, index = null, restoreHistory = null, sleeping = false, title = '', private: priv = false, pinned = false } = {}) {
  if (priv) ensurePrivateSession();
  url = url || S().homePage;
  if (spareTab && !priv && !restoreHistory && !sleeping && isNewTabUrl(url) && spareTab.wc && !spareTab.wc.isDestroyed() && !spareTab.wc.isLoading()) {
    const tab = spareTab; spareTab = null;
    delete tab.spare; tab.lastActive = Date.now();
    if (index === null) tabs.push(tab); else tabs.splice(index, 0, tab);
    sortPinned();
    if (active) activateTab(tab.id); else sendTabs();
    warmSpare();
    return tab;
  }
  const tab = { id: nextId++, view: null, wc: null, url, title: title || '', favicon: '', loading: false,
    sleeping: false, lastActive: Date.now(), audible: false, muted: false, history: restoreHistory, private: priv, pinned: !!pinned && !priv };
  if (index === null) tabs.push(tab); else tabs.splice(index, 0, tab);
  sortPinned();
  if (sleeping) { tab.sleeping = true; }
  else loadIntoTab(tab, restoreHistory);
  if (isNewTabUrl(url)) warmSpare();
  if (active) activateTab(tab.id); else sendTabs();
  return tab;
}

// Angeheftete Tabs stehen immer ganz links
function sortPinned() {
  const p = tabs.filter(t => t.pinned), u = tabs.filter(t => !t.pinned);
  tabs.splice(0, tabs.length, ...p, ...u);
}
function togglePin(t) { t.pinned = !t.pinned; sortPinned(); sendTabs(); }

function loadIntoTab(tab, history) {
  createView(tab);
  const nh = tab.wc.navigationHistory;
  if (history && history.entries?.length && nh?.restore) {
    nh.restore({ entries: history.entries, index: history.index }).catch(() => tab.wc.loadURL(tab.url));
  } else {
    tab.wc.loadURL(tab.url).catch(() => {});
  }
}

// ---- Google-Anmeldung ----
// Google blockt eingebettete Browser, die sich als "Chrome" ausgeben, deren Merkmale aber nicht zu echtem Chrome passen.
// Mit Electrons ehrlicher Original-Kennung lässt Google die Anmeldung zu. Deshalb: nur auf accounts.google.com
// die Original-Kennung senden, überall sonst die normale Chrome-Kennung.
const GOOGLE_LOGIN = /^https:\/\/accounts\.google\.com(\/|$)/i;
let LOGIN_UA = '';
let chromeUA = '';
function loginUaGuard(wc) {
  const apply = (url) => {
    if (!chromeUA || !LOGIN_UA || wc.isDestroyed()) return;
    const want = GOOGLE_LOGIN.test(url) ? LOGIN_UA : chromeUA;
    if (wc.getUserAgent() !== want) wc.setUserAgent(want);
  };
  wc.on('did-start-navigation', (d) => { if (d.isMainFrame) apply(d.url); });
  wc.on('will-redirect', (d) => { if (d.isMainFrame) apply(d.url); });
}

function wireTab(tab) {
  const wc = tab.wc;
  loginUaGuard(wc);
  const update = () => {
    if (!tab.wc || tab.wc.isDestroyed()) return;
    tab.url = wc.getURL() || tab.url;
    tab.title = wc.getTitle() || tab.title;
    sendTabs();
  };
  wc.on('did-start-loading', () => { tab.loading = true; sendTabs(); });
  wc.on('did-stop-loading', () => { tab.loading = false; update(); });
  wc.on('page-title-updated', update);
  wc.on('did-navigate', (_e, url) => {
    if (STORE_DETAIL.test(url) && !tab.private && tab.id === activeId) sendUi('toast', { text: 'Diese Erweiterung in Kernel installieren?', action: 'Hinzufügen', cmd: 'ext-install', arg: url, ms: 12000 });
    tab.url = url; tab.favicon = '';
    media.reset(wc.id);
    adblock.setPage(wc.id, url);
    update();
  });
  wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) { tab.url = url; update(); } });
  wc.on('page-favicon-updated', (_e, icons) => {
    tab.favicon = icons[0] || ''; sendTabs();
    if (!tab.private && tab.favicon && /^https?:/.test(tab.url) && /^https:/.test(tab.favicon)) store.setFavicon(tab.url, tab.favicon);
  });
  wc.on('did-finish-load', () => { if (!tab.private) store.addHistory(wc.getURL(), wc.getTitle()); });
  // Link-Hover: Verbindung zum Ziel schon mal aufbauen (DNS + TLS), Klick lädt dann spürbar schneller
  let lastPre = '';
  wc.on('update-target-url', (_e, url) => {
    if (!/^https?:/.test(url)) return;
    let origin; try { origin = new URL(url).origin; } catch { return; }
    if (origin === lastPre) return;
    lastPre = origin;
    try { wc.session.preconnect({ url: origin, numSockets: 1 }); } catch {}
  });
  wc.on('audio-state-changed', (e) => { tab.audible = e.audible; sendTabs(); });
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; doLayout(); sendUi('fullscreen', true); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; doLayout(); sendUi('fullscreen', false); });
  wc.on('found-in-page', (_e, r) => sendUi('find-result', { active: r.activeMatchOrdinal, total: r.matches }));
  wc.on('before-input-event', (e, input) => { if (handleShortcut(input)) e.preventDefault(); });
  wc.on('focus', () => { if (pop.mode === 'suggest') hidePopup(); }); // Klick in die Seite schließt die Vorschläge
  wc.on('context-menu', (_e, params) => pageContextMenu(tab, params));
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = abgebrochen
    const q = new URLSearchParams({ url, code: String(code), desc });
    wc.loadURL('kernel://error/?' + q.toString()).catch(() => {});
  });
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    tab.title = 'Absturz – neu laden'; sendTabs();
  });
  wc.setWindowOpenHandler(({ url, disposition, features }) => {
    // Echte Popups (z. B. Login mit Google/Microsoft) brauchen window.opener -> als kleines Fenster erlauben
    if (disposition === 'new-window' && features) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true,
        webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(ROOT, 'preload', 'web-preload.js'), ...(tab.private ? { partition: 'kernel-private' } : {}) } },
        // Fenster selbst bauen, damit Google-Anmelde-Popups schon beim ersten Laden die passende Kennung haben
        createWindow: (options) => {
          const w = new BrowserWindow(options);
          if (GOOGLE_LOGIN.test(url) && LOGIN_UA) w.webContents.setUserAgent(LOGIN_UA);
          loginUaGuard(w.webContents);
          return w.webContents;
        } };
    }
    const idx = tabs.indexOf(tab) + 1;
    createTab(url, { active: disposition !== 'background-tab', index: idx, private: tab.private });
    return { action: 'deny' };
  });
}

function activateTab(id) {
  const tab = tabById(id);
  if (!tab) return;
  const prev = activeTab();
  if (prev && prev !== tab) { prev.lastActive = Date.now(); prev.view?.setVisible(false); }
  activeId = id;
  if (pop.mode === 'suggest') hidePopup();
  if (crx && tab.wc && !tab.private) { try { crx.selectTab(tab.wc); } catch {} }
  if (tab.sleeping || !tab.view) loadIntoTab(tab, tab.history);
  tab.lastActive = Date.now();
  tab.view.setVisible(true);
  doLayout();
  if (!tab.url.startsWith('kernel://newtab')) tab.wc.focus();
  sendTabs();
}

function closeTab(id) {
  const idx = tabs.findIndex(t => t.id === id);
  if (idx < 0) return;
  const tab = tabs[idx];
  closedTabs.push({ url: tab.url, title: tab.title, history: snapshotHistory(tab), index: idx });
  if (closedTabs.length > 25) closedTabs.shift();
  destroyView(tab);
  pendingPw.delete(tab.id);
  tabs.splice(idx, 1);
  if (tabs.length === 0) { createTab(S().homePage); return; }
  if (activeId === id) activateTab((tabs[idx] || tabs[idx - 1]).id);
  else sendTabs();
}

function destroyView(tab) {
  if (!tab.view) return;
  try { media.forget(tab.wc.id); adblock.forget(tab.wc.id); } catch {}
  try { win.contentView.removeChildView(tab.view); } catch {}
  try { tab.wc.close(); } catch {}
  tab.view = null; tab.wc = null;
}

function snapshotHistory(tab) {
  try {
    const nh = tab.wc?.navigationHistory;
    if (nh?.getAllEntries) return { entries: nh.getAllEntries(), index: nh.getActiveIndex() };
  } catch {}
  return tab.history || null;
}

// RAM-Sparer: legt einen Tab schlafen (Prozess wird beendet, URL + Verlauf bleiben)
function sleepTab(tab) {
  if (!tab.view || tab.id === activeId || tab.audible) return false;
  tab.history = snapshotHistory(tab);
  destroyView(tab);
  tab.sleeping = true; tab.loading = false;
  return true;
}

function ramSaverTick() {
  if (!S().ramSaver) return;
  const limit = Math.max(1, Number(S().ramSaverMinutes) || 15) * 60000;
  let changed = false;
  for (const t of tabs) if (!t.sleeping && t.id !== activeId && Date.now() - t.lastActive > limit) changed = sleepTab(t) || changed;
  if (changed) sendTabs();
}

function doLayout() {
  if (!win) return;
  const { width, height } = win.getContentBounds();
  const t = activeTab();
  if (!t?.view) return;
  if (htmlFullscreen) t.view.setBounds({ x: 0, y: 0, width, height });
  else t.view.setBounds({ x: 0, y: layout.top, width: Math.max(100, width - layout.right), height: Math.max(50, height - layout.top) });
}

// ------------------------------------------------------------------
// UI-Kommunikation
// ------------------------------------------------------------------
function sendUi(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }
let tabsTimer = null;
function sendTabs() {
  if (tabsTimer) return;
  tabsTimer = setTimeout(() => {
    tabsTimer = null;
    const a = activeTab();
    sendUi('tabs', {
      activeId,
      tabs: tabs.map(t => ({ id: t.id, title: t.title || t.url, url: t.url, favicon: t.favicon, loading: t.loading, sleeping: t.sleeping, audible: t.audible, muted: t.muted, private: !!t.private, pinned: !!t.pinned })),
      active: a ? {
        id: a.id, url: a.url, canBack: !!a.wc?.navigationHistory.canGoBack(), canForward: !!a.wc?.navigationHistory.canGoForward(),
        loading: a.loading, bookmarked: store.bookmarks.some(b => b.url === a.url), mediaCount: a.wc ? media.count(a.wc.id) : 0, private: !!a.private,
        blocked: a.wc ? adblock.count(a.wc.id) : 0, shield: S().adblock ? (adblock.allowed(Store.hostOf(a.url)) ? 'off' : 'on') : 'disabled',
        ytdlpSite: MediaSniffer.siteNeedsYtDlp(a.url), zoom: a.wc ? Math.round(a.wc.getZoomFactor() * 100) : 100,
        passwordPrompt: pendingPw.get(a.id) || null, secure: /^https:|^kernel:/.test(a.url),
      } : null,
    });
  }, 16);
}

function broadcastSettings() {
  sendUi('settings', S());
  for (const t of tabs) if (t.wc && isInternal(t.url)) t.wc.send('settings', S());
  if (spareTab?.wc && !spareTab.wc.isDestroyed()) spareTab.wc.send('settings', S());
  if (turbo()) warmSpare(); else dropSpare();
  applyTheme();
}

function applyTheme() {
  nativeTheme.themeSource = S().theme;
  if (win && process.platform !== 'darwin') {
    const dark = nativeTheme.shouldUseDarkColors;
    try { win.setTitleBarOverlay({ color: dark ? '#0c0c0f' : '#eeeef1', symbolColor: dark ? '#ececf1' : '#0c0c0f', height: 38 }); } catch {}
  }
}

// ------------------------------------------------------------------
// Tastenkürzel (gelten in UI und in Seiten)
// ------------------------------------------------------------------
function handleShortcut(input) {
  if (input.type !== 'keyDown') return false;
  const ctrl = input.control || input.meta;
  const k = input.key.toLowerCase();
  const t = activeTab();
  const run = (fn) => { fn(); return true; };
  if (ctrl && !input.shift && k === 't') return run(() => { createTab(S().homePage); sendUi('focus-address'); });
  if (ctrl && input.shift && k === 't') return run(reopenClosed);
  if (ctrl && k === 'w') return run(() => t && closeTab(t.id));
  if (ctrl && k === 'tab') return run(() => cycleTab(input.shift ? -1 : 1));
  if (ctrl && k === 'pagedown') return run(() => cycleTab(1));
  if (ctrl && k === 'pageup') return run(() => cycleTab(-1));
  if (ctrl && /^[1-9]$/.test(k)) return run(() => { const i = k === '9' ? tabs.length - 1 : Number(k) - 1; tabs[i] && activateTab(tabs[i].id); });
  if ((ctrl && k === 'l') || (input.alt && k === 'd') || k === 'f6') return run(() => sendUi('focus-address'));
  if ((ctrl && k === 'r' && input.shift) || (ctrl && k === 'f5')) return run(() => t?.wc?.reloadIgnoringCache());
  if ((ctrl && k === 'r') || k === 'f5') return run(() => t?.wc?.reload());
  if (k === 'f12' || (ctrl && input.shift && k === 'i')) return run(() => t?.wc?.toggleDevTools());
  if (ctrl && k === 'j') return run(() => sendUi('toggle-panel', 'downloads'));
  if (ctrl && input.shift && k === 'm') return run(() => sendUi('toggle-panel', 'media'));
  if (ctrl && k === 'h') return run(() => createTab('kernel://history/'));
  if (ctrl && k === 'd') return run(toggleBookmark);
  if (ctrl && k === 'f') return run(() => sendUi('find-open'));
  if (ctrl && k === ',') return run(() => openInternal('kernel://settings/'));
  if (input.alt && k === 'arrowleft') return run(() => t?.wc?.navigationHistory.goBack());
  if (input.alt && k === 'arrowright') return run(() => t?.wc?.navigationHistory.goForward());
  if (input.alt && k === 'home') return run(() => t?.wc?.loadURL(toUrl(S().homePage)));
  if (ctrl && (k === '+' || k === '=')) return run(() => zoom(0.1));
  if (ctrl && k === '-') return run(() => zoom(-0.1));
  if (ctrl && k === '0') return run(() => zoom(0));
  if (ctrl && k === 'p') return run(() => t?.wc?.print());
  if (ctrl && k === 'u') return run(() => t && createTab('view-source:' + t.url, { index: tabs.indexOf(t) + 1 }));
  if (k === 'f11') return run(() => win.setFullScreen(!win.isFullScreen()));
  if (ctrl && input.shift && k === 'a') return run(showTabSearch);
  if (ctrl && input.shift && k === 'n') return run(() => { createTab(S().homePage, { private: true }); sendUi('focus-address'); });
  if (ctrl && input.shift && k === 's') return run(() => screenshot());
  if (ctrl && input.shift && k === 'b') return run(() => { store.setSettings({ showBookmarksBar: !S().showBookmarksBar }); broadcastSettings(); });
  if (ctrl && input.shift && k === 'delete') return run(() => openInternal('kernel://settings/#privacy'));
  if (k === 'escape' && t?.loading) { t.wc.stop(); return false; }
  return false;
}

function cycleTab(dir) {
  if (!tabs.length) return;
  const i = tabs.findIndex(t => t.id === activeId);
  activateTab(tabs[(i + dir + tabs.length) % tabs.length].id);
}
function reopenClosed() {
  const c = closedTabs.pop();
  if (c) createTab(c.url, { restoreHistory: c.history, index: Math.min(c.index, tabs.length) });
}
function zoom(delta) {
  const wc = activeTab()?.wc; if (!wc) return;
  wc.setZoomFactor(delta === 0 ? 1 : Math.min(5, Math.max(0.25, Math.round((wc.getZoomFactor() + delta) * 10) / 10)));
  sendTabs();
}
function toggleBookmark() {
  const t = activeTab(); if (!t || !/^https?:/.test(t.url)) return;
  if (store.bookmarks.some(b => b.url === t.url)) store.removeBookmark(t.url);
  else store.addBookmark({ url: t.url, title: t.title });
  sendUi('bookmarks', store.bookmarks); sendTabs();
}
function openInternal(url) {
  const base = url.split('#')[0];
  const existing = tabs.find(t => (t.url || '').split('#')[0] === base);
  if (!existing) return createTab(url);
  activateTab(existing.id);
  if (url !== existing.url && existing.wc) existing.wc.loadURL(url);
}

// ------------------------------------------------------------------
// Kontextmenü der Webseite
// ------------------------------------------------------------------
function pageContextMenu(tab, p) {
  const wc = tab.wc;
  const items = [];
  const idx = () => tabs.indexOf(tab) + 1;
  if (p.linkURL) {
    items.push({ label: 'Link in neuem Tab öffnen', click: () => createTab(p.linkURL, { active: false, index: idx() }) });
    items.push({ label: 'Link kopieren', click: () => clipboard.writeText(p.linkURL) });
    items.push({ label: 'Link speichern unter …', click: () => wc.downloadURL(p.linkURL) });
    if (MediaSniffer.siteNeedsYtDlp(p.linkURL)) items.push({ label: 'Video hinter Link herunterladen (yt-dlp)', click: () => startYtDlp(p.linkURL, false) });
    items.push({ type: 'separator' });
  }
  if (p.mediaType === 'image' && p.srcURL) {
    items.push({ label: 'Bild herunterladen', click: () => downloadMedia(p.srcURL, tab) });
    items.push({ label: 'Bild in neuem Tab öffnen', click: () => createTab(p.srcURL, { active: false, index: idx() }) });
    items.push({ label: 'Bild kopieren', click: () => wc.copyImageAt(p.x, p.y) });
    items.push({ label: 'Bildadresse kopieren', click: () => clipboard.writeText(p.srcURL) });
    items.push({ type: 'separator' });
  }
  if ((p.mediaType === 'video' || p.mediaType === 'audio')) {
    const direct = p.srcURL && /^https?:/.test(p.srcURL);
    if (p.mediaType === 'video') items.push({ label: 'Bild-in-Bild', click: () => pictureInPicture(wc, p.x, p.y) });
    if (direct) items.push({ label: p.mediaType === 'video' ? 'Video herunterladen' : 'Audio herunterladen', click: () => downloadMedia(p.srcURL, tab) });
    items.push({ label: 'Mit yt-dlp herunterladen', click: () => startYtDlp(tab.url, false) });
    items.push({ label: 'Nur Audio herunterladen (yt-dlp)', click: () => startYtDlp(tab.url, true) });
    if (direct) items.push({ label: 'Medienadresse kopieren', click: () => clipboard.writeText(p.srcURL) });
    items.push({ type: 'separator' });
  }
  if (p.selectionText && !p.isEditable) {
    const sel = p.selectionText.trim().slice(0, 80);
    items.push({ label: 'Kopieren', role: 'copy' });
    items.push({ label: `Nach „${sel.length > 30 ? sel.slice(0, 30) + '…' : sel}“ suchen`, click: () => createTab(toUrl(p.selectionText), { index: idx() }) });
    items.push({ type: 'separator' });
  }
  if (p.isEditable) {
    for (const s of p.dictionarySuggestions || []) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (p.misspelledWord) items.push({ label: 'Zum Wörterbuch hinzufügen', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    items.push({ label: 'Rückgängig', role: 'undo' }, { label: 'Ausschneiden', role: 'cut' }, { label: 'Kopieren', role: 'copy' },
      { label: 'Einfügen', role: 'paste' }, { label: 'Alles auswählen', role: 'selectAll' }, { type: 'separator' });
  }
  if (!p.linkURL && !p.selectionText && !p.isEditable && !p.mediaType?.match(/image|video|audio/)) {
    items.push({ label: 'Zurück', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() });
    items.push({ label: 'Vorwärts', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() });
    items.push({ label: 'Neu laden', click: () => wc.reload() });
    items.push({ type: 'separator' });
    items.push({ label: 'Seite speichern unter …', click: () => savePage(tab) });
    items.push({ label: 'Medien dieser Seite anzeigen', click: () => sendUi('toggle-panel', 'media') });
    items.push({ label: 'Seitenquelltext anzeigen', click: () => createTab('view-source:' + tab.url, { index: idx() }) });
    items.push({ type: 'separator' });
  }
  if (crx && !tab.private) { try { const ext = crx.getContextMenuItems(wc, p); if (ext.length) items.push(...ext, { type: 'separator' }); } catch {} }
  items.push({ label: 'Untersuchen', click: () => { wc.inspectElement(p.x, p.y); } });
  Menu.buildFromTemplate(items).popup({ window: win });
}

// Bild-in-Bild: Video unter dem Mauszeiger, sonst das erste laufende Video der Seite
function pictureInPicture(wc, x, y) {
  const js = `(() => {
    let v = ${x === undefined ? 'null' : `document.elementFromPoint(${x}, ${y})`};
    if (v && v.tagName !== 'VIDEO') v = v.closest('video') || null;
    if (!v) v = [...document.querySelectorAll('video')].find(x => !x.paused) || document.querySelector('video');
    if (!v) return false;
    if (document.pictureInPictureElement) { document.exitPictureInPicture(); return true; }
    v.disablePictureInPicture = false; v.requestPictureInPicture(); return true;
  })()`;
  wc.executeJavaScript(js, true).catch(() => {});
}

// Screenshot des sichtbaren Bereichs: speichert PNG in Bilder\Kernel und kopiert ihn in die Zwischenablage
async function screenshot() {
  const t = activeTab(); if (!t?.wc) return;
  const img = await t.wc.capturePage();
  clipboard.writeImage(img);
  const dir = path.join(app.getPath('pictures'), 'Kernel');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const file = path.join(dir, `${sanitize(Store.hostOf(t.url) || 'seite')}_${stamp}.png`);
  fs.writeFileSync(file, img.toPNG());
  sendUi('toast', { text: 'Screenshot gespeichert und kopiert', action: 'Anzeigen', path: file });
}

function translatePage(t) {
  if (!t || !/^https?:/.test(t.url)) return;
  createTab('https://translate.google.com/translate?sl=auto&tl=de&u=' + encodeURIComponent(t.url), { index: tabs.indexOf(t) + 1, private: t.private });
}

function engineMenu() {
  const cur = S().searchEngine;
  const set = (k) => { store.setSettings({ searchEngine: k }); broadcastSettings(); };
  Menu.buildFromTemplate([
    { label: 'Suchmaschine', enabled: false },
    ...Object.entries(ENGINES).map(([k, e]) => ({ label: e.name, type: 'radio', checked: cur === k, click: () => set(k) })),
    { label: 'Eigene …', type: 'radio', checked: cur === 'custom', click: () => openInternal('kernel://settings/#general') },
    { type: 'separator' },
    { label: 'Kürzel: yt, g, w, gh, ddg, br + Suchbegriff', enabled: false },
  ]).popup({ window: win });
}

function shieldMenu() {
  const t = activeTab(); if (!t) return;
  const host = Store.hostOf(t.url);
  const web = /^https?:/.test(t.url);
  const allowed = adblock.allowed(host);
  const n = t.wc ? adblock.count(t.wc.id) : 0;
  Menu.buildFromTemplate([
    { label: !S().adblock ? 'Werbeblocker ist aus' : allowed ? `Auf ${host} ausgeschaltet` : `${n} blockiert auf dieser Seite`, enabled: false },
    { type: 'separator' },
    { label: 'Werbeblocker auf dieser Seite', type: 'checkbox', checked: S().adblock && !allowed, enabled: S().adblock && web, click: async () => {
      const list = (S().adblockAllow || []).filter(h => h !== host);
      if (!allowed) list.push(host);
      store.setSettings({ adblockAllow: list }); broadcastSettings(); sendTabs();
      t.wc?.reload();
    } },
    { label: 'Werbeblocker überall', type: 'checkbox', checked: !!S().adblock, click: async () => {
      store.setSettings({ adblock: !S().adblock }); broadcastSettings(); await adblock.reapply(); sendTabs(); t.wc?.reload();
    } },
    { type: 'separator' },
    { label: 'Einstellungen …', click: () => openInternal('kernel://settings/#privacy') },
  ]).popup({ window: win });
}

async function savePage(tab) {
  const { filePath, canceled } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(saveDir(), sanitize(tab.title || 'seite') + '.html'),
    filters: [{ name: 'Webseite, komplett', extensions: ['html'] }],
  });
  if (!canceled && filePath) tab.wc.savePage(filePath, 'HTMLComplete').catch(e => dialog.showErrorBox('Speichern fehlgeschlagen', e.message));
}

// ------------------------------------------------------------------
// Medien & Downloads
// ------------------------------------------------------------------
function downloadMedia(url, tab) {
  if (/\.m3u8(\?|$)|\.mpd(\?|$)/i.test(url)) return startYtDlp(url, false, tab?.url);
  downloader.download((tab?.wc || win.webContents).session, url, { saveDir: saveDir(), referrer: tab?.url })
    .catch(e => dialog.showErrorBox('Download fehlgeschlagen', String(e.message || e)));
  sendUi('toggle-panel', 'downloads-open');
}

function startYtDlp(url, audioOnly, referrer = '') {
  try {
    media.ytDlpDownload(url, { saveDir: saveDir(), audioOnly, referrer });
    sendUi('toggle-panel', 'downloads-open');
  } catch (e) {
    const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['yt-dlp jetzt installieren', 'Abbrechen'], defaultId: 0, cancelId: 1,
      title: 'yt-dlp fehlt', message: 'Für dieses Video wird yt-dlp benötigt.',
      detail: 'yt-dlp ist ein freies Open-Source-Tool, das Videos von YouTube, X, TikTok, Instagram, Twitch und über 1000 anderen Seiten laden kann. Kernel lädt die offizielle Version von GitHub (ca. 18 MB).' });
    if (r === 0) media.installYtDlp().then(() => startYtDlp(url, audioOnly, referrer)).catch(err => dialog.showErrorBox('Installation fehlgeschlagen', err.message));
  }
}

// ------------------------------------------------------------------
// Sitzung (Netzwerk, Blocker, Rechte)
// ------------------------------------------------------------------
function setupSession(ses) {
  if (!LOGIN_UA) LOGIN_UA = ses.getUserAgent(); // Original-Kennung inkl. Electron-Token
  const ua = ses.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ kernel-browser\/\S+/, '').replace(/ Kernel\/\S+/, '');
  // Seiten in Systemsprache anfordern (sonst liefern viele Seiten Englisch)
  const langs = [...new Set([...app.getPreferredSystemLanguages(), 'de-DE', 'en-US'])].slice(0, 4);
  const accept = langs.flatMap((l, i) => { const base = l.split('-')[0]; return [i ? `${l};q=${(0.9 - i * 0.2).toFixed(1)}` : l, `${base};q=${(0.8 - i * 0.2).toFixed(1)}`]; })
    .filter((x, i, arr) => arr.findIndex(y => y.split(';')[0] === x.split(';')[0]) === i && !/q=-|q=0\.0/.test(x)).join(',');
  ses.setUserAgent(ua, accept);
  app.userAgentFallback = ua;
  chromeUA = ua;
  // Anfragen an die Google-Anmeldung: Firefox-Kennung, keine Chromium-Client-Hints (sonst passt es nicht zusammen)
  ses.webRequest.onBeforeSendHeaders({ urls: ['https://accounts.google.com/*'] }, (d, cb) => {
    const h = d.requestHeaders;
    h['User-Agent'] = LOGIN_UA;
    cb({ requestHeaders: h });
  });

  ses.setSpellCheckerLanguages(['de-DE', 'en-US']);
  adblock.apply(ses);
  media.attach(ses);

  ses.on('will-download', (_e, item, wc) => {
    const suggested = sanitize(item.getFilename());
    let savePath = uniquePath(saveDir(), suggested);
    if (S().askWhereToSave) {
      const chosen = dialog.showSaveDialogSync(win, { defaultPath: savePath });
      if (!chosen) { item.cancel(); return; }
      savePath = chosen;
    }
    item.setSavePath(savePath);
    let referrer = ''; try { referrer = wc?.getURL?.() || ''; } catch {}
    downloader.handleChromiumItem(ses, item, referrer, savePath);
    sendUi('toggle-panel', 'downloads-open');
  });

  const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock', 'window-management']);
  const NAMES = { media: 'Kamera/Mikrofon', geolocation: 'Standort', notifications: 'Benachrichtigungen', midi: 'MIDI-Geräte',
    midiSysex: 'MIDI-Geräte', 'clipboard-read': 'Zwischenablage lesen', 'display-capture': 'Bildschirm aufnehmen', idleDetection: 'Aktivitätserkennung' };
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (ALWAYS.has(permission)) return cb(true);
    let origin = ''; try { origin = new URL(details.requestingUrl || wc.getURL()).origin; } catch {}
    if (origin.startsWith('kernel://')) return cb(true);
    const key = origin + '|' + permission;
    if (permissionMemory.has(key)) return cb(permissionMemory.get(key));
    const label = NAMES[permission] || permission;
    dialog.showMessageBox(win, { type: 'question', buttons: ['Erlauben', 'Blockieren'], defaultId: 1, cancelId: 1, noLink: true,
      title: 'Berechtigung', message: `${new URL(origin || 'https://unbekannt').hostname} möchte auf ${label} zugreifen.` })
      .then(r => { const ok = r.response === 0; permissionMemory.set(key, ok); cb(ok); });
  });
}

function ensurePrivateSession() {
  if (privateSession) return privateSession;
  privateSession = session.fromPartition('kernel-private'); // ohne "persist:" = nur im Arbeitsspeicher
  setupSession(privateSession);
  privateSession.protocol.handle('kernel', kernelHandler);
  return privateSession;
}

// ------------------------------------------------------------------
// Interne Seiten kernel://...
// ------------------------------------------------------------------
function setupProtocol() {
  protocol.handle('kernel', kernelHandler);
}
function kernelHandler(req) {
  {
    const u = new URL(req.url);
    if (u.hostname === 'newtab' && u.pathname === '/bg') {
      const bg = fs.readdirSync(app.getPath('userData')).find(f => /^newtab-bg\./.test(f));
      return bg ? net.fetch(pathToFileURL(path.join(app.getPath('userData'), bg)).toString()) : new Response('', { status: 404 });
    }
    let file = u.pathname === '/' || u.pathname === '' ? u.hostname + '.html' : u.pathname.slice(1);
    const full = path.normalize(path.join(PAGES, file));
    if (!full.startsWith(PAGES) || !fs.existsSync(full)) return new Response('Nicht gefunden', { status: 404 });
    return net.fetch(pathToFileURL(full).toString());
  }
}


// ------------------------------------------------------------------
// Schwebendes Fenster über der Seite: Vorschläge unter der Adressleiste + Tab-Suche (Strg+Umschalt+A)
// ------------------------------------------------------------------
let popupView = null, popupReady = false, popupPending = null;
const pop = { mode: null, items: [], sel: -1, query: '', height: 0 };
function ensurePopup() {
  if (popupView || !win) return;
  popupView = new WebContentsView({ webPreferences: { preload: path.join(ROOT, 'preload', 'popup-preload.js'), contextIsolation: true, sandbox: true } });
  popupView.setBackgroundColor('#00000000');
  const pwc = popupView.webContents;
  pwc.loadFile(path.join(ROOT, 'ui', 'popup.html'));
  pwc.once('did-finish-load', () => { popupReady = true; if (popupPending) { pwc.send('popup-data', popupPending); popupPending = null; } });
  // Bei Vorschlägen bleibt das Tippen in der Adressleiste: Fokus sofort zurückgeben
  pwc.on('focus', () => { if (pop.mode === 'suggest' && win) win.webContents.focus(); });
  pwc.on('blur', () => { if (pop.mode === 'tabs') setTimeout(() => { if (pop.mode === 'tabs' && !pwc.isFocused()) hidePopup(); }, 80); });
  pwc.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && (input.control || input.meta) && input.shift && input.key.toLowerCase() === 'a') { e.preventDefault(); hidePopup(true); return; }
    if (input.key !== 'Escape' && handleShortcut(input)) e.preventDefault();
  });
  win.contentView.addChildView(popupView);
  popupView.setVisible(false);
}
function sendPopup(extra = {}) {
  const d = { mode: pop.mode, items: pop.items, sel: pop.sel, query: pop.query, theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light', accent: S().accent, ...extra };
  if (popupReady) popupView.webContents.send('popup-data', d); else popupPending = d;
}
function placePopup() {
  if (!popupView || !pop.mode || !win) return;
  const { width, height } = win.getContentBounds();
  const o = layout.omni || { x: 120, y: 42, w: width - 240, h: 32 };
  let b;
  if (pop.mode === 'suggest') {
    const x = Math.max(0, o.x - 6);
    b = { x, y: o.y + o.h + 3, width: Math.min(width - x, o.w + 12), height: Math.min(pop.height || (pop.items.length * 34 + 24), height - o.y - o.h - 10) };
  } else {
    const w = Math.min(620, width - 40);
    b = { x: Math.round((width - w) / 2), y: o.y, width: w, height: Math.min(pop.height || 400, 480, height - o.y - 10) };
  }
  popupView.setBounds(b);
}
function showPopup() {
  ensurePopup();
  win.contentView.addChildView(popupView); // nach oben holen (neue Tabs liegen sonst darüber)
  popupView.setVisible(true);
  placePopup();
}
function hidePopup(focusPage = false) {
  const was = pop.mode;
  pop.mode = null; pop.items = []; pop.sel = -1; pop.height = 0;
  if (popupView) popupView.setVisible(false);
  if (focusPage && was) activeTab()?.wc?.focus();
}

// ---- Vorschläge ----
const PRETTY = (u) => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
function localSuggestions(text) {
  const q = text.trim();
  const lower = q.toLowerCase();
  const terms = lower.split(/\s+/).filter(Boolean);
  const items = [];
  const seen = new Set();
  const fav = (u) => { const h = Store.hostOf(u); return store.favicons[h] || store.favicons['www.' + h] || ''; };
  const looksUrl = !/\s/.test(q) && (/^[^\s/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(q) || /^(https?|kernel|file):/i.test(q) || /^localhost(:\d+)?/i.test(q));
  const inline = suggest(q);
  if (inline && !/\s/.test(q)) { const u = toUrl(inline); items.push({ type: 'url', url: u, title: PRETTY(u), sub: '', icon: 'history', favicon: fav(u) }); seen.add(PRETTY(u)); }
  else if (looksUrl) { const u = toUrl(q); items.push({ type: 'url', url: u, title: PRETTY(u), sub: 'Website öffnen', icon: 'globe' }); seen.add(PRETTY(u)); }
  items.push({ type: 'search', text: q, title: q, sub: `Mit ${engineInfo().name} suchen`, icon: 'search' });
  // offene Tabs
  let nTabs = 0;
  for (const t of tabs) {
    if (nTabs >= 2) break;
    if (t.id === activeId || t.private || !/^https?:/.test(t.url)) continue;
    if (!terms.every(x => ((t.title || '') + ' ' + t.url).toLowerCase().includes(x))) continue;
    items.push({ type: 'tab', id: t.id, title: t.title || PRETTY(t.url), sub: PRETTY(t.url), icon: 'tab', favicon: t.favicon, tag: 'Zu Tab wechseln' });
    seen.add(PRETTY(t.url)); nTabs++;
  }
  // Verlauf + Lesezeichen
  const scored = new Map();
  const consider = (url, title, w, bm) => {
    if (!/^https?:/.test(url)) return;
    const key = url.replace(/#.*$/, '');
    const hay = (PRETTY(key) + ' ' + (title || '')).toLowerCase();
    if (!terms.every(x => hay.includes(x))) return;
    let e = scored.get(key);
    if (!e) { e = { url: key, title: title || '', score: 0, bm: false }; scored.set(key, e); }
    e.score += w; if (bm) e.bm = true; if (title && !e.title) e.title = title;
  };
  store.bookmarks.forEach(b => consider(b.url, b.title, 8, true));
  const H = store.history, now = Date.now();
  for (let i = H.length - 1, n = 0; i >= 0 && n < 5000; i--, n++) consider(H[i].url, H[i].title, 1 + (now - H[i].time < 86400000 * 3 ? 1 : 0), false);
  for (const e of scored.values()) if (PRETTY(e.url).toLowerCase().startsWith(lower)) e.score *= 3;
  const best = [...scored.values()].filter(e => !seen.has(PRETTY(e.url))).sort((a, b) => b.score - a.score).slice(0, 5);
  for (const e of best) items.push({ type: 'url', url: e.url, title: e.title || PRETTY(e.url), sub: PRETTY(e.url), icon: e.bm ? 'bookmark' : 'history', favicon: fav(e.url) });
  return items;
}
const sugCache = new Map();
async function remoteSuggestions(q) {
  if (S().searchSuggestions === false || q.length > 100) return [];
  const key = S().searchEngine + '|' + q.toLowerCase();
  const hit = sugCache.get(key);
  if (hit && Date.now() - hit.t < 120000) return hit.v;
  const eng = S().searchEngine;
  const url = eng === 'google' ? `https://suggestqueries.google.com/complete/search?client=firefox&hl=de&q=${encodeURIComponent(q)}`
    : eng === 'brave' ? `https://search.brave.com/api/suggest?q=${encodeURIComponent(q)}`
    : `https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&type=list&kl=de-de`;
  try {
    const r = await session.defaultSession.fetch(url, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    const v = (Array.isArray(j) && Array.isArray(j[1]) ? j[1] : []).filter(x => typeof x === 'string').slice(0, 6);
    sugCache.set(key, { t: Date.now(), v });
    if (sugCache.size > 300) sugCache.delete(sugCache.keys().next().value);
    return v;
  } catch { return []; }
}
async function openSuggestions(text) {
  const q = String(text || '').trim();
  if (!q) { if (pop.mode === 'suggest') hidePopup(); return; }
  pop.mode = 'suggest'; pop.query = q; pop.sel = -1; pop.height = 0;
  pop.items = localSuggestions(q);
  showPopup(); sendPopup();
  const remote = await remoteSuggestions(q);
  if (pop.mode !== 'suggest' || pop.query !== q || !remote.length) return;
  const have = new Set(pop.items.filter(i => i.type === 'search').map(i => i.text.toLowerCase()));
  const extra = remote.filter(s => !have.has(s.toLowerCase())).map(s => ({ type: 'search', text: s, title: s, sub: '', icon: 'search' }));
  pop.items = [...pop.items, ...extra].slice(0, 10);
  sendPopup();
}
function suggestText(it) { return !it ? null : it.type === 'search' ? it.text : it.type === 'tab' ? PRETTY(tabById(it.id)?.url || '') : it.url; }
function openSuggestItem(it, newTab) {
  if (!it) return;
  hidePopup();
  if (it.type === 'tab') { if (tabById(it.id)) activateTab(it.id); return; }
  const url = it.type === 'search' ? toUrl(it.text) : it.url;
  const t = activeTab();
  if (newTab || !t) { createTab(url); return; }
  if (!t.wc) activateTab(t.id);
  t.wc.loadURL(url).catch(() => {});
  t.wc.focus();
}
function showTabSearch() {
  if (pop.mode === 'tabs') { hidePopup(true); return; }
  pop.mode = 'tabs'; pop.height = 0; pop.sel = 0; pop.query = '';
  pop.items = tabs.map(t => ({ id: t.id, title: t.url.startsWith('kernel://newtab') ? 'Neuer Tab' : (t.title || PRETTY(t.url)), sub: t.url.startsWith('kernel://') ? '' : PRETTY(t.url),
    favicon: t.favicon, icon: 'tab', tag: t.id === activeId ? 'Aktiv' : t.pinned ? 'Angeheftet' : t.sleeping ? 'Schläft' : '' }));
  showPopup(); sendPopup({ reset: true });
  popupView.webContents.focus();
}


// ------------------------------------------------------------------
// Standardbrowser (Windows): Kernel als Browser registrieren, dann wählt der Nutzer ihn in den Windows-Einstellungen
// ------------------------------------------------------------------
function reg(args) {
  return new Promise((res, rej) => require('child_process').execFile('reg', args, { windowsHide: true }, (err, out) => err ? rej(err) : res(String(out))));
}
async function registerAsBrowser() {
  const exe = process.execPath;
  const base = 'HKCU\\Software\\Clients\\StartMenuInternet\\Kernel';
  const icon = `"${exe}",0`;
  const entries = [
    [base, null, 'Kernel'],
    [base + '\\DefaultIcon', null, icon],
    [base + '\\shell\\open\\command', null, `"${exe}"`],
    [base + '\\Capabilities', 'ApplicationName', 'Kernel'],
    [base + '\\Capabilities', 'ApplicationDescription', 'Kernel – schlichter, schneller Browser'],
    [base + '\\Capabilities', 'ApplicationIcon', icon],
    [base + '\\Capabilities\\StartMenu', 'StartMenuInternet', 'Kernel'],
    [base + '\\Capabilities\\URLAssociations', 'http', 'KernelURL'],
    [base + '\\Capabilities\\URLAssociations', 'https', 'KernelURL'],
    [base + '\\Capabilities\\FileAssociations', '.htm', 'KernelHTML'],
    [base + '\\Capabilities\\FileAssociations', '.html', 'KernelHTML'],
    ['HKCU\\Software\\RegisteredApplications', 'Kernel', 'Software\\Clients\\StartMenuInternet\\Kernel\\Capabilities'],
    ['HKCU\\Software\\Classes\\KernelURL', null, 'Kernel URL'],
    ['HKCU\\Software\\Classes\\KernelURL', 'URL Protocol', ''],
    ['HKCU\\Software\\Classes\\KernelURL\\DefaultIcon', null, icon],
    ['HKCU\\Software\\Classes\\KernelURL\\shell\\open\\command', null, `"${exe}" "%1"`],
    ['HKCU\\Software\\Classes\\KernelHTML', null, 'Kernel HTML-Dokument'],
    ['HKCU\\Software\\Classes\\KernelHTML\\DefaultIcon', null, icon],
    ['HKCU\\Software\\Classes\\KernelHTML\\shell\\open\\command', null, `"${exe}" "%1"`],
  ];
  for (const [key, name, value] of entries) await reg(['add', key, ...(name === null ? ['/ve'] : ['/v', name]), '/t', 'REG_SZ', '/d', value, '/f']);
}
async function isDefaultBrowser() {
  try { return /KernelURL/.test(await reg(['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId'])); }
  catch { return false; }
}
// Adresse aus Startargumenten (Link aus anderer App oder .html-Datei)
function urlFromArgv(argv) {
  for (const a of argv.slice(1)) {
    if (/^https?:\/\//i.test(a)) return a;
    if (/\.(html?|xhtml|svg|pdf)$/i.test(a) && fs.existsSync(a)) return pathToFileURL(path.resolve(a)).href;
  }
  return null;
}


// ------------------------------------------------------------------
// Erweiterungen: Puzzle-Menü + Popup-Fenster der Erweiterung
// ------------------------------------------------------------------
let extView = null;
function hideExtPopup() { if (extView) { try { win.contentView.removeChildView(extView); extView.webContents.close(); } catch {} extView = null; } }
function openExtPopup(url, anchor) {
  hideExtPopup();
  extView = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true } });
  extView.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#18181d' : '#ffffff');
  const ewc = extView.webContents;
  win.contentView.addChildView(extView);
  const { width } = win.getContentBounds();
  const place = (w, h) => {
    if (!extView) return;
    w = Math.max(160, Math.min(800, w)); h = Math.max(60, Math.min(600, h));
    const right = anchor ? anchor.x + anchor.w : width - 10;
    extView.setBounds({ x: Math.max(4, Math.round(right - w)), y: Math.round(anchor ? anchor.y + anchor.h + 4 : 80), width: w, height: h });
  };
  place(360, 200);
  ewc.loadURL(url).catch(() => {});
  const measure = () => ewc.executeJavaScript(`[Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0), Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)]`).then(([w, h]) => place(w, h)).catch(() => {});
  ewc.on('did-finish-load', () => { measure(); setTimeout(measure, 300); setTimeout(measure, 1000); });
  ewc.on('blur', () => setTimeout(() => { if (extView && !extView.webContents.isFocused()) hideExtPopup(); }, 120));
  ewc.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && input.key === 'Escape') hideExtPopup(); });
  ewc.setWindowOpenHandler(({ url: u }) => { createTab(u); hideExtPopup(); return { action: 'deny' }; });
  ewc.focus();
}
const STORE_DETAIL = /^https:\/\/(chromewebstore\.google\.com\/detail|chrome\.google\.com\/webstore\/detail)\//;
async function extInstall(input) {
  sendUi('toast', { text: 'Erweiterung wird installiert …' });
  try {
    const r = await extensions.install(input);
    sendUi('toast', { text: `${r.name} ist installiert`, action: r.popup ? 'Öffnen' : r.options ? 'Optionen' : '', cmd: r.popup || r.options ? 'ext-open' : '', arg: r.storeId });
    return r;
  } catch (e) { sendUi('toast', { text: 'Installation fehlgeschlagen: ' + e.message }); throw e; }
}
function activateExtension(e, anchor) {
  const t = activeTab();
  if (crx && t?.wc && !t.private) {
    try {
      crx.api.browserAction.activateClick({ extensionId: e.id, tabId: t.wc.id, alignment: 'bottom left',
        anchorRect: anchor ? { x: Math.round(anchor.x), y: Math.round(anchor.y), width: Math.round(anchor.w), height: Math.round(anchor.h) } : { x: 0, y: 0, width: 0, height: 0 } });
      return;
    } catch {}
  }
  if (e.popup) openExtPopup(e.popup, anchor); else if (e.options) createTab(e.options);
}
function extMenu(anchor) {
  const t = activeTab();
  const list = extensions.list().filter(e => e.enabled && e.id);
  const items = list.map(e => {
    let icon;
    try { const ent = path.join(app.getPath('userData'), 'extensions', e.storeId); const rel = e.icon.split(`/${e.id}/`)[1]; if (rel) icon = nativeImage.createFromPath(path.join(ent, rel)).resize({ width: 16, height: 16 }); } catch {}
    return { label: e.name, icon, click: () => activateExtension(e, anchor) };
  });
  const tpl = [];
  if (STORE_DETAIL.test(t?.url || '')) tpl.push({ label: 'Diese Erweiterung zu Kernel hinzufügen', click: () => extInstall(t.url).catch(() => {}) }, { type: 'separator' });
  if (items.length) tpl.push(...items, { type: 'separator' });
  else tpl.push({ label: 'Noch keine Erweiterungen', enabled: false }, { label: 'Chrome Web Store öffnen', click: () => createTab('https://chromewebstore.google.com/') }, { type: 'separator' });
  tpl.push({ label: 'Erweiterungen verwalten …', click: () => openInternal('kernel://settings/#extensions') });
  Menu.buildFromTemplate(tpl).popup({ window: win, x: anchor ? Math.round(anchor.x) : undefined, y: anchor ? Math.round(anchor.y + anchor.h) : undefined });
}

// ------------------------------------------------------------------
// IPC
// ------------------------------------------------------------------
function fromUi(e) { return win && e.sender === win.webContents; }
function fromInternal(e) { return isInternal(e.senderFrame?.url || ''); }

function setupIpc() {
  ipcMain.handle('ui', async (e, action, ...a) => {
    if (!fromUi(e)) return;
    const t = activeTab();
    switch (action) {
      case 'init': return { settings: S(), bookmarks: store.bookmarks, platform: process.platform, engine: engineInfo() };
      case 'engine': return engineInfo();
      case 'layout': layout = a[0]; doLayout(); placePopup(); return;
      case 'suggest-open': openSuggestions(a[0]); return;
      case 'suggest-hide': if (pop.mode === 'suggest') hidePopup(); return;
      case 'suggest-move': {
        if (pop.mode !== 'suggest' || !pop.items.length) return null;
        const n = pop.items.length;
        pop.sel = pop.sel + a[0] < -1 ? n - 1 : pop.sel + a[0] >= n ? -1 : pop.sel + a[0];
        sendPopup();
        return pop.sel < 0 ? null : suggestText(pop.items[pop.sel]);
      }
      case 'suggest-go': { if (pop.mode === 'suggest' && pop.sel >= 0) { openSuggestItem(pop.items[pop.sel], !!a[0]); return true; } if (pop.mode === 'suggest') hidePopup(); return false; }
      case 'tab-search': showTabSearch(); return;
      case 'ext-menu': extMenu(a[0]); return;
      case 'ext-open': { const e = extensions.list().find(x => x.storeId === a[0]); if (e) activateExtension(e, null); return; }
      case 'ext-install': return extInstall(a[0]).catch(() => null);
      case 'new-tab': createTab(a[0] ? toUrl(a[0]) : S().homePage); return;
      case 'activate': activateTab(a[0]); return;
      case 'close': closeTab(a[0]); return;
      case 'move-tab': { const from = tabs.findIndex(x => x.id === a[0]); if (from < 0) return; const [m] = tabs.splice(from, 1); tabs.splice(Math.max(0, Math.min(tabs.length, a[1])), 0, m); sortPinned(); sendTabs(); return; }
      case 'pin': { const x = tabById(a[0]); if (x) togglePin(x); return; }
      case 'navigate': if (t) { const url = toUrl(a[0]); if (!t.wc) activateTab(t.id); t.wc.loadURL(url).catch(() => {}); t.wc.focus(); } return;
      case 'back': t?.wc?.navigationHistory.goBack(); return;
      case 'forward': t?.wc?.navigationHistory.goForward(); return;
      case 'reload': t?.wc?.reload(); return;
      case 'stop': t?.wc?.stop(); return;
      case 'home': t?.wc?.loadURL(toUrl(S().homePage)); return;
      case 'focus-page': t?.wc?.focus(); return;
      case 'bookmark': toggleBookmark(); return;
      case 'open-url': createTab(a[0], { active: !a[1] }); return;
      case 'mute': { const x = tabById(a[0]); if (x?.wc) { x.muted = !x.muted; x.wc.setAudioMuted(x.muted); sendTabs(); } return; }
      case 'find': if (t?.wc) { if (a[0]) t.wc.findInPage(a[0], { forward: a[1] !== false, findNext: !!a[2] }); else t.wc.stopFindInPage('clearSelection'); } return;
      case 'find-stop': t?.wc?.stopFindInPage('clearSelection'); return;
      case 'zoom': zoom(a[0]); return;
      case 'suggest': {
        const sug = suggest(a[0]);
        // Verbindung zum wahrscheinlichen Ziel schon beim Tippen aufbauen
        if (sug) { try { (t?.wc?.session || session.defaultSession).preconnect({ url: 'https://' + sug.split('/')[0], numSockets: 1 }); } catch {} }
        return sug;
      }
      case 'tab-menu': tabMenu(a[0]); return;
      case 'main-menu': mainMenu(); return;
      case 'shield-menu': shieldMenu(); return;
      case 'new-private': createTab(S().homePage, { private: true }); return;
      case 'show-file': shell.showItemInFolder(a[0]); return;
      case 'media-scan': t?.wc?.send('kernel:scan-media'); return;
      case 'media-panel': mediaPanelOpen = !!a[0]; updateSniffer(); return;
      case 'media-auto': store.setSettings({ mediaSniffer: !!a[0] }); updateSniffer(); broadcastSettings(); return;
      case 'media-list': return t?.wc ? media.list(t.wc.id) : [];
      case 'media-download': downloadMedia(a[0], t); return;
      case 'media-download-all': { const list = t?.wc ? media.list(t.wc.id).filter(m => m.type === a[0]) : []; list.forEach(m => downloadMedia(m.url, t)); return list.length; }
      case 'ytdlp': if (t) startYtDlp(t.url, !!a[0]); return;
      case 'ytdlp-status': return media.ytDlpStatus();
      case 'downloads': return downloader.list();
      case 'dl-pause': downloader.pause(a[0]); return;
      case 'dl-resume': downloader.resume(a[0]); return;
      case 'dl-cancel': downloader.cancel(a[0]); return;
      case 'dl-clear': downloader.clearFinished(); sendUi('downloads-reset'); return;
      case 'dl-open': { const d = downloader.list().find(x => x.id === a[0]); if (d?.savePath) shell.openPath(d.savePath); return; }
      case 'dl-show': { const d = downloader.list().find(x => x.id === a[0]); if (d?.savePath) shell.showItemInFolder(d.savePath); else shell.openPath(saveDir()); return; }
      case 'dl-folder': shell.openPath(saveDir()); return;
      case 'pw-save': { const p = pendingPw.get(a[0]); if (p) { store.upsertPassword(p); pendingPw.delete(a[0]); sendTabs(); } return; }
      case 'pw-never': { const p = pendingPw.get(a[0]); if (p) { store.neverSave.push(Store.hostOf(p.origin)); store._write('never-save.json', store.neverSave); pendingPw.delete(a[0]); sendTabs(); } return; }
      case 'pw-dismiss': pendingPw.delete(a[0]); sendTabs(); return;
      case 'engine-menu': engineMenu(); return;
      case 'copy-link': if (t && /^https?:/.test(t.url)) { clipboard.writeText(t.url); sendUi('toast', { text: 'Link kopiert' }); } return;
      case 'screenshot': screenshot(); return;
      case 'passwords': openInternal('kernel://settings/#passwords'); return;
      case 'open-settings': openInternal('kernel://settings/' + (a[0] ? '#' + a[0] : '')); return;
    }
  });

  // --- schwebendes Fenster (Vorschläge / Tab-Suche) ---
  ipcMain.handle('popup', (e, action, ...a) => {
    if (!popupView || e.sender !== popupView.webContents) return;
    switch (action) {
      case 'size': pop.height = Math.max(20, Math.min(520, Number(a[0]) || 0)); placePopup(); return;
      case 'pick': openSuggestItem(pop.items[a[0]], !!a[1]); return;
      case 'pick-tab': { const id = Number(a[0]); hidePopup(); if (tabById(id)) activateTab(id); return; }
      case 'close': hidePopup(true); return;
    }
  });

  // --- interne Seiten (Einstellungen, Neuer Tab, Verlauf) ---
  ipcMain.handle('page', async (e, action, ...a) => {
    if (!fromInternal(e)) throw new Error('nicht erlaubt');
    switch (action) {
      case 'settings': return S();
      case 'set': {
        const keys = Object.keys(a[0] || {});
        store.setSettings(a[0]); broadcastSettings();
        if (keys.some(k => ['adblock', 'hideCookieBanners', 'adblockAllow'].includes(k))) { await adblock.reapply(); sendTabs(); }
        if (keys.includes('mediaSniffer')) updateSniffer();
        return S();
      }
      case 'adblock-update': { adblock.engine = null; for (const f of ['ads', 'full']) { try { fs.unlinkSync(path.join(app.getPath('userData'), `adblock-${f}.bin`)); } catch {} } await adblock.reapply(); return true; }
      case 'reset': store.resetSettings(); broadcastSettings(); return S();
      case 'restart': store.flush(); app.relaunch(); app.exit(0); return;
      case 'info': return { version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
        perfModeActive: perfMode, downloads: saveDir(), userData: app.getPath('userData'), encryption: require('electron').safeStorage.isEncryptionAvailable() };
      case 'pick-folder': { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: saveDir() }); return r.canceled ? '' : r.filePaths[0]; }
      case 'pick-file': { const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: a[0] || [] }); return r.canceled ? '' : r.filePaths[0]; }
      case 'search': return toUrl(a[0]);
      case 'navigate': { const tab = tabByWc(e.sender); if (tab) tab.wc.loadURL(toUrl(a[0])); return; }
      case 'open': createTab(a[0]); return;
      // Speicher
      case 'memory': return memoryReport();
      case 'sleep-all': { let n = 0; for (const t of tabs) if (sleepTab(t)) n++; sendTabs(); return n; }
      // Passwörter
      case 'pw-list': return store.listPasswords();
      case 'pw-upsert': return store.upsertPassword(a[0]);
      case 'pw-delete': store.deletePassword(a[0]); return;
      case 'pw-delete-all': store.deleteAllPasswords(); return;
      case 'pw-import': {
        const file = a[0] || (await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'CSV', extensions: ['csv'] }] })).filePaths?.[0];
        if (!file) return null;
        const list = importer.passwordsFromCsv(fs.readFileSync(file, 'utf8'));
        const r = store.importPasswords(list);
        return { ...r, total: list.length, file };
      }
      case 'pw-export': {
        const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Exportieren', 'Abbrechen'], defaultId: 1, cancelId: 1,
          message: 'Passwörter unverschlüsselt exportieren?', detail: 'Jeder, der die CSV-Datei öffnen kann, sieht alle Passwörter. Lösche die Datei nach dem Import.' });
        if (r.response !== 0) return false;
        const s = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), 'Kernel-Passwoerter.csv'), filters: [{ name: 'CSV', extensions: ['csv'] }] });
        if (s.canceled) return false;
        fs.writeFileSync(s.filePath, importer.passwordsToCsv(store.listPasswords()), 'utf8');
        return s.filePath;
      }
      case 'never-list': return store.neverSave;
      case 'never-remove': store.neverSave = store.neverSave.filter(h => h !== a[0]); store._write('never-save.json', store.neverSave); return;
      case 'copy': clipboard.writeText(String(a[0] ?? '')); if (a[1]) setTimeout(() => { if (clipboard.readText() === a[0]) clipboard.clear(); }, 30000); return;
      // Lesezeichen & Import
      case 'profiles': return importer.chromiumProfiles();
      case 'import-bookmarks': {
        let list;
        if (a[0] === 'html') {
          const file = (await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Lesezeichen-HTML', extensions: ['html', 'htm'] }] })).filePaths?.[0];
          if (!file) return null;
          list = importer.bookmarksFromHtml(fs.readFileSync(file, 'utf8'));
        } else list = importer.readChromiumBookmarks(a[0]);
        const before = store.bookmarks.length;
        list.forEach(b => store.addBookmark(b));
        sendUi('bookmarks', store.bookmarks);
        return { found: list.length, added: store.bookmarks.length - before };
      }
      case 'bookmarks': return store.bookmarks;
      case 'bm-update': store.updateBookmark(a[0], a[1]); sendUi('bookmarks', store.bookmarks); return;
      case 'bm-delete': store.removeBookmark(a[0]); sendUi('bookmarks', store.bookmarks); sendTabs(); return;
      // Verlauf & Daten
      case 'history': {
        const q = (a[0] || '').toLowerCase();
        const list = q ? store.history.filter(h => h.url.toLowerCase().includes(q) || (h.title || '').toLowerCase().includes(q)) : store.history;
        return list.slice(-500).reverse();
      }
      case 'history-delete': store.history = store.history.filter(h => !(h.url === a[0] && h.time === a[1])); store._write('history.json', store.history); return;
      case 'top-sites': return topSites();
      case 'engine': return engineInfo();
      case 'shortcuts': return { list: store.shortcuts, top: store.shortcuts ? [] : topSites(), favicons: store.favicons };
      case 'shortcuts-set': { const r = store.setShortcuts(a[0]); refreshSpare(); return r; }
      case 'resolve-icons': return resolveIcons(a[0]);
      case 'shortcut-sources': return importer.chromiumProfiles().map(p => ({ ...p, count: importer.readChromiumShortcuts(p.dir).length })).filter(p => p.count);
      case 'shortcuts-import': { if (!importer.chromiumProfiles().some(p => p.dir === a[0])) return []; return importer.readChromiumShortcuts(a[0]); }
      case 'pick-background': {
        const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Bilder', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'] }] });
        if (r.canceled || !r.filePaths[0]) return false;
        const ud = app.getPath('userData');
        for (const f of fs.readdirSync(ud)) if (/^newtab-bg\./.test(f)) fs.unlinkSync(path.join(ud, f));
        fs.copyFileSync(r.filePaths[0], path.join(ud, 'newtab-bg' + path.extname(r.filePaths[0]).toLowerCase()));
        store.setSettings({ newTabBackground: 'image', newTabWallpaper: '', newTabBgStamp: Date.now() }); broadcastSettings();
        return true;
      }
      case 'set-wallpaper': return setWallpaper(a[0]);
      case 'wallhaven': return wallhavenSearch(a[0], a[1], a[2]);
      case 'wallhaven-cats': return Object.keys(WH_CATS);
      case 'import-offer': return importOffer();
      case 'update-check': updateInfo = await updater.check(); return updateInfo;
      case 'update-install': {
        if (!updateInfo?.available) throw new Error('Kein Update verfügbar');
        if (downloader.hasActive()) throw new Error('Bitte erst die laufenden Downloads abwarten');
        saveState(); store.flush();
        await updater.install(updateInfo, (f) => { if (!e.sender.isDestroyed()) e.sender.send('update-progress', f); });
        return true;
      }
      case 'ext-list': return extensions.list();
      case 'ext-install': return extInstall(a[0]);
      case 'ext-enable': await extensions.setEnabled(a[0], a[1]); return extensions.list();
      case 'ext-remove': extensions.remove(a[0]); return extensions.list();
      case 'ext-options': { const e = extensions.list().find(x => x.storeId === a[0]); if (e?.options) createTab(e.options); return; }
      case 'default-browser': return { isDefault: await isDefaultBrowser(), packaged: app.isPackaged };
      case 'make-default': {
        if (!app.isPackaged) throw new Error('Nur in der installierten App möglich');
        await registerAsBrowser();
        await shell.openExternal('ms-settings:defaultapps?registeredAppUser=Kernel');
        return true;
      }
      case 'import-sources': return importSources(true);
      case 'import-browser': return importFromBrowser(a[0], a[1]);
      case 'import-accept': return importAccept(a[0]);
      case 'import-decline': store.setSettings({ importOffered: true }); return true;
      case 'clear-history': store.clearHistory(); return;
      case 'clear-cache': await session.defaultSession.clearCache(); return;
      case 'clear-cookies': await session.defaultSession.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }); return;
      // Medien-Tools
      case 'ytdlp-status': return media.ytDlpStatus();
      case 'ytdlp-install': return media.installYtDlp();
      case 'ytdlp-update': { const bin = media.findTool('yt-dlp'); if (!bin) throw new Error('nicht installiert'); return new Promise(res => { require('child_process').execFile(bin, ['-U'], { windowsHide: true }, (err, out, er) => res(String(out || er || err?.message || '').trim().split('\n').pop())); }); }
    }
  });

  // --- Webseiten (Passwort-Speicher/Autofill, Medien im DOM) ---
  ipcMain.on('web:pw-submit', (e, data) => {
    const tab = tabByWc(e.sender); if (!tab || tab.private || !S().offerToSavePasswords) return;
    const url = e.senderFrame?.url || e.sender.getURL();
    if (!/^https?:/.test(url) || !data || typeof data.password !== 'string' || !data.password) return;
    const host = Store.hostOf(url);
    if (store.neverSave.includes(host)) return;
    const origin = Store.originOf(url);
    const username = String(data.username || '').slice(0, 300);
    const existing = store.passwordsFor(url).find(p => p.username === username);
    if (existing && existing.password === data.password) return;
    pendingPw.set(tab.id, { origin, username, password: String(data.password).slice(0, 1000), host, update: !!existing, id: existing?.id });
    sendTabs();
  });
  // Anmelde-Popup: Zugangsdaten für die Seite + ob gerade ein mehrstufiger Login läuft (Benutzername -> Passwort-Seite)
  const site = (h) => h.split('.').slice(-2).join('.');
  ipcMain.handle('web:pw-query', (e) => {
    if (!S().autofillPasswords || tabByWc(e.sender)?.private) return null;
    const url = e.senderFrame?.url || '';
    if (!/^https:/.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(url)) return null; // nur sichere Seiten
    const host = Store.hostOf(url);
    const creds = store.passwordsFor(url).map(p => ({ username: p.username, password: p.password }));
    if (!creds.length) return null;
    let auto = null;
    const pend = loginPending.get(e.sender.id);
    if (pend && pend.until > Date.now() && site(pend.host) === site(host)) auto = pend.username;
    return { host, creds, auto, dismissed: pwDismissed.has(host) };
  });
  // Nutzer hat im Popup ein Konto gewählt -> auf der nächsten Seite (Passwort-Schritt) einmalig automatisch weitermachen
  ipcMain.on('web:pw-chosen', (e, username) => {
    const url = e.senderFrame?.url || '';
    loginPending.set(e.sender.id, { host: Store.hostOf(url), username: String(username || ''), until: Date.now() + 60000 });
  });
  ipcMain.on('web:pw-auto-used', (e) => loginPending.delete(e.sender.id)); // nur einmal, damit nie eine Login-Schleife entsteht
  ipcMain.on('web:pw-dismiss', (e) => { pwDismissed.add(Store.hostOf(e.senderFrame?.url || '')); });
  ipcMain.handle('web:media-auto', () => !!S().mediaSniffer);
  ipcMain.handle('web:page-config', (e) => ({ mediaAuto: !!S().mediaSniffer, instantLinks: turbo() && S().instantLinks !== false && !tabByWc(e.sender)?.private }));
  ipcMain.on('web:media', (e, items) => {
    if (!(S().mediaSniffer || mediaPanelOpen) || !Array.isArray(items)) return;
    const tab = tabByWc(e.sender); if (!tab) return;
    media.addFromDom(e.sender.id, items.slice(0, 300));
  });
}

function suggest(text) {
  text = (text || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '');
  if (text.length < 1) return null;
  const counts = new Map();
  const consider = (url, w) => {
    const bare = url.replace(/^https?:\/\/(www\.)?/, '');
    if (!bare.toLowerCase().startsWith(text)) return;
    const host = bare.split('/')[0];
    const cand = host.toLowerCase().startsWith(text) ? host + '/' : bare;
    counts.set(cand, (counts.get(cand) || 0) + w);
  };
  store.bookmarks.forEach(b => consider(b.url, 5));
  for (let i = store.history.length - 1, n = 0; i >= 0 && n < 4000; i--, n++) consider(store.history[i].url, 1);
  let best = null, bestN = 0;
  for (const [k, v] of counts) if (v > bestN || (v === bestN && k.length < best.length)) { best = k; bestN = v; }
  return best ? best.replace(/\/$/, '') : null;
}

// Große, scharfe Symbole für Kacheln: apple-touch-icon / größtes <link rel=icon> der Seite, sonst /favicon.ico
const iconJobs = new Map();
async function resolveIcon(pageUrl) {
  let origin; try { origin = new URL(pageUrl).origin; } catch { return ''; }
  const key = '@' + Store.hostOf(pageUrl);
  if (store.favicons[key] !== undefined) return store.favicons[key];
  if (iconJobs.has(key)) return iconJobs.get(key);
  const job = (async () => {
    const ses = session.defaultSession;
    let best = '', bestScore = -1;
    try {
      const res = await ses.fetch(origin + '/', { signal: AbortSignal.timeout(6000) });
      const html = (await res.text()).slice(0, 300000);
      for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
        const rel = (tag.match(/rel\s*=\s*["']?([^"'>]+)/i) || [])[1]?.toLowerCase() || '';
        const href = (tag.match(/href\s*=\s*["']([^"']+)/i) || tag.match(/href\s*=\s*([^\s>]+)/i) || [])[1];
        if (!href || !/icon/.test(rel) || /mask-icon/.test(rel)) continue;
        const size = Number((tag.match(/sizes\s*=\s*["']?(\d+)/i) || [])[1]) || (/apple-touch/.test(rel) ? 180 : /\.svg(\?|$)/i.test(href) ? 120 : 16);
        const score = size > 256 ? 200 - size / 100 : size;
        if (score > bestScore) { bestScore = score; try { best = new URL(href.replace(/&amp;/g, '&'), res.url).href; } catch {} }
      }
    } catch {}
    // nur wirklich große Symbole merken; kleine liefert der Favicon-Dienst schärfer
    if (bestScore < 48 || !/^https?:/.test(best)) best = '';
    store.favicons[key] = best; store._write('favicons.json', store.favicons);
    return best;
  })();
  iconJobs.set(key, job);
  try { return await job; } finally { iconJobs.delete(key); }
}
async function resolveIcons(urls) {
  const out = {};
  await Promise.all((urls || []).slice(0, 48).map(async u => { out[u] = await resolveIcon(u); }));
  return out;
}

// Erster Start: anbieten (nicht automatisch), Kacheln + Lesezeichen aus dem bisherigen Browser zu übernehmen
const BROWSER_ORDER = ['Brave', 'Google Chrome', 'Microsoft Edge', 'Opera GX', 'Opera', 'Vivaldi', 'Thorium', 'Chromium'];
// Alle Browser-Profile (Chromium-Familie + Firefox-Familie). withEmpty: auch Profile ohne Daten zeigen.
function allProfiles() { return [...importer.chromiumProfiles().map(p => ({ ...p, kind: 'chromium' })), ...firefox.firefoxProfiles()]; }
function importSources(withEmpty = false) {
  const order = [...BROWSER_ORDER, 'Firefox', 'LibreWolf', 'Waterfox', 'Floorp', 'Zen'];
  return allProfiles()
    .sort((x, y) => order.indexOf(x.browser) - order.indexOf(y.browser))
    .map(p => {
      if (p.kind === 'firefox') return { ...p, passwords: firefox.countPasswords(p.dir), bookmarks: firefox.countBookmarks(p.dir), history: firefox.countHistory(p.dir), tiles: firefox.readShortcuts(p.dir).length };
      let bookmarks = 0; try { bookmarks = importer.readChromiumBookmarks(p.dir).length; } catch {}
      return { ...p, passwords: importer.countChromiumPasswords(p.dir), bookmarks, history: importer.countChromiumHistory(p.dir), tiles: importer.readChromiumShortcuts(p.dir).length };
    })
    .filter(p => withEmpty || p.passwords || p.bookmarks || p.history || p.tiles);
}
// Alles (oder Auswahl) aus einem Browser-Profil übernehmen
async function importFromBrowser(dir, what = { passwords: true, bookmarks: true, history: true, tiles: true }) {
  const prof = allProfiles().find(p => p.dir === dir);
  if (!prof) throw new Error('Profil nicht gefunden');
  const ff = prof.kind === 'firefox';
  const src = ff
    ? { passwords: async () => firefox.readPasswords(dir), bookmarks: () => firefox.readBookmarks(dir), history: () => firefox.readHistory(dir), tiles: () => firefox.readShortcuts(dir) }
    : { passwords: () => importer.readChromiumPasswords(dir), bookmarks: () => importer.readChromiumBookmarks(dir), history: () => importer.readChromiumHistory(dir), tiles: () => importer.readChromiumShortcuts(dir) };
  const r = { passwords: 0, updated: 0, locked: 0, bookmarks: 0, history: 0, tiles: 0, errors: [] };
  if (what.passwords) {
    try {
      const { list, locked } = await src.passwords();
      const x = store.importPasswords(list); r.passwords = x.added; r.updated = x.updated; r.locked = locked;
    } catch (e) { r.errors.push(e.message === 'locked' ? 'Passwörter: Datei ist gesperrt – bitte den anderen Browser schließen und nochmal versuchen.' : 'Passwörter: ' + e.message); }
  }
  if (what.bookmarks) {
    try { const before = store.bookmarks.length; src.bookmarks().forEach(b => store.addBookmark(b)); r.bookmarks = store.bookmarks.length - before; }
    catch (e) { r.errors.push('Lesezeichen: ' + e.message); }
  }
  if (what.history) {
    try { r.history = store.importHistory(src.history()); }
    catch (e) { r.errors.push(e.message === 'locked' ? 'Verlauf: Datei ist gesperrt – bitte den anderen Browser schließen.' : 'Verlauf: ' + e.message); }
  }
  if (what.tiles) {
    const tiles = src.tiles();
    const have = store.shortcuts || [];
    const add = tiles.filter(t => !have.some(x => x.url === t.url));
    if (add.length || store.shortcuts === null) store.setShortcuts([...have, ...add]);
    r.tiles = add.length;
  }
  store.setSettings({ importOffered: true });
  sendUi('bookmarks', store.bookmarks); sendTabs();
  return r;
}
function importOffer() {
  if (S().importOffered) return null;
  try { const p = importSources()[0]; return p || null; } catch { return null; }
}
function importAccept(dir) { return importFromBrowser(dir); }

// Hintergründe von wallhaven.cc (nur jugendfreie Bilder). Liste kommt live von der Wallhaven-API,
// das gewählte Bild wird einmal geladen, auf Bildschirmgröße verkleinert und lokal gespeichert -> Neuer Tab bleibt schnell.
const WH_CATS = {
  Beliebt: { q: '', c: '100' }, Weltraum: { q: 'space', c: '100' }, Berge: { q: 'mountains', c: '100' }, Natur: { q: 'landscape', c: '100' },
  Stadt: { q: 'cityscape', c: '100' }, Autos: { q: 'cars', c: '100' }, Minimal: { q: 'minimalism', c: '100' }, Dunkel: { q: 'dark', c: '100' },
  Abstrakt: { q: 'abstract', c: '100' }, Games: { q: 'video games', c: '100' }, Anime: { q: '', c: '010' },
};
const whCache = new Map();
async function wallhavenSearch(cat, query, page = 1) {
  const def = WH_CATS[cat] || WH_CATS.Beliebt;
  const q = query ? String(query).slice(0, 80) : def.q;
  const params = new URLSearchParams({ q, categories: query ? '110' : def.c, purity: '100', atleast: '1920x1080', ratios: '16x9,16x10,21x9',
    sorting: query ? 'relevance' : 'toplist', topRange: '1y', page: String(Math.max(1, Math.min(50, Number(page) || 1))) });
  const url = 'https://wallhaven.cc/api/v1/search?' + params;
  const hit = whCache.get(url);
  if (hit && Date.now() - hit.t < 3600000) return hit.v;
  const res = await session.defaultSession.fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Wallhaven antwortet nicht (' + res.status + ')');
  const j = await res.json();
  const v = { last: j.meta?.last_page || 1, items: (j.data || []).filter(d => d.purity === 'sfw')
    .map(d => ({ id: d.id, full: d.path, thumb: d.thumbs?.small || d.thumbs?.large, res: d.resolution, colors: d.colors?.[0] || '' })) };
  whCache.set(url, { t: Date.now(), v });
  return v;
}
async function setWallpaper(w) {
  const id = String(w?.id || ''), full = String(w?.full || '');
  if (!/^[a-z0-9]{4,10}$/.test(id) || !new RegExp(`^https://w\\.wallhaven\\.cc/full/[a-z0-9]{2}/wallhaven-${id}\\.(jpg|png)$`).test(full)) throw new Error('ungültig');
  const res = await session.defaultSession.fetch(full, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
  if (img.isEmpty()) throw new Error('Bild unlesbar');
  // auf Bildschirmgröße verkleinern (riesige 6K-Bilder würden jeden neuen Tab bremsen)
  const d = require('electron').screen.getPrimaryDisplay();
  const target = Math.min(3840, Math.round(Math.max(d.size.width, d.size.height) * (d.scaleFactor || 1)));
  const sz = img.getSize();
  if (sz.width > target) img = img.resize({ width: target, quality: 'best' });
  const ud = app.getPath('userData');
  for (const f of fs.readdirSync(ud)) if (/^newtab-bg\./.test(f)) fs.unlinkSync(path.join(ud, f));
  fs.writeFileSync(path.join(ud, 'newtab-bg.jpg'), img.toJPEG(90));
  store.setSettings({ newTabBackground: 'image', newTabWallpaper: id, newTabBgStamp: Date.now() }); broadcastSettings();
  return true;
}

function topSites() {
  const counts = new Map();
  for (const h of store.history.slice(-5000)) {
    let origin; try { origin = new URL(h.url).origin; } catch { continue; }
    const c = counts.get(origin) || { url: origin, title: '', n: 0 };
    c.n++; if (new URL(h.url).pathname === '/' || !c.title) c.title = h.title;
    counts.set(origin, c);
  }
  return [...counts.values()].sort((a, b) => b.n - a.n).slice(0, 8);
}

function memoryReport() {
  const metrics = app.getAppMetrics();
  const byPid = new Map(metrics.map(m => [m.pid, m]));
  let total = 0; metrics.forEach(m => total += m.memory.workingSetSize);
  const list = tabs.map(t => {
    let mem = 0;
    if (t.wc && !t.wc.isDestroyed()) { const m = byPid.get(t.wc.getOSProcessId()); mem = m ? m.memory.workingSetSize : 0; }
    return { id: t.id, title: t.title || t.url, url: t.url, sleeping: t.sleeping, memKB: mem, active: t.id === activeId };
  });
  return { totalKB: total, processes: metrics.length, tabs: list };
}

// ------------------------------------------------------------------
// Menüs
// ------------------------------------------------------------------
function tabMenu(id) {
  const t = tabById(id); if (!t) return;
  const i = tabs.indexOf(t);
  Menu.buildFromTemplate([
    { label: 'Neuer Tab rechts', click: () => createTab(S().homePage, { index: i + 1 }) },
    { label: 'Neu laden', click: () => t.wc ? t.wc.reload() : activateTab(t.id) },
    { label: t.pinned ? 'Lösen' : 'Anheften', enabled: !t.private, click: () => togglePin(t) },
    { label: 'Duplizieren', click: () => createTab(t.url, { index: i + 1, restoreHistory: snapshotHistory(t) }) },
    { label: t.muted ? 'Ton einschalten' : 'Ton ausschalten', enabled: !!t.wc, click: () => { t.muted = !t.muted; t.wc.setAudioMuted(t.muted); sendTabs(); } },
    { label: 'Tab schlafen legen', enabled: !t.sleeping && t.id !== activeId, click: () => { sleepTab(t); sendTabs(); } },
    { type: 'separator' },
    { label: 'Tab schließen', click: () => closeTab(t.id) },
    { label: 'Andere Tabs schließen', click: () => tabs.filter(x => x !== t).map(x => x.id).forEach(closeTab) },
    { label: 'Tabs rechts schließen', click: () => tabs.slice(i + 1).map(x => x.id).forEach(closeTab) },
    { label: 'Geschlossenen Tab wieder öffnen', enabled: closedTabs.length > 0, click: reopenClosed },
  ]).popup({ window: win });
}

function mainMenu() {
  const t = activeTab();
  const web = /^https?:/.test(t?.url || '');
  Menu.buildFromTemplate([
    { label: 'Neuer Tab', accelerator: 'CmdOrCtrl+T', click: () => createTab(S().homePage) },
    { label: 'Neuer privater Tab', accelerator: 'CmdOrCtrl+Shift+N', click: () => createTab(S().homePage, { private: true }) },
    { label: 'Geschlossenen Tab öffnen', accelerator: 'CmdOrCtrl+Shift+T', enabled: closedTabs.length > 0, click: reopenClosed },
    { type: 'separator' },
    { label: 'Verlauf', accelerator: 'CmdOrCtrl+H', click: () => openInternal('kernel://history/') },
    { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: () => sendUi('toggle-panel', 'downloads') },
    { label: 'Lesezeichen', click: () => openInternal('kernel://settings/#bookmarks') },
    { label: 'Passwörter', click: () => openInternal('kernel://settings/#passwords') },
    { type: 'separator' },
    { label: `Zoom (${t?.wc ? Math.round(t.wc.getZoomFactor() * 100) : 100} %)`, submenu: [
      { label: 'Vergrößern', accelerator: 'CmdOrCtrl+Plus', click: () => zoom(0.1) },
      { label: 'Verkleinern', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.1) },
      { label: 'Zurücksetzen', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
    ] },
    { label: 'Auf Seite suchen', accelerator: 'CmdOrCtrl+F', click: () => sendUi('find-open') },
    { label: 'Diese Seite', submenu: [
      { label: 'Videos & Bilder laden', accelerator: 'CmdOrCtrl+Shift+M', enabled: web, click: () => sendUi('toggle-panel', 'media') },
      { label: 'Screenshot', accelerator: 'CmdOrCtrl+Shift+S', enabled: !!t?.wc, click: screenshot },
      { label: 'Link kopieren', enabled: web, click: () => { clipboard.writeText(t.url); sendUi('toast', { text: 'Link kopiert' }); } },
      { label: 'Übersetzen', enabled: web, click: () => translatePage(t) },
      { label: 'Bild-in-Bild', enabled: !!t?.wc, click: () => pictureInPicture(t.wc) },
      { type: 'separator' },
      { label: 'Drucken …', accelerator: 'CmdOrCtrl+P', click: () => t?.wc?.print() },
      { label: 'Speichern unter …', enabled: !!t?.wc, click: () => savePage(t) },
      { label: 'Entwicklertools', accelerator: 'F12', click: () => t?.wc?.toggleDevTools() },
    ] },
    { type: 'separator' },
    { label: 'Einstellungen', accelerator: 'CmdOrCtrl+,', click: () => openInternal('kernel://settings/') },
    { label: 'Beenden', click: () => app.quit() },
  ]).popup({ window: win });
}

// ------------------------------------------------------------------
// Fenster & Sitzung wiederherstellen
// ------------------------------------------------------------------
function loadState() {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'session.json'), 'utf8'));
    for (const t of st.tabs || []) {
      t.url = fixScheme(t.url);
      for (const e of t.history?.entries || []) e.url = fixScheme(e.url);
    }
    return st;
  } catch { return null; }
}
function saveState() {
  if (!win) return;
  const data = {
    bounds: win.getNormalBounds(), maximized: win.isMaximized(),
    active: tabs.findIndex(t => t.id === activeId),
    tabs: tabs.filter(t => !t.private && !/^kernel:\/\/error/.test(t.url)).map(t => ({ url: t.url, title: t.title, history: snapshotHistory(t), pinned: !!t.pinned })),
  };
  try { fs.writeFileSync(path.join(app.getPath('userData'), 'session.json'), JSON.stringify(data)); } catch {}
}

function createWindow() {
  const state = loadState();
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: state?.bounds?.width || 1280, height: state?.bounds?.height || 820,
    x: state?.bounds?.x, y: state?.bounds?.y,
    minWidth: 480, minHeight: 320,
    title: 'Kernel',
    backgroundColor: dark ? '#0c0c0f' : '#eeeef1',
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' ? true : { color: dark ? '#0c0c0f' : '#eeeef1', symbolColor: dark ? '#ececf1' : '#0c0c0f', height: 38 },
    show: false,
    icon: fs.existsSync(path.join(ROOT, 'ui', 'icon.png')) ? path.join(ROOT, 'ui', 'icon.png') : undefined,
    webPreferences: { preload: path.join(ROOT, 'preload', 'ui-preload.js'), contextIsolation: true, sandbox: true },
  });
  if (state?.maximized) win.maximize();
  win.loadFile(path.join(ROOT, 'ui', 'index.html'));
  win.webContents.on('before-input-event', (e, input) => { if (handleShortcut(input)) e.preventDefault(); });
  win.once('ready-to-show', () => win.show());
  win.on('resize', () => { doLayout(); placePopup(); });
  win.on('blur', () => { if (pop.mode) setTimeout(() => { if (win && !win.isFocused()) hidePopup(); }, 100); });
  win.on('maximize', doLayout); win.on('unmaximize', doLayout);
  win.on('enter-full-screen', () => sendUi('window-fullscreen', true));
  win.on('leave-full-screen', () => { sendUi('window-fullscreen', false); htmlFullscreen = false; doLayout(); });
  win.on('close', (e) => {
    if (downloader.hasActive()) {
      const r = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Trotzdem beenden', 'Abbrechen'], defaultId: 1, cancelId: 1,
        message: 'Es laufen noch Downloads.', detail: 'Wenn du Kernel jetzt schließt, werden sie abgebrochen.' });
      if (r === 1) { e.preventDefault(); return; }
    }
    saveState();
  });
  win.on('closed', () => { win = null; });

  win.webContents.once('did-finish-load', () => {
    if (state?.tabs?.length && S().startup !== 'newtab') {
      state.tabs.forEach((t, i) => createTab(t.url, { active: false, sleeping: i !== state.active, restoreHistory: t.history, title: t.title, pinned: t.pinned }));
      const want = state.tabs[state.active];
      const tab = tabs.find(x => x.url === want?.url) || tabs[0];
      activateTab(tab.id);
    } else {
      // angeheftete Tabs kommen auch beim Start mit leerem Tab wieder (schlafend, kosten nichts)
      for (const t of state?.tabs || []) if (t.pinned) createTab(t.url, { active: false, sleeping: true, restoreHistory: t.history, title: t.title, pinned: true });
      createTab(S().homePage);
    }
  });
}

app.on('second-instance', (_e, argv) => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  const url = urlFromArgv(argv);
  if (url) createTab(url);
});

app.whenReady().then(() => {
  store = new Store();
  if (/^kern:\/\//.test(store.settings.homePage)) store.setSettings({ homePage: fixScheme(store.settings.homePage) });
  downloader = new Downloader(() => store.settings);
  media = new MediaSniffer(() => store.settings, downloader);
  adblock = new AdBlock(() => store.settings);
  adblock.onCount(sendTabs);
  media.setEnabled(!!S().mediaSniffer);
  nativeTheme.themeSource = S().theme;

  downloader.on('update', d => sendUi('download', d));
  downloader.on('completed', d => sendUi('toast', { text: `Download fertig: ${d.filename}`, action: 'Im Ordner zeigen', path: d.savePath }));
  media.onChange(wcId => { const a = activeTab(); if (a?.wc?.id === wcId) { sendTabs(); sendUi('media-changed'); } });
  nativeTheme.on('updated', applyTheme);

  setupProtocol();
  setupSession(session.defaultSession);
  try {
    crx = new ElectronChromeExtensions({
      session: session.defaultSession,
      createTab: async (d) => { const t = createTab(d.url || S().homePage, { active: d.active !== false }); return [t.wc, win]; },
      selectTab: (wc) => { const t = tabByWc(wc); if (t) activateTab(t.id); },
      removeTab: (wc) => { const t = tabByWc(wc); if (t) closeTab(t.id); },
      createWindow: async (d) => { const urls = [].concat(d.url || []); (urls.length ? urls : [S().homePage]).forEach(u => createTab(u)); return win; },
    });
  } catch (e) { console.error('Erweiterungs-Schnittstellen nicht verfügbar:', e.message); }
  extensions.loadAll().catch(() => {});
  setupIpc();
  Menu.setApplicationMenu(null);
  createWindow();
  setInterval(ramSaverTick, 60000);
  // Turbo: DNS + TLS zu den meistbesuchten Seiten und zur Suchmaschine schon beim Start aufbauen
  if (turbo()) setTimeout(() => {
    const origins = new Set(topSites().slice(0, 6).map(s => s.url));
    try { origins.add(new URL(toUrl('kernel')).origin); } catch {}
    for (const o of origins) { try { session.defaultSession.preconnect({ url: o, numSockets: 1 }); } catch {} }
  }, 1200);
  setInterval(saveState, 30000);

  const url = urlFromArgv(process.argv);
  if (url) win.webContents.once('did-finish-load', () => setTimeout(() => createTab(url), 50));
});

if (process.env.KERN_SELFTEST && !app.isPackaged) {
  app.whenReady().then(() => setTimeout(() => require(process.env.KERN_SELFTEST)({ app, get win() { return win; }, get popupView() { return popupView; }, get pop() { return pop; }, tabs, createTab, activateTab, closeTab, sleepTab, store, downloader, media, session }), 1500));
}

app.on('before-quit', () => { saveState(); store?.flush(); });
app.on('window-all-closed', () => app.quit());

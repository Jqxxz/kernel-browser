// Kernel – main process
const { app, BrowserWindow, WebContentsView, ipcMain, session, protocol, net, Menu, dialog, shell, clipboard, nativeTheme, nativeImage, webFrameMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { Store } = require('./store');
const { Downloader, uniquePath, sanitize } = require('./downloader');
const { MediaSniffer } = require('./media');
const { Converter } = require('./converter');
const importer = require('./importer');
const firefox = require('./firefox');
const extensions = require('./extensions');
const updater = require('./updater');
const { Predictor } = require('./predictor');
let predictor = null;
let updateInfo = null;
const { ElectronChromeExtensions } = require('electron-chrome-extensions');
let crx = null; // Chrome APIs for extensions (tabs, popups, context menus ...)
const { AdBlock } = require('./adblock');

const ROOT = path.join(__dirname, '..');
// startup trace (KERN_TRACE=1): milliseconds since the process started
const T = process.env.KERN_TRACE ? (l) => {
  const line = `[trace] ${Math.round(process.uptime() * 1000)} ms ${l}`;
  console.log(line);
  if (process.env.KERN_TRACE_FILE) try { fs.appendFileSync(process.env.KERN_TRACE_FILE, line + '\n'); } catch {}
} : () => {};
T('main.js loaded');
const PAGES = path.join(ROOT, 'pages');

// ------------------------------------------------------------------
// Startup switches (must be set BEFORE app.ready)
// ------------------------------------------------------------------
if (process.env.KERN_USERDATA) app.setPath('userData', process.env.KERN_USERDATA);
else {
  // Rename Kern -> Kernel: carry over old data (passwords, bookmarks, settings)
  const oldDir = path.join(app.getPath('appData'), 'Kern');
  const newDir = app.getPath('userData');
  try { if (fs.existsSync(oldDir) && !fs.existsSync(newDir)) fs.renameSync(oldDir, newDir); } catch {}
}
// rewrite old kern:// addresses in saved data to kernel://
const fixScheme = (v) => typeof v === 'string' ? v.replace(/^kern:\/\//, 'kernel://') : v;
let early = {};
try { early = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')); } catch {}
// Weak computer? (little memory or few cores) -> Kernel starts in Old-PC mode until the user chooses otherwise
const os = require('os');
const LOW_END = process.env.KERN_LOWEND === '1' || os.totalmem() < 6 * 1024 ** 3 || os.cpus().length <= 4;
let perfMode = early.performanceMode || 'optimized';
if (!early.hardwareChecked && LOW_END) perfMode = 'lite';
// Turbo: only switches that are safe on every graphics card. Forcing the GPU (ignore-gpu-blocklist, zero-copy,
// gpu-rasterization) made old PCs with blocklisted drivers start very slowly and stutter - Chromium decides that itself now.
const OPTIMIZED_SWITCHES = process.env.KERN_FLAGS !== undefined
  ? process.env.KERN_FLAGS.split(' ').filter(Boolean).map(f => f.split('='))
  : [['enable-features', 'ParallelDownloading,BackForwardCache,FluentScrollbar,FluentOverlayScrollbar'],
     ['disk-cache-size', String(1024 * 1024 * 1024)]]; // 1 GB cache: repeat visits load almost everything locally
if (perfMode !== 'optimized') app.commandLine.appendSwitch('enable-features', 'FluentScrollbar,FluentOverlayScrollbar');
if (perfMode === 'optimized') for (const [k, v] of OPTIMIZED_SWITCHES) v ? app.commandLine.appendSwitch(k, v) : app.commandLine.appendSwitch(k);
if (perfMode === 'lite') {
  // Old PC: fewer processes, less memory per page, no smooth-scroll animation work
  app.commandLine.appendSwitch('disable-smooth-scrolling');
  app.commandLine.appendSwitch('renderer-process-limit', String(Number(early.maxRendererProcesses) > 0 ? early.maxRendererProcesses : 6));
} else if (early.ramSaver !== false && Number(early.maxRendererProcesses) > 0) {
  app.commandLine.appendSwitch('renderer-process-limit', String(early.maxRendererProcesses));
}
// FedCm: Electron has no FedCM account picker, so Google's "Continue with Google" failed silently (NetworkError);
// without it Google uses its sign-in popup, which works
app.commandLine.appendSwitch('disable-features', 'HardwareMediaKeyHandling,FedCm');
// Tabs of the same site share one renderer process (like Chrome does under memory pressure).
// Two new tabs or two YouTube tabs then cost one process instead of two. Sites stay isolated from each other.
app.commandLine.appendSwitch('process-per-site'); // no Windows media overlay popups

app.commandLine.appendSwitch('lang', 'en-US'); // built-in Chromium texts (form validation, PDF viewer ...) in English

protocol.registerSchemesAsPrivileged([
  { scheme: 'kernel', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true } }, // stream: video (live wallpapers)
]);

if (!app.requestSingleInstanceLock()) { app.quit(); }

// ------------------------------------------------------------------
let store, downloader, media, adblock, win;
let privateSession = null;
const tabs = [];          // { id, view, wc, url, title, favicon, loading, sleeping, lastActive, audible, muted, history }
let activeId = null;
let nextId = 1;
const closedTabs = [];
let layout = { top: 80, right: 0, left: 0, bottom: 0 };
let converter = null;
let firstPaintTraced = false;
let overlayH = 38;
let htmlFullscreen = false;
const pendingPw = new Map(); // tabId -> { origin, username, password, update }
const permissionMemory = new Map();
let mediaPanelOpen = false;
// network sniffing (a hook on every request) only when "Find automatically" is on; otherwise the panel scans the page once
function updateSniffer() { media.setEnabled(!!S().mediaSniffer); }
// panel opened / "Scan again" with auto search off: listen to the network for 10 s only, then stop
let sniffWindowT = null;
function sniffBriefly() {
  if (S().mediaSniffer) return;
  media.setEnabled(true);
  clearTimeout(sniffWindowT);
  sniffWindowT = setTimeout(() => { sniffWindowT = null; updateSniffer(); }, 10000);
}
const loginPending = new Map(); // webContentsId -> { host, username, until }
const autoSubmitted = new Map(); // site -> time of the last automatic sign-in (loop protection)


const S = () => store.settings;
const saveDir = () => (S().downloadFolder && fs.existsSync(S().downloadFolder)) ? S().downloadFolder : app.getPath('downloads');

// ------------------------------------------------------------------
// Helpers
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
// Address bar keywords: "yt lofi" searches YouTube directly, etc.
const KEYWORDS = {
  yt: 'https://www.youtube.com/results?search_query=%s', g: 'https://www.google.com/search?q=%s', ddg: 'https://duckduckgo.com/?q=%s',
  w: 'https://en.wikipedia.org/w/index.php?search=%s', gh: 'https://github.com/search?q=%s', br: 'https://search.brave.com/search?q=%s',
};
function engineInfo() {
  const key = S().searchEngine;
  if (key === 'custom') { let host = ''; try { host = new URL(S().customSearchUrl.replace('%s', 'x')).hostname; } catch {} return { key, name: host || 'Custom search', icon: `https://icons.duckduckgo.com/ip3/${host}.ico` }; }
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

// Turbo: a new tab is kept preloaded -> Ctrl+T appears instantly
const turbo = () => (store ? S().performanceMode : perfMode) === 'optimized';
let spareTab = null, spareTimer = null;
const isNewTabUrl = (u) => /^kernel:\/\/newtab\/?$/.test(u || '');
function warmSpare(delay = 1500) {
  clearTimeout(spareTimer);
  if (!S().preloadNewTab) return; // off by default: costs a whole renderer (~90 MB) for a ~90 ms gain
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

// Pinned tabs always stay on the far left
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

// ---- Google sign-in ----
// Google blocks embedded browsers that claim to be "Chrome" but don't match real Chrome.
// With Electron's honest original user agent Google allows the sign-in. So: send the original
// user agent only on accounts.google.com, and the normal Chrome user agent everywhere else.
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
  // page or one of its frames sends the whole tab elsewhere: stop ad redirects (address bar typing doesn't fire this)
  wc.on('will-navigate', (e) => {
    if (!e.isMainFrame) return;
    let from = ''; try { from = e.initiator?.url || ''; } catch {}
    if (adblock.blockOpen(e.url, from, wc.getURL(), wc.id)) e.preventDefault();
  });
  wc.on('did-frame-navigate', (_e, url, _c, _s, isMain, pid, rid) => { if (!isMain) adblock.guardFrame(wc, url, webFrameMain.fromId(pid, rid)); });
  wc.on('did-stop-loading', () => { tab.loading = false; update(); });
  wc.on('page-title-updated', update);
  wc.on('did-navigate', (_e, url) => {
    if (STORE_DETAIL.test(url) && !tab.private && tab.id === activeId) sendUi('toast', { text: 'Add this extension to Kernel?', action: 'Add', cmd: 'ext-install', arg: url, ms: 12000 });
    tab.url = url; tab.favicon = ''; tab.hasVideo = false; tab.lang = ''; tab.translate = null;
    media.reset(wc.id);
    adblock.setPage(wc.id, url);
    update();
  });
  wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain) { tab.url = url; update(); if (/^https?:/.test(url)) wc.send('kernel:check-login'); } });
  wc.on('page-favicon-updated', (_e, icons) => {
    tab.favicon = icons[0] || ''; sendTabs();
    if (!tab.private && tab.favicon && /^https?:/.test(tab.url) && /^https:/.test(tab.favicon)) store.setFavicon(tab.url, tab.favicon);
  });
  wc.on('did-finish-load', () => {
    if (!firstPaintTraced) { firstPaintTraced = true; T('first tab loaded'); }
    if (!tab.private) store.addHistory(wc.getURL(), wc.getTitle());
    // media panel open while a new page loads: list its videos right away
    if (mediaPanelOpen && activeTab() === tab) { wc.send('kernel:scan-media'); setTimeout(() => { if (!wc.isDestroyed()) wc.send('kernel:scan-media'); }, 2500); }
  });
  // Link hover: open the connection early (DNS + TLS) so the click loads noticeably faster
  let lastPre = '';
  wc.on('update-target-url', (_e, url) => {
    if (!/^https?:/.test(url)) return;
    let origin; try { origin = new URL(url).origin; } catch { return; }
    if (origin === lastPre) return;
    lastPre = origin;
    try { wc.session.preconnect({ url: origin, numSockets: 1 }); } catch {}
    // also warm the servers that site is known to load from (CDNs etc.), before the click
    if (!tab.private) predictor?.preconnect(Predictor.host(url), wc.session, 4);
  });
  // Loading predictor: connect to the learned servers as soon as a navigation starts
  wc.on('did-start-navigation', (d) => {
    if (!d.isMainFrame || d.isSameDocument || tab.private) return;
    predictor?.navigationStarted(wc.id, d.url, wc.session);
  });
  wc.on('audio-state-changed', (e) => { tab.audible = e.audible; sendTabs(); });
  wc.on('enter-html-full-screen', () => { htmlFullscreen = true; doLayout(); sendUi('fullscreen', true); });
  wc.on('leave-html-full-screen', () => { htmlFullscreen = false; doLayout(); sendUi('fullscreen', false); });
  wc.on('found-in-page', (_e, r) => sendUi('find-result', { active: r.activeMatchOrdinal, total: r.matches }));
  wc.on('before-input-event', (e, input) => { if (handleShortcut(input)) e.preventDefault(); });
  wc.on('focus', () => { if (pop.mode === 'suggest') hidePopup(); }); // clicking into the page closes the suggestions
  wc.on('context-menu', (_e, params) => pageContextMenu(tab, params));
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = aborted
    const q = new URLSearchParams({ url, code: String(code), desc });
    wc.loadURL('kernel://error/?' + q.toString()).catch(() => {});
  });
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit') return;
    tab.title = 'Crashed – reload'; sendTabs();
  });
  wc.setWindowOpenHandler(({ url, disposition, features, referrer }) => {
    if (adblock.blockOpen(url, referrer?.url, wc.getURL(), wc.id)) return { action: 'deny' }; // pop-unders / ad tabs
    // Real popups (e.g. sign in with Google/Microsoft) need window.opener -> allow as a small window
    if (disposition === 'new-window' && features) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 680, autoHideMenuBar: true,
        webPreferences: { contextIsolation: true, sandbox: true, preload: path.join(ROOT, 'preload', 'web-preload.js'), ...(tab.private ? { partition: 'kernel-private' } : {}) } },
        // build the window ourselves so Google sign-in popups get the right user agent on first load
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
  try { media.forget(tab.wc.id); adblock.forget(tab.wc.id); predictor?.forget(tab.wc.id); } catch {}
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

// RAM saver: puts a tab to sleep (process ends, URL + history stay)
function sleepTab(tab) {
  if (!tab.view || tab.id === activeId || tab.audible) return false;
  tab.history = snapshotHistory(tab);
  destroyView(tab);
  tab.sleeping = true; tab.loading = false;
  return true;
}

// weather widget: Open-Meteo (free, no account); city -> coordinates -> current weather, cached 20 min
const weatherCache = new Map();
async function weather(city) {
  const q = String(city || '').trim().slice(0, 60);
  if (!q) throw new Error('No city');
  const hit = weatherCache.get(q.toLowerCase()); if (hit && Date.now() - hit.t < 20 * 60000) return hit.v;
  const get = async (u) => { adblock.exempt(u); const r = await net.fetch(u, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); };
  const g = (await get('https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&name=' + encodeURIComponent(q))).results?.[0];
  if (!g) throw new Error('City not found');
  const w = (await get(`https://api.open-meteo.com/v1/forecast?latitude=${g.latitude}&longitude=${g.longitude}&current=temperature_2m,weather_code,is_day&timezone=auto`)).current;
  const v = { city: g.name, temp: Math.round(w.temperature_2m), code: w.weather_code, day: !!w.is_day };
  weatherCache.set(q.toLowerCase(), { t: Date.now(), v });
  return v;
}

// photo widget: own pictures copied into userData/photos; ids are validated before any file access
const photoDir = () => path.join(app.getPath('userData'), 'photos');
const photoFile = (id) => /^[a-z0-9]{6,24}\.(jpe?g|png|webp|gif|avif)$/.test(String(id || '')) ? path.join(photoDir(), String(id)) : null;

// Debloat: frees what really weighs without making Kernel slower afterwards
// (no cache or history wipe: pages would load slower again / data would be gone)
async function debloat() {
  const ram = () => app.getAppMetrics().reduce((a, m) => a + (m.memory?.workingSetSize || 0), 0) / 1024; // MB
  const dirMB = (d) => { let n = 0; try { for (const e of fs.readdirSync(d, { withFileTypes: true })) n += e.isDirectory() ? dirMB(path.join(d, e.name)) * 1048576 : fs.statSync(path.join(d, e.name)).size; } catch {} return n / 1048576; };
  const ud = app.getPath('userData'), before = ram(), diskBefore = dirMB(path.join(ud, 'Service Worker')) + dirMB(path.join(ud, 'GrShaderCache'));
  let slept = 0;
  for (const t of tabs) if (!t.sleeping && t.id !== activeId && sleepTab(t)) slept++;
  if (slept) sendTabs();
  // background workers websites installed (they re-register when the site is visited again; logins stay)
  await session.defaultSession.clearStorageData({ storages: ['serviceworkers', 'shadercache'] });
  cleanTempFiles();
  const sniffOff = !!S().mediaSniffer;
  if (sniffOff) { store.setSettings({ mediaSniffer: false }); updateSniffer(); broadcastSettings(); }
  await new Promise(r => setTimeout(r, 1500));
  return { slept, ramMB: Math.max(0, Math.round(before - ram())), diskMB: Math.max(0, Math.round(diskBefore - dirMB(path.join(ud, 'Service Worker')) - dirMB(path.join(ud, 'GrShaderCache')))), sniffOff };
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
  else {
    const l = layout.left || 0, b = layout.bottom || 0;
    t.view.setBounds({ x: l, y: layout.top, width: Math.max(100, width - l - layout.right), height: Math.max(50, height - layout.top - b) });
  }
}

// ------------------------------------------------------------------
// UI communication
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
        ytdlpSite: MediaSniffer.siteNeedsYtDlp(a.url) || MediaSniffer.drmSite(a.url) || !!a.hasVideo,
        translate: { offer: translateOffered(a), on: !!a.translate?.on, busy: !!a.translate?.busy, from: a.translate?.from || a.lang || '' }, zoom: a.wc ? Math.round(a.wc.getZoomFactor() * 100) : 100,
        passwordPrompt: pendingPw.get(a.id) || null, secure: /^https:|^kernel:/.test(a.url),
      } : null,
    });
  }, 50);
}
// blocked-ads counter changes very often on ad-heavy pages: refresh the UI for it at most twice a second
let countTimer = null;
function sendTabsSoon() { if (!countTimer) countTimer = setTimeout(() => { countTimer = null; sendTabs(); }, 500); }

function broadcastSettings() {
  sendUi('settings', S());
  for (const t of tabs) if (t.wc && isInternal(t.url)) t.wc.send('settings', S());
  if (spareTab?.wc && !spareTab.wc.isDestroyed()) spareTab.wc.send('settings', S());
  if (turbo()) warmSpare(); else dropSpare();
  applyTheme();
}

const frameIsLight = (hex) => { const n = parseInt(hex.slice(1), 16); return (0.299 * (n >> 16) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) > 150; };
function applyTheme() {
  nativeTheme.themeSource = S().theme;
  if (win && process.platform !== 'darwin') {
    const dark = nativeTheme.shouldUseDarkColors;
    // own frame colour: window buttons in the same colour, symbols black or white depending on brightness
    const fc = /^#[0-9a-f]{6}$/i.test(S().frameColor || '') ? S().frameColor : '';
    const light = fc ? frameIsLight(fc) : !dark;
    // glass (Windows 11): the window material shows through a transparent frame
    const mat = ['mica', 'acrylic'].includes(S().frameMaterial) ? S().frameMaterial : 'none';
    try { win.setBackgroundMaterial(mat); } catch {}
    win.setBackgroundColor(mat !== 'none' ? '#00000000' : dark ? '#0c0c0f' : '#eeeef1');
    win.setOpacity(Math.max(0.3, Math.min(1, (Number(S().windowOpacity) || 100) / 100)));
    try { win.setTitleBarOverlay({ color: mat !== 'none' ? '#00000000' : fc || (dark ? '#0c0c0f' : '#eeeef1'), symbolColor: light ? '#0c0c0f' : '#ececf1', height: overlayH }); } catch {}
  }
}

// ------------------------------------------------------------------
// Keyboard shortcuts (work in the UI and in pages)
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
// Web page context menu
// ------------------------------------------------------------------
function pageContextMenu(tab, p) {
  const wc = tab.wc;
  const items = [];
  const idx = () => tabs.indexOf(tab) + 1;
  if (p.linkURL) {
    items.push({ label: 'Open link in new tab', click: () => createTab(p.linkURL, { active: false, index: idx() }) });
    items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) });
    items.push({ label: 'Save link as …', click: () => wc.downloadURL(p.linkURL) });
    if (MediaSniffer.siteNeedsYtDlp(p.linkURL)) items.push({ label: 'Download linked video', click: () => startYtDlp(p.linkURL, false, tab.url, tab) });
    items.push({ type: 'separator' });
  }
  if (p.mediaType === 'image' && p.srcURL) {
    items.push({ label: 'Download image', click: () => downloadMedia(p.srcURL, tab) });
    items.push({ label: 'Open image in new tab', click: () => createTab(p.srcURL, { active: false, index: idx() }) });
    items.push({ label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) });
    items.push({ label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) });
    items.push({ type: 'separator' });
  }
  if ((p.mediaType === 'video' || p.mediaType === 'audio')) {
    const direct = p.srcURL && /^https?:/.test(p.srcURL);
    if (p.mediaType === 'video') items.push({ label: 'Picture in picture', click: () => pictureInPicture(wc, p.x, p.y) });
    if (direct) items.push({ label: p.mediaType === 'video' ? 'Download video' : 'Download audio', click: () => downloadMedia(p.srcURL, tab) });
    items.push({ label: 'Download with yt-dlp', click: () => startYtDlp(tab.url, false) });
    items.push({ label: 'Download audio only (yt-dlp)', click: () => startYtDlp(tab.url, true) });
    if (direct) items.push({ label: 'Copy media address', click: () => clipboard.writeText(p.srcURL) });
    items.push({ type: 'separator' });
  }
  if (p.selectionText && !p.isEditable) {
    const sel = p.selectionText.trim().slice(0, 80);
    items.push({ label: 'Copy', role: 'copy' });
    items.push({ label: `Search for “${sel.length > 30 ? sel.slice(0, 30) + '…' : sel}”`, click: () => createTab(toUrl(p.selectionText), { index: idx() }) });
    items.push({ type: 'separator' });
  }
  if (p.isEditable) {
    for (const s of p.dictionarySuggestions || []) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (p.misspelledWord) items.push({ label: 'Add to dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    items.push({ label: 'Undo', role: 'undo' }, { label: 'Cut', role: 'cut' }, { label: 'Copy', role: 'copy' },
      { label: 'Paste', role: 'paste' }, { label: 'Select all', role: 'selectAll' }, { type: 'separator' });
  }
  if (!p.linkURL && !p.selectionText && !p.isEditable && !p.mediaType?.match(/image|video|audio/)) {
    items.push({ label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() });
    items.push({ label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() });
    items.push({ label: 'Reload', click: () => wc.reload() });
    items.push({ type: 'separator' });
    if (/^https?:/.test(tab.url)) items.push({ label: tab.translate?.on ? 'Show original' : `Translate to ${langName(translateTarget())}`, click: () => translatePage(tab) });
    items.push({ label: 'Save page as …', click: () => savePage(tab) });
    items.push({ label: 'Show media on this page', click: () => sendUi('toggle-panel', 'media') });
    items.push({ label: 'View page source', click: () => createTab('view-source:' + tab.url, { index: idx() }) });
    items.push({ type: 'separator' });
  }
  if (crx && !tab.private) { try { const ext = crx.getContextMenuItems(wc, p); if (ext.length) items.push(...ext, { type: 'separator' }); } catch {} }
  items.push({ label: 'Inspect', click: () => { wc.inspectElement(p.x, p.y); } });
  Menu.buildFromTemplate(items).popup({ window: win });
}

// Picture in picture: the video under the cursor, otherwise the first playing video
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

// Screenshot of the visible area: saves a PNG to Pictures\Kernel and copies it to the clipboard
async function screenshot() {
  const t = activeTab(); if (!t?.wc) return;
  const img = await t.wc.capturePage();
  clipboard.writeImage(img);
  const dir = path.join(app.getPath('pictures'), 'Kernel');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const file = path.join(dir, `${sanitize(Store.hostOf(t.url) || 'page')}_${stamp}.png`);
  fs.writeFileSync(file, img.toPNG());
  sendUi('toast', { text: 'Screenshot saved and copied', action: 'Show', path: file });
}

// ---------------- Translate ----------------
// In-page translation (web-preload swaps the text); the text goes to Google's public translate endpoint.
// Backup: open the page through Google Translate in a new tab.
const LANGS = ['en', 'de', 'fr', 'es', 'it', 'pt', 'nl', 'pl', 'tr', 'ru', 'uk', 'sv', 'da', 'no', 'fi', 'cs', 'el', 'ro', 'hu', 'ar', 'he', 'hi', 'zh-CN', 'ja', 'ko', 'id', 'vi', 'th'];
const langBase = (l) => String(l || '').toLowerCase().split(/[-_]/)[0];
function langName(code) { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) || code; } catch { return code; } }
function translateTarget() { return S().translateTo || 'en'; }
function translateOffered(t) {
  const l = langBase(t?.lang);
  return !!l && l !== langBase(translateTarget()) && S().translateOffer !== false && !(S().translateNever || []).includes(l);
}
function translatePage(t, on) {
  if (!t?.wc || !/^https?:/.test(t.url)) return;
  const active = !!t.translate?.on;
  if (on === undefined) on = !active;
  t.wc.send('kernel:translate', on ? translateTarget() : null);
}
function translateInGoogle(t) {
  if (!t || !/^https?:/.test(t.url)) return;
  createTab(`https://translate.google.com/translate?sl=auto&tl=${encodeURIComponent(translateTarget())}&u=` + encodeURIComponent(t.url), { index: tabs.indexOf(t) + 1, private: t.private });
}
const trCache = new Map();
let trBusy = 0; const trWaiters = [];
async function translateTexts(texts, tl) {
  const out = new Array(texts.length); const need = [];
  texts.forEach((x, i) => { const c = trCache.get(tl + '\u0001' + x); if (c) { out[i] = c.t; } else need.push(i); });
  let from = '';
  if (need.length) {
    // at most 3 requests at the same time (all tabs together), polite to the service
    while (trBusy >= 3) await new Promise(r => trWaiters.push(r));
    trBusy++;
    try {
      // format=html: paragraphs come with their links/bold marked, the service keeps the marks in place
      const url = `https://translate.googleapis.com/translate_a/t?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&format=html`;
      const body = new URLSearchParams(); for (const i of need) body.append('q', texts[i]);
      let j = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        adblock?.exempt(url);
        const res = await net.fetch(url, { method: 'POST', body: body.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' } });
        if (res.status === 429 || res.status >= 500) { await new Promise(r => setTimeout(r, 800 * 2 ** attempt)); continue; }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        j = await res.json(); break;
      }
      if (!j) throw new Error('busy');
      if (need.length === 1 && typeof j[0] === 'string') j = [[j[0], j[1]]];
      const langs = {};
      need.forEach((i, k) => {
        const e = j[k]; const t = Array.isArray(e) ? e[0] : e; const l = Array.isArray(e) ? e[1] : '';
        if (typeof t === 'string') { out[i] = t; if (l) langs[l] = (langs[l] || 0) + texts[i].length; }
        if (typeof t === 'string' && texts[i].length < 400) trCache.set(tl + '\u0001' + texts[i], { t });
      });
      from = Object.entries(langs).sort((a, b) => b[1] - a[1])[0]?.[0] || '';
      if (trCache.size > 20000) trCache.clear();
    } finally { trBusy--; trWaiters.shift()?.(); }
  }
  return { texts: out, from };
}
function translateMenu(anchor) {
  const t = activeTab(); if (!t?.wc) return;
  const st = t.translate || {};
  const to = translateTarget(), toName = langName(to);
  const from = langBase(st.from || t.lang), fromName = from ? langName(from) : '';
  const set = (patch) => { store.setSettings(patch); broadcastSettings(); sendTabs(); };
  const always = S().translateAlways || [], never = S().translateNever || [];
  const tpl = [
    st.on ? { label: 'Show original', click: () => translatePage(t, false) } : { label: `Translate to ${toName}`, click: () => translatePage(t, true) },
    { type: 'separator' },
  ];
  if (from && from !== langBase(to)) {
    tpl.push({ label: `Always translate ${fromName}`, type: 'checkbox', checked: always.includes(from),
      click: (mi) => set({ translateAlways: mi.checked ? [...new Set([...always, from])] : always.filter(x => x !== from), translateNever: never.filter(x => x !== from) }) });
    tpl.push({ label: `Never offer for ${fromName}`, type: 'checkbox', checked: never.includes(from),
      click: (mi) => set({ translateNever: mi.checked ? [...new Set([...never, from])] : never.filter(x => x !== from), translateAlways: always.filter(x => x !== from) }) });
    tpl.push({ type: 'separator' });
  }
  tpl.push({ label: 'Translate into', submenu: LANGS.map(l => ({ label: langName(l), type: 'radio', checked: l === to,
    click: () => { set({ translateTo: l }); if (t.translate?.on) { t.wc.send('kernel:translate', null); setTimeout(() => t.wc.send('kernel:translate', l), 50); } } })) });
  tpl.push({ label: 'Open in Google Translate', click: () => translateInGoogle(t) });
  Menu.buildFromTemplate(tpl).popup({ window: win, x: anchor ? Math.round(anchor.x) : undefined, y: anchor ? Math.round(anchor.y + anchor.h) : undefined });
}

function engineMenu() {
  const cur = S().searchEngine;
  const set = (k) => { store.setSettings({ searchEngine: k }); broadcastSettings(); };
  Menu.buildFromTemplate([
    { label: 'Search engine', enabled: false },
    ...Object.entries(ENGINES).map(([k, e]) => ({ label: e.name, type: 'radio', checked: cur === k, click: () => set(k) })),
    { label: 'Custom …', type: 'radio', checked: cur === 'custom', click: () => openInternal('kernel://settings/#general') },
    { type: 'separator' },
    { label: 'Keywords: yt, g, w, gh, ddg, br + search term', enabled: false },
  ]).popup({ window: win });
}

function shieldMenu() {
  const t = activeTab(); if (!t) return;
  const host = Store.hostOf(t.url);
  const web = /^https?:/.test(t.url);
  const allowed = adblock.allowed(host);
  const n = t.wc ? adblock.count(t.wc.id) : 0;
  Menu.buildFromTemplate([
    { label: !S().adblock ? 'Ad blocker is off' : allowed ? `Off on ${host}` : `${n} blocked on this page`, enabled: false },
    { type: 'separator' },
    { label: 'Ad blocker on this site', type: 'checkbox', checked: S().adblock && !allowed, enabled: S().adblock && web, click: async () => {
      const list = (S().adblockAllow || []).filter(h => h !== host);
      if (!allowed) list.push(host);
      store.setSettings({ adblockAllow: list }); broadcastSettings(); sendTabs();
      t.wc?.reload();
    } },
    { label: 'Ad blocker everywhere', type: 'checkbox', checked: !!S().adblock, click: async () => {
      store.setSettings({ adblock: !S().adblock }); broadcastSettings(); await adblock.reapply(); sendTabs(); t.wc?.reload();
    } },
    { type: 'separator' },
    // fixes broken sign-ins / "clear your cookies" errors on one site without signing out everywhere
    { label: `Clear cookies and data for ${host}`, enabled: web, click: () => clearSiteData(t) },
    { label: 'Settings …', click: () => openInternal('kernel://settings/#privacy') },
  ]).popup({ window: win });
}
async function clearSiteData(t) {
  const { origin } = new URL(t.url);
  await t.wc.session.clearData({ origins: [origin] }); // matches the whole site (cookies of all its subdomains too)
  sendUi('toast', { text: `Cookies and data for ${new URL(origin).hostname} cleared` });
  t.wc.loadURL(origin + '/');
}

async function savePage(tab) {
  const { filePath, canceled } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(saveDir(), sanitize(tab.title || 'page') + '.html'),
    filters: [{ name: 'Web page, complete', extensions: ['html'] }],
  });
  if (!canceled && filePath) tab.wc.savePage(filePath, 'HTMLComplete').catch(e => dialog.showErrorBox('Saving failed', e.message));
}

// ------------------------------------------------------------------
// Media & downloads
// ------------------------------------------------------------------
function downloadMedia(url, tab) {
  const known = tab?.wc ? media.list(tab.wc.id).find(m => m.url === url) : null;
  if (/\.m3u8(\?|$)|\.mpd(\?|$)/i.test(url)) return startYtDlp(url, false, known?.ref || tab?.url, tab); // the player frame as referer
  const hint = known?.name && !/^(videoplayback|download|medium)$/i.test(known.name) ? known.name : (tab?.title || '');
  downloader.download((tab?.wc || win.webContents).session, url, { saveDir: saveDir(), referrer: tab?.url, hint })
    .catch(e => dialog.showErrorBox('Download failed', String(e.message || e)));
  sendUi('toggle-panel', 'downloads-open');
}

// opts: true/false (audio only, best quality) or { audio, height, needsMerge }
async function startYtDlp(url, opts, referrer = '', tab = null) {
  const o = typeof opts === 'object' && opts ? opts : { audio: !!opts };
  if (!(await ensureYtDlp())) return;
  // anything above the single-file quality (360p on YouTube) needs FFmpeg to join video and audio
  if (!o.audio && !media.findTool('ffmpeg') && (o.needsMerge || !o.height)) {
    const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Install FFmpeg', 'Download in low quality', 'Cancel'], defaultId: 0, cancelId: 2,
      title: 'High quality needs FFmpeg', message: o.height ? `${o.height}p needs FFmpeg.` : 'High quality needs FFmpeg.',
      detail: 'Sites send high-quality video and its sound as two separate streams. FFmpeg, a free open-source tool, joins them into one MP4. Kernel downloads the official build once (about 90 MB).' });
    if (r === 2) return;
    if (r === 0 && !(await installFfmpeg())) return;
    if (r === 1) o.height = 0;
  }
  try {
    await media.ytDlpDownload(url, { saveDir: saveDir(), audioOnly: !!o.audio, referrer, height: o.height || 0, ses: tab?.wc?.session, page: tab?.url || '' });
    sendUi('toggle-panel', 'downloads-open');
  } catch (e) { dialog.showErrorBox('Download failed', e.message); }
}
async function ensureYtDlp() {
  if (media.findTool('yt-dlp')) return true;
  const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Install yt-dlp now', 'Cancel'], defaultId: 0, cancelId: 1,
    title: 'yt-dlp missing', message: 'This video needs yt-dlp.',
    detail: 'yt-dlp is a free open-source tool that can download videos from YouTube, X, TikTok, Instagram, Twitch and over 1000 other sites. Kernel downloads the official version from GitHub (about 18 MB).' });
  if (r !== 0) return false;
  sendUi('ytdlp-progress', 'Installing yt-dlp …');
  try { await media.installYtDlp(); sendUi('ytdlp-progress', ''); return true; }
  catch (err) { sendUi('ytdlp-progress', ''); dialog.showErrorBox('Installation failed', err.message); return false; }
}
async function installFfmpeg() {
  try {
    await media.installFfmpeg((got, total, phase) => sendUi('ytdlp-progress', phase === 'unpack' ? 'Unpacking FFmpeg …'
      : `Installing FFmpeg … ${fmtMB(got)}${total ? ' / ' + fmtMB(total) : ''}`));
    sendUi('ytdlp-progress', '');
    media._fmtCache?.clear();
    return true;
  } catch (err) { sendUi('ytdlp-progress', ''); dialog.showErrorBox('FFmpeg installation failed', err.message); return false; }
}
const fmtMB = (b) => (b / 1048576).toFixed(0) + ' MB';

// "This video": the page itself, else its embedded players (iframes), else the streams the page loaded –
// the first one yt-dlp can read wins and is remembered for the download
async function ytTarget(t) {
  const page = t.url, cands = [{ url: page, referrer: '' }], seen = new Set([page]);
  const add = (url, referrer) => { if (/^https?:/.test(url) && !seen.has(url)) { seen.add(url); cands.push({ url, referrer }); } };
  if (!MediaSniffer.siteNeedsYtDlp(page)) {
    for (const f of t.wc.mainFrame.framesInSubtree) if (f !== t.wc.mainFrame && cands.length < 5) { try { add(f.url, page); } catch {} }
    for (const m of media.list(t.wc.id)) if (m.type === 'stream' && cands.length < 8) add(m.url, m.ref || page);
  }
  let first = null;
  for (const c of cands) {
    try {
      const r = await media.ytDlpFormats(c.url, { referrer: c.referrer, ses: t.wc.session, page, timeout: c.url === page ? 60000 : 25000 });
      t.yt = { page, ...c }; return r;
    } catch (e) { first = first || e; if (/DRM|signed in/.test(e.message)) break; }
  }
  throw first;
}

// ------------------------------------------------------------------
// Session (network, blocker, permissions)
// ------------------------------------------------------------------
// ---------------- Slow connections (phone hotspot, weak Wi-Fi) ----------------
// Chromium measures the connection all the time (latency, bandwidth). On a slow one Kernel saves data:
// no link preloading, and pages are asked for their light version ("Save-Data", used by Google, YouTube, news sites).
// Pre-warming connections stays on: with high latency it helps the most.
let netQ = { rtt: 0, downlink: 0, type: '' }, slowActive = false, slowOffSince = 0;
const hookSessions = new Set();
function slowWanted() {
  const m = S().slowNet || 'auto';
  if (m === 'on') return true;
  if (m === 'off') return false;
  return netQ.rtt >= 250 || (netQ.downlink > 0 && netQ.downlink < 2) || /2g|3g/.test(netQ.type);
}
function updateSlow() {
  const want = slowWanted();
  if (want) slowOffSince = 0;
  else if (slowActive && S().slowNet !== 'off') { // switch off only after a minute of good connection (no flapping)
    if (!slowOffSince) slowOffSince = Date.now();
    if (Date.now() - slowOffSince < 60000) return;
  }
  if (want === slowActive) return;
  slowActive = want;
  for (const ses of hookSessions) applyHeaderHook(ses);
  if (want) dropSpare();
  if (want && S().slowNet !== 'on') sendUi('toast', { text: 'Slow connection – Kernel saves data now (no preloading, lighter pages).', ms: 5000 });
  sendTabs();
}
function applyHeaderHook(ses) {
  const urls = slowActive ? ['http://*/*', 'https://*/*'] : ['https://accounts.google.com/*'];
  ses.webRequest.onBeforeSendHeaders({ urls }, (d, cb) => {
    const h = d.requestHeaders;
    if (d.url.startsWith('https://accounts.google.com/')) h['User-Agent'] = LOGIN_UA;
    if (slowActive) h['Save-Data'] = 'on';
    cb({ requestHeaders: h });
  });
}

function setupSession(ses) {
  if (!LOGIN_UA) LOGIN_UA = ses.getUserAgent(); // original user agent incl. Electron token
  const ua = ses.getUserAgent().replace(/ Electron\/\S+/, '').replace(/ kernel-browser\/\S+/, '').replace(/ Kernel\/\S+/, '');
  // Accept-Language: English first, then the system languages
  const langs = [...new Set(['en-US', ...app.getPreferredSystemLanguages()])].slice(0, 4);
  const accept = langs.flatMap((l, i) => { const base = l.split('-')[0]; return [i ? `${l};q=${(0.9 - i * 0.2).toFixed(1)}` : l, `${base};q=${(0.8 - i * 0.2).toFixed(1)}`]; })
    .filter((x, i, arr) => arr.findIndex(y => y.split(';')[0] === x.split(';')[0]) === i && !/q=-|q=0\.0/.test(x)).join(',');
  ses.setUserAgent(ua, accept);
  app.userAgentFallback = ua;
  chromeUA = ua;
  // requests to Google sign-in: send the original Electron user agent
  hookSessions.add(ses);
  applyHeaderHook(ses);

  ses.setSpellCheckerLanguages(['en-US', ...app.getPreferredSystemLanguages().filter(l => ses.availableSpellCheckerLanguages.includes(l) && l !== 'en-US').slice(0, 1)]);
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
    downloader.handleChromiumItem(ses, item, referrer, savePath).catch(() => {});
    // a tab that was opened only for this download (link with target=_blank, window.open) stays empty: close it
    const dt = wc && tabs.find(x => x.wc === wc);
    if (dt && (!referrer || referrer === 'about:blank') && tabs.length > 1) setTimeout(() => { if (tabs.includes(dt) && !dt.wc?.getURL()) closeTab(dt.id); }, 300);
    sendUi('toggle-panel', 'downloads-open');
  });

  // granted without asking. storage-access: an embedded site (Google sign-in, YouTube, comments ...) asks for its own
  // cookies - Kernel doesn't block those anyway, so the question only got in the way (it came on every visit)
  const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock', 'window-management',
    'storage-access', 'top-level-storage-access', 'speaker-selection']);
  const NAMES = { media: 'camera/microphone', geolocation: 'your location', notifications: 'notifications', midi: 'MIDI devices',
    midiSysex: 'MIDI devices', 'clipboard-read': 'read the clipboard', 'display-capture': 'capture the screen', idleDetection: 'idle detection' };
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (ALWAYS.has(permission)) return cb(true);
    let origin = ''; try { origin = new URL(details.requestingUrl || wc.getURL()).origin; } catch {}
    if (origin.startsWith('kernel://')) return cb(true);
    const key = origin + '|' + permission;
    if (permissionMemory.has(key)) return cb(permissionMemory.get(key));
    const label = NAMES[permission] || permission;
    dialog.showMessageBox(win, { type: 'question', buttons: ['Allow', 'Block'], defaultId: 1, cancelId: 1, noLink: true,
      title: 'Permission', message: `${new URL(origin || 'https://unknown').hostname} wants to access ${label}.` })
      .then(r => { const ok = r.response === 0; permissionMemory.set(key, ok); cb(ok); });
  });
}

function ensurePrivateSession() {
  if (privateSession) return privateSession;
  privateSession = session.fromPartition('kernel-private'); // without "persist:" = memory only
  setupSession(privateSession);
  privateSession.protocol.handle('kernel', kernelHandler);
  return privateSession;
}

// ------------------------------------------------------------------
// Internal pages kernel://...
// ------------------------------------------------------------------
function setupProtocol() {
  protocol.handle('kernel', kernelHandler);
}
function kernelHandler(req) {
  {
    const u = new URL(req.url);
    if (u.hostname === 'newtab' && (u.pathname === '/live' || u.pathname === '/livethumb')) {
      let f = liveFile(u.searchParams.get('id') || S().newTabLive?.id);
      if (!f && u.pathname === '/live') { const old = fs.readdirSync(app.getPath('userData')).find(n => /^newtab-live\.(webm|mp4|ogv)$/.test(n)); if (old) f = path.join(app.getPath('userData'), old); }
      if (f && u.pathname === '/livethumb') f += '.jpg';
      return f && fs.existsSync(f) ? net.fetch(pathToFileURL(f).toString(), { headers: req.headers }) : new Response('', { status: 404 });
    }
    if (u.hostname === 'newtab' && u.pathname === '/photo') {
      const f = photoFile(u.searchParams.get('id'));
      return f && fs.existsSync(f) ? net.fetch(pathToFileURL(f).toString()) : new Response('', { status: 404 });
    }
    if (u.hostname === 'newtab' && u.pathname === '/bg') {
      const bg = fs.readdirSync(app.getPath('userData')).find(f => /^newtab-bg\./.test(f));
      return bg ? net.fetch(pathToFileURL(path.join(app.getPath('userData'), bg)).toString()) : new Response('', { status: 404 });
    }
    let file = u.pathname === '/' || u.pathname === '' ? u.hostname + '.html' : u.pathname.slice(1);
    const full = path.normalize(path.join(PAGES, file));
    if (!full.startsWith(PAGES) || !fs.existsSync(full)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(full).toString());
  }
}


// ------------------------------------------------------------------
// Floating window above the page: address bar suggestions + tab search (Ctrl+Shift+A)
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
  // with suggestions, typing stays in the address bar: give focus back immediately
  pwc.on('focus', () => { if (pop.mode === 'suggest') keepAddressFocus(); });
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
  const atBottom = o.y > height / 2;
  if (pop.mode === 'suggest') {
    const x = Math.max(0, o.x - 6);
    const want = pop.height || (pop.items.length * 34 + 24);
    if (atBottom) { const h = Math.min(want, o.y - 10); b = { x, y: o.y - 3 - h, width: Math.min(width - x, o.w + 12), height: h }; }
    else b = { x, y: o.y + o.h + 3, width: Math.min(width - x, o.w + 12), height: Math.min(want, height - o.y - o.h - 10) };
  } else {
    const w = Math.min(620, width - 40);
    const y = atBottom ? (layout.top || 0) + 12 : o.y;
    b = { x: Math.round((width - w) / 2), y, width: w, height: Math.min(pop.height || 400, 480, height - y - 10) };
  }
  popupView.setBounds(b);
}
function showPopup() {
  ensurePopup();
  // bring to front only when something covers it (re-adding the view on every key press moved the keyboard focus into it)
  const kids = win.contentView.children;
  if (kids[kids.length - 1] !== popupView) win.contentView.addChildView(popupView);
  const wasVisible = popupView.getVisible();
  popupView.setVisible(true);
  placePopup();
  // suggestions: the keyboard stays in the address bar
  if (pop.mode === 'suggest') keepAddressFocus();
  else if (!wasVisible) popupView.webContents.focus();
}
function keepAddressFocus() {
  const back = () => { if (pop.mode === 'suggest' && win && popupView?.webContents.isFocused()) win.webContents.focus(); };
  back(); setImmediate(back); setTimeout(back, 30);
}
function hidePopup(focusPage = false) {
  const was = pop.mode;
  pop.mode = null; pop.items = []; pop.sel = -1; pop.height = 0;
  if (popupView) popupView.setVisible(false);
  if (focusPage && was) activeTab()?.wc?.focus();
}

// ---- Suggestions ----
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
  else if (looksUrl) { const u = toUrl(q); items.push({ type: 'url', url: u, title: PRETTY(u), sub: 'Open website', icon: 'globe' }); seen.add(PRETTY(u)); }
  items.push({ type: 'search', text: q, title: q, sub: `Search with ${engineInfo().name}`, icon: 'search' });
  // open tabs
  let nTabs = 0;
  for (const t of tabs) {
    if (nTabs >= 2) break;
    if (t.id === activeId || t.private || !/^https?:/.test(t.url)) continue;
    if (!terms.every(x => ((t.title || '') + ' ' + t.url).toLowerCase().includes(x))) continue;
    items.push({ type: 'tab', id: t.id, title: t.title || PRETTY(t.url), sub: PRETTY(t.url), icon: 'tab', favicon: t.favicon, tag: 'Switch to tab' });
    seen.add(PRETTY(t.url)); nTabs++;
  }
  // history + bookmarks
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
let sugAbort = null;
async function remoteSuggestions(q) {
  if (S().searchSuggestions === false || q.length > 100) return [];
  const key = S().searchEngine + '|' + q.toLowerCase();
  const hit = sugCache.get(key);
  if (hit && Date.now() - hit.t < 120000) return hit.v;
  const eng = S().searchEngine;
  const url = eng === 'google' ? `https://suggestqueries.google.com/complete/search?client=firefox&hl=en&q=${encodeURIComponent(q)}`
    : eng === 'brave' ? `https://search.brave.com/api/suggest?q=${encodeURIComponent(q)}`
    : `https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&type=list&kl=us-en`;
  try {
    adblock.exempt(url);
    // only the newest query matters: an older one still running is dropped (slow connections)
    sugAbort?.abort(); const ctrl = sugAbort = new AbortController();
    const r = await session.defaultSession.fetch(url, { signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(1500)]) });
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
  pop.items = tabs.map(t => ({ id: t.id, title: t.url.startsWith('kernel://newtab') ? 'New tab' : (t.title || PRETTY(t.url)), sub: t.url.startsWith('kernel://') ? '' : PRETTY(t.url),
    favicon: t.favicon, icon: 'tab', tag: t.id === activeId ? 'Active' : t.pinned ? 'Pinned' : t.sleeping ? 'Sleeping' : '' }));
  showPopup(); sendPopup({ reset: true });
  popupView.webContents.focus();
}


// ------------------------------------------------------------------
// Default browser (Windows): register Kernel as a browser, then the user picks it in Windows Settings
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
    [base + '\\Capabilities', 'ApplicationDescription', 'Kernel – a clean, fast browser'],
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
    ['HKCU\\Software\\Classes\\KernelHTML', null, 'Kernel HTML document'],
    ['HKCU\\Software\\Classes\\KernelHTML\\DefaultIcon', null, icon],
    ['HKCU\\Software\\Classes\\KernelHTML\\shell\\open\\command', null, `"${exe}" "%1"`],
  ];
  for (const [key, name, value] of entries) await reg(['add', key, ...(name === null ? ['/ve'] : ['/v', name]), '/t', 'REG_SZ', '/d', value, '/f']);
}
async function isDefaultBrowser() {
  try { return /KernelURL/.test(await reg(['query', 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', '/v', 'ProgId'])); }
  catch { return false; }
}
// address from launch arguments (link from another app or .html file)
function urlFromArgv(argv) {
  for (const a of argv.slice(1)) {
    if (/^https?:\/\//i.test(a)) return a;
    if (/\.(html?|xhtml|svg|pdf)$/i.test(a) && fs.existsSync(a)) return pathToFileURL(path.resolve(a)).href;
  }
  return null;
}


// ------------------------------------------------------------------
// Extensions: puzzle menu + extension popup window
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
    const above = anchor && anchor.y > win.getContentBounds().height / 2; // toolbar at the bottom
    extView.setBounds({ x: Math.max(4, Math.round(right - w)), y: Math.round(anchor ? (above ? anchor.y - h - 4 : anchor.y + anchor.h + 4) : 80), width: w, height: h });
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
function ensureCrx() {
  if (crx) return crx;
  try {
    crx = new ElectronChromeExtensions({
      session: session.defaultSession,
      createTab: async (d) => { const t = createTab(d.url || S().homePage, { active: d.active !== false }); return [t.wc, win]; },
      selectTab: (wc) => { const t = tabByWc(wc); if (t) activateTab(t.id); },
      removeTab: (wc) => { const t = tabByWc(wc); if (t) closeTab(t.id); },
      createWindow: async (d) => { const urls = [].concat(d.url || []); (urls.length ? urls : [S().homePage]).forEach(u => createTab(u)); return win; },
    });
    // register tabs that already exist
    for (const t of tabs) if (t.wc && !t.private) { try { crx.addTab(t.wc, win); } catch {} }
    const a = activeTab(); if (a?.wc && !a.private) { try { crx.selectTab(a.wc); } catch {} }
  } catch (e) { console.error('Extension APIs unavailable:', e.message); }
  return crx;
}
async function extInstall(input) {
  ensureCrx();
  sendUi('toast', { text: 'Installing extension …' });
  try {
    const r = await extensions.install(input);
    sendUi('toast', { text: `${r.name} is installed`, action: r.popup ? 'Open' : r.options ? 'Options' : '', cmd: r.popup || r.options ? 'ext-open' : '', arg: r.storeId });
    return r;
  } catch (e) { sendUi('toast', { text: 'Installation failed: ' + e.message }); throw e; }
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
// right-click on the toolbar / tab bar background
function layoutMenu() {
  const s = S();
  const set = (patch) => { store.setSettings(patch); broadcastSettings(); };
  const tabsAt = s.tabsPosition || 'top', toolAt = s.toolbarPosition || 'top';
  Menu.buildFromTemplate([
    { label: 'Customize toolbar …', click: () => sendUi('customize', true) },
    { type: 'separator' },
    { label: 'Tabs at the top', type: 'radio', checked: tabsAt === 'top', click: () => set({ tabsPosition: 'top' }) },
    { label: 'Tabs on the left', type: 'radio', checked: tabsAt === 'left', click: () => set({ tabsPosition: 'left' }) },
    { label: 'Tabs on the right', type: 'radio', checked: tabsAt === 'right', click: () => set({ tabsPosition: 'right' }) },
    { type: 'separator' },
    { label: 'Toolbar at the top', type: 'radio', checked: toolAt === 'top', click: () => set({ toolbarPosition: 'top' }) },
    { label: 'Toolbar at the bottom', type: 'radio', checked: toolAt === 'bottom', click: () => set({ toolbarPosition: 'bottom' }) },
    { type: 'separator' },
    { label: 'Compact', type: 'checkbox', checked: s.density === 'compact', click: (mi) => set({ density: mi.checked ? 'compact' : 'normal' }) },
    { label: 'Show bookmarks bar', type: 'checkbox', checked: !!s.showBookmarksBar, click: (mi) => set({ showBookmarksBar: mi.checked }) },
  ]).popup({ window: win });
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
  if (STORE_DETAIL.test(t?.url || '')) tpl.push({ label: 'Add this extension to Kernel', click: () => extInstall(t.url).catch(() => {}) }, { type: 'separator' });
  if (items.length) tpl.push(...items, { type: 'separator' });
  else tpl.push({ label: 'No extensions yet', enabled: false }, { label: 'Open Chrome Web Store', click: () => createTab('https://chromewebstore.google.com/') }, { type: 'separator' });
  tpl.push({ label: 'Manage extensions …', click: () => openInternal('kernel://settings/#extensions') });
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
      case 'layout': {
        layout = a[0];
        // window buttons (minimize/maximize/close) match the height of the top row
        const h = Math.max(28, Math.min(48, Math.round(Number(layout.overlayH) || 38)));
        if (h !== overlayH) { overlayH = h; applyTheme(); }
        doLayout(); placePopup(); return;
      }
      case 'set-settings': {
        const allowed = ['tabsPosition', 'toolbarPosition', 'density', 'toolbarOrder', 'toolbar', 'showHomeButton'];
        const patch = Object.fromEntries(Object.entries(a[0] || {}).filter(([k]) => allowed.includes(k)));
        store.setSettings(patch); broadcastSettings(); return S();
      }
      case 'layout-menu': layoutMenu(); return;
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
        // connect to the likely target while typing
        if (sug) {
          const ses = t?.wc?.session || session.defaultSession;
          try { ses.preconnect({ url: 'https://' + sug.split('/')[0], numSockets: 1 }); } catch {}
          predictor?.preconnect(sug.split('/')[0].replace(/^www\./, ''), ses, 4);
        }
        return sug;
      }
      case 'tab-menu': tabMenu(a[0]); return;
      case 'main-menu': mainMenu(); return;
      case 'net-quality': { const q = a[0] || {}; netQ = { rtt: Number(q.rtt) || 0, downlink: Number(q.downlink) || 0, type: String(q.type || '') }; updateSlow(); return; }
      case 'translate-menu': translateMenu(a[0]); return;
      case 'translate-toggle': translatePage(t); return;
      case 'translate-google': translateInGoogle(t); return;
      case 'shield-menu': shieldMenu(); return;
      case 'new-private': createTab(S().homePage, { private: true }); return;
      case 'show-file': shell.showItemInFolder(a[0]); return;
      case 'media-scan': t?.wc?.send('kernel:scan-media'); sniffBriefly(); return;
      case 'media-panel': mediaPanelOpen = !!a[0]; if (!mediaPanelOpen) { clearTimeout(sniffWindowT); updateSniffer(); } return;
      case 'media-auto': store.setSettings({ mediaSniffer: !!a[0] }); updateSniffer(); broadcastSettings(); return;
      case 'media-list': {
        if (!t?.wc) return [];
        const need = media.needDuration(t.wc.id);
        if (need.length) t.wc.send('kernel:media-durations', need);
        return media.list(t.wc.id).map(({ _durAsked, ...m }) => m);
      }
      case 'media-download': downloadMedia(a[0], t); return;
      case 'media-download-all': { const list = t?.wc ? media.list(t.wc.id).filter(m => m.type === a[0]) : []; list.forEach(m => downloadMedia(m.url, t)); return list.length; }
      case 'ytdlp': { if (!t) return; const y = t.yt?.page === t.url ? t.yt : { url: t.url, referrer: '' }; startYtDlp(y.url, a[0], y.referrer, t); return; }
      case 'ytdlp-formats': {
        if (!t?.wc || !/^https?:/.test(t.url)) return null;
        if (!(await ensureYtDlp())) return null;
        return ytTarget(t);
      }
      case 'ffmpeg-install': return installFfmpeg();
      case 'ytdlp-status': return media.ytDlpStatus();
      case 'downloads': return downloader.list();
      case 'dl-pause': downloader.pause(a[0]); return;
      case 'dl-resume': downloader.resume(a[0]); return;
      case 'dl-cancel': downloader.cancel(a[0]); return;
      case 'dl-clear': downloader.clearFinished(); sendUi('downloads-reset'); return;
      case 'dl-bg': { const d = downloader.list().find(x => x.id === a[0]); if (d?.savePath) { await setLiveFile(d.savePath); sendUi('toast', { text: 'Video set as new tab background', ms: 3000 }); } return; }
      case 'dl-open': { const d = downloader.list().find(x => x.id === a[0]); if (d?.savePath) shell.openPath(d.savePath); return; }
      case 'dl-show': { const d = downloader.list().find(x => x.id === a[0]); if (d?.savePath) shell.showItemInFolder(d.savePath); else shell.openPath(saveDir()); return; }
      case 'dl-folder': shell.openPath(saveDir()); return;
      case 'pw-save': { const p = pendingPw.get(a[0]); if (p) { store.upsertPassword(p); pendingPw.delete(a[0]); sendTabs(); } return; }
      case 'pw-never': { const p = pendingPw.get(a[0]); if (p) { store.neverSave.push(Store.hostOf(p.origin)); store._write('never-save.json', store.neverSave); pendingPw.delete(a[0]); sendTabs(); } return; }
      case 'pw-dismiss': pendingPw.delete(a[0]); sendTabs(); return;
      case 'engine-menu': engineMenu(); return;
      case 'copy-link': if (t && /^https?:/.test(t.url)) { clipboard.writeText(t.url); sendUi('toast', { text: 'Link copied' }); } return;
      case 'screenshot': screenshot(); return;
      case 'passwords': openInternal('kernel://settings/#passwords'); return;
      case 'open-settings': openInternal('kernel://settings/' + (a[0] ? '#' + a[0] : '')); return;
    }
  });

  // --- floating window (suggestions / tab search) ---
  ipcMain.handle('popup', (e, action, ...a) => {
    if (!popupView || e.sender !== popupView.webContents) return;
    switch (action) {
      case 'size': pop.height = Math.max(20, Math.min(520, Number(a[0]) || 0)); placePopup(); return;
      case 'pick': openSuggestItem(pop.items[a[0]], !!a[1]); return;
      case 'pick-tab': { const id = Number(a[0]); hidePopup(); if (tabById(id)) activateTab(id); return; }
      case 'close': hidePopup(true); return;
    }
  });

  // --- internal pages (settings, new tab, history) ---
  ipcMain.handle('page', async (e, action, ...a) => {
    if (!fromInternal(e)) throw new Error('not allowed');
    switch (action) {
      case 'settings': return S();
      case 'set': {
        const keys = Object.keys(a[0] || {});
        store.setSettings(a[0]); broadcastSettings();
        if (keys.some(k => ['adblock', 'hideCookieBanners', 'adblockAllow'].includes(k))) { await adblock.reapply(); sendTabs(); }
        if (keys.includes('mediaSniffer')) updateSniffer();
        if (keys.includes('slowNet')) { slowOffSince = Date.now() - 60001; updateSlow(); }
        return S();
      }
      case 'adblock-update': { adblock.engine = null; for (const f of ['ads', 'full']) { try { fs.unlinkSync(path.join(app.getPath('userData'), `adblock-${f}.bin`)); } catch {} } await adblock.reapply(); return true; }
      case 'reset': store.resetSettings(); broadcastSettings(); return S();
      case 'customize-toolbar': sendUi('customize', true); win.webContents.focus(); return;
      case 'restart': store.flush(); app.relaunch(); app.exit(0); return;
      case 'net-status': return { slow: slowActive, ...netQ };
      case 'debloat': return debloat();
      case 'weather': return weather(a[0]);
      case 'photo-add': {
        const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'] }] });
        if (r.canceled || !r.filePaths.length) return false;
        fs.mkdirSync(photoDir(), { recursive: true });
        const ids = r.filePaths.map(f => { const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8) + path.extname(f).toLowerCase(); fs.copyFileSync(f, path.join(photoDir(), id)); return id; });
        store.setSettings({ newTabPhoto: true, newTabPhotoList: [...(S().newTabPhotoList || []), ...ids].slice(-60) }); broadcastSettings();
        return true;
      }
      case 'photo-remove': {
        const f = photoFile(a[0]); if (!f) return false;
        fs.rmSync(f, { force: true });
        store.setSettings({ newTabPhotoList: (S().newTabPhotoList || []).filter(x => x !== a[0]) }); broadcastSettings();
        return true;
      }
      case 'hw': return { lowEnd: LOW_END, mem: Math.round(os.totalmem() / 1024 ** 3), cores: os.cpus().length };
      case 'info': return { version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
        perfModeActive: perfMode, downloads: saveDir(), userData: app.getPath('userData'), encryption: require('electron').safeStorage.isEncryptionAvailable() };
      // --- file converter (kernel://convert) ---
      case 'convert-tools': return converter.tools();
      case 'convert-ffmpeg': return media.installFfmpeg((got, total, phase) => { if (!e.sender.isDestroyed()) e.sender.send('kernel:event', { type: 'ffmpeg', got, total, phase }); }).then(() => true);
      case 'convert-media': {
        const id = String(a[0]);
        return converter.convertMedia(id, a[1], a[2], a[3], (p) => { if (!e.sender.isDestroyed()) e.sender.send('kernel:event', { type: 'progress', id, p }); });
      }
      case 'convert-cancel': converter.cancel(String(a[0])); return;
      case 'convert-save': return converter.save(a[0], a[1], a[2]);
      case 'convert-show': if (typeof a[0] === 'string' && fs.existsSync(a[0])) shell.showItemInFolder(a[0]); return;
      case 'convert-open-folder': shell.openPath(saveDir()); return;
      case 'pick-folder': { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: saveDir() }); return r.canceled ? '' : r.filePaths[0]; }
      case 'pick-file': { const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: a[0] || [] }); return r.canceled ? '' : r.filePaths[0]; }
      case 'search': return toUrl(a[0]);
      case 'navigate': { const tab = tabByWc(e.sender); if (tab) tab.wc.loadURL(toUrl(a[0])); return; }
      case 'open': createTab(a[0]); return;
      // Memory
      case 'memory': return memoryReport();
      case 'sleep-all': { let n = 0; for (const t of tabs) if (sleepTab(t)) n++; sendTabs(); return n; }
      // Passwords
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
        const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Export', 'Cancel'], defaultId: 1, cancelId: 1,
          message: 'Export passwords unencrypted?', detail: 'Anyone who can open the CSV file can see all passwords. Delete the file after importing it elsewhere.' });
        if (r.response !== 0) return false;
        const s = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), 'Kernel-passwords.csv'), filters: [{ name: 'CSV', extensions: ['csv'] }] });
        if (s.canceled) return false;
        fs.writeFileSync(s.filePath, importer.passwordsToCsv(store.listPasswords()), 'utf8');
        return s.filePath;
      }
      case 'never-list': return store.neverSave;
      case 'never-remove': store.neverSave = store.neverSave.filter(h => h !== a[0]); store._write('never-save.json', store.neverSave); return;
      case 'copy': clipboard.writeText(String(a[0] ?? '')); if (a[1]) setTimeout(() => { if (clipboard.readText() === a[0]) clipboard.clear(); }, 30000); return;
      // Bookmarks & import
      case 'profiles': return importer.chromiumProfiles();
      case 'import-bookmarks': {
        let list;
        if (a[0] === 'html') {
          const file = (await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Bookmarks HTML', extensions: ['html', 'htm'] }] })).filePaths?.[0];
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
      // History & data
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
        const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'] }] });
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
      case 'live-sites': return [...Object.keys(LIVE_SITES), 'My wallpapers'];
      case 'live-list': return dhList(a[0], a[1], a[2]);
      case 'live-open': { const u = String(a[0] || ''); createTab(/^https:\/\/www\.desktophut\.com\/[a-z0-9-]+$/.test(u) ? u : 'https://www.desktophut.com/'); return; }
      case 'live-library': return liveLibrary();
      case 'live-use': if (liveFile(a[0])) useLive(path.basename(a[0])); return;
      case 'live-delete': {
        const f = liveFile(a[0]); if (!f) return;
        fs.rmSync(f, { force: true }); fs.rmSync(f + '.jpg', { force: true });
        if (S().newTabLive?.id === path.basename(f)) { store.setSettings({ newTabBackground: '#000000' }); broadcastSettings(); }
        return true;
      }
      case 'live-thumb': { // preview picture made by the page from the first second of the video
        const f = liveFile(a[0]), m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(a[1] || ''));
        if (f && m && m[1].length < 2e6) fs.writeFileSync(f + '.jpg', Buffer.from(m[1], 'base64'));
        return;
      }
      case 'pick-live-video': {
        const r = await dialog.showOpenDialog(win, { properties: ['openFile'], defaultPath: saveDir(), filters: [{ name: 'Videos', extensions: ['mp4', 'webm', 'm4v'] }] });
        if (r.canceled || !r.filePaths[0]) return false;
        return setLiveFile(r.filePaths[0]);
      }
      case 'import-offer': return importOffer();
      case 'update-check': updateInfo = await updater.check(); return updateInfo;
      case 'update-install': {
        if (!updateInfo?.available) throw new Error('No update available');
        if (downloader.hasActive()) throw new Error('Please wait for running downloads to finish first');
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
        if (!app.isPackaged) throw new Error('Only possible in the installed app');
        await registerAsBrowser();
        await shell.openExternal('ms-settings:defaultapps?registeredAppUser=Kernel');
        return true;
      }
      case 'import-sources': return importSources(true);
      case 'import-browser': return importFromBrowser(a[0], a[1]);
      case 'import-accept': return importAccept(a[0]);
      case 'import-decline': store.setSettings({ importOffered: true }); return true;
      case 'clear-history': store.clearHistory(); predictor?.clear(); return;
      case 'clear-cache': await session.defaultSession.clearCache(); return;
      case 'clear-cookies': await session.defaultSession.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }); return;
      // Media tools
      case 'ytdlp-status': return media.ytDlpStatus();
      case 'ytdlp-install': return media.installYtDlp();
      case 'ytdlp-update': { const bin = media.findTool('yt-dlp'); if (!bin) throw new Error('not installed'); return new Promise(res => { require('child_process').execFile(bin, ['-U'], { windowsHide: true }, (err, out, er) => res(String(out || er || err?.message || '').trim().split('\n').pop())); }); }
    }
  });

  // --- web pages (password saving/autofill, media in the DOM) ---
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
  // Sign-in popup: credentials for the page + whether a multi-step login is running (username -> password page)
  const site = (h) => h.split('.').slice(-2).join('.');
  ipcMain.handle('web:pw-query', (e) => {
    if (!S().autofillPasswords || tabByWc(e.sender)?.private) return null;
    const url = e.senderFrame?.url || '';
    if (!/^https:/.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(url)) return null; // secure pages only
    const host = Store.hostOf(url);
    const creds = store.passwordsFor(url).map(p => ({ username: p.username, password: p.password }));
    if (!creds.length) return null;
    let auto = null;
    const pend = loginPending.get(e.sender.id);
    if (pend && pend.until > Date.now() && site(pend.host) === site(host)) auto = pend.username;
    const last = store.passwordsFor(url).sort((a, b) => (b.used || 0) - (a.used || 0))[0];
    if (last?.used) { const c = creds.find(x => x.username === last.username); if (c) c.lastUsed = true; }
    return { host, creds, auto, autoSignIn: S().autoSignIn !== false, recentAuto: (autoSubmitted.get(site(host)) || 0) > Date.now() - 120000 };
  });
  // automatic sign-in happened -> don't do it again on this site for 2 minutes (protects against login loops)
  ipcMain.on('web:pw-auto-submit', (e) => { autoSubmitted.set(site(Store.hostOf(e.senderFrame?.url || '')), Date.now()); });
  ipcMain.on('web:pw-used', (e, username) => { store.markPasswordUsed(e.senderFrame?.url || '', String(username || '')); });
  // user picked an account in the popup -> continue automatically once on the next page (password step)
  ipcMain.on('web:pw-chosen', (e, username) => {
    const url = e.senderFrame?.url || '';
    loginPending.set(e.sender.id, { host: Store.hostOf(url), username: String(username || ''), until: Date.now() + 60000 });
  });
  ipcMain.on('web:pw-auto-used', (e) => loginPending.delete(e.sender.id)); // only once, so a login loop can never happen

  ipcMain.handle('web:media-auto', () => !!S().mediaSniffer);
  // YouTube shield on/off (sync, asked once at the very start of a YouTube page)
  ipcMain.on('web:yt-shield', (e) => { e.returnValue = !!S().adblock && !!adblock?.engine && !adblock.allowed('youtube.com'); });
  ipcMain.handle('web:page-config', (e) => ({ mediaAuto: !!S().mediaSniffer, instantLinks: turbo() && !slowActive && S().instantLinks !== false && !tabByWc(e.sender)?.private }));
  ipcMain.on('web:media-duration', (e, url, seconds, height) => {
    if (typeof url === 'string' && tabByWc(e.sender)) media.setDuration(e.sender.id, url, Number(seconds) || 0, Number(height) || 0);
  });
  // translation
  ipcMain.handle('web:translate', async (e, texts, tl) => {
    const tab = tabByWc(e.sender);
    if (!tab || !Array.isArray(texts) || texts.length > 200 || typeof tl !== 'string' || !/^[a-zA-Z-]{2,8}$/.test(tl)) return null;
    const clean = texts.filter(x => typeof x === 'string').map(x => x.slice(0, 5000));
    if (clean.reduce((a, x) => a + x.length, 0) > 20000) return null;
    try { return await translateTexts(clean, tl); }
    catch (err) { return { error: String(err.message || err) }; }
  });
  ipcMain.handle('web:page-lang', (e, lang) => {
    const tab = tabByWc(e.sender); if (!tab) return null;
    tab.lang = typeof lang === 'string' ? lang.slice(0, 12) : '';
    sendTabs();
    const l = langBase(tab.lang);
    return l && l !== langBase(translateTarget()) && (S().translateAlways || []).includes(l) ? translateTarget() : null;
  });
  ipcMain.on('web:translate-state', (e, st) => {
    const tab = tabByWc(e.sender); if (!tab || !st) return;
    const was = tab.translate?.on;
    tab.translate = { on: !!st.on && !st.same, busy: !!st.busy, from: String(st.from || '').slice(0, 12) };
    if (tab.id === activeId) {
      if (st.same) sendUi('toast', { text: `This page is already in ${langName(translateTarget())}.` });
      else if (st.error) sendUi('toast', { text: 'Translation service is busy right now.', action: 'Open in Google Translate', cmd: 'translate-google', ms: 8000 });
      else if (st.on && !st.busy && st.from && !was?.from) sendUi('toast', { text: `Translated from ${langName(langBase(st.from))}`, action: 'Show original', cmd: 'translate-toggle', ms: 6000 });
    }
    sendTabs();
  });
  // the page has video players (even ones that load their file only on click) -> offer "Download video"
  ipcMain.on('web:has-video', (e) => { const t = tabByWc(e.sender); if (t && !t.hasVideo) { t.hasVideo = true; sendTabs(); } });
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

// Large, sharp tile icons: apple-touch-icon / largest <link rel=icon>, else /favicon.ico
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
      adblock.exempt(origin);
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
    // only keep really large icons; the favicon service delivers small ones sharper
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

// First start: offer (not automatic) to bring over data from the previous browser
const BROWSER_ORDER = ['Brave', 'Google Chrome', 'Microsoft Edge', 'Opera GX', 'Opera', 'Vivaldi', 'Thorium', 'Chromium'];
// All browser profiles (Chromium family + Firefox family). withEmpty: also show profiles without data.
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
// Import everything (or a selection) from a browser profile
async function importFromBrowser(dir, what = { passwords: true, bookmarks: true, history: true, tiles: true }) {
  const prof = allProfiles().find(p => p.dir === dir);
  if (!prof) throw new Error('Profile not found');
  const ff = prof.kind === 'firefox';
  const src = ff
    ? { passwords: async () => firefox.readPasswords(dir), bookmarks: () => firefox.readBookmarks(dir), history: () => firefox.readHistory(dir), tiles: () => firefox.readShortcuts(dir) }
    : { passwords: () => importer.readChromiumPasswords(dir), bookmarks: () => importer.readChromiumBookmarks(dir), history: () => importer.readChromiumHistory(dir), tiles: () => importer.readChromiumShortcuts(dir) };
  const r = { passwords: 0, updated: 0, locked: 0, bookmarks: 0, history: 0, tiles: 0, errors: [] };
  if (what.passwords) {
    try {
      const { list, locked } = await src.passwords();
      const x = store.importPasswords(list); r.passwords = x.added; r.updated = x.updated; r.locked = locked;
    } catch (e) { r.errors.push(e.message === 'locked' ? 'Passwords: file is locked – please close the other browser and try again.' : 'Passwords: ' + e.message); }
  }
  if (what.bookmarks) {
    try { const before = store.bookmarks.length; src.bookmarks().forEach(b => store.addBookmark(b)); r.bookmarks = store.bookmarks.length - before; }
    catch (e) { r.errors.push('Bookmarks: ' + e.message); }
  }
  if (what.history) {
    try { r.history = store.importHistory(src.history()); }
    catch (e) { r.errors.push(e.message === 'locked' ? 'History: file is locked – please close the other browser.' : 'History: ' + e.message); }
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

// Backgrounds from wallhaven.cc (SFW only). The list comes live from the Wallhaven API;
// the chosen image is downloaded once, scaled to screen size and stored locally -> new tab stays fast.
const WH_CATS = {
  Popular: { q: '', c: '100' }, Space: { q: 'space', c: '100' }, Mountains: { q: 'mountains', c: '100' }, Nature: { q: 'landscape', c: '100' },
  City: { q: 'cityscape', c: '100' }, Cars: { q: 'cars', c: '100' }, Minimal: { q: 'minimalism', c: '100' }, Dark: { q: 'dark', c: '100' },
  Abstract: { q: 'abstract', c: '100' }, Games: { q: 'video games', c: '100' }, Anime: { q: '', c: '010' },
};
const whCache = new Map();
async function wallhavenSearch(cat, query, page = 1) {
  const def = WH_CATS[cat] || WH_CATS.Popular;
  const q = query ? String(query).slice(0, 80) : def.q;
  const params = new URLSearchParams({ q, categories: query ? '110' : def.c, purity: '100', atleast: '1920x1080', ratios: '16x9,16x10,21x9',
    sorting: query ? 'relevance' : 'toplist', topRange: '1y', page: String(Math.max(1, Math.min(50, Number(page) || 1))) });
  const url = 'https://wallhaven.cc/api/v1/search?' + params;
  const hit = whCache.get(url);
  if (hit && Date.now() - hit.t < 3600000) return hit.v;
  adblock.exempt(url);
  const res = await session.defaultSession.fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('Wallhaven is not responding (' + res.status + ')');
  const j = await res.json();
  const v = { last: j.meta?.last_page || 1, items: (j.data || []).filter(d => d.purity === 'sfw')
    .map(d => ({ id: d.id, full: d.path, thumb: d.thumbs?.small || d.thumbs?.large, res: d.resolution, colors: d.colors?.[0] || '' })) };
  whCache.set(url, { t: Date.now(), v });
  return v;
}
// ---------------- Live wallpapers (moving backgrounds) ----------------
// Any video on this computer becomes the new tab background (e.g. a wallpaper downloaded from DesktopHut).
// Copied into Kernel's folder, so it stays even if the download is deleted.
// DesktopHut listing pages, shown as a gallery like wallhaven. Kernel only reads the public list pages
// (allowed by their robots.txt), one page when you scroll there; a click opens the wallpaper on their site,
// where it is downloaded as usual (their terms forbid automated downloading past the site).
const LIVE_SITES = { Popular: 'popular-live-wallpapers', Featured: 'featured-live-wallpapers', Cars: 'category/cars-motorcycles-live-wallpapers',
  Landscape: 'category/landscape-live-wallpapers', Nature: 'category/nature-live-wallpapers', Games: 'category/games-live-wallpapers',
  'Sci-fi': 'category/sci-fi-fantasy-live-wallpapers', World: 'category/world-live-wallpapers', Abstract: 'category/abstract-live-wallpapers',
  'Movies & TV': 'category/movies-and-tv-live-wallpapers', Anime: 'category/anime-live-wallpapers', '4K': 'category/remastered-4k-wallpapers',
  Lofi: 'category/Lofi', Space: 'search/space' };
const dhCache = new Map();
async function dhList(cat, query, page = 1) {
  const p = Math.max(1, Math.min(200, Number(page) || 1));
  const q = String(query || '').trim().replace(/[^\p{L}\p{N} -]/gu, '').slice(0, 60);
  const url = `https://www.desktophut.com/${q ? 'search/' + encodeURIComponent(q.replace(/ +/g, '-')) : LIVE_SITES[cat] || LIVE_SITES.Popular}?page=${p}`;
  const hit = dhCache.get(url); if (hit && Date.now() - hit.t < 600000) return hit.v;
  adblock.exempt(url);
  const res = await session.defaultSession.fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const html = await res.text();
  const items = [], dec = (t) => t.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const re = /<a href="(\/[a-z0-9-]+)" class="wallpaper-card" title="([^"]+)"[\s\S]*?<img src="(https:\/\/www\.desktophut\.com\/images\/[^"]+)"/g;
  for (let m; (m = re.exec(html));) items.push({ url: 'https://www.desktophut.com' + m[1], title: dec(m[2]).replace(/\s+—\s+animated wallpaper$/i, ''), thumb: m[3] });
  const v = { items, more: html.includes(`?page=${p + 1}`) };
  dhCache.set(url, { t: Date.now(), v });
  if (dhCache.size > 100) dhCache.delete(dhCache.keys().next().value);
  return v;
}
// collection: every video ever set stays in userData/live and can be picked again in the gallery
const liveDir = () => { const d = path.join(app.getPath('userData'), 'live'); fs.mkdirSync(d, { recursive: true }); return d; };
// name from the page -> a file inside the collection (never outside it)
function liveFile(id) { const n = path.basename(String(id || '')); const f = path.join(liveDir(), n); return n && /\.(mp4|webm|m4v)$/i.test(n) && fs.existsSync(f) ? f : ''; }
function useLive(id) {
  store.setSettings({ newTabBackground: 'live', newTabLive: { id }, newTabBgStamp: Date.now() });
  broadcastSettings();
}
async function setLiveFile(file) {
  file = String(file || '');
  if (!/\.(mp4|webm|m4v)$/i.test(file) || !fs.existsSync(file)) throw new Error('Only MP4 or WebM videos work as a background');
  const out = uniquePath(liveDir(), sanitize(path.basename(file)).replace(/\.m4v$/i, '.mp4'));
  await fs.promises.copyFile(file, out + '.part');
  fs.renameSync(out + '.part', out);
  useLive(path.basename(out));
  return true;
}
// older versions kept one video as userData/newtab-live.*: moved into the collection at startup, under its own name
function migrateLive() {
  const ud = app.getPath('userData');
  for (const f of fs.readdirSync(ud)) if (/^newtab-live\.(webm|mp4|ogv)$/.test(f)) {
    const name = sanitize(S().newTabLive?.id || 'Wallpaper' + path.extname(f));
    const to = uniquePath(liveDir(), /\.(mp4|webm)$/i.test(name) ? name : name + path.extname(f));
    try { fs.renameSync(path.join(ud, f), to); if (S().newTabBackground === 'live') store.setSettings({ newTabLive: { id: path.basename(to) } }); } catch {}
  }
}
function liveLibrary() {
  return fs.readdirSync(liveDir()).filter(n => /\.(mp4|webm|m4v)$/i.test(n))
    .map(n => { const st = fs.statSync(path.join(liveDir(), n)); return { id: n, size: st.size, t: st.mtimeMs, thumb: fs.existsSync(path.join(liveDir(), n + '.jpg')) }; })
    .sort((a, b) => b.t - a.t);
}

async function setWallpaper(w) {
  const id = String(w?.id || ''), full = String(w?.full || '');
  if (!/^[a-z0-9]{4,10}$/.test(id) || !new RegExp(`^https://w\\.wallhaven\\.cc/full/[a-z0-9]{2}/wallhaven-${id}\\.(jpg|png)$`).test(full)) throw new Error('invalid');
  adblock.exempt(full);
  const res = await session.defaultSession.fetch(full, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let img = nativeImage.createFromBuffer(Buffer.from(await res.arrayBuffer()));
  if (img.isEmpty()) throw new Error('Image unreadable');
  // scale to screen size (huge 6K images would slow down every new tab)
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
// Menus
// ------------------------------------------------------------------
function tabMenu(id) {
  const t = tabById(id); if (!t) return;
  const i = tabs.indexOf(t);
  Menu.buildFromTemplate([
    { label: 'New tab to the right', click: () => createTab(S().homePage, { index: i + 1 }) },
    { label: 'Reload', click: () => t.wc ? t.wc.reload() : activateTab(t.id) },
    { label: t.pinned ? 'Unpin' : 'Pin', enabled: !t.private, click: () => togglePin(t) },
    { label: 'Duplicate', click: () => createTab(t.url, { index: i + 1, restoreHistory: snapshotHistory(t) }) },
    { label: t.muted ? 'Unmute site' : 'Mute site', enabled: !!t.wc, click: () => { t.muted = !t.muted; t.wc.setAudioMuted(t.muted); sendTabs(); } },
    { label: 'Put tab to sleep', enabled: !t.sleeping && t.id !== activeId, click: () => { sleepTab(t); sendTabs(); } },
    { type: 'separator' },
    { label: 'Close tab', click: () => closeTab(t.id) },
    { label: 'Close other tabs', click: () => tabs.filter(x => x !== t).map(x => x.id).forEach(closeTab) },
    { label: 'Close tabs to the right', click: () => tabs.slice(i + 1).map(x => x.id).forEach(closeTab) },
    { label: 'Reopen closed tab', enabled: closedTabs.length > 0, click: reopenClosed },
  ]).popup({ window: win });
}

function mainMenu() {
  const t = activeTab();
  const web = /^https?:/.test(t?.url || '');
  Menu.buildFromTemplate([
    { label: 'New tab', accelerator: 'CmdOrCtrl+T', click: () => createTab(S().homePage) },
    { label: 'New private tab', accelerator: 'CmdOrCtrl+Shift+N', click: () => createTab(S().homePage, { private: true }) },
    { label: 'Reopen closed tab', accelerator: 'CmdOrCtrl+Shift+T', enabled: closedTabs.length > 0, click: reopenClosed },
    { type: 'separator' },
    { label: 'History', accelerator: 'CmdOrCtrl+H', click: () => openInternal('kernel://history/') },
    { label: 'File converter', click: () => openInternal('kernel://convert/') },
    { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: () => sendUi('toggle-panel', 'downloads') },
    { label: 'Bookmarks', click: () => openInternal('kernel://settings/#bookmarks') },
    { label: 'Passwords', click: () => openInternal('kernel://settings/#passwords') },
    { type: 'separator' },
    { label: `Zoom (${t?.wc ? Math.round(t.wc.getZoomFactor() * 100) : 100} %)`, submenu: [
      { label: 'Zoom in', accelerator: 'CmdOrCtrl+Plus', click: () => zoom(0.1) },
      { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', click: () => zoom(-0.1) },
      { label: 'Reset', accelerator: 'CmdOrCtrl+0', click: () => zoom(0) },
    ] },
    { label: 'Find on page', accelerator: 'CmdOrCtrl+F', click: () => sendUi('find-open') },
    { label: 'This page', submenu: [
      { label: 'Download videos & images', accelerator: 'CmdOrCtrl+Shift+M', enabled: web, click: () => sendUi('toggle-panel', 'media') },
      { label: 'Screenshot', accelerator: 'CmdOrCtrl+Shift+S', enabled: !!t?.wc, click: screenshot },
      { label: 'Copy link', enabled: web, click: () => { clipboard.writeText(t.url); sendUi('toast', { text: 'Link copied' }); } },
      { label: t?.translate?.on ? 'Show original' : `Translate to ${langName(translateTarget())}`, enabled: web, click: () => translatePage(t) },
      { label: 'Picture in picture', enabled: !!t?.wc, click: () => pictureInPicture(t.wc) },
      { type: 'separator' },
      { label: 'Print …', accelerator: 'CmdOrCtrl+P', click: () => t?.wc?.print() },
      { label: 'Save as …', enabled: !!t?.wc, click: () => savePage(t) },
      { label: 'Developer tools', accelerator: 'F12', click: () => t?.wc?.toggleDevTools() },
    ] },
    { type: 'separator' },
    { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => openInternal('kernel://settings/') },
    { label: 'Quit', click: () => app.quit() },
  ]).popup({ window: win });
}

// ------------------------------------------------------------------
// Window & session restore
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
  const showNow = () => { if (win && !win.isVisible()) { T('window shown'); win.show(); } };
  win.once('ready-to-show', showNow);
  setTimeout(showNow, 700); // slow PC: show the window right away instead of waiting until the UI is ready
  win.on('resize', () => { doLayout(); placePopup(); });
  win.on('blur', () => { if (pop.mode) setTimeout(() => { if (win && !win.isFocused()) hidePopup(); }, 100); });
  win.on('maximize', doLayout); win.on('unmaximize', doLayout);
  win.on('enter-full-screen', () => sendUi('window-fullscreen', true));
  win.on('leave-full-screen', () => { sendUi('window-fullscreen', false); htmlFullscreen = false; doLayout(); });
  win.on('close', (e) => {
    if (downloader.hasActive()) {
      const r = dialog.showMessageBoxSync(win, { type: 'warning', buttons: ['Quit anyway', 'Cancel'], defaultId: 1, cancelId: 1,
        message: 'Downloads are still running.', detail: 'If you close Kernel now, they will be cancelled.' });
      if (r === 1) { e.preventDefault(); return; }
    }
    saveState();
  });
  win.on('closed', () => { win = null; });

  win.webContents.once('did-finish-load', () => {
    T('ui loaded');
    if (state?.tabs?.length && S().startup !== 'newtab') {
      state.tabs.forEach((t, i) => createTab(t.url, { active: false, sleeping: i !== state.active, restoreHistory: t.history, title: t.title, pinned: t.pinned }));
      const want = state.tabs[state.active];
      const tab = tabs.find(x => x.url === want?.url) || tabs[0];
      activateTab(tab.id);
    } else {
      // pinned tabs also come back when starting with a new tab (asleep, cost nothing)
      for (const t of state?.tabs || []) if (t.pinned) createTab(t.url, { active: false, sleeping: true, restoreHistory: t.history, title: t.title, pinned: true });
      createTab(S().homePage);
    }
  });
}

app.on('second-instance', (_e, argv) => {
  if (!win) { if (store) createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.focus();
  const url = urlFromArgv(argv);
  if (url) createTab(url);
});

app.whenReady().then(() => {
  T('app ready');
  // Chromium's own DNS resolver (parallel IPv4/IPv6, better cache) like Chrome; Electron uses the slower OS lookup on Windows
  try { app.configureHostResolver({ enableBuiltInResolver: true, secureDnsMode: 'automatic' }); } catch {}
  store = new Store();
  T('store loaded');
  if (!store.settings.hardwareChecked) {
    const patch = { hardwareChecked: true };
    if (LOW_END) Object.assign(patch, { performanceMode: 'lite', ramSaver: true, ramSaverMinutes: 10, instantLinks: false });
    store.setSettings(patch);
  }
  if (/^kern:\/\//.test(store.settings.homePage)) store.setSettings({ homePage: fixScheme(store.settings.homePage) });
  downloader = new Downloader(() => store.settings);
  downloader.persist(path.join(app.getPath('userData'), 'downloads.json'));
  media = new MediaSniffer(() => store.settings, downloader);
  converter = new Converter(media, () => saveDir());
  try { migrateLive(); } catch {}
  adblock = new AdBlock(() => store.settings);
  downloader.beforeFetch = (url) => adblock.exempt(url); // Kernel's own downloads are never blocked
  adblock.onCount(sendTabsSoon);
  setTimeout(() => media.freshen().catch(() => {}), 60000).unref?.(); // weekly yt-dlp update (sites change often)
  media.setEnabled(!!S().mediaSniffer);
  nativeTheme.themeSource = S().theme;

  downloader.on('update', d => sendUi('download', d));
  downloader.on('completed', d => {
    // a video from DesktopHut is a live wallpaper: becomes the new tab background right away
    if (/\.(mp4|webm|m4v)$/i.test(d.savePath || '') && /(^|\.)desktophut\.com$/i.test(Store.hostOf(d.url))) {
      setLiveFile(d.savePath).then(() => { sendUi('toast', { text: 'Live wallpaper set: ' + d.filename, ms: 4000 }); createTab(S().homePage); }).catch(() => {});
      return;
    }
    sendUi('toast', { text: `Download complete: ${d.filename}`, action: 'Show in folder', path: d.savePath });
  });
  media.onChange(wcId => { const a = activeTab(); if (a?.wc?.id === wcId) { sendTabs(); sendUi('media-changed'); } });
  nativeTheme.on('updated', applyTheme);

  T('core objects');
  setupProtocol();
  setupSession(session.defaultSession);
  T('session set up');
  predictor = new Predictor();
  // non-blocking listener: only counts which servers pages load from (for the loading predictor)
  // (a hook on every request costs main-process time: only in Turbo, where the predictor is used)
  if (turbo()) session.defaultSession.webRequest.onCompleted({ urls: ['https://*/*'] }, (d) => { if (d.webContentsId) predictor.requestSeen(d); });
  if (!turbo()) predictor.disabled = true;
  // extension APIs are only started when extensions are installed: they add scripts to every page and frame
  if (extensions.list().length) ensureCrx();
  setTimeout(() => extensions.loadAll().catch(() => {}), 400); // after the window is on screen
  setupIpc();
  Menu.setApplicationMenu(null);
  T('ipc + extensions');
  createWindow();
  T('window created');
  setInterval(ramSaverTick, 60000);
  // Turbo: warm up DNS + TLS to the most visited sites and the search engine at startup
  if (turbo()) setTimeout(() => {
    const origins = new Set(topSites().slice(0, 6).map(s => s.url));
    try { origins.add(new URL(toUrl('kernel')).origin); } catch {}
    for (const o of origins) { try { session.defaultSession.preconnect({ url: o, numSockets: 1 }); } catch {} }
  }, 1200);
  setInterval(saveState, 30000);

  const url = urlFromArgv(process.argv);
  if (url) win.webContents.once('did-finish-load', () => setTimeout(() => createTab(url), 50));
  setTimeout(fixShortcutIcons, 8000);
  setTimeout(cleanTempFiles, 15000);
});

// Kernel's own unfinished files (download parts, conversions) from an earlier session can't be continued:
// remove them from the downloads folder. Only Kernel's own extensions, never other programs' files.
function cleanTempFiles() {
  const dir = saveDir();
  let names = []; try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!/\.(kerndl|kernconv)$/.test(n)) continue;
    const f = path.join(dir, n);
    try { if (Date.now() - fs.statSync(f).mtimeMs > 60000 && ![...downloader.items.values()].some(i => i.savePath && f.startsWith(i.savePath))) fs.unlinkSync(f); } catch {}
  }
}

// The logo ships inside the app (resources\Kernel-logo-N.ico, N changes with the logo). Shortcuts that start this
// Kernel are pointed at it once per logo version: a new file name makes Windows drop its cached old icon.
const LOGO_ICON = 'Kernel-logo-2.ico';
function fixShortcutIcons() {
  if (process.platform !== 'win32' || !app.isPackaged || S().shortcutIcon === LOGO_ICON) return;
  const ico = path.join(process.resourcesPath, LOGO_ICON);
  if (!fs.existsSync(ico)) return;
  const exe = process.execPath.toLowerCase();
  const appData = app.getPath('appData');
  const dirs = [app.getPath('desktop'), path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'),
    path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')];
  let changed = 0;
  for (const dir of dirs) {
    let names = []; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!/\.lnk$/i.test(n)) continue;
      const file = path.join(dir, n);
      try {
        const l = shell.readShortcutLink(file);
        if ((l.target || '').toLowerCase() !== exe || (l.icon || '').toLowerCase() === ico.toLowerCase()) continue;
        if (shell.writeShortcutLink(file, 'update', { icon: ico, iconIndex: 0 })) changed++;
      } catch {}
    }
  }
  store.setSettings({ shortcutIcon: LOGO_ICON });
  if (changed) { try { require('child_process').spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'ie4uinit.exe'), ['-show'], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {} }
}

if (process.env.KERN_SELFTEST && !app.isPackaged) {
  app.whenReady().then(() => setTimeout(() => require(process.env.KERN_SELFTEST)({ app, get win() { return win; }, get popupView() { return popupView; }, get pop() { return pop; }, predictorOff: (off) => { if (predictor) predictor.disabled = !!off; }, get predictor() { return predictor; }, tabs, createTab, activateTab, closeTab, sleepTab, store, downloader, media, session }), 1500));
}

app.on('before-quit', () => {
  T('before-quit'); saveState(); store?.flush(); predictor?.flushAll(); downloader?.saveHistory(true);
  // helper programs (yt-dlp downloads, FFmpeg conversions) would keep running on Windows after Kernel is gone
  for (const i of downloader?.items.values() || []) if (i._proc && i.state === 'progressing') downloader.cancel(i.id);
  for (const id of converter?.jobs.keys() || []) converter.cancel(id);
  // safety net: everything is saved - nothing may keep Kernel alive in the background,
  // otherwise the next start would silently do nothing (only one Kernel can run)
  setTimeout(() => process.exit(0), 4000).unref();
});
app.on('window-all-closed', () => app.quit());

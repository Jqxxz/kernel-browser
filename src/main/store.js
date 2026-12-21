// Simple, robust JSON storage in the userData folder.
// Passwords are encrypted with safeStorage (Windows DPAPI) – like Chrome/Brave.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SETTINGS = {
  v2: true,
  // Start & search
  startup: 'restore',                // 'restore' = last tabs, 'newtab' = empty start
  homePage: 'kernel://newtab',
  searchEngine: 'duckduckgo',
  customSearchUrl: 'https://www.google.com/search?q=%s',
  newTabShowShortcuts: true,
  searchSuggestions: true,           // search engine suggestions in the address bar
  newTabBackground: '#000000',        // color (#...) or 'image' (background image in userData)
  newTabWallpaper: '',               // ID of the chosen gallery background ('' = own image)
  newTabDim: 25,                     // darken image in %
  newTabShowSearch: false,
  newTabShowClock: true,
  newTabClock24h: true,              // false = 12 h with AM/PM
  newTabClockSeconds: false,
  newTabShowDate: true,
  newTabClockSize: 'm',              // s | m | l
  newTabClockWeight: 'thin',         // thin | bold
  newTabGreeting: false,             // "Good morning" above the clock
  newTabName: '',
  newTabPosition: 'top',             // top | center
  newTabTileStyle: 'cards',          // cards | icons
  newTabBlur: 0,                     // background blur in px
  newTabClockColor: '',              // '' white | 'accent' | '#rrggbb'
  newTabClockFont: 'default',        // default | serif | mono | rounded
  newTabTileSize: 'm',               // s | m | l
  newTabMinimal: false,              // hide the image credit and the Background button
  newTabDailyWp: false,              // a new gallery background every day
  newTabDailyCat: 'Popular',
  newTabWpDay: '',                   // day the daily background was last changed
  newTabClockSpacing: 0,             // letter spacing of the clock in px
  newTabShadow: true,                // soft shadow behind clock and text
  newTabTextFont: '',                // font for everything else ('' = default)
  newTabTextColor: '',
  newTabDateSize: 15,
  newTabGreetSize: 17,
  newTabTopSpace: 16,                // space above the content in % of the height (layout "top")
  newTabSearchWidth: 560,
  newTabSearchOpacity: 78,
  newTabColumns: 0,                  // shortcuts per row (0 = automatic)
  newTabGap: 8,
  newTabRadius: 10,
  newTabTileOpacity: 72,
  newTabTileColor: '#101014',
  newTabTileLabels: true,
  newTabOrder: ['clock', 'search', 'sites', 'note'],
  newTabDateColor: '', newTabGreetColor: '',
  newTabSearchBg: '', newTabSearchText: '',
  newTabTileText: '', newTabIconBg: '',
  newTabNoteBg: '', newTabNoteText: '',
  newTabFree: false,                 // widgets placed freely (dragged) instead of one below the other
  newTabWidgets: {},                 // { clock: { x, y, s } ... } centre in % of the window, scale
  newTabLive: {},                    // chosen live wallpaper { id, page, thumb }
  newTabClockStyle: 'digital',       // digital | analog
  newTabWeather: false, newTabWeatherCity: '',
  newTabCalendar: false,
  newTabCountdown: false, newTabCountdownLabel: '', newTabCountdownDate: '',
  newTabText: false, newTabTextValue: '',
  newTabPhoto: false, newTabPhotoList: [], newTabPhotoSec: 10, newTabPhotoFrame: 'rounded', // own pictures widget (files in userData/photos)
  newTabShowNote: false,             // small note on the new tab page
  newTabNote: '',
  newTabBgStamp: 0,
  importOffered: false,
  // Performance
  performanceMode: 'optimized',      // 'optimized' (Turbo) | 'normal' | 'lite' (Old PC)
  hardwareChecked: false,            // first start: weak PCs are switched to Old-PC mode once
  shortcutIcon: '',                  // logo version the desktop/start menu shortcuts were updated to
  instantLinks: true,
  preloadNewTab: false,              // keep a new tab preloaded (faster Ctrl+T, but ~90 MB more RAM)                // Turbo: preload links on hover
  ramSaver: true,
  ramSaverMinutes: 15,
  maxRendererProcesses: 0,           // 0 = automatic
  // Ad blocker
  adblock: true,
  hideCookieBanners: true,
  adblockAllow: [],
  // Downloads
  fastDownloads: true,
  downloadConnections: 12,
  downloadFolder: '',
  askWhereToSave: false,
  // Media
  mediaSniffer: false,               // find media automatically (off = only while the media panel is open)
  mediaMinImageKB: 20,
  ytDlpPath: '',
  // Passwords
  offerToSavePasswords: true,
  autofillPasswords: true,
  autoSignIn: true,                  // sign in automatically with the only (or last used) saved account
  // Appearance
  theme: 'dark',                     // 'system' | 'light' | 'dark'
  accent: '#8b7cf6',
  frameColor: '',                    // own colour of tab bar + toolbar ('' = from the theme)
  windowOpacity: 100,                // whole window, 30-100 %
  frameMaterial: 'none',             // none | mica | acrylic (Windows 11 glass behind tab bar + toolbar)
  customCssBrowser: '',              // own CSS for the browser frame
  customCssNewTab: '',               // own CSS for the new tab page
  toolbar: { media: true, extensions: true, passwords: true, screenshot: false, copyLink: false, downloads: true },
  showHomeButton: false,
  translateTo: 'en',                 // language pages are translated into
  translateOffer: true,              // translate button for pages in other languages
  translateAlways: [],               // languages translated automatically
  translateNever: [],                // languages never offered
  slowNet: 'auto',                   // slow connection (hotspot) mode: auto | on | off
  tabsPosition: 'top',               // top | left | right
  toolbarPosition: 'top',            // top | bottom
  density: 'normal',                 // normal | compact
  toolbarOrder: [],                  // order of the toolbar buttons (empty = default)
  showBookmarksBar: true,
};

const ST = process.env.KERN_TRACE ? (l) => { const line = `[trace] ${Math.round(process.uptime() * 1000)} ms   store: ${l}`; console.log(line); if (process.env.KERN_TRACE_FILE) try { require('fs').appendFileSync(process.env.KERN_TRACE_FILE, line + '\n'); } catch {} } : () => {};
class Store {
  // passwords are decrypted on first use (a login page), not while Kernel starts
  get _passwords() { if (this.__pw === undefined) this.__pw = this._loadPasswords(); return this.__pw; }
  set _passwords(v) { this.__pw = v; }
  constructor() {
    this.dir = app.getPath('userData');
    this._timers = {};
    const saved = this._read('settings.json', {});
    this.settings = { ...DEFAULT_SETTINGS, ...saved };
    // new download engine (0.9): 12 connections measured clearly faster than the old default of 8
    if (!saved.dlEngine2) { if (saved.downloadConnections === 8 || saved.downloadConnections === undefined) this.settings.downloadConnections = 12; this.settings.dlEngine2 = true; }
    ST('settings read');
    this.bookmarks = this._read('bookmarks.json', []);
    this.history = this._read('history.json', []);
    this.neverSave = this._read('never-save.json', []);
    this.shortcuts = this._read('shortcuts.json', null); // null = never set up
    this.favicons = this._read('favicons.json', {});     // Host -> Favicon-URL
    // lift old defaults to new defaults (only if never changed)
    if (Object.keys(saved).length && !saved.v2) {
      if (this.settings.accent === '#3b6ea5') this.settings.accent = DEFAULT_SETTINGS.accent;
      if (this.settings.theme === 'system') this.settings.theme = DEFAULT_SETTINGS.theme;
      this.settings.v2 = true;
      this._write('settings.json', this.settings);
    }
    this.settings.toolbar = { ...DEFAULT_SETTINGS.toolbar, ...(this.settings.toolbar || {}) };
    ST('json files read');
  }

  _file(name) { return path.join(this.dir, name); }

  _read(name, fallback) {
    try { return JSON.parse(fs.readFileSync(this._file(name), 'utf8')); }
    catch { return fallback; }
  }

  // Writes debounced and atomically (tmp + rename) so nothing gets corrupted.
  _write(name, data, immediate = false) {
    const doWrite = () => {
      const tmp = this._file(name + '.tmp');
      // big lists (history) compact, and written at most every 3 s: every page visit used to rewrite ~1.4 MB
      fs.writeFileSync(tmp, name === 'history.json' ? JSON.stringify(data) : JSON.stringify(data, null, 1));
      fs.renameSync(tmp, this._file(name));
    };
    clearTimeout(this._timers[name]);
    if (immediate) return doWrite();
    this._timers[name] = setTimeout(doWrite, name === 'history.json' ? 3000 : 400);
  }

  flush() {
    for (const k of Object.keys(this._timers)) clearTimeout(this._timers[k]);
    this._write('settings.json', this.settings, true);
    this._write('bookmarks.json', this.bookmarks, true);
    this._write('history.json', this.history, true);
    this._write('never-save.json', this.neverSave, true);
    if (this.shortcuts) this._write('shortcuts.json', this.shortcuts, true);
    this._write('favicons.json', this.favicons, true);
    this._savePasswords(true);
  }

  // ---------- Settings ----------
  setSettings(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in DEFAULT_SETTINGS) this.settings[k] = k === 'toolbar' ? { ...this.settings.toolbar, ...v } : v;
    }
    this._write('settings.json', this.settings);
    return this.settings;
  }
  resetSettings() {
    this.settings = { ...DEFAULT_SETTINGS };
    this._write('settings.json', this.settings);
    return this.settings;
  }

  // ---------- Bookmarks ----------
  addBookmark(b) {
    if (this.bookmarks.some(x => x.url === b.url)) return;
    this.bookmarks.push({ id: crypto.randomUUID(), title: b.title || b.url, url: b.url, folder: b.folder || '', added: Date.now() });
    this._write('bookmarks.json', this.bookmarks);
  }
  removeBookmark(url) {
    this.bookmarks = this.bookmarks.filter(b => b.url !== url && b.id !== url);
    this._write('bookmarks.json', this.bookmarks);
  }
  updateBookmark(id, patch) {
    const b = this.bookmarks.find(x => x.id === id);
    if (b) Object.assign(b, { title: patch.title ?? b.title, url: patch.url ?? b.url, folder: patch.folder ?? b.folder });
    this._write('bookmarks.json', this.bookmarks);
  }

  // ---------- Shortcuts (new tab) ----------
  setShortcuts(list) {
    this.shortcuts = (list || []).filter(x => x && /^https?:/.test(x.url)).slice(0, 48)
      .map(x => ({ id: x.id || crypto.randomUUID(), title: String(x.title || '').slice(0, 60), url: x.url }));
    this._write('shortcuts.json', this.shortcuts);
    return this.shortcuts;
  }
  setFavicon(url, icon, prefix = '') {
    const host = prefix + Store.hostOf(url);
    if (!host || !icon || this.favicons[host] === icon || icon.length > 2000) return;
    this.favicons[host] = icon;
    this._write('favicons.json', this.favicons);
  }

  // ---------- History ----------
  addHistory(url, title) {
    if (!/^https?:/.test(url)) return;
    const last = this.history[this.history.length - 1];
    if (last && last.url === url) { last.title = title || last.title; last.time = Date.now(); }
    else this.history.push({ url, title: title || url, time: Date.now() });
    if (this.history.length > 20000) this.history.splice(0, this.history.length - 20000);
    this._write('history.json', this.history);
  }
  importHistory(list) {
    const seen = new Map(this.history.map((h, i) => [h.url, i]));
    let added = 0;
    for (const h of list) {
      if (!/^https?:/.test(h.url)) continue;
      if (seen.has(h.url)) { const x = this.history[seen.get(h.url)]; if (h.time > x.time) x.time = h.time; continue; }
      this.history.push({ url: h.url, title: h.title || h.url, time: h.time || Date.now() }); added++;
    }
    this.history.sort((a, b) => a.time - b.time);
    if (this.history.length > 20000) this.history.splice(0, this.history.length - 20000);
    this._write('history.json', this.history);
    return added;
  }
  clearHistory() { this.history = []; this._write('history.json', this.history, true); }

  // ---------- Passwords ----------
  _loadPasswords() {
    try {
      const raw = fs.readFileSync(this._file('passwords.bin'));
      const json = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
      return JSON.parse(json);
    } catch { return []; }
  }
  _savePasswords(immediate = false) {
    const doWrite = () => {
      const json = JSON.stringify(this._passwords);
      const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(json) : Buffer.from(json, 'utf8');
      const tmp = this._file('passwords.bin.tmp');
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, this._file('passwords.bin'));
    };
    clearTimeout(this._timers.pw);
    if (immediate) return doWrite();
    this._timers.pw = setTimeout(doWrite, 300);
  }

  static originOf(url) {
    try { const u = new URL(url); return u.origin; } catch { return url || ''; }
  }
  static hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url || ''; }
  }

  listPasswords() {
    return this._passwords.map(p => ({ ...p })).sort((a, b) => Store.hostOf(a.origin).localeCompare(Store.hostOf(b.origin)));
  }
  passwordsFor(url) {
    const host = Store.hostOf(url);
    return this._passwords.filter(p => {
      const h = Store.hostOf(p.origin);
      return h === host || host.endsWith('.' + h) || h.endsWith('.' + host);
    });
  }
  upsertPassword({ id, origin, username, password, note }) {
    origin = Store.originOf(origin);
    let entry = id ? this._passwords.find(p => p.id === id) : this._passwords.find(p => p.origin === origin && p.username === username);
    const now = Date.now();
    if (entry) Object.assign(entry, { origin, username, password, note: note ?? entry.note ?? '', updated: now });
    else {
      entry = { id: crypto.randomUUID(), origin, username: username || '', password: password || '', note: note || '', created: now, updated: now };
      this._passwords.push(entry);
    }
    this._savePasswords();
    return entry;
  }
  markPasswordUsed(url, username) {
    const p = this.passwordsFor(url).find(x => x.username === username);
    if (p) { const e = this._passwords.find(x => x.id === p.id); if (e) { e.used = Date.now(); this._savePasswords(); } }
  }
  deletePassword(id) {
    this._passwords = this._passwords.filter(p => p.id !== id);
    this._savePasswords();
  }
  deleteAllPasswords() { this._passwords = []; this._savePasswords(true); }
  importPasswords(list) {
    let added = 0, updated = 0;
    for (const p of list) {
      if (!p.origin || (!p.username && !p.password)) continue;
      const origin = Store.originOf(p.origin);
      const existing = this._passwords.find(x => x.origin === origin && x.username === p.username);
      if (existing) { if (existing.password !== p.password) { existing.password = p.password; existing.updated = Date.now(); updated++; } }
      else { this.upsertPassword({ ...p, origin }); added++; }
    }
    this._savePasswords();
    return { added, updated };
  }
}

module.exports = { Store, DEFAULT_SETTINGS };

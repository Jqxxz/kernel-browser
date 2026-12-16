// Werbe- und Trackerblocker auf Basis der Ghostery-Engine (EasyList, EasyPrivacy, uBlock-Listen).
// Bewusst schlank: nur ein Netzwerk-Hook, Seiten-Ausnahmen, Zähler pro Tab.
// Die kompilierte Engine wird gecacht und einmal pro Woche erneuert.
const { app, net, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { ElectronBlocker, Request } = require('@ghostery/adblocker-electron');
const tldts = require('tldts-experimental');

const PRELOAD = require.resolve('@ghostery/adblocker-electron-preload');
const MAX_AGE = 7 * 24 * 3600 * 1000;

class AdBlock {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.engine = null;
    this.kind = null;
    this.sessions = new Set();
    this.blocked = new Map();   // webContentsId -> Anzahl
    this.pageHost = new Map();  // webContentsId -> Host der Seite (für Ausnahmen)
    this.listeners = new Set();
    this._preloadIds = new Map();
    this._ipc = false;
  }

  onCount(fn) { this.listeners.add(fn); }
  count(wcId) { return this.blocked.get(wcId) || 0; }
  setPage(wcId, url) {
    let host = '';
    try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
    this.pageHost.set(wcId, host);
    this.blocked.set(wcId, 0);
  }
  forget(wcId) { this.blocked.delete(wcId); this.pageHost.delete(wcId); }

  allowed(host) {
    if (!host) return false;
    return (this.getSettings().adblockAllow || []).some(h => host === h || host.endsWith('.' + h));
  }

  _cacheFile(kind) { return path.join(app.getPath('userData'), `adblock-${kind}.bin`); }

  async load() {
    const s = this.getSettings();
    const kind = s.hideCookieBanners ? 'full' : 'ads';
    if (this.engine && this.kind === kind) return;
    const file = this._cacheFile(kind);
    let engine = null;
    try {
      const st = fs.statSync(file);
      engine = ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(file)));
      if (Date.now() - st.mtimeMs > MAX_AGE) this._refresh(kind).catch(() => {});
    } catch {
      engine = await this._download(kind);
    }
    this.engine = engine; this.kind = kind;
  }

  async _download(kind) {
    const f = (url, o) => net.fetch(url, o);
    const engine = kind === 'full' ? await ElectronBlocker.fromPrebuiltFull(f) : await ElectronBlocker.fromPrebuiltAdsAndTracking(f);
    try { fs.writeFileSync(this._cacheFile(kind), Buffer.from(engine.serialize())); } catch {}
    return engine;
  }
  async _refresh(kind) { const e = await this._download(kind); if (this.kind === kind) this.engine = e; }

  // Hängt den Blocker an eine Sitzung – oder komplett ab (dann null Aufwand pro Anfrage).
  async apply(ses) {
    this.sessions.add(ses);
    const on = this.getSettings().adblock;
    if (!on) {
      ses.webRequest.onBeforeRequest(null);
      const id = this._preloadIds.get(ses);
      if (id !== undefined) { ses.unregisterPreloadScript(id); this._preloadIds.delete(ses); }
      return;
    }
    try { await this.load(); } catch { return; } // offline beim ersten Start: ohne Blocker weiter
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (d, cb) => this._onRequest(d, cb));
    if (process.env.KERN_AB_MODE === 'network') return;
    if (!this._preloadIds.has(ses)) this._preloadIds.set(ses, ses.registerPreloadScript({ type: 'frame', filePath: PRELOAD }));
    if (!this._ipc) {
      this._ipc = true;
      ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', (e, url, msg) => this._cosmetics(e, url, msg));
      // Kein Dauer-Beobachter des DOMs: auf Seiten wie YouTube kostet das ständig CPU (Regeln werden beim Laden angewendet)
      ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', () => false);
    }
  }

  // Eigene Version der Kosmetik-Einspritzung. Die Bibliothek spritzt Skripte bei JEDEM Frame in den Hauptframe
  // (auf YouTube x-fach -> Endlosschleifen, Video lädt nicht). Hier: pro Frame genau einmal, in den richtigen Frame.
  _cosmetics(e, url, msg) {
    if (!this.engine || !this.getSettings().adblock || !/^https?:/.test(url || '')) return;
    if (this.allowed(this.pageHost.get(e.sender.id))) return;
    const frame = e.senderFrame;
    if (!frame) return;
    const first = msg === undefined;
    if (first) {
      const key = frame.processId + ':' + frame.routingId + ':' + url;
      if (frame._kernInjected === key) return;
      frame._kernInjected = key;
    }
    const p = tldts.parse(url);
    let r;
    try {
      r = this.engine.getCosmeticsFilters({
        domain: p.domain || '', hostname: p.hostname || '', url,
        classes: msg?.classes, hrefs: msg?.hrefs, ids: msg?.ids,
        getBaseRules: first, getInjectionRules: first, getExtendedRules: false, getRulesFromHostname: first, getRulesFromDOM: !first,
        callerContext: { frameId: e.frameId, processId: e.processId, lifecycle: msg?.lifecycle },
      });
    } catch { return; }
    if (r.active === false) return;
    if (r.styles) {
      if (frame === e.sender.mainFrame) e.sender.insertCSS(r.styles, { cssOrigin: 'user' }).catch(() => {});
      else frame.executeJavaScript(`(()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(r.styles)};(document.head||document.documentElement).appendChild(s)})()`).catch(() => {});
    }
    // jedes Skript in eigenem Gültigkeitsbereich, sonst kollidieren Deklarationen (z. B. "JSONPath") und alles bricht ab
    if (r.scripts?.length) frame.executeJavaScript(r.scripts.map(x => `try{(function(){${x}\n})();}catch(e){}`).join('\n'), false).catch(() => {});
  }

  async reapply() { for (const s of this.sessions) await this.apply(s); }

  _onRequest(d, cb) {
    if (d.resourceType === 'mainFrame' || !this.engine) return cb({});
    const wcId = d.webContentsId;
    if (wcId && this.allowed(this.pageHost.get(wcId))) return cb({});
    const req = Request.fromRawDetails({ _originalRequestDetails: d, requestId: String(d.id), tabId: wcId || -1, url: d.url,
      type: d.resourceType || 'other', sourceUrl: d.referrer || '' });
    const { redirect, match } = this.engine.match(req);
    if (!redirect && !match) return cb({});
    if (wcId) {
      this.blocked.set(wcId, (this.blocked.get(wcId) || 0) + 1);
      clearTimeout(this._t); this._t = setTimeout(() => this.listeners.forEach(fn => fn()), 200);
    }
    cb(redirect ? { redirectURL: redirect.dataUrl } : { cancel: true });
  }
}

module.exports = { AdBlock };

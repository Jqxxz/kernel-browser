// Ad and tracker blocker based on the Ghostery engine (EasyList, EasyPrivacy, uBlock lists).
// Deliberately lean: one network hook, per-site exceptions, counter per tab.
// The compiled engine is cached and refreshed once a week.
const { app, net, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { ElectronBlocker, Request } = require('@ghostery/adblocker-electron');
const tldts = require('tldts-experimental');

const PRELOAD = require.resolve('@ghostery/adblocker-electron-preload');
// registrable domain, or the host itself for localhost / IPs
const site = (u) => { try { const h = new URL(u).hostname; return tldts.getDomain(h) || h; } catch { return ''; } };
const sameSite = (a, b) => !!a && site(a) === site(b);
// runs inside third-party frames (video hosters, ad frames): they may only open their own site in a new tab or the whole tab
// shortcut: last two host labels approximate the site (wrong for co.uk-style domains, only makes it stricter there)
const NO_POPUP = `(() => {
  const base = (h) => h.split('.').slice(-2).join('.'), me = base(location.hostname);
  const own = (u) => { try { const h = new URL(u, location.href).hostname; return !!h && base(h) === me; } catch { return false; } };
  const open = window.open;
  window.open = function (u) { return u && own(String(u)) ? open.apply(this, arguments) : null; };
  addEventListener('click', (e) => { const a = e.target && e.target.closest && e.target.closest('a[target]');
    if (a && !/^_?self$/i.test(a.target) && !own(a.href)) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
})();`;
const MAX_AGE = 7 * 24 * 3600 * 1000;

class AdBlock {
  constructor(getSettings) {
    this.getSettings = getSettings;
    this.engine = null;
    this.kind = null;
    this.sessions = new Set();
    this.blocked = new Map();   // webContentsId -> count
    this.pageHost = new Map();  // webContentsId -> page host (for exceptions)
    this.listeners = new Set();
    this._preloadIds = new Map();
    this.exemptHosts = new Map();   // host -> expiry: Kernel's own requests (downloads etc.) are never blocked
    this.exemptIds = new Set();     // request ids already exempted (stay exempt through redirects)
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
  _count(wcId) {
    if (!wcId) return;
    this.blocked.set(wcId, (this.blocked.get(wcId) || 0) + 1);
    clearTimeout(this._t); this._t = setTimeout(() => this.listeners.forEach(fn => fn()), 200);
  }

  // A page wants to open a new tab (popup) or move the whole tab (navigation) to `url`.
  // `from` is the frame that asked for it (popup: its referrer). Blocks pop-unders and ad redirects:
  // known ad servers (uBlock "strict blocking"), and third-party frames sending the tab to yet another site.
  blockOpen(url, from, page, wcId) {
    if (!this.engine || !this.getSettings().adblock || this.allowed(this.pageHost.get(wcId)) || !/^https?:/.test(page || '')) return false;
    let bad = false;
    if (/^https?:/.test(url)) {
      try { bad = !!this.engine.match(Request.fromRawDetails({ url, type: 'main_frame', sourceUrl: page })).match; } catch {}
    }
    if (!bad && from && /^https?:/.test(from) && !sameSite(from, page) && !sameSite(url, from) && !sameSite(url, page)) bad = true;
    if (bad) this._count(wcId);
    return bad;
  }
  // a frame of another site loaded into the page (video hoster, ad): give it the popup guard
  guardFrame(wc, url, frame) {
    if (!frame || !this.engine || !this.getSettings().adblock || this.allowed(this.pageHost.get(wc.id))) return;
    const page = wc.getURL();
    if (/^https?:/.test(url) && /^https?:/.test(page) && !sameSite(url, page)) frame.executeJavaScript(NO_POPUP).catch(() => {});
  }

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
      const t0 = Date.now();
      engine = ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(file)));
      if (process.env.KERN_TRACE) console.log(`[trace] ad block engine (${kind}) loaded in ${Date.now() - t0} ms`);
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

  // Attaches the blocker to a session – or removes it entirely (then zero cost per request).
  async apply(ses) {
    this.sessions.add(ses);
    const on = this.getSettings().adblock;
    if (!on) {
      ses.webRequest.onBeforeRequest(null);
      const id = this._preloadIds.get(ses);
      if (id !== undefined) { ses.unregisterPreloadScript(id); this._preloadIds.delete(ses); }
      return;
    }
    try { await this.load(); } catch { return; } // offline on first start: continue without blocker
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (d, cb) => this._onRequest(d, cb));
    if (process.env.KERN_AB_MODE === 'network') return;
    if (!this._preloadIds.has(ses)) this._preloadIds.set(ses, ses.registerPreloadScript({ type: 'frame', filePath: PRELOAD }));
    if (!this._ipc) {
      this._ipc = true;
      ipcMain.handle('@ghostery/adblocker/inject-cosmetic-filters', (e, url, msg) => this._cosmetics(e, url, msg));
      // No permanent DOM observer: on sites like YouTube it costs CPU all the time (rules are applied on load)
      ipcMain.handle('@ghostery/adblocker/is-mutation-observer-enabled', () => false);
    }
  }

  // Own version of the cosmetic injection. The library injects scripts into the main frame for EVERY frame
  // (many times on YouTube -> endless loops, video won't load). Here: exactly once per frame, into the right frame.
  _cosmetics(e, url, msg) {
    if (!this.engine || !this.getSettings().adblock || !/^https?:/.test(url || '')) return;
    if (this.allowed(this.pageHost.get(e.sender.id))) return;
    const frame = e.senderFrame;
    if (!frame) return;
    // only the page itself and frames of the same site: third-party frames are almost always ads/trackers
    // (their requests are blocked anyway) – computing hide rules for each of them only costs main-process time
    if (frame !== e.sender.mainFrame) {
      const main = tldts.parse(e.sender.mainFrame?.url || '').domain;
      if (!main || tldts.parse(url).domain !== main) return;
    }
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
    // each script in its own scope, otherwise declarations collide (e.g. "JSONPath") and everything breaks
    // YouTube has Kernel's own shield (runs earlier, at document start); the generic scriptlets would only collide with it
    if (/(^|\.)youtube\.com$/.test(p.hostname || '')) return;
    if (r.scripts?.length) frame.executeJavaScript(r.scripts.map(x => `try{(function(){${x}\n})();}catch(e){}`).join('\n'), false).catch(() => {});
  }

  async reapply() { for (const s of this.sessions) await this.apply(s); }

  // Kernel itself is about to fetch this URL (a download the user asked for, a wallpaper ...): don't block it.
  exempt(url) {
    try { this.exemptHosts.set(new URL(url).hostname, Date.now() + 10 * 60000); } catch {}
  }
  _isExempt(d) {
    if (d.webContentsId) return false;                    // requests from web pages are always checked
    if (this.exemptIds.has(d.id)) return true;
    let host = ''; try { host = new URL(d.url).hostname; } catch {}
    const until = this.exemptHosts.get(host);
    if (until && until > Date.now()) {
      this.exemptIds.add(d.id);
      if (this.exemptIds.size > 5000) this.exemptIds.clear();
      return true;
    }
    return false;
  }

  _onRequest(d, cb) {
    if (d.resourceType === 'mainFrame' || !this.engine) return cb({});
    if (this._isExempt(d)) return cb({});
    const wcId = d.webContentsId;
    if (wcId && this.allowed(this.pageHost.get(wcId))) return cb({});
    const req = Request.fromRawDetails({ _originalRequestDetails: d, requestId: String(d.id), tabId: wcId || -1, url: d.url,
      type: d.resourceType || 'other', sourceUrl: d.referrer || '' });
    const { redirect, match } = this.engine.match(req);
    if (!redirect && !match) return cb({});
    this._count(wcId);
    cb(redirect ? { redirectURL: redirect.dataUrl } : { cancel: true });
  }
}

module.exports = { AdBlock };

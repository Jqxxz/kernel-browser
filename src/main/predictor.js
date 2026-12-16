// Loading predictor, modeled on Chrome's LoadingPredictor (chrome/browser/predictors):
// learns which other servers (CDNs, image/script hosts) a site loads from in its first seconds,
// and opens those connections (DNS + TCP + TLS) in parallel as soon as the next visit starts –
// instead of one after another while the page is being parsed.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const LEARN_WINDOW_MS = 4000;   // only resources from the first seconds matter for the first paint
const MAX_HOSTS = 400;
const MAX_ORIGINS = 10;
const PRECONNECT = 6;

class Predictor {
  constructor() {
    this.file = path.join(app.getPath('userData'), 'predictor.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.db = {}; }
    this.pages = new Map();     // webContentsId -> { host, origin, start, seen: Map(origin -> n) }
    this.timer = null;
  }
  static host(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } }

  // Navigation of a tab starts: remember the page, connect to the learned origins right away.
  navigationStarted(wcId, url, ses) {
    this.finish(wcId);
    if (!/^https?:/.test(url)) { this.pages.delete(wcId); return; }
    let origin = ''; try { origin = new URL(url).origin; } catch {}
    const host = Predictor.host(url);
    this.pages.set(wcId, { host, origin, start: Date.now(), seen: new Map() });
    this.preconnect(host, ses);
  }
  preconnect(host, ses, n = PRECONNECT) {
    if (this.disabled) return 0;
    const entry = this.db[host];
    if (!entry || !ses) return 0;
    const best = Object.entries(entry.o).sort((a, b) => b[1] - a[1]).slice(0, n);
    for (const [origin] of best) { try { ses.preconnect({ url: origin, numSockets: 1 }); } catch {} }
    return best.length;
  }
  // every finished request (non-blocking listener): count other origins during the first seconds
  requestSeen(d) {
    const p = this.pages.get(d.webContentsId);
    if (!p || Date.now() - p.start > LEARN_WINDOW_MS) return;
    let origin; try { origin = new URL(d.url).origin; } catch { return; }
    if (origin === p.origin || !/^https:/.test(origin)) return;
    p.seen.set(origin, (p.seen.get(origin) || 0) + 1);
  }
  // fold what one page load used into the long-term table (decaying old knowledge)
  finish(wcId) {
    const p = this.pages.get(wcId);
    if (!p || !p.seen.size) return;
    this.pages.delete(wcId);
    const e = this.db[p.host] || { o: {}, t: 0 };
    for (const k of Object.keys(e.o)) { e.o[k] *= 0.7; if (e.o[k] < 0.3) delete e.o[k]; }
    for (const [origin, n] of p.seen) e.o[origin] = (e.o[origin] || 0) + Math.min(3, 1 + Math.log2(n));
    const top = Object.entries(e.o).sort((a, b) => b[1] - a[1]).slice(0, MAX_ORIGINS);
    e.o = Object.fromEntries(top.map(([k, v]) => [k, Math.round(v * 100) / 100]));
    e.t = Date.now();
    this.db[p.host] = e;
    const hosts = Object.keys(this.db);
    if (hosts.length > MAX_HOSTS) hosts.sort((a, b) => this.db[a].t - this.db[b].t).slice(0, hosts.length - MAX_HOSTS).forEach(h => delete this.db[h]);
    this.save();
  }
  forget(wcId) { this.finish(wcId); this.pages.delete(wcId); }
  flushAll() { for (const id of [...this.pages.keys()]) this.finish(id); this.save(true); }
  clear() { this.db = {}; this.save(true); }
  save(now = false) {
    clearTimeout(this.timer);
    const write = () => { try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.db)); fs.renameSync(this.file + '.tmp', this.file); } catch {} };
    if (now) write(); else this.timer = setTimeout(write, 3000);
  }
}

module.exports = { Predictor };

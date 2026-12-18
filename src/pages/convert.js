// File converter (kernel://convert)
// Images, compression and PDF pages: converted right here (canvas, PDF.js). Video/audio: FFmpeg in the main process.
const $ = (s) => document.querySelector(s);
const jobs = [];
let tools = { ffmpeg: false, dir: '' };
let seq = 0;

const IMG = /^(png|jpe?g|webp|gif|bmp|avif|ico|tiff?)$/i;
const VID = /^(mp4|mkv|webm|mov|avi|m4v|flv|wmv|mpe?g|3gp|ts)$/i;
const AUD = /^(mp3|wav|m4a|aac|ogg|oga|opus|flac|wma|aiff?|amr)$/i;

// what each kind of file can become
const TARGETS = {
  image: [['jpg', 'JPG'], ['webp', 'WebP'], ['png', 'PNG'], ['compress', 'Compress (smaller file)']],
  pdf: [['png', 'PNG images'], ['jpg', 'JPG images']],
  video: [['mp3', 'MP3 (audio)'], ['m4a', 'M4A (audio)'], ['wav', 'WAV (audio)'], ['mp4', 'MP4 video'], ['webm', 'WebM video'], ['gif', 'GIF animation']],
  audio: [['mp3', 'MP3'], ['m4a', 'M4A (AAC)'], ['ogg', 'OGG'], ['opus', 'Opus'], ['flac', 'FLAC (lossless)'], ['wav', 'WAV']],
};
const LOSSY_AUDIO = new Set(['mp3', 'm4a', 'ogg', 'opus']);

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toLocaleString('en-US', { maximumFractionDigits: n < 10 && i ? 1 : 0 }) + ' ' + u[i];
}
const extOf = (name) => (name.split('.').pop() || '').toLowerCase();
const baseOf = (name) => name.replace(/\.[^.]+$/, '');
function kindOf(file) {
  const e = extOf(file.name), t = file.type || '';
  if (e === 'pdf' || t === 'application/pdf') return 'pdf';
  if (IMG.test(e) || t.startsWith('image/')) return 'image';
  if (VID.test(e) || t.startsWith('video/')) return 'video';
  if (AUD.test(e) || t.startsWith('audio/')) return 'audio';
  return null;
}

// ---------------- adding files ----------------
function addFiles(list) {
  let skipped = 0;
  for (const file of list) {
    const kind = kindOf(file);
    if (!kind) { skipped++; continue; }
    const j = { id: 'j' + (++seq), file, kind, state: 'ready', path: kind === 'video' || kind === 'audio' ? kern.filePath(file) : '' };
    // sensible default per file
    const e = extOf(file.name);
    j.target = kind === 'image' ? (e === 'png' ? 'jpg' : e === 'jpg' || e === 'jpeg' ? 'compress' : 'jpg') : kind === 'pdf' ? 'png' : 'mp3';
    j.quality = 82; j.maxSide = 0; j.bitrate = 192; j.scale = 2;
    jobs.push(j);
    render(j);
  }
  if (skipped) note(`${skipped} file${skipped > 1 ? 's' : ''} skipped – that type can't be converted here.`);
  update();
}
function note(t) { $('#where').textContent = t; setTimeout(() => { if ($('#where').textContent === t) where(); }, 5000); }
function where() { $('#where').textContent = tools.dir ? `Converted files are saved in ${tools.dir}` : ''; }

$('#pick').onclick = () => $('#files').click();
$('#files').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
const drop = $('#drop');
['dragenter', 'dragover'].forEach(t => document.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(t => document.addEventListener(t, (e) => { e.preventDefault(); if (t === 'drop' || !e.relatedTarget) drop.classList.remove('over'); }));
document.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]); });

// ---------------- list ----------------
function render(j) {
  const el = document.createElement('div');
  el.className = 'job card'; el.id = j.id;
  const opts = TARGETS[j.kind].map(([v, l]) => `<option value="${v}"${v === j.target ? ' selected' : ''}>${l}</option>`).join('');
  el.innerHTML = `<div class="ic">${extOf(j.file.name).toUpperCase().slice(0, 4)}</div>
    <div style="min-width:0"><div class="name"></div><div class="meta"></div>
      <div class="opts"><label>Convert to <select class="target">${opts}</select></label><span class="more"></span></div>
      <div class="prog" hidden><i></i></div></div>
    <div class="acts"><button class="btn sm go">Convert</button><button class="btn sm show" hidden>Show</button><button class="x" title="Remove">×</button></div>`;
  el.querySelector('.name').textContent = j.file.name;
  if (j.kind === 'image') { const u = URL.createObjectURL(j.file); el.querySelector('.ic').style.backgroundImage = `url("${u}")`; el.querySelector('.ic').textContent = ''; }
  el.querySelector('.target').onchange = (e) => { j.target = e.target.value; renderOpts(j); };
  el.querySelector('.go').onclick = () => run(j);
  el.querySelector('.show').onclick = () => kern.call('convert-show', j.out);
  el.querySelector('.x').onclick = () => { if (j.state === 'working') kern.call('convert-cancel', j.id); jobs.splice(jobs.indexOf(j), 1); el.remove(); update(); };
  $('#list').appendChild(el);
  j.el = el;
  renderOpts(j); setMeta(j, `${kindName(j.kind)} · ${fmtBytes(j.file.size)}`);
}
const kindName = (k) => ({ image: 'Image', pdf: 'PDF', video: 'Video', audio: 'Audio' }[k]);
function renderOpts(j) {
  const m = j.el.querySelector('.more');
  if (j.kind === 'image' && j.target !== 'png') {
    m.innerHTML = `<label>Quality <input type="range" min="30" max="100" value="${j.quality}"><span>${j.quality}</span></label>`;
  } else m.innerHTML = '';
  if (j.kind === 'image') {
    m.insertAdjacentHTML('beforeend', `<label>Size <select class="side">${[[0, 'Original'], [3840, 'Max 3840 px'], [2560, 'Max 2560 px'], [1920, 'Max 1920 px'], [1280, 'Max 1280 px'], [800, 'Max 800 px']]
      .map(([v, l]) => `<option value="${v}"${v === j.maxSide ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`);
  }
  if (j.kind === 'pdf') {
    m.innerHTML = `<label>Resolution <select class="scale">${[[1, 'Screen (72 dpi)'], [2, 'Normal (144 dpi)'], [4, 'Print (288 dpi)']]
      .map(([v, l]) => `<option value="${v}"${v === j.scale ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
  }
  if ((j.kind === 'audio' || j.kind === 'video') && LOSSY_AUDIO.has(j.target)) {
    m.innerHTML = `<label>Quality <select class="br">${[[128, '128 kbit/s'], [192, '192 kbit/s'], [256, '256 kbit/s'], [320, '320 kbit/s (best)']]
      .map(([v, l]) => `<option value="${v}"${v === j.bitrate ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`;
  }
  const q = m.querySelector('input[type=range]'); if (q) q.oninput = () => { j.quality = +q.value; q.nextElementSibling.textContent = q.value; };
  const s = m.querySelector('.side'); if (s) s.onchange = () => { j.maxSide = +s.value; };
  const sc = m.querySelector('.scale'); if (sc) sc.onchange = () => { j.scale = +sc.value; };
  const br = m.querySelector('.br'); if (br) br.onchange = () => { j.bitrate = +br.value; };
}
function setMeta(j, text, cls = '') { const m = j.el.querySelector('.meta'); m.textContent = text; m.className = 'meta ' + cls; }
function setProg(j, p) { const b = j.el.querySelector('.prog'); b.hidden = p == null; if (p != null) b.firstElementChild.style.width = Math.round(p * 100) + '%'; }
function update() {
  const n = jobs.length;
  $('#bar').hidden = !n;
  $('#count').textContent = `${n} file${n === 1 ? '' : 's'}`;
  $('#ffbar').hidden = tools.ffmpeg || !jobs.some(j => j.kind === 'video' || j.kind === 'audio');
}

// ---------------- converting ----------------
async function run(j) {
  if (j.state === 'working') return;
  j.state = 'working';
  const go = j.el.querySelector('.go'); go.disabled = true;
  j.el.querySelector('.show').hidden = true;
  setProg(j, 0);
  try {
    let res;
    if (j.kind === 'image') res = await convertImage(j);
    else if (j.kind === 'pdf') res = await convertPdf(j);
    else {
      if (!tools.ffmpeg) { await installFfmpeg(); if (!tools.ffmpeg) throw new Error('FFmpeg is needed for video and audio'); }
      if (!j.path) throw new Error('Kernel could not read where this file is – choose it with "Choose files"');
      setMeta(j, 'Converting …');
      res = await kern.call('convert-media', j.id, j.path, j.target, j.bitrate);
    }
    j.state = 'done'; j.out = res.path;
    const saved = j.kind === 'image' && res.size < j.file.size ? ` · ${Math.round((1 - res.size / j.file.size) * 100)} % smaller` : '';
    setMeta(j, res.pages ? `Done – ${res.pages} page${res.pages > 1 ? 's' : ''} saved as images` : `Done – ${fmtBytes(res.size)}${saved}`, 'ok');
    j.el.querySelector('.show').hidden = false;
    setProg(j, null);
  } catch (e) {
    j.state = 'ready';
    setProg(j, null);
    setMeta(j, String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'err');
  } finally { go.disabled = false; go.textContent = 'Convert again'; }
}
$('#all').onclick = async () => { for (const j of jobs.filter(x => x.state !== 'done')) await run(j); };
$('#clear').onclick = () => { for (const j of [...jobs]) if (j.state !== 'working') { jobs.splice(jobs.indexOf(j), 1); j.el.remove(); } update(); };
$('#folder').onclick = () => kern.call('convert-open-folder');
kern.onEvent((d) => {
  if (d.type === 'progress') { const j = jobs.find(x => x.id === d.id); if (j) { setProg(j, d.p); setMeta(j, `Converting … ${Math.round(d.p * 100)} %`); } }
  if (d.type === 'ffmpeg') $('#ffnote').textContent = d.phase === 'unpack' ? 'Unpacking …' : `Downloading … ${fmtBytes(d.got)}${d.total ? ' of ' + fmtBytes(d.total) : ''}`;
});

// images (and compression): decode, scale, encode with the browser's own encoders
async function convertImage(j) {
  const bmp = await createImageBitmap(j.file);
  let w = bmp.width, h = bmp.height;
  if (j.maxSide && Math.max(w, h) > j.maxSide) { const f = j.maxSide / Math.max(w, h); w = Math.round(w * f); h = Math.round(h * f); }
  const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  let target = j.target;
  const src = extOf(j.file.name);
  if (target === 'compress') {
    // same kind of file, only smaller; PNGs without transparency become JPG, with transparency WebP
    if (/^jpe?g$/.test(src)) target = 'jpg';
    else if (src === 'webp') target = 'webp';
    else { g.drawImage(bmp, 0, 0, w, h); target = hasAlpha(g, w, h) ? 'webp' : 'jpg'; g.clearRect(0, 0, w, h); }
  }
  if (target === 'jpg') { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); } // JPG has no transparency
  g.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const type = { jpg: 'image/jpeg', webp: 'image/webp', png: 'image/png' }[target];
  const blob = await c.convertToBlob({ type, quality: j.quality / 100 });
  setProg(j, 0.9);
  const ext = target === 'jpg' ? 'jpg' : target;
  const name = baseOf(j.file.name) + (j.target === 'compress' ? ' (compressed)' : '') + '.' + ext;
  return kern.call('convert-save', name, new Uint8Array(await blob.arrayBuffer()));
}
function hasAlpha(g, w, h) {
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 40000)));
  const d = g.getImageData(0, 0, w, h).data;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) if (d[(y * w + x) * 4 + 3] < 250) return true;
  return false;
}

// PDF -> one image per page (PDF.js, the PDF engine of Firefox)
let pdfjs = null;
async function convertPdf(j) {
  if (!pdfjs) {
    pdfjs = await import('kernel://convert/vendor/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = 'kernel://convert/vendor/pdf.worker.min.mjs';
  }
  const task = pdfjs.getDocument({ data: new Uint8Array(await j.file.arrayBuffer()), isEvalSupported: false });
  const doc = await task.promise;
  const folder = baseOf(j.file.name) + ' (pages)';
  const type = j.target === 'jpg' ? 'image/jpeg' : 'image/png';
  let first = '';
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: j.scale });
    const c = document.createElement('canvas'); c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    const blob = await new Promise(r => c.toBlob(r, type, 0.92));
    const res = await kern.call('convert-save', `${baseOf(j.file.name)} – page ${String(n).padStart(String(doc.numPages).length, '0')}.${j.target}`, new Uint8Array(await blob.arrayBuffer()), folder);
    if (!first) first = res.path;
    page.cleanup();
    setProg(j, n / doc.numPages); setMeta(j, `Page ${n} of ${doc.numPages} …`);
  }
  const pages = doc.numPages;
  try { await task.destroy(); } catch {}
  return { path: first, pages };
}

// FFmpeg (once)
async function installFfmpeg() {
  const b = $('#ffinstall'); b.disabled = true; b.textContent = 'Installing …';
  try { await kern.call('convert-ffmpeg'); tools.ffmpeg = true; $('#ffnote').textContent = 'Installed.'; }
  catch (e) { $('#ffnote').textContent = 'Installation failed: ' + String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
  finally { b.disabled = false; b.textContent = 'Install FFmpeg'; update(); }
}
$('#ffinstall').onclick = installFfmpeg;

kern.call('convert-tools').then(t => { tools = t; where(); update(); });

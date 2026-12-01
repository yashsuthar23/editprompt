/* EditPrompt Object Eraser — AI mode (LaMa inpainting, runs 100% in your browser via ONNX Runtime Web).
 * - Downloads the model once (cached in Cache Storage), then removes the selected object only.
 * - Works at native resolution: the selection is split into ~300px tiles, each inpainted in a 512px window that is
 *   NOT resampled (so textures stay sharp). Huge selections are processed at a reduced scale and merged back.
 * - Pixels outside the selection are never changed. A soft edge + matching film grain hide the seam.
 * - Reports real progress: model download bytes, then tile-by-tile.
 * Model: Carve/LaMa-ONNX (Big-LaMa, 512x512). Place a copy at /models/lama_fp32.onnx to self-host it.
 * On any failure the message carries aiFailed so the page can fall back to the built-in eraser.
 */
'use strict';
const MODEL_URLS = ['/models/lama_fp32.onnx', 'https://huggingface.co/Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx'];
const ORT_BASES = ['https://cdn.jsdelivr.net/npm/onnxruntime-web@1.17.3/dist/', 'https://unpkg.com/onnxruntime-web@1.17.3/dist/'];
const SIZE = 512, TILE = 300, MAX_TILES = 12;
let session = null;
const post = (id, o) => self.postMessage(Object.assign({ id }, o));

function loadOrt() {
  if (self.ort) return;
  let last;
  for (const base of ORT_BASES) {
    try { importScripts(base + 'ort.min.js'); self.ort.env.wasm.wasmPaths = base; self.ort.env.wasm.numThreads = 1; self.ort.env.wasm.proxy = false; return; }
    catch (e) { last = e; }
  }
  throw last || new Error('ONNX runtime could not be loaded');
}

async function fetchModel(id) {
  const cache = self.caches ? await self.caches.open('ep-inpaint-v1').catch(() => null) : null;
  let last;
  for (const url of MODEL_URLS) {
    try {
      if (cache) { const hit = await cache.match(url); if (hit) { post(id, { type: 'progress', pct: 54, label: 'Loading cached AI model...' }); return new Uint8Array(await hit.arrayBuffer()); } }
      const ctl = new AbortController(); let idle;
      const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctl.abort(), 30000); };
      bump();
      const res = await fetch(url, { signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const total = Number(res.headers.get('content-length')) || 208e6;
      const reader = res.body.getReader(); const chunks = []; let got = 0;
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        chunks.push(value); got += value.length; bump();
        post(id, { type: 'progress', pct: Math.min(54, got / total * 54), label: `Downloading AI model (first time only)... ${Math.round(got / 1048576)} MB` });
      }
      clearTimeout(idle);
      if (got < 5e6) throw new Error('Model file looks incomplete');
      const out = new Uint8Array(got); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
      if (cache) { try { await cache.put(url, new Response(out)); } catch (e) { /* storage full: fine */ } }
      return out;
    } catch (e) { last = e; }
  }
  throw last || new Error('Model download failed');
}

/* ---------- small image helpers ---------- */
function dilate(bin, w, h, iters) {
  let cur = bin;
  for (let it = 0; it < iters; it++) {
    const nxt = cur.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x; if (cur[p]) continue;
      if ((x > 0 && cur[p - 1]) || (x < w - 1 && cur[p + 1]) || (y > 0 && cur[p - w]) || (y < h - 1 && cur[p + w]) ||
          (x > 0 && y > 0 && cur[p - w - 1]) || (x < w - 1 && y > 0 && cur[p - w + 1]) || (x > 0 && y < h - 1 && cur[p + w - 1]) || (x < w - 1 && y < h - 1 && cur[p + w + 1])) nxt[p] = 1;
    }
    cur = nxt;
  }
  return cur;
}
function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h), n = 2 * r + 1;
  for (let y = 0; y < h; y++) { let s = 0; for (let x = -r; x <= r; x++) s += src[y * w + Math.min(w - 1, Math.max(0, x))]; for (let x = 0; x < w; x++) { tmp[y * w + x] = s / n; s += src[y * w + Math.min(w - 1, x + r + 1)] - src[y * w + Math.max(0, x - r)]; } }
  for (let x = 0; x < w; x++) { let s = 0; for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]; for (let y = 0; y < h; y++) { out[y * w + x] = s / n; s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x]; } }
  return out;
}
function areaDown(src, w, h, nw, nh, ch) {
  const out = new Float32Array(nw * nh * ch);
  for (let dy = 0; dy < nh; dy++) {
    const y0 = Math.floor(dy * h / nh), y1 = Math.max(y0 + 1, Math.floor((dy + 1) * h / nh));
    for (let dx = 0; dx < nw; dx++) {
      const x0 = Math.floor(dx * w / nw), x1 = Math.max(x0 + 1, Math.floor((dx + 1) * w / nw));
      for (let c = 0; c < ch; c++) { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += src[(y * w + x) * ch + c]; n++; } out[(dy * nw + dx) * ch + c] = s / n; }
    }
  }
  return out;
}
function bilinearUp(src, w, h, nw, nh, ch) {
  const out = new Float32Array(nw * nh * ch);
  for (let y = 0; y < nh; y++) {
    const fy = Math.min(h - 1, Math.max(0, (y + 0.5) * h / nh - 0.5)), y0 = Math.floor(fy), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < nw; x++) {
      const fx = Math.min(w - 1, Math.max(0, (x + 0.5) * w / nw - 0.5)), x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      for (let c = 0; c < ch; c++) {
        const a = src[(y0 * w + x0) * ch + c], b = src[(y0 * w + x1) * ch + c], d = src[(y1 * w + x0) * ch + c], e = src[(y1 * w + x1) * ch + c];
        out[(y * nw + x) * ch + c] = (a * (1 - tx) + b * tx) * (1 - ty) + (d * (1 - tx) + e * tx) * ty;
      }
    }
  }
  return out;
}
function resizeRGBA(rgba, w, h, nw, nh) { // via OffscreenCanvas (high quality)
  const a = new OffscreenCanvas(w, h); a.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  const b = new OffscreenCanvas(nw, nh), g = b.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(a, 0, 0, w, h, 0, 0, nw, nh);
  return g.getImageData(0, 0, nw, nh).data;
}

async function run(d) {
  const { id, width: W, height: H } = d;
  const fail = m => { const e = new Error(m); e.aiFailed = true; throw e; };
  if (typeof OffscreenCanvas === 'undefined') fail('this browser does not support OffscreenCanvas');
  const I = new Uint8ClampedArray(d.imageBuffer), mk = new Uint8ClampedArray(d.maskBuffer);
  const M = new Uint8Array(W * H); let minx = W, miny = H, maxx = -1, maxy = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const p = y * W + x; if (mk[p * 4 + 3] > 40) { M[p] = 1; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y; } }
  if (maxx < 0) throw new Error('Select the object first (paint over it or draw a rectangle), then click Remove object.');
  post(id, { type: 'progress', pct: 1, label: 'Preparing AI engine...' });
  if (!session) {
    try { loadOrt(); } catch (e) { fail('AI runtime could not load (' + (e.message || e) + ')'); }
    let bytes; try { bytes = await fetchModel(id); } catch (e) { fail('model download failed (' + (e.message || e) + ')'); }
    post(id, { type: 'progress', pct: 56, label: 'Starting AI engine...' });
    try { session = await self.ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }); }
    catch (e) { fail('AI engine could not start (' + (e.message || e) + ')'); }
  }

  // --- plan: native-resolution tiles; shrink only when the selection is huge ---
  const bw = maxx - minx + 1, bh = maxy - miny + 1;
  let s = 1, nx = Math.ceil(bw / TILE), ny = Math.ceil(bh / TILE);
  if (nx * ny > 9) s = Math.max(0.15, Math.sqrt(9 / (nx * ny)));
  let PW = W, PH = H, P, PM;
  if (s < 1) {
    PW = Math.max(64, Math.round(W * s)); PH = Math.max(64, Math.round(H * s));
    const f = areaDown(I, W, H, PW, PH, 4); P = new Uint8ClampedArray(PW * PH * 4); for (let i = 0; i < f.length; i++) P[i] = f[i];
    const mf = areaDown(M, W, H, PW, PH, 1); PM = new Uint8Array(PW * PH); for (let i = 0; i < PM.length; i++) PM[i] = mf[i] > 0.25 ? 1 : 0;
  } else { P = new Uint8ClampedArray(I); PM = M.slice(); }
  let px0 = PW, py0 = PH, px1 = -1, py1 = -1;
  for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) if (PM[y * PW + x]) { if (x < px0) px0 = x; if (x > px1) px1 = x; if (y < py0) py0 = y; if (y > py1) py1 = y; }
  const Mdil = dilate(PM, PW, PH, 2), Af = new Float32Array(PW * PH); for (let p = 0; p < Af.length; p++) Af[p] = Mdil[p];
  const A = boxBlur(Af, PW, PH, 2);
  const tiles = [];
  for (let ty = py0; ty <= py1; ty += TILE) for (let tx = px0; tx <= px1; tx += TILE) {
    const r = { x0: tx, y0: ty, x1: Math.min(tx + TILE, px1 + 1), y1: Math.min(ty + TILE, py1 + 1) }; let has = false;
    for (let y = r.y0; y < r.y1 && !has; y++) for (let x = r.x0; x < r.x1; x++) if (PM[y * PW + x]) { has = true; break; }
    if (has) tiles.push(r);
  }
  const N = tiles.length, committed = new Uint8Array(PW * PH), names = session.inputNames;
  const iName = names.find(n => /img|image/i.test(n)) || names[0], mName = names.find(n => /mask/i.test(n)) || names[1];
  const AREA = SIZE * SIZE;

  for (let k = 0; k < N; k++) {
    const r = tiles[k], from = 58 + (k / N) * 40, to = 58 + ((k + 1) / N) * 40;
    post(id, { type: 'stage', stage: 'infer', from: from, to: to, tile: k + 1, tiles: N, watchMs: 300000 });
    const ww = Math.min(SIZE, PW), wh = Math.min(SIZE, PH);
    const wx0 = Math.min(PW - ww, Math.max(0, Math.round((r.x0 + r.x1) / 2 - ww / 2))), wy0 = Math.min(PH - wh, Math.max(0, Math.round((r.y0 + r.y1) / 2 - wh / 2)));
    const win = new Uint8ClampedArray(ww * wh * 4), wm = new Uint8Array(ww * wh);
    for (let y = 0; y < wh; y++) for (let x = 0; x < ww; x++) { const sP = (wy0 + y) * PW + wx0 + x, o = y * ww + x; win[o * 4] = P[sP * 4]; win[o * 4 + 1] = P[sP * 4 + 1]; win[o * 4 + 2] = P[sP * 4 + 2]; win[o * 4 + 3] = 255; wm[o] = PM[sP]; }
    let in512 = win, m512 = wm;
    if (ww !== SIZE || wh !== SIZE) { in512 = resizeRGBA(win, ww, wh, SIZE, SIZE); const mrgba = new Uint8ClampedArray(ww * wh * 4); for (let i = 0; i < wm.length; i++) mrgba[i * 4 + 3] = wm[i] ? 255 : 0; const mr = resizeRGBA(mrgba, ww, wh, SIZE, SIZE); m512 = new Uint8Array(AREA); for (let i = 0; i < AREA; i++) m512[i] = mr[i * 4 + 3] > 90 ? 1 : 0; }
    const md = dilate(m512, SIZE, SIZE, 3), imgT = new Float32Array(3 * AREA), mT = new Float32Array(AREA);
    for (let p = 0; p < AREA; p++) { const z = md[p] ? 0 : 1; imgT[p] = in512[p * 4] / 255 * z; imgT[AREA + p] = in512[p * 4 + 1] / 255 * z; imgT[2 * AREA + p] = in512[p * 4 + 2] / 255 * z; mT[p] = md[p]; }
    const feeds = {}; feeds[iName] = new self.ort.Tensor('float32', imgT, [1, 3, SIZE, SIZE]); feeds[mName] = new self.ort.Tensor('float32', mT, [1, 1, SIZE, SIZE]);
    let outT; try { const res = await session.run(feeds); outT = res[session.outputNames[0]]; } catch (e) { session = null; fail('AI inference failed (' + (e.message || e) + ')'); }
    const od = outT.data, dims = outT.dims || [1, 3, SIZE, SIZE], nhwc = dims.length === 4 && dims[3] === 3;
    let mx = 0; for (let i = 0; i < od.length; i += 97) if (od[i] > mx) mx = od[i];
    const sc = mx <= 1.5 ? 255 : 1, ores = new Uint8ClampedArray(AREA * 4);
    for (let p = 0; p < AREA; p++) { ores[p * 4] = (nhwc ? od[p * 3] : od[p]) * sc; ores[p * 4 + 1] = (nhwc ? od[p * 3 + 1] : od[AREA + p]) * sc; ores[p * 4 + 2] = (nhwc ? od[p * 3 + 2] : od[2 * AREA + p]) * sc; ores[p * 4 + 3] = 255; }
    const ai = (ww === SIZE && wh === SIZE) ? ores : resizeRGBA(ores, SIZE, SIZE, ww, wh);
    // commit: the tile's own pixels (+3px rim) that belong to the soft selection mask
    const ex0 = Math.max(wx0, r.x0 - 3), ey0 = Math.max(wy0, r.y0 - 3), ex1 = Math.min(wx0 + ww, r.x1 + 3), ey1 = Math.min(wy0 + wh, r.y1 + 3);
    for (let y = ey0; y < ey1; y++) for (let x = ex0; x < ex1; x++) {
      const p = y * PW + x; if (committed[p]) continue; const a = A[p]; if (a <= 0.001) continue; const q = ((y - wy0) * ww + (x - wx0)) * 4;
      P[p * 4] = P[p * 4] * (1 - a) + ai[q] * a; P[p * 4 + 1] = P[p * 4 + 1] * (1 - a) + ai[q + 1] * a; P[p * 4 + 2] = P[p * 4 + 2] * (1 - a) + ai[q + 2] * a; P[p * 4 + 3] = 255;
      committed[p] = 1; PM[p] = 0;
    }
    post(id, { type: 'progress', pct: to, label: N > 1 ? `Removing object... part ${k + 1} of ${N} done` : 'Finishing...' });
  }

  // --- assemble at the original resolution ---
  post(id, { type: 'progress', pct: 99, label: 'Blending into the photo...' });
  const out = new Uint8ClampedArray(I), alpha = new Uint8ClampedArray(W * H);
  let fill = null, Afull = null;
  if (s < 1) { fill = bilinearUp(P, PW, PH, W, H, 4); Afull = bilinearUp(A, PW, PH, W, H, 1); }
  // film grain matched to the area around the selection (keeps the fill from looking plastic)
  let sum = 0, cnt = 0; const lum = i => 0.299 * I[i] + 0.587 * I[i + 1] + 0.114 * I[i + 2];
  for (let y = Math.max(2, miny - 40); y < Math.min(H - 2, maxy + 40); y += 2) for (let x = Math.max(2, minx - 40); x < Math.min(W - 2, maxx + 40); x += 2) {
    if (x >= minx - 6 && x <= maxx + 6 && y >= miny - 6 && y <= maxy + 6) continue; const o = (y * W + x) * 4; let m = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) m += lum(((y + dy) * W + x + dx) * 4);
    const rr = lum(o) - m / 9; sum += rr * rr; cnt++;
  }
  const sigma = Math.min(10, cnt ? Math.sqrt(sum / cnt) * 0.8 : 0); let seed = 99;
  const gauss = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; const u = seed / 4294967296; seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.sqrt(-2 * Math.log(u + 1e-9)) * Math.cos(2 * Math.PI * seed / 4294967296); };
  for (let p = 0; p < W * H; p++) {
    const a = s < 1 ? Afull[p] : A[p]; if (a <= 0.001) continue; const n = gauss() * sigma * a;
    if (s < 1) { for (let c = 0; c < 3; c++) out[p * 4 + c] = I[p * 4 + c] * (1 - a) + (fill[p * 4 + c] + n) * a; }
    else { for (let c = 0; c < 3; c++) out[p * 4 + c] = P[p * 4 + c] + n; }
    out[p * 4 + 3] = 255; alpha[p] = Math.round(Math.min(1, a) * 255);
  }
  self.postMessage({ id, type: 'done', output: out.buffer, alpha: alpha.buffer, engine: 'ai', tiles: N, scale: s }, [out.buffer, alpha.buffer]);
}

self.onmessage = async event => {
  try { await run(event.data); }
  catch (error) { self.postMessage({ id: event.data.id, type: 'error', message: error && error.message ? error.message : String(error), aiFailed: !!(error && error.aiFailed) }); }
};

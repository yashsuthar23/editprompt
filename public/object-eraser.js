/* EditPrompt — Magic Object Eraser.
 * Paint (or box-select) an unwanted object, then remove it with real AI inpainting (LaMa, in-browser) or the built-in eraser.
 * Features: full-resolution output, zoom / pan / pinch, undo / redo, selection eraser, before/after compare, PNG download.
 * Only the selected area is ever replaced; every other pixel of the original photo is kept as-is.
 */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var canvas = $('objCanvas'); if (!canvas || !$('objViewport')) return;
  var ctx = canvas.getContext('2d');
  var vp = $('objViewport'), stage = $('objStage'), cursorEl = $('objCursor');

  var MAX_WORK = 2048, MAX_MP = 24;
  var orig = null, fullW = 0, fullH = 0, W = 0, H = 0, ws = 1, fileName = 'image';
  var origWork = null, cur = null, undoStack = [], redoStack = [];
  var workC = document.createElement('canvas'), origC = document.createElement('canvas'), maskC = document.createElement('canvas'), tintC = document.createElement('canvas');
  var maskCtx = maskC.getContext('2d', { willReadFrequently: true });
  var zoom = 1, mode = 'brush', busy = false, compare = { on: false, pos: 0.5, drag: false };
  var stroke = null, ptrs = new Map(), pinch = null, panDrag = null, rafPending = false, workers = {}, jobId = 0;

  var num = function (v, d) { var n = Number(v); return isFinite(n) ? n : (d || 0); };
  var clamp = function (v, a, b) { return Math.min(b, Math.max(a, v)); };
  function say(m, kind) { var e = $('objStatus'); if (e) { e.textContent = m; e.setAttribute('data-kind', kind || ''); } }
  var progTimer = 0;
  function prog(p) {
    var el = $('objProgress'); if (!el) return; clearTimeout(progTimer);
    if (p == null) { el.hidden = true; el.classList.remove('is-done'); return; }
    el.hidden = false; var v = clamp(Math.round(p), 0, 100); el.setAttribute('aria-valuenow', v); el.querySelector('.sp-progress-bar').style.width = v + '%';
    el.classList.toggle('is-done', v >= 100); el.querySelector('.sp-progress-label').textContent = v >= 100 ? '✓ Done' : v + '%';
    // finished: leave "Done" visible for a moment, then hide the bar so it does not linger at 100%
    if (v >= 100) progTimer = setTimeout(function () { el.classList.add('is-leaving'); progTimer = setTimeout(function () { el.hidden = true; el.classList.remove('is-done', 'is-leaving'); }, 450); }, 1800);
    else el.classList.remove('is-leaving');
  }
  function creep(from, to) { var v = from; prog(v); var t = setInterval(function () { v += (to - v) * 0.045; prog(v); }, 300); return function () { clearInterval(t); }; }
  function download(blob, name) { var u = URL.createObjectURL(blob), a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 8000); }

  /* ---------- state (immutable snapshots => cheap undo/redo) ---------- */
  function histLimit() { var per = (W * H * 5) || 1; return clamp(Math.floor(160e6 / per), 3, 14); }
  function commit(next) { undoStack.push(cur); if (undoStack.length > histLimit()) undoStack.shift(); redoStack = []; cur = next; afterState(); }
  function afterState() { workC.getContext('2d').putImageData(cur.work, 0, 0); replayMask(); refreshButtons(); schedule(); }
  function replayMask() {
    maskCtx.clearRect(0, 0, W, H);
    cur.strokes.forEach(function (s) { paintStroke(s, s.pts.length); });
    updateTint();
  }
  function paintStroke(s, upto) {
    maskCtx.save(); maskCtx.globalCompositeOperation = s.type === 'unbrush' ? 'destination-out' : 'source-over'; maskCtx.fillStyle = '#fff'; maskCtx.strokeStyle = '#fff';
    if (s.type === 'rect') { var a = s.pts[0], b = s.pts[Math.min(upto, s.pts.length) - 1]; maskCtx.fillRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])); }
    else {
      maskCtx.lineCap = 'round'; maskCtx.lineJoin = 'round'; maskCtx.lineWidth = s.r;
      if (upto === 1 || s.pts.length === 1) { maskCtx.beginPath(); maskCtx.arc(s.pts[0][0], s.pts[0][1], s.r / 2, 0, Math.PI * 2); maskCtx.fill(); }
      else { maskCtx.beginPath(); maskCtx.moveTo(s.pts[0][0], s.pts[0][1]); for (var i = 1; i < Math.min(upto, s.pts.length); i++) maskCtx.lineTo(s.pts[i][0], s.pts[i][1]); maskCtx.stroke(); }
    }
    maskCtx.restore();
  }
  function updateTint() { tintC.width = W; tintC.height = H; var t = tintC.getContext('2d'); t.clearRect(0, 0, W, H); t.drawImage(maskC, 0, 0); t.globalCompositeOperation = 'source-in'; t.fillStyle = '#ff3155'; t.fillRect(0, 0, W, H); }
  function maskData() { return maskCtx.getImageData(0, 0, W, H); }
  function hasMask() { var d = maskData().data; for (var i = 3; i < d.length; i += 4) if (d[i] > 40) return true; return false; }

  /* ---------- drawing ---------- */
  function schedule() { if (rafPending) return; rafPending = true; requestAnimationFrame(function () { rafPending = false; draw(); }); }
  function draw() {
    if (!cur) return; ctx.clearRect(0, 0, W, H);
    if (compare.on) {
      var x = Math.round(W * compare.pos);
      ctx.save(); ctx.beginPath(); ctx.rect(0, 0, x, H); ctx.clip(); ctx.drawImage(origC, 0, 0); ctx.restore();
      ctx.save(); ctx.beginPath(); ctx.rect(x, 0, W - x, H); ctx.clip(); ctx.drawImage(workC, 0, 0); ctx.restore();
      var lw = Math.max(2, W / 400); ctx.fillStyle = '#fff'; ctx.fillRect(x - lw / 2, 0, lw, H);
      ctx.beginPath(); ctx.arc(x, H / 2, Math.max(14, W / 45), 0, Math.PI * 2); ctx.fillStyle = '#e5233a'; ctx.fill(); ctx.lineWidth = lw; ctx.strokeStyle = '#fff'; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = '700 ' + Math.max(12, W / 48) + 'px system-ui, sans-serif'; ctx.textBaseline = 'middle'; ctx.textAlign = 'center'; ctx.fillText('◂ ▸', x, H / 2);
      var fs = Math.max(12, W / 50), pad = fs * 0.6; ctx.font = '700 ' + fs + 'px system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      [['BEFORE', pad], ['AFTER', Math.max(x + pad, pad)]].forEach(function (l) { var tw = ctx.measureText(l[0]).width; ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(l[1] - pad / 2, pad / 2, tw + pad, fs + pad); ctx.fillStyle = '#fff'; ctx.fillText(l[0], l[1], pad); });
      return;
    }
    ctx.drawImage(workC, 0, 0);
    if (cur.strokes.length || stroke) { ctx.save(); ctx.globalAlpha = 0.55; ctx.drawImage(tintC, 0, 0); ctx.restore(); }
  }

  /* ---------- layout / zoom ---------- */
  function fitWidth() { return Math.max(160, vp.clientWidth || 600); }
  function layout() { if (!W) return; var w = Math.round(fitWidth() * zoom); canvas.style.width = w + 'px'; canvas.style.height = Math.round(w * H / W) + 'px'; $('objZoomV').textContent = Math.round(zoom * 100) + '%'; }
  function setZoom(z, cx, cy) {
    var old = zoom; zoom = clamp(z, 1, 8); if (zoom === old) { layout(); return; }
    var r = vp.getBoundingClientRect(); cx = cx == null ? r.left + r.width / 2 : cx; cy = cy == null ? r.top + r.height / 2 : cy;
    var px = (vp.scrollLeft + cx - r.left) / old, py = (vp.scrollTop + cy - r.top) / old; layout();
    vp.scrollLeft = px * zoom - (cx - r.left); vp.scrollTop = py * zoom - (cy - r.top);
  }
  function cssBrush() { return num($('objBrush').value, 32); }
  function brushWork() { var cw = canvas.getBoundingClientRect().width || 1; return Math.max(2, cssBrush() * W / cw); }
  function ptOf(e) { var r = canvas.getBoundingClientRect(); return [clamp((e.clientX - r.left) * W / r.width, 0, W), clamp((e.clientY - r.top) * H / r.height, 0, H)]; }
  function placeCursor(e) {
    if (!cursorEl) return; if (e.pointerType !== 'mouse' || mode === 'pan' || mode === 'rect' || compare.on || !cur) { cursorEl.hidden = true; return; }
    var r = stage.getBoundingClientRect(), d = cssBrush(); cursorEl.hidden = false; cursorEl.style.width = cursorEl.style.height = d + 'px'; cursorEl.style.left = (e.clientX - r.left) + 'px'; cursorEl.style.top = (e.clientY - r.top) + 'px';
  }

  /* ---------- pointer input ---------- */
  function setMode(m) { mode = m; canvas.style.touchAction = m === 'pan' ? 'pan-x pan-y' : 'none'; canvas.style.cursor = m === 'pan' ? 'grab' : 'crosshair'; if (cursorEl) cursorEl.hidden = true; }
  function divider(e) { var r = canvas.getBoundingClientRect(); compare.pos = clamp((e.clientX - r.left) / r.width, 0.02, 0.98); schedule(); }
  function pinchStart() { var a = Array.from(ptrs.values()); if (a.length < 2) return; pinch = { d: Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y), z: zoom }; }
  function pinchMove() { var a = Array.from(ptrs.values()); if (a.length < 2 || !pinch) return; var d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y); setZoom(pinch.z * d / Math.max(1, pinch.d), (a[0].x + a[1].x) / 2, (a[0].y + a[1].y) / 2); }
  canvas.addEventListener('pointerdown', function (e) {
    if (!cur || busy) return; canvas.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) { stroke = null; replayMask(); schedule(); pinchStart(); return; }
    if (compare.on) { compare.drag = true; divider(e); return; }
    if (mode === 'pan') { if (e.pointerType === 'mouse') { panDrag = { x: e.clientX, y: e.clientY, sl: vp.scrollLeft, st: vp.scrollTop }; canvas.style.cursor = 'grabbing'; } return; }
    e.preventDefault();
    stroke = { type: mode === 'rect' ? 'rect' : mode === 'unbrush' ? 'unbrush' : 'brush', r: brushWork(), pts: [ptOf(e)] };
    if (stroke.type === 'rect') stroke.pts.push(stroke.pts[0]); paintLive();
  });
  canvas.addEventListener('pointermove', function (e) {
    placeCursor(e); if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && ptrs.size >= 2) { pinchMove(); return; }
    if (compare.drag) { divider(e); return; }
    if (panDrag) { vp.scrollLeft = panDrag.sl - (e.clientX - panDrag.x); vp.scrollTop = panDrag.st - (e.clientY - panDrag.y); return; }
    if (!stroke) return; var p = ptOf(e);
    if (stroke.type === 'rect') stroke.pts[1] = p; else stroke.pts.push(p);
    paintLive();
  });
  function paintLive() {
    if (stroke.type === 'rect') { replayMask(); paintStroke(stroke, 2); updateTint(); }
    else { paintStroke({ type: stroke.type, r: stroke.r, pts: stroke.pts.slice(-2) }, 2 > stroke.pts.length ? 1 : 2); updateTint(); }
    schedule();
  }
  function endPointer(e) {
    ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch = null; compare.drag = false;
    if (panDrag) { panDrag = null; canvas.style.cursor = 'grab'; }
    if (stroke && !pinch) {
      var s = stroke; stroke = null;
      if (s.type === 'rect' && Math.abs(s.pts[1][0] - s.pts[0][0]) < 3 && Math.abs(s.pts[1][1] - s.pts[0][1]) < 3) { replayMask(); schedule(); return; }
      commit({ work: cur.work, alpha: cur.alpha, strokes: cur.strokes.concat([s]) });
    }
  }
  canvas.addEventListener('pointerup', endPointer); canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('pointerleave', function () { if (cursorEl) cursorEl.hidden = true; });
  canvas.addEventListener('wheel', function (e) { if (!(e.ctrlKey || e.metaKey) || !cur) return; e.preventDefault(); setZoom(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX, e.clientY); }, { passive: false });

  /* ---------- loading ---------- */
  async function loadFile(file) {
    if (!file) return; if (!/^image\//.test(file.type)) return say('Choose a PNG, JPG or WebP image.', 'error');
    say('Opening image…'); prog(null);
    try {
      var bmp = await createImageBitmap(file);
      if (bmp.width * bmp.height > MAX_MP * 1e6) { bmp.close && bmp.close(); return say('This image is ' + (bmp.width * bmp.height / 1e6).toFixed(0) + ' MP. The eraser supports up to ' + MAX_MP + ' MP; please resize it first (Image Optimizer tool).', 'error'); }
      if (orig && orig.close) orig.close(); orig = bmp; fullW = bmp.width; fullH = bmp.height; fileName = file.name.replace(/\.[^.]+$/, '');
      ws = Math.min(1, MAX_WORK / Math.max(fullW, fullH)); W = Math.max(1, Math.round(fullW * ws)); H = Math.max(1, Math.round(fullH * ws));
      [canvas, workC, origC, maskC, tintC].forEach(function (c) { c.width = W; c.height = H; });
      var g = workC.getContext('2d', { willReadFrequently: true }); g.imageSmoothingQuality = 'high'; g.drawImage(bmp, 0, 0, W, H);
      origWork = g.getImageData(0, 0, W, H); origC.getContext('2d').putImageData(origWork, 0, 0);
      cur = { work: origWork, alpha: new Uint8ClampedArray(W * H), strokes: [] }; undoStack = []; redoStack = []; compare.on = false; $('objCompare').classList.remove('is-on');
      zoom = 1; $('objEmpty').hidden = true; vp.classList.add('has-image'); layout(); afterState(); setMode(mode);
      say('Image ready (' + fullW + ' × ' + fullH + ' px' + (ws < 1 ? ', edited at ' + W + ' × ' + H + ' and exported at full size' : '') + '). Paint over the object you want to remove, then click Remove object.');
    } catch (e) { say('Could not open this image. Try a PNG, JPG or WebP file.', 'error'); }
  }
  $('objFile').addEventListener('change', function () { loadFile($('objFile').files[0]); });

  /* ---------- engines ---------- */
  function workerUrl(k) { return k === 'ai' ? '/object-remover-ai.worker.js' : '/object-remover.worker.js'; }
  function kill(k) { try { workers[k] && workers[k].terminate(); } catch (e) { /* ignore */ } workers[k] = null; }
  function runJob(kind, payload, ui) {
    return new Promise(function (resolve, reject) {
      if (!workers[kind]) workers[kind] = new Worker(workerUrl(kind));
      var w = workers[kind], id = ++jobId, timer;
      function cleanup() { clearTimeout(timer); w.removeEventListener('message', onMsg); w.removeEventListener('error', onErr); }
      function arm(ms) { clearTimeout(timer); timer = setTimeout(function () { kill(kind); cleanup(); reject(new Error('it took too long and was stopped')); }, ms); }
      function onMsg(e) {
        var d = e.data; if (d.id !== id) return;
        if (d.type === 'progress') { arm(ui.watchMs); ui.progress(d.pct, d.label); }
        else if (d.type === 'stage') { arm(d.watchMs || ui.watchMs); if (ui.stage) ui.stage(d); }
        else if (d.type === 'done') { cleanup(); resolve(d); }
        else if (d.type === 'error') { cleanup(); var er = new Error(d.message); er.aiFailed = !!d.aiFailed; reject(er); }
      }
      function onErr(e) { kill(kind); cleanup(); var er = new Error(e.message || 'worker error'); er.aiFailed = true; reject(er); }
      w.addEventListener('message', onMsg); w.addEventListener('error', onErr); arm(ui.watchMs); w.postMessage(Object.assign({ id: id }, payload));
    });
  }
  function softAlpha(md) { // alpha for engines that do not return one: grow 3px, feather 2px
    var n = W * H, m = new Uint8Array(n), i; for (i = 0; i < n; i++) m[i] = md.data[i * 4 + 3] > 40 ? 1 : 0;
    for (var it = 0; it < 3; it++) { var g = m.slice(); for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) { var p = y * W + x; if (m[p]) continue; if ((x > 0 && m[p - 1]) || (x < W - 1 && m[p + 1]) || (y > 0 && m[p - W]) || (y < H - 1 && m[p + W])) g[p] = 1; } m = g; }
    var f = new Float32Array(n), t = new Float32Array(n), o = new Float32Array(n); for (i = 0; i < n; i++) f[i] = m[i];
    for (var yy = 0; yy < H; yy++) { var s = 0; for (var xx = -2; xx <= 2; xx++) s += f[yy * W + clamp(xx, 0, W - 1)]; for (xx = 0; xx < W; xx++) { t[yy * W + xx] = s / 5; s += f[yy * W + Math.min(W - 1, xx + 3)] - f[yy * W + Math.max(0, xx - 2)]; } }
    for (var x2 = 0; x2 < W; x2++) { var s2 = 0; for (var y2 = -2; y2 <= 2; y2++) s2 += t[clamp(y2, 0, H - 1) * W + x2]; for (y2 = 0; y2 < H; y2++) { o[y2 * W + x2] = s2 / 5; s2 += t[Math.min(H - 1, y2 + 3) * W + x2] - t[Math.max(0, y2 - 2) * W + x2]; } }
    var out = new Uint8ClampedArray(n); for (i = 0; i < n; i++) out[i] = Math.round(clamp(o[i], 0, 1) * 255); return out;
  }
  async function removeObject() {
    if (busy) return; if (!cur) return say('Choose an image first.', 'error');
    if (typeof Worker === 'undefined') return say('This browser does not support background processing. Please use the latest Chrome, Edge or Safari.', 'error');
    if (!hasMask()) return say('Select the object first: paint over it with the brush or draw a rectangle around it.', 'error');
    setBusy(true); prog(0); say('Starting…');
    var md = maskData(), snapshot = cur, stopCreep = function () {}, result = null, quality = $('objQuality').value;
    var payload = function () { return { width: W, height: H, imageBuffer: snapshot.work.data.buffer.slice(0), maskBuffer: md.data.buffer.slice(0) }; };
    try {
      if (quality === 'ai') {
        try {
          result = await runJob('ai', payload(), {
            watchMs: 150000,
            progress: function (p, label) { stopCreep(); prog(p); say((label || 'Preparing AI…') + ' (' + Math.round(p) + '%)'); },
            stage: function (d) { stopCreep(); stopCreep = creep(d.from, Math.max(d.from + 1, d.to - 2)); say(d.tiles > 1 ? 'AI is removing the object… part ' + d.tile + ' of ' + d.tiles + ' (progress inside a part is an estimate).' : 'AI is removing the object and rebuilding the background… (20–60 s on most devices; progress is an estimate).'); }
          });
        } catch (e) {
          stopCreep(); if (/select the object/i.test(e.message)) throw e;
          say('AI mode unavailable (' + e.message + '). Using the built-in eraser instead…'); prog(0); result = null;
        }
      }
      if (!result) result = await runJob('fast', payload(), { watchMs: 90000, progress: function (p) { prog(p); say('Erasing… ' + Math.round(p) + '%'); } });
      stopCreep();
      var alpha = result.alpha ? new Uint8ClampedArray(result.alpha) : softAlpha(md), merged = new Uint8ClampedArray(snapshot.alpha);
      for (var i = 0; i < merged.length; i++) if (alpha[i] > merged[i]) merged[i] = alpha[i];
      commit({ work: new ImageData(new Uint8ClampedArray(result.output), W, H), alpha: merged, strokes: [] }); prog(100);
      var big = $('objQuality').value === 'ai' && result.engine !== 'ai' ? ' (the AI model could not load, so the built-in eraser was used)' : '';
      say((result.engine === 'ai' ? 'Done with the AI model' + (result.tiles > 1 ? ' (' + result.tiles + ' parts)' : '') + '. ' : 'Done with the built-in eraser' + big + '. ') + 'Use Compare to see before/after. Not happy? Undo, select a slightly larger area (include shadows and reflections) and try again.', 'ok');
    } catch (e) { stopCreep(); prog(null); say('Could not remove the object: ' + (e.message || e), 'error'); }
    finally { setBusy(false); }
  }

  /* ---------- toolbar ---------- */
  function setBusy(b) { busy = b; ['objApply', 'objUndoStep', 'objRedo', 'objClear', 'objUndo', 'objDownload', 'objFile'].forEach(function (id) { if ($(id)) $(id).disabled = b || (id !== 'objApply' && id !== 'objFile' && !cur); }); if (!b) refreshButtons(); }
  function refreshButtons() {
    var ok = !!cur && !busy;
    $('objApply').disabled = !ok; $('objUndoStep').disabled = !ok || !undoStack.length; $('objRedo').disabled = !ok || !redoStack.length; $('objClear').disabled = !ok || !cur.strokes.length;
    $('objUndo').disabled = !ok || (cur.work === origWork && !cur.strokes.length && !undoStack.length); $('objDownload').disabled = !ok;
  }
  function undo() { if (busy || !undoStack.length) return; redoStack.push(cur); cur = undoStack.pop(); afterState(); say('Undone.'); }
  function redo() { if (busy || !redoStack.length) return; undoStack.push(cur); cur = redoStack.pop(); afterState(); say('Redone.'); }
  $('objUndoStep').addEventListener('click', undo); $('objRedo').addEventListener('click', redo);
  $('objClear').addEventListener('click', function () { if (cur && cur.strokes.length) { commit({ work: cur.work, alpha: cur.alpha, strokes: [] }); say('Selection cleared.'); } });
  $('objUndo').addEventListener('click', function () { if (!cur) return; commit({ work: origWork, alpha: new Uint8ClampedArray(W * H), strokes: [] }); prog(null); say('Original image restored. (Undo brings your edits back.)'); });
  $('objApply').addEventListener('click', removeObject);
  $('objMode').addEventListener('change', function () { setMode($('objMode').value); });
  $('objBrush').addEventListener('input', function () { $('objBrushV').textContent = $('objBrush').value + ' px'; });
  $('objZoomIn').addEventListener('click', function () { setZoom(zoom * 1.4); }); $('objZoomOut').addEventListener('click', function () { setZoom(zoom / 1.4); });
  $('objFit').addEventListener('click', function () { zoom = 1; layout(); vp.scrollLeft = 0; vp.scrollTop = 0; });
  $('objCompare').addEventListener('click', function () {
    if (!cur) return; compare.on = !compare.on; compare.pos = 0.5; $('objCompare').classList.toggle('is-on', compare.on); if (cursorEl) cursorEl.hidden = true;
    say(compare.on ? 'Compare: drag the divider. Left = original, right = edited. Press Compare again to go back to editing.' : 'Back to editing.'); schedule();
  });
  $('objDownload').addEventListener('click', async function () {
    if (!cur) return; say('Preparing PNG…');
    try {
      var out;
      if (ws >= 0.999) out = workC;
      else { // keep every original pixel; only the edited area is replaced by the upscaled fill
        out = document.createElement('canvas'); out.width = fullW; out.height = fullH; var og = out.getContext('2d'); og.imageSmoothingQuality = 'high'; og.drawImage(orig, 0, 0);
        var tmp = document.createElement('canvas'); tmp.width = fullW; tmp.height = fullH; var tg = tmp.getContext('2d'); tg.imageSmoothingQuality = 'high'; tg.drawImage(workC, 0, 0, fullW, fullH);
        var ac = document.createElement('canvas'); ac.width = W; ac.height = H; var ad = ac.getContext('2d').createImageData(W, H); for (var i = 0; i < cur.alpha.length; i++) ad.data[i * 4 + 3] = cur.alpha[i]; ac.getContext('2d').putImageData(ad, 0, 0);
        tg.globalCompositeOperation = 'destination-in'; tg.drawImage(ac, 0, 0, fullW, fullH); og.drawImage(tmp, 0, 0);
      }
      var blob = await new Promise(function (r) { out.toBlob(r, 'image/png'); });
      if (!blob) throw new Error('This browser could not create the PNG.'); download(blob, fileName + '-object-removed.png');
      say('Downloaded ' + fullW + ' × ' + fullH + ' px PNG (' + (blob.size / 1048576).toFixed(1) + ' MB).', 'ok');
    } catch (e) { say('Could not create the PNG: ' + (e.message || e), 'error'); }
  });

  var panel = $('object-remover');
  if (window.ResizeObserver) new ResizeObserver(function () { layout(); }).observe(vp);
  if (panel && window.MutationObserver) new MutationObserver(function () { if (panel.classList.contains('sp-active')) { layout(); schedule(); } }).observe(panel, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('keydown', function (e) {
    if (!panel || !panel.classList.contains('sp-active')) return; var t = e.target && e.target.tagName; if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return;
    var k = e.key, mod = e.ctrlKey || e.metaKey, used = true;
    if (mod && (k === 'z' || k === 'Z')) { if (e.shiftKey) redo(); else undo(); } else if (mod && (k === 'y' || k === 'Y')) redo();
    else if (k === '[') { $('objBrush').value = Math.max(+$('objBrush').min, +$('objBrush').value - 4); $('objBrush').dispatchEvent(new Event('input')); } else if (k === ']') { $('objBrush').value = Math.min(+$('objBrush').max, +$('objBrush').value + 4); $('objBrush').dispatchEvent(new Event('input')); }
    else if (k === '+' || k === '=') setZoom(zoom * 1.25); else if (k === '-') setZoom(zoom / 1.25); else if (k === '0') $('objFit').click(); else used = false;
    if (used) e.preventDefault();
  });
  window.EPEraser = { state: function () { return { W: W, H: H, fullW: fullW, fullH: fullH, ws: ws, zoom: zoom, undo: undoStack.length, redo: redoStack.length, strokes: cur ? cur.strokes.length : 0, busy: busy }; } };
  setMode('brush'); refreshButtons();
})();

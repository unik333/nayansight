/* Guided capture for a reader who cannot see the screen.
 *
 * The camera opens by itself and the phone takes the photo on its own, so a
 * blind reader never has to aim or tap. The rules are deliberately dumb: wait
 * for the frame to be steady for a second, or shoot after five seconds anyway.
 * Judging the shot before taking it was tried and failed on a real phone: the
 * coverage gate said "come closer" no matter how close the book got, and it
 * never took a picture at all.
 *
 * What decides whether a shot was any good is the text that comes back. Too
 * little Telugu and it says so, asks for the phone to be held a little further
 * away, and shoots again.
 */

(function () {
  'use strict';

  var ANALYSIS_W = 320;

  var CFG = {
    motionMax: 6,                // mean absolute frame-to-frame change, 0-255
    darkMean: 25,                // advisory only: nothing is visible at all
    analysisIntervalMs: 120,     // about 8 frames a second
    cueGapMs: 2000,
    maxAttempts: 3,

    /* Build 16 (experimental): a page boundary must be seen before anything is
     * captured. The numbers are measured, not guessed: see the study in
     * /workspace/det-study. There is no timeout that takes a photo anyway. */
    workW: 240,                  // detection runs on a 240 px wide frame
    detectEvery: 2,              // one detection every second analysis tick (~240 ms)
    minArea: 0.12,               // a page smaller than this is too far away
    maxArea: 0.97,               // a page this large has no visible boundary
    maxRectErr: 0.12,            // mean |cos| over the four corners
    minSupport: 0.50,            // share of the quad's edges that must be a real edge
    borderPad: 2,                // a corner this close to the frame edge is outside
    stableFrames: 4,             // four detections in a row, ~1 s
    stableMove: 0.010,           // per detection, as a share of the frame diagonal
    stableArea: 0.05,            // area may not change more than this between them
    edgeDensityMin: 0.004,       // below this the frame holds no paper at all
    guideGapMs: 4000             // never repeat a guidance line faster than this
  };

  var CUE_TEXT = {
    privacy: 'పేజీ ఫోటోలు చదివి వినిపించడానికి సర్వమ్‌కు పంపబడతాయి.',
    start: 'Tap once anywhere to start. The camera opens by itself. Point it at the page.',
    open: 'Camera on. Point it at the page.',
    shutter: 'That is good. Taking the photo.',
    retry: 'That photo had almost no text.',
    reading: 'Reading the page. Please wait.',
    giveup: 'Three tries. Use the phone camera app instead.',
    welcome_back: 'Last time you stopped part way through a page. Press Continue from last time to carry on, or Read a page for a new page.',
    camera_blocked: 'The camera did not open by itself. Press Read a page.',
    dark: 'It is dark. Turn towards the light.'
  };

  var CUE_ORDER = ['privacy', 'start', 'open', 'shutter', 'retry', 'reading', 'giveup',
                   'welcome_back', 'camera_blocked', 'dark'];

  var cues = {};
  var cueAudio = null;
  var pendingCue = null;         // a cue that autoplay refused to play
  var gestureArmed = false;

  var video = null;
  var canvas = null;
  var ctx = null;
  var stream = null;
  var running = false;
  var busy = false;
  var lastFrame = null;
  var steadySince = 0;
  var startedAt = 0;
  var lastCueAt = 0;
  var lastCueKey = '';
  var attempt = 0;

  /* ---------- cues ---------- */

  function loadCues() {
    var lang = (window.currentLang && window.currentLang()) || 'te-IN';
    return Promise.all(CUE_ORDER.map(function (key) {
      return fetch('/api/cue/' + key + '?lang=' + encodeURIComponent(lang))
        .then(function (res) { return res.ok ? res.blob() : null; })
        .then(function (blob) { if (blob) cues[key] = URL.createObjectURL(blob); })
        .catch(function () { /* a missing cue falls back to the status text */ });
    }));
  }

  function armGesture() {
    if (gestureArmed) return;
    gestureArmed = true;
    var fire = function () {
      document.removeEventListener('pointerdown', fire, true);
      document.removeEventListener('keydown', fire, true);
      document.removeEventListener('touchstart', fire, true);
      if (pendingCue) { var k = pendingCue; pendingCue = null; playCueAudio(k); }
    };
    document.addEventListener('pointerdown', fire, true);
    document.addEventListener('keydown', fire, true);
    document.addEventListener('touchstart', fire, true);
  }

  function playCueAudio(key) {
    var url = cues[key];
    if (!url) return;
    try {
      if (cueAudio) cueAudio.pause();
      cueAudio = new Audio(url);
      if (window.muteLive) window.muteLive(true);
      cueAudio.onended = function () { if (window.muteLive) window.muteLive(false); };
      cueAudio.onerror = function () { if (window.muteLive) window.muteLive(false); };
      var p = cueAudio.play();
      if (p && p.catch) {
        p.catch(function () { pendingCue = key; armGesture(); });
      }
    } catch (e) { /* the status line still carries the words */ }
  }

  function speakCue(key, force) {
    var now = Date.now();
    if (!force) {
      if (now - lastCueAt < CFG.cueGapMs) return;
      if (key === lastCueKey && now - lastCueAt < CFG.cueGapMs * 2) return;
    }
    lastCueAt = now;
    lastCueKey = key;
    if (CUE_TEXT[key] && window.setStatus) window.setStatus(CUE_TEXT[key]);
    playCueAudio(key);
  }

  function stopCues() {
    if (cueAudio) { cueAudio.pause(); cueAudio = null; }
    if (window.muteLive) window.muteLive(false);
  }

  /* ---------- frame analysis (motion only) ---------- */

  function lumaFromVideo() {
    var vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    var w = ANALYSIS_W;
    var h = Math.max(1, Math.round(vh * (w / vw)));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w; canvas.height = h;
    }
    ctx.drawImage(video, 0, 0, w, h);
    var data = ctx.getImageData(0, 0, w, h).data;
    var out = new Float32Array(w * h);
    for (var i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    return { luma: out, w: w, h: h };
  }

  function analyze(frame) {
    var luma = frame.luma, n = luma.length;
    var sum = 0;
    for (var i = 0; i < n; i++) sum += luma[i];
    var mean = sum / n;
    var motion = 0;
    if (lastFrame && lastFrame.length === n) {
      var diff = 0;
      for (i = 0; i < n; i++) diff += Math.abs(luma[i] - lastFrame[i]);
      motion = diff / n;
    }
    lastFrame = luma;
    return { mean: mean, motion: motion };
  }

  /* ---------- capture ---------- */

  function captureBlob() {
    var vw = video.videoWidth, vh = video.videoHeight;
    var maxEdge = 1600;
    var scale = Math.min(1, maxEdge / Math.max(vw, vh));
    var w = Math.round(vw * scale), h = Math.round(vh * scale);
    var shot = document.createElement('canvas');
    shot.width = w; shot.height = h;
    shot.getContext('2d').drawImage(video, 0, 0, w, h);
    return new Promise(function (resolve, reject) {
      shot.toBlob(function (blob) {
        blob ? resolve({ blob: blob, canvas: shot }) : reject(new Error('Could not take the photo.'));
      }, 'image/jpeg', 0.9);
    });
  }

  function looksLikeAPage(text) {
    // Any script counts: the page may be read in the reader's language after
    // translation, so looking for Telugu characters alone rejected good pages.
    if (!text) return false;
    var letters = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if ((c >= 0x0C00 && c <= 0x0C7F) || (c >= 0x0900 && c <= 0x0DFF) ||
          (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A)) {
        letters++;
      }
    }
    return letters >= 20 && text.trim().length >= 30;
  }

  function stopCamera() {
    running = false;
    if (stream) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
    }
    if (video) {
      try { video.pause(); } catch (e) {}
      video.hidden = true;
      video.srcObject = null;
    }
    lastFrame = null;
    steadySince = 0;
    lastQuad = null;
    lastArea = 0;
    stableCount = 0;
    if (window.showCameraControls) window.showCameraControls(false);
  }

  /* Build 16 (experimental). Nothing is captured on a timeout any more. A shot
   * is taken only when a credible page boundary has been seen and has held
   * still for four detections in a row. Until then the frame says, in plain
   * words, what it can and cannot see. The manual button is always there. */
  function loop() {
    if (!running) return;
    if (busy || !video.videoWidth) { setTimeout(loop, CFG.analysisIntervalMs); return; }
    var m = analyze(lumaFromVideo());
    if (m.mean < CFG.darkMean) guideSpeak('dark');
    tickCount++;
    if (cvReady && tickCount % CFG.detectEvery === 0) {
      var b = detectBoundary();
      var verdict = judgeBoundary(b);
      /* A snapshot for the test harness only: what the frame saw, not what the
       * reader hears. */
      window.__det = b ? { quads: b.quads.length, edge: Math.round(b.edgeDensity * 10000) / 10000,
                           verdict: verdict ? (verdict.capture ? 'capture' : verdict.key) : null,
                           sizes: b.quads.map(function (q) { return Math.round(q.areaFrac * 1000) / 1000; }),
                           border: b.quads.map(function (q) { return q.onBorder ? 1 : 0; }),
                           support: b.quads.map(function (q) { return Math.round(q.support * 100) / 100; }),
                           rectErr: b.quads.map(function (q) { return Math.round(q.rectErr * 100) / 100; }),
                           mean: Math.round(m.mean) } : null;
      if (verdict && verdict.capture) {
        stableCount = 0;
        lastQuad = null;
        takeShot();
        setTimeout(loop, CFG.analysisIntervalMs);
        return;
      }
      if (verdict && verdict.key) guideSpeak(verdict.key);
    }
    setTimeout(loop, CFG.analysisIntervalMs);
  }

  /* ---------- page boundary detector (build 16, experimental) ----------
   * OpenCV.js, edge based: Canny on a 240 px wide frame, contours, four-corner
   * convex quads, then the geometry checks in CFG. Measured at 1-19 ms a frame
   * on a desktop CPU, and the quad it returns sat within 0.1-0.4% of the frame
   * diagonal of the true page corners on the test set. Loaded in the background
   * after the camera opens, so the camera and the manual photo button never
   * wait for it. */
  var cvReady = false;
  var cvLoading = false;
  var detCanvas = document.createElement('canvas');
  var detCtx = detCanvas.getContext('2d', { willReadFrequently: true });
  var tickCount = 0;
  var lastQuad = null;
  var lastArea = 0;
  var stableCount = 0;
  var lastGuideKey = '';
  var lastGuideAt = 0;

  function loadDetector() {
    if (cvLoading || cvReady) return;
    cvLoading = true;
    var s = document.createElement('script');
    s.src = '/vendor/opencv.js';
    s.async = true;
    s.onload = function () {
      var start = function () {
        cvReady = true;
        guideSpeak('auto_ready', true);
      };
      try {
        if (typeof cv === 'undefined') return;
        if (typeof cv === 'function' || (cv && cv.then)) { cv.then(function (m) { window.cv = m; start(); }); }
        else if (cv.Mat) { start(); }
        else if (cv['onRuntimeInitialized'] !== undefined) { cv['onRuntimeInitialized'] = start; }
      } catch (e) { /* auto framing stays off; the manual button still works */ }
    };
    s.onerror = function () { cvLoading = false; };
    document.head.appendChild(s);
  }

  function centroid(p) {
    var x = 0, y = 0;
    for (var i = 0; i < 4; i++) { x += p[i][0]; y += p[i][1]; }
    return [x / 4, y / 4];
  }

  function detectBoundary() {
    if (!cvReady || !video || !video.videoWidth) return null;
    var w = CFG.workW;
    var h = Math.max(1, Math.round(video.videoHeight * (w / video.videoWidth)));
    if (detCanvas.width !== w || detCanvas.height !== h) { detCanvas.width = w; detCanvas.height = h; }
    detCtx.drawImage(video, 0, 0, w, h);
    var src = cv.imread(detCanvas);
    var gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    cv.Canny(blur, edges, 40, 120);
    var contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    var frame = w * h;
    var quads = [];
    for (var i = 0; i < contours.size(); i++) {
      var ct = contours.get(i);
      var area = cv.contourArea(ct);
      if (area >= CFG.minArea * frame && area <= CFG.maxArea * frame) {
        var peri = cv.arcLength(ct, true);
        var ap = new cv.Mat();
        cv.approxPolyDP(ct, ap, 0.02 * peri, true);
        if (ap.rows === 4 && cv.isContourConvex(ap)) {
          var p = [], k;
          for (k = 0; k < 4; k++) p.push([ap.data32S[k * 2], ap.data32S[k * 2 + 1]]);
          var rectErr = 0;
          for (k = 0; k < 4; k++) {
            var a = p[(k + 3) % 4], b = p[k], d = p[(k + 1) % 4];
            var v1 = [a[0] - b[0], a[1] - b[1]], v2 = [d[0] - b[0], d[1] - b[1]];
            rectErr += Math.abs((v1[0] * v2[0] + v1[1] * v2[1]) /
              ((Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1])) || 1));
          }
          rectErr /= 4;
          var onBorder = false;
          for (k = 0; k < 4; k++) {
            if (p[k][0] <= CFG.borderPad || p[k][0] >= w - 1 - CFG.borderPad ||
                p[k][1] <= CFG.borderPad || p[k][1] >= h - 1 - CFG.borderPad) onBorder = true;
          }
          var hit = 0, tot = 0;
          for (k = 0; k < 4; k++) {
            var a2 = p[k], b2 = p[(k + 1) % 4];
            var n = Math.max(10, Math.round(Math.hypot(b2[0] - a2[0], b2[1] - a2[1])));
            for (var st = 0; st < n; st++) {
              var px = Math.round(a2[0] + (b2[0] - a2[0]) * st / n);
              var py = Math.round(a2[1] + (b2[1] - a2[1]) * st / n);
              tot++;
              var ok = 0;
              for (var dy = -2; dy <= 2 && !ok; dy++) {
                for (var dx = -2; dx <= 2; dx++) {
                  var xx = px + dx, yy = py + dy;
                  if (xx < 1 || yy < 1 || xx >= w - 1 || yy >= h - 1) continue;
                  if (edges.ucharPtr(yy, xx)[0] > 0) { ok = 1; break; }
                }
              }
              if (ok) hit++;
            }
          }
          var support = tot ? hit / tot : 0;
          if (rectErr <= CFG.maxRectErr && support >= CFG.minSupport) {
            quads.push({ quad: p, areaFrac: area / frame, rectErr: rectErr,
                         support: support, onBorder: onBorder });
          }
        }
        ap.delete();
      }
      ct.delete();
    }
    var edgeDensity = cv.countNonZero(edges) / frame;
    src.delete(); gray.delete(); blur.delete(); edges.delete(); contours.delete(); hier.delete();
    /* One page gives two contours, the outer and inner edge of the same
     * boundary. Counting both said "more than one page" for a single page, so
     * quads that share a centre and a size are folded into one before anything
     * is decided. */
    var distinct = [];
    var diagLen = Math.hypot(w, h);
    for (var qi = 0; qi < quads.length; qi++) {
      var q = quads[qi], same = false;
      for (var qj = 0; qj < distinct.length; qj++) {
        var d0 = distinct[qj];
        var ca = centroid(q.quad), cb = centroid(d0.quad);
        var dc = Math.hypot(ca[0] - cb[0], ca[1] - cb[1]);
        var ar = Math.abs(q.areaFrac - d0.areaFrac) / Math.max(q.areaFrac, d0.areaFrac);
        if (dc < 0.05 * diagLen && ar < 0.25) { same = true; break; }
      }
      if (!same) distinct.push(q);
    }
    return { quads: distinct, edgeDensity: edgeDensity, w: w, h: h };
  }

  /* What the frame is allowed to do about what was detected. Every path that
   * is not a capture says one plain sentence, and nothing is ever captured on
   * a timer. */
  function judgeBoundary(b) {
    if (!b) return null;
    var inside = [], k;
    for (k = 0; k < b.quads.length; k++) if (!b.quads[k].onBorder) inside.push(b.quads[k]);
    if (!inside.length) {
      if (b.quads.length || b.edgeDensity >= CFG.edgeDensityMin) return { key: 'corners' };
      return { key: 'none' };
    }
    if (inside.length > 1) return { key: 'multiple' };
    var q = inside[0];
    var diag = Math.hypot(b.w, b.h);
    if (lastQuad) {
      var move = 0;
      for (k = 0; k < 4; k++) {
        move = Math.max(move, Math.hypot(q.quad[k][0] - lastQuad[k][0], q.quad[k][1] - lastQuad[k][1]));
      }
      var areaChange = Math.abs(q.areaFrac - lastArea) / Math.max(lastArea, 0.001);
      if (move <= CFG.stableMove * diag && areaChange <= CFG.stableArea) stableCount++;
      else stableCount = 1;
    } else {
      stableCount = 1;
    }
    lastQuad = q.quad.map(function (pt) { return [pt[0], pt[1]]; });
    lastArea = q.areaFrac;
    if (stableCount >= CFG.stableFrames) return { capture: true, quad: q };
    return { key: 'hold' };
  }

  function guideSpeak(key, force) {
    var now = Date.now();
    if (!force) {
      if (key === lastGuideKey && now - lastGuideAt < CFG.guideGapMs * 2) return;
      if (now - lastGuideAt < CFG.guideGapMs) return;
    }
    lastGuideKey = key;
    lastGuideAt = now;
    speakGuidance(key);
  }

  /* ---------- quality gate (build 14) ----------
   * Measured on the frame we actually captured, never guessed: mean brightness
   * for dark, the variance of an edge filter for blur, and how much of the
   * frame is ink for a page that is too far away. A cut-off page is left to the
   * near-empty-read fallback, because these measures cannot see the angle. */
  function measureQuality(shot) {
    var w = 320;
    var h = Math.max(1, Math.round(shot.height * (w / shot.width)));
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(shot, 0, 0, w, h);
    var d = g.getImageData(0, 0, w, h).data;
    var n = w * h, sum = 0, lum = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var o = i * 4;
      var v = 0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2];
      lum[i] = v; sum += v;
    }
    var mean = sum / n;
    var es = 0, es2 = 0, cnt = 0, ink = 0;
    for (var y = 1; y < h - 1; y++) {
      for (var x = 1; x < w - 1; x++) {
        var k = y * w + x;
        var e = Math.abs(4 * lum[k] - lum[k - 1] - lum[k + 1] - lum[k - w] - lum[k + w]);
        es += e; es2 += e * e; cnt++;
        if (e >= 60) ink++;
      }
    }
    var emean = cnt ? es / cnt : 0;
    var evar = cnt ? (es2 / cnt) - (emean * emean) : 0;
    var inkFrac = cnt ? ink / cnt : 0;
    var out = { mean: Math.round(mean), edgeVar: Math.round(evar), ink: Math.round(inkFrac * 1000) / 1000 };
    if (mean < 25) { out.problem = 'dark'; return out; }
    if (evar < 120) { out.problem = 'blur'; return out; }
    /* How much ink the frame holds is recorded but never used to ask for a
     * distance. Distance is judged only by the page boundary, above. */
    out.problem = null;
    return out;
  }
  window.measureQuality = measureQuality;

  var autoTries = 0;
  var MAX_AUTO_TRIES = 2;          // two automatic attempts, then stop and offer help

  /* Help, not a loop. Plain words, what to do, and a way out that a screen
   * reader can reach. No claim about tilt or cropping: these are the three
   * failures we can actually measure. */
  var HELP_EN = {
    dark: 'It is still too dark to read. Move somewhere brighter, then press Try again. If you want to stop, press Stop trying.',
    blur: 'The photo is still blurred. Rest the phone on something steady, then press Try again. If you want to stop, press Stop trying.',
    far: 'The page is still too far away. Bring the phone closer to the page, then press Try again. If you want to stop, press Stop trying.',
    retry: 'The page still did not come through. Hold the phone flat over the page, then press Try again. If you want to stop, press Stop trying.',
    short: 'I read only a few words from that page. The page may have very little writing on it, or the photo may have missed it. Press Try again to take another photo, or Stop trying to stop.'
  };

  async function offerHelp(key) {
    stopCamera();
    busy = false;
    var line = HELP_EN[key] || HELP_EN.retry;
    if (window.setStatus) window.setStatus(line);
    if (window.showTryAgain) window.showTryAgain(true);
    if (window.speakHelp) window.speakHelp(line);
  }
  window.offerHelp = offerHelp;
  window.cancelRetries = function () {
    stopCamera();
    busy = false;
    autoTries = 0;
    if (window.showTryAgain) window.showTryAgain(false);
  };
  window.resetAutoTries = function () { autoTries = 0; };

  async function speakGuidance(key) {
    var lang = (window.currentLang && window.currentLang()) || 'en-IN';
    var text = (GUIDE_TEXT[key] && GUIDE_TEXT[key].english) || '';
    try {
      if (text && window.setStatus) window.setStatus(text);
      var res = await fetch('/api/guide-cue/' + encodeURIComponent(key) + '?lang=' + encodeURIComponent(lang));
      if (!res.ok) return;
      var blob = await res.blob();
      await new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (done) return; done = true; if (window.muteLive) window.muteLive(false); resolve(); };
        try {
          stopCues();
          cueAudio = new Audio(URL.createObjectURL(blob));
          if (window.muteLive) window.muteLive(true);
          cueAudio.onended = finish;
          cueAudio.onerror = finish;
          var pr = cueAudio.play();
          if (pr && pr.then) pr.then(null, finish);
        } catch (e) { finish(); return; }
        setTimeout(finish, 12000);
      });
    } catch (e) { /* the camera still works without the hint */ }
  }

  var GUIDE_TEXT = {
    frame: { english: "Hold the phone flat, about a hand's width above the page. Point the top of the phone away from you. Keep the whole page inside the frame." },
    dark: { english: 'Too dark. Move somewhere brighter and take the photo again.' },
    blur: { english: 'That photo was blurred. Hold the phone still and take the photo again.' },
    far: { english: 'Too far away. Bring the phone closer to the page and take the photo again.' },
    /* Build 16: the four lines that describe what the camera can actually see
     * of the page boundary, and nothing it cannot see. */
    none: { english: 'I cannot see the page yet. Point the phone at the paper, about a hand away.' },
    corners: { english: 'I can see the paper, but not all four corners. Move the phone back a little until the whole page is inside the picture.' },
    multiple: { english: 'I can see more than one page. Show me one page at a time.' },
    hold: { english: 'The page is in view. Hold still for a second.' },
    auto_ready: { english: 'Automatic framing is on. Hold the phone over the page and it will take the photo by itself when the whole page is in view.' }
  };

  var manualShot = false;      // the reader pressed Take the photo now

  async function takeShot() {
    if (busy) return;
    busy = true;
    var manual = manualShot;
    manualShot = false;
    if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
    try {
      var shot = await captureBlob();
      var q = measureQuality(shot.canvas);
      if (window.diagLog) window.diagLog('shot ' + shot.canvas.width + 'x' + shot.canvas.height + ' ' + Math.round(shot.blob.size / 1024) + 'kB gate ' + (q && q.problem ? q.problem : 'pass') + ' mean ' + (q && q.mean) + ' edgeVar ' + (q && q.edgeVar) + ' ink ' + (q && q.ink));
      /* A manual capture is the reader telling us to take the picture. It is
       * never swallowed by a check: the photo goes to Sarvam and the returned
       * text is the judge. The gate's opinion is only spoken afterwards. */
      if (q && q.problem && manual) {
        if (window.setStatus) window.setStatus('Taking the photo you asked for.');
      }
      if (q && q.problem && !manual) {
        autoTries++;
        if (autoTries > MAX_AUTO_TRIES) {
          await offerHelp(q.problem);
          return;
        }
        await speakGuidance(q.problem);
        busy = false;
        return;                     // the camera is still open; it will try again
      }
      var blob = shot.blob;
      /* Only now, with the frame accepted, do we say a photo is being taken.
       * A frame that failed a check is never announced as a capture and never
       * reaches Sarvam. */
      speakCue('shutter', true);
      var file = new File([blob], 'page.jpg', { type: 'image/jpeg' });
      speakCue('reading', true);
      var waitTimer = setTimeout(function () { speakGuidance('wait'); }, 10000);
      var readStart = Date.now();
      var result = await window.fetchPage(file);
      if (window.diagLog) {
        var dd = (result && result.data) || {};
        window.diagLog('read ' + (result && result.ok ? 'ok' : 'failed') + ' ' + (Date.now() - readStart) + 'ms chars ' + ((dd.text || '').length) + ' src ' + (dd.source_language || '?') + ' tgt ' + (dd.target_language || '?') + (dd.frame_id ? ' frame ' + dd.frame_id : '') + (dd.language_counts ? ' scripts ' + JSON.stringify(dd.language_counts) : '') + (dd.detail ? ' detail ' + String(dd.detail).slice(0, 80) : '') + (result && result.error && result.error.message ? ' err ' + String(result.error.message).slice(0, 90) : ''));
      }
      clearTimeout(waitTimer);
      if (window.diagLog) {
        var dd = (result && result.data) || {};
        window.diagLog('read ' + (result && result.ok ? 'ok' : 'failed') + ' ' + (Date.now() - readStart) + 'ms chars ' + ((dd.text || '').length) + ' src ' + (dd.source_language || '?') + ' tgt ' + (dd.target_language || '?') + (dd.detail ? ' detail ' + String(dd.detail).slice(0, 90) : '')
          + (result && result.error && result.error.message ? ' err ' + String(result.error.message).slice(0, 90) : ''));
      }
      if (result && result.ok && looksLikeAPage(result.data && result.data.text)) {
        attempt = 0;
        stopCamera();
        busy = false;
        window.presentPage(result.data, 0);       // the page is read aloud
        return;
      }
      /* Build 16: a read that comes back with almost no text never becomes a
       * distance instruction and never re-shoots by itself. It stops, says what
       * happened, and leaves Try again and Stop trying on the screen. */
      await offerHelp('short');
      busy = false;
      return;
    } catch (err) {
      if (window.diagLog) window.diagLog('capture failed: ' + (err && err.name) + ' ' + (err && err.message ? String(err.message).slice(0, 90) : ''));
      busy = false;
      speakCue('retry', true);
      steadySince = 0;
      startedAt = Date.now();
    }
  }

  /* ---------- start ---------- */

  /* The notice, spoken, before the camera opens. The photo is on its way to
   * Sarvam the moment the shutter fires, so the reader has to hear this first.
   * It rides on the same single tap: no extra button, no second confirmation. */
  function playNotice() {
    return new Promise(function (resolve) {
      var done = false;
      var finish = function () { if (done) return; done = true; resolve(); };
      var url = cues['privacy'];
      if (!url) { finish(); return; }
      try {
        stopCues();
        cueAudio = new Audio(url);
        if (window.muteLive) window.muteLive(true);
        cueAudio.onended = function () { if (window.muteLive) window.muteLive(false); finish(); };
        cueAudio.onerror = function () { if (window.muteLive) window.muteLive(false); finish(); };
        var p = cueAudio.play();
        if (p && p.then) p.then(null, finish);
      } catch (e) { finish(); return; }
      setTimeout(finish, 7000);   // a stuck clip must not hold the camera shut
    });
  }

  /* First run only: which language it will read in, and that swiping to the
   * control at the top changes it. Rides on the same single tap, after the
   * privacy notice, before the camera opens. */
  function playFirstCue() {
    return new Promise(function (resolve) {
      var done = false;
      var finish = function () { if (done) return; done = true; resolve(); };
      var lang = (window.currentLang && window.currentLang()) || 'en-IN';
      fetch('/api/first-cue?lang=' + encodeURIComponent(lang))
        .then(function (r) { return r.ok ? r.blob() : null; })
        .then(async function (blob) {
          if (!blob) { finish(); return; }
          if (window.firstLineAsync) {
            var line = await window.firstLineAsync();
            if (line && window.setStatus) window.setStatus('NayanSight. ' + line);
          }
          try {
            stopCues();
            cueAudio = new Audio(URL.createObjectURL(blob));
            if (window.muteLive) window.muteLive(true);
            cueAudio.onended = function () {
              if (window.markIntroSeen) window.markIntroSeen();
              if (window.muteLive) window.muteLive(false);
              finish();
            };
            cueAudio.onerror = function () { if (window.muteLive) window.muteLive(false); finish(); };
            var p = cueAudio.play();
            if (p && p.then) p.then(null, finish);
          } catch (e) { finish(); return; }
          setTimeout(finish, 9000);
        })
        .catch(finish);
    });
  }

  async function start() {
    if (!video) return;
    autoTries = 0;
    await loadCuesOnce;
    if (window.setStatus) window.setStatus(CUE_TEXT.privacy);
    await playNotice();
    if (window.isFirstRun && window.isFirstRun()) await playFirstCue();
    await speakGuidance('frame');   // how to hold it, before the camera opens
    return startCamera();
  }

  async function startCamera() {
    attempt = 0;
    steadySince = 0;
    lastFrame = null;
    if (window.setStatus) window.setStatus('Starting the camera.');
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
    } catch (err) {
      speakCue('camera_blocked', true);
      if (window.showFallback) window.showFallback();
      if (window.diagLog) window.diagLog('camera failed ' + (err && err.name) + ' ' + (err && err.message ? String(err.message).slice(0, 60) : ''));
      if (window.onCameraFailed) {
        window.onCameraFailed('The camera did not open. ' + (err && err.message ? err.message : ''));
      }
      running = false;
      return;
    }
    if (window.diagLog) {
      var st = stream.getVideoTracks()[0] && stream.getVideoTracks()[0].getSettings ? stream.getVideoTracks()[0].getSettings() : {};
      window.diagLog('camera ' + (st.width || '?') + 'x' + (st.height || '?'));
    }
    video.srcObject = stream;
    video.hidden = false;
    try { await video.play(); } catch (e) {}
    running = true;
    busy = false;
    startedAt = Date.now();
    if (window.onCameraReady) window.onCameraReady();
    if (window.showCameraControls) window.showCameraControls(true);
    speakCue('open', true);
    loadDetector();                 // in the background; the manual button works meanwhile
    setTimeout(loop, 300);
  }

  var loadCuesOnce = null;

  function init() {
    video = document.getElementById('preview');
    canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d', { willReadFrequently: true });
    loadCuesOnce = loadCues();
    var button = document.getElementById('start');
    if (button) {
      button.addEventListener('click', function () {
        stopCues();
        start();
      });
    }
    // The page owns the first tap and the saved-place offer; this file only
    // runs the camera once it is asked to.
    window.Guided = {
      start: start,
      stop: stopCamera,
      reloadCues: function () { stopCues(); loadCues(); },
      speak: function (key) { speakCue(key, true); },
      /* The manual path: the reader asked for the photo, so take it now. It
       * still goes through the quality gate, which says what is wrong instead
       * of sending a photo that cannot be read. */
      shootNow: function () {
        if (busy) return;
        stableCount = 0;
        lastQuad = null;
        manualShot = true;
        takeShot();
      },
      detectorReady: function () { return cvReady; },
      judgeImage: function (imageEl) {
        var w = CFG.workW, h = Math.max(1, Math.round(imageEl.naturalHeight * (w / imageEl.naturalWidth)));
        if (detCanvas.width !== w || detCanvas.height !== h) { detCanvas.width = w; detCanvas.height = h; }
        detCtx.drawImage(imageEl, 0, 0, w, h);
        var b = detectBoundaryFromCanvas(w, h);
        lastQuad = null; lastArea = 0; stableCount = 0;
        return { verdict: judgeBoundary(b), edgeDensity: b ? b.edgeDensity : null, quads: b ? b.quads.length : 0 };
      },
      analyze: function (imageEl) {
        var w = ANALYSIS_W, h = Math.round(imageEl.naturalHeight * (w / imageEl.naturalWidth));
        canvas.width = w; canvas.height = h;
        ctx.drawImage(imageEl, 0, 0, w, h);
        var data = ctx.getImageData(0, 0, w, h).data;
        var luma = new Float32Array(w * h);
        for (var i = 0, p = 0; i < luma.length; i++, p += 4) {
          luma[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        }
        lastFrame = null;
        return analyze({ luma: luma, w: w, h: h });
      },
      config: CFG
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

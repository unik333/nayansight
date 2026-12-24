/* Guided capture for a reader who cannot see the screen.
 *
 * The phone looks at the page, works out what is wrong with the shot, and says
 * one short thing at a time ("come closer", "hold still"). When the page fills
 * enough of the frame, is straight, bright and still, it takes the photo by
 * itself. If the page comes back with almost no text, it says so and goes back
 * to the camera instead of reading nonsense.
 *
 * Every number in CFG was measured; see the note at the top of README.md.
 */

(function () {
  'use strict';

  var ANALYSIS_W = 320;          // frames are analysed at this width

  var CFG = {
    covMin: 0.45,                // page must fill at least this much of the frame
    fillMin: 0.60,               // bright region must be roughly rectangular
    tiltFillMin: 0.80,           // and this rectangular before its angle is trusted
    tiltMax: 10,                 // degrees off square
    brightMin: 70,               // mean luma, 0-255
    blindMin: 25,                // below this nothing on the page is visible
    glareMax: 0.15,              // fraction of pixels at or near white
    motionMax: 6,                // mean absolute frame-to-frame change, 0-255
    holdMs: 900,                 // conditions must hold this long before the shot
    cueGapMs: 2200,              // minimum gap between two spoken cues
    analysisIntervalMs: 120,     // about 8 frames a second
    maxAttempts: 3
  };

  // Telugu cue text lives on the server with the audio; this is the same text
  // for the visible status line, which a screen reader also announces.
  var CUE_TEXT = {
    open: 'Camera on. Hold the page in front of the camera.',
    closer: 'Bring the page a little closer.',
    light: 'It is too dark. Turn towards the light.',
    glare: 'Too much light is falling on the page. Move a little.',
    still: 'Keep the phone still.',
    straight: 'The page is crooked. Hold it square to the phone.',
    shutter: 'That is good. Taking the photo.',
    retry: 'That photo had almost no text. Let us try again.',
    reading: 'Reading the page. Please wait.',
    giveup: 'Three tries. Use the phone camera app instead.'
  };

  var CUE_ORDER = ['open', 'closer', 'light', 'glare', 'still', 'straight',
                   'shutter', 'retry', 'reading', 'giveup'];

  var cues = {};                 // key -> object URL
  var cueAudio = null;

  var video = null;
  var canvas = null;
  var ctx = null;
  var stream = null;
  var running = false;
  var lastFrame = null;          // Float32Array of the previous luma frame
  var goodSince = 0;
  var lastCueAt = 0;
  var lastCueKey = '';
  var attempt = 0;
  var busy = false;              // a capture or a parse is in flight

  /* ---------- cues ---------- */

  function loadCues() {
    return Promise.all(CUE_ORDER.map(function (key) {
      return fetch('/api/cue/' + key)
        .then(function (res) { return res.ok ? res.blob() : null; })
        .then(function (blob) { if (blob) cues[key] = URL.createObjectURL(blob); })
        .catch(function () { /* a missing cue falls back to the status text */ });
    }));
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
    var url = cues[key];
    if (!url) return;
    try {
      if (cueAudio) { cueAudio.pause(); }
      cueAudio = new Audio(url);
      cueAudio.play().catch(function () {});
    } catch (e) { /* audio is a nicety; the status line still speaks */ }
  }

  function stopCues() {
    if (cueAudio) { cueAudio.pause(); cueAudio = null; }
  }

  /* ---------- frame analysis ---------- */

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

  function otsu(a) {
    var hist = new Uint32Array(256);
    for (var i = 0; i < a.length; i++) {
      var v = a[i] | 0;
      hist[v < 0 ? 0 : v > 255 ? 255 : v]++;
    }
    var total = a.length, sumAll = 0;
    for (var t = 0; t < 256; t++) sumAll += t * hist[t];
    var sumB = 0, wB = 0, best = -1, thr = 127;
    for (t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      var wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (sumAll - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  // Largest connected bright region: the page. Iterative flood fill so a full
  // frame cannot blow the stack on a phone.
  function largestRegion(luma, w, h, threshold) {
    var seen = new Uint8Array(w * h);
    var stack = new Int32Array(w * h);
    var best = null, bestCount = 0;
    for (var start = 0; start < luma.length; start++) {
      if (seen[start] || luma[start] <= threshold) continue;
      var top = 0, count = 0;
      stack[top++] = start;
      seen[start] = 1;
      var minX = w, maxX = -1, minY = h, maxY = -1;
      var sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      while (top > 0) {
        var idx = stack[--top];
        var y = (idx / w) | 0, x = idx - y * w;
        count++;
        sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x > 0) { var l = idx - 1; if (!seen[l] && luma[l] > threshold) { seen[l] = 1; stack[top++] = l; } }
        if (x < w - 1) { var r = idx + 1; if (!seen[r] && luma[r] > threshold) { seen[r] = 1; stack[top++] = r; } }
        if (y > 0) { var u = idx - w; if (!seen[u] && luma[u] > threshold) { seen[u] = 1; stack[top++] = u; } }
        if (y < h - 1) { var d = idx + w; if (!seen[d] && luma[d] > threshold) { seen[d] = 1; stack[top++] = d; } }
      }
      if (count > bestCount) {
        bestCount = count;
        best = { count: count, minX: minX, maxX: maxX, minY: minY, maxY: maxY,
                 sx: sx, sy: sy, sxx: sxx, syy: syy, sxy: sxy };
      }
    }
    return best;
  }

  function analyze(frame) {
    var luma = frame.luma, w = frame.w, h = frame.h;
    var n = luma.length, sum = 0, glare = 0;
    for (var i = 0; i < n; i++) {
      var v = luma[i];
      sum += v;
      if (v >= 250) glare++;
    }
    var mean = sum / n;
    var glareFrac = glare / n;

    // Frame-to-frame change, the cheapest honest sign of a shaking hand.
    var motion = 0;
    if (lastFrame && lastFrame.length === n) {
      var diff = 0;
      for (i = 0; i < n; i++) diff += Math.abs(luma[i] - lastFrame[i]);
      motion = diff / n;
    }
    lastFrame = luma;

    var threshold = otsu(luma);
    var region = largestRegion(luma, w, h, threshold);
    var coverage = 0, tilt = 0, aspect = 1, fill = 0;
    if (region) {
      coverage = region.count / n;
      var boxArea = (region.maxX - region.minX + 1) * (region.maxY - region.minY + 1);
      fill = boxArea > 0 ? region.count / boxArea : 0;
      var cx = region.sx / region.count, cy = region.sy / region.count;
      var mu20 = region.sxx / region.count - cx * cx;
      var mu02 = region.syy / region.count - cy * cy;
      var mu11 = region.sxy / region.count - cx * cy;
      var angle = 0.5 * Math.atan2(2 * mu11, mu20 - mu02) * 180 / Math.PI;
      tilt = ((angle + 45) % 90 + 90) % 90 - 45;      // 0 means square
      var big = Math.max(mu20, mu02), small = Math.max(1e-6, Math.min(mu20, mu02));
      aspect = Math.sqrt(big / small);
    }
    return { mean: mean, glare: glareFrac, coverage: coverage, tilt: tilt,
             aspect: aspect, fill: fill, motion: motion };
  }

  // Which single thing should be said now. Order matters: fix the shot before
  // complaining about the hand.
  function decide(m) {
    if (m.mean < CFG.blindMin) return 'light';          // nothing visible at all
    if (m.glare > CFG.glareMax) return 'glare';
    // No "move back" cue on purpose: on a white table the page and the table
    // merge into one bright region, and a cue the reader cannot satisfy would
    // leave them stuck. A page that fills the frame is accepted and read.
    if (m.coverage < CFG.covMin) return 'closer';       // distance before brightness:
    if (m.fill < CFG.fillMin) return 'closer';          // bright blob is not page shaped
    if (m.mean < CFG.brightMin) return 'light';
    // Tilt is only trusted for a page-shaped region: on a blank wall or a
    // half-lit desk the "angle" is noise and the cue would be a lie.
    if (m.fill >= CFG.tiltFillMin && Math.abs(m.tilt) > CFG.tiltMax) return 'straight';
    if (m.motion > CFG.motionMax) return 'still';
    return null;                                        // nothing wrong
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
        blob ? resolve(blob) : reject(new Error('Could not take the photo.'));
      }, 'image/jpeg', 0.9);
    });
  }

  function looksLikeAPage(text) {
    if (!text) return false;
    var telugu = 0;
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i);
      if (c >= 0x0C00 && c <= 0x0C7F) telugu++;
    }
    return telugu >= 20 && text.trim().length >= 30;
  }

  function stopCamera() {
    running = false;
    if (stream) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      stream = null;
    }
    if (video) {
      video.pause();
      video.hidden = true;
      video.srcObject = null;
    }
    lastFrame = null;
  }

  async function loop() {
    if (!running) return;
    if (busy) { setTimeout(loop, CFG.analysisIntervalMs); return; }
    if (!video.videoWidth) { setTimeout(loop, CFG.analysisIntervalMs); return; }

    var frame = lumaFromVideo();
    if (frame) {
      var m = analyze(frame);
      var cue = decide(m);
      if (cue) {
        goodSince = 0;
        speakCue(cue);
      } else {
        if (!goodSince) goodSince = Date.now();
        if (Date.now() - goodSince >= CFG.holdMs) {
          goodSince = 0;
          await takeShot();
        }
      }
    }
    setTimeout(loop, CFG.analysisIntervalMs);
  }

  async function takeShot() {
    if (busy) return;
    busy = true;
    speakCue('shutter', true);
    if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
    try {
      var blob = await captureBlob();
      var file = new File([blob], 'page.jpg', { type: 'image/jpeg' });
      speakCue('reading', true);
      var result = await window.fetchPage(file);
      if (result && result.ok && looksLikeAPage(result.data && result.data.text)) {
        attempt = 0;
        stopCamera();                            // camera off before the voice starts
        busy = false;
        window.presentPage(result.data);         // the page is read aloud
        return;
      }
      attempt++;
      if (attempt >= CFG.maxAttempts) {
        speakCue('giveup', true);
        stopCamera();
        if (window.showFallback) window.showFallback();
        busy = false;
        return;
      }
      speakCue('retry', true);
      goodSince = 0;
      lastFrame = null;
      busy = false;
      return;                                    // the loop is still running
    } catch (err) {
      busy = false;
      speakCue('retry', true);
      goodSince = 0;
    }
  }

  /* ---------- start ---------- */

  async function start() {
    if (!video) return;
    attempt = 0;
    goodSince = 0;
    lastFrame = null;
    if (window.setStatus) window.setStatus('Starting the camera.');
    // The four cues that matter before the first frame are already loading;
    // waiting for them here means the first thing heard is not silence.
    await loadCuesOnce;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      });
    } catch (err) {
      if (window.setStatus) {
        window.setStatus('The camera did not open. ' + (err && err.message ? err.message : '') +
                         ' Use the phone camera app instead.');
      }
      if (window.showFallback) window.showFallback();
      return;
    }
    video.srcObject = stream;
    video.hidden = false;
    try { await video.play(); } catch (e) {}
    running = true;
    busy = false;
    speakCue('open', true);
    setTimeout(loop, 400);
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
    window.Guided = {
      analyze: function (imageEl) {
        // Test hook: run the real analysis over a still image.
        var w = ANALYSIS_W, h = Math.round(imageEl.naturalHeight * (w / imageEl.naturalWidth));
        canvas.width = w; canvas.height = h;
        ctx.drawImage(imageEl, 0, 0, w, h);
        var data = ctx.getImageData(0, 0, w, h).data;
        var luma = new Float32Array(w * h);
        for (var i = 0, p = 0; i < luma.length; i++, p += 4) {
          luma[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
        }
        lastFrame = null;
        var m = analyze({ luma: luma, w: w, h: h });
        m.cue = decide(m);
        return m;
      },
      config: CFG,
      stop: stopCamera
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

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
    steadyMs: 1000,              // frame must be this still before the shot
    maxWaitMs: 5000,             // or shoot anyway, this long after the camera opened
    motionMax: 6,                // mean absolute frame-to-frame change, 0-255
    darkMean: 25,                // advisory only: nothing is visible at all
    analysisIntervalMs: 120,     // about 8 frames a second
    cueGapMs: 2000,
    maxAttempts: 3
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
  }

  function loop() {
    if (!running) return;
    if (busy || !video.videoWidth) { setTimeout(loop, CFG.analysisIntervalMs); return; }
    var m = analyze(lumaFromVideo());
    var now = Date.now();
    if (m.motion > CFG.motionMax) {
      steadySince = 0;
    } else if (!steadySince) {
      steadySince = now;
    }
    if (m.mean < CFG.darkMean) speakCue('dark');       // advice only, never a gate
    var steady = steadySince && (now - steadySince >= CFG.steadyMs);
    var waited = now - startedAt >= CFG.maxWaitMs;
    if (steady || waited) {
      steadySince = 0;
      takeShot();
    }
    setTimeout(loop, CFG.analysisIntervalMs);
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
    /* How much ink the frame holds is recorded, never used to ask for a distance. */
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
    far: { english: 'Too far away. Bring the phone closer to the page and take the photo again.' }
  };

  async function takeShot() {
    if (busy) return;
    busy = true;
    if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
    try {
      var shot = await captureBlob();
      var q = measureQuality(shot.canvas);
      if (window.diagLog) window.diagLog('shot ' + shot.canvas.width + 'x' + shot.canvas.height + ' ' + Math.round(shot.blob.size / 1024) + 'kB gate ' + (q && q.problem ? q.problem : 'pass') + ' mean ' + (q && q.mean) + ' edgeVar ' + (q && q.edgeVar) + ' ink ' + (q && q.ink));
      if (q && q.problem) {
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
      /* A big page takes 17 to 30 seconds. Half a minute of silence after
       * "Reading the page" is its own kind of failure, so say one short line at
       * ten seconds and stop it the moment the read comes back. */
      var waitTimer = setTimeout(function () { speakGuidance('wait'); }, 10000);
      var readStart = Date.now();
      var result = await window.fetchPage(file);
      clearTimeout(waitTimer);
      if (window.diagLog) {
        var dd = (result && result.data) || {};
        window.diagLog('read ' + (result && result.ok ? 'ok' : 'failed') + ' ' + (Date.now() - readStart) + 'ms chars ' + ((dd.text || '').length) + ' src ' + (dd.source_language || '?') + ' tgt ' + (dd.target_language || '?') + (dd.frame_id ? ' frame ' + dd.frame_id : '') + (dd.language_counts ? ' scripts ' + JSON.stringify(dd.language_counts) : '') + (dd.detail ? ' detail ' + String(dd.detail).slice(0, 80) : '')
                       + (result && result.error && result.error.message ? ' err ' + String(result.error.message).slice(0, 90) : ''));
      }
      if (result && result.ok && looksLikeAPage(result.data && result.data.text)) {
        attempt = 0;
        stopCamera();
        busy = false;
        window.presentPage(result.data, 0);       // the page is read aloud
        return;
      }
      /* A read that comes back with almost no text is never a distance
       * instruction and never re-shoots by itself. It stops, says what
       * happened, and leaves Try again and Stop trying on the screen. */
      await offerHelp('short');
      busy = false;
      return;
    } catch (err) {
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
    speakCue('open', true);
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

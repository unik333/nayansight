/* Optional, conservative document edge detector derived from build 21a.
 * Only an isolated, validated document crop may be uploaded. Unknown or
 * ambiguous boundaries fail closed. */
(function(){
  'use strict';
  /* minSupport is 0.45, not 0.65: a bright page on a bright surface has a soft
   * outline, and on real material (his own frame, backed off until the page sits
   * inside the picture) the page's own boundary measures 0.50. Everything else
   * still has to hold: a single candidate, area inside the window, rectErr, and
   * a clear margin from every frame edge, which is what keeps a full-frame
   * upload impossible. */
  const CFG={workW:360,minArea:0.20,maxArea:0.92,maxRectErr:0.39,minSupport:0.45,borderPad:5};
  let cvReady=false, cvLoading=false;
  const detCanvas=document.createElement('canvas'),detCtx=detCanvas.getContext('2d',{willReadFrequently:true});
  function loadDetector(){
    if(cvReady||cvLoading)return;
    cvLoading=true;const script=document.createElement('script');script.src='/vendor/opencv.js';script.async=true;
    script.onload=()=>{
      try{
        if(typeof cv==='undefined')return;
        if(cv&&typeof cv.then==='function')cv.then(m=>{window.cv=m;cvReady=!!m.Mat;});
        else if(cv.Mat)cvReady=true;
        else cv.onRuntimeInitialized=()=>{cvReady=!!cv.Mat;};
      }catch(e){}
    };script.onerror=()=>{cvLoading=false;};document.head.appendChild(script);
  }
  function centroid(p) {
    var x = 0, y = 0;
    for (var i = 0; i < 4; i++) { x += p[i][0]; y += p[i][1]; }
    return [x / 4, y / 4];
  }

  /* The four corners of the largest contour's convex hull, when it has four.
   * Used only to measure a frame for guidance; never used to capture. */
  function hullQuad(ct) {
    var hull = new cv.Mat(), ap = new cv.Mat(), q = null;
    cv.convexHull(ct, hull);
    const hullArea=cv.contourArea(hull), perimeter=cv.arcLength(hull,true);
    // Rounded corners and curved paper edges need a fitted quadrilateral,
    // not an exact vertex count at one arbitrary simplification tolerance.
    // The fitted polygon must still describe the measured hull closely.
    for(const eps of [0.015,0.02,0.026,0.033,0.04,0.05]){
      cv.approxPolyDP(hull,ap,eps*perimeter,true);
      if(ap.rows!==4||!cv.isContourConvex(ap))continue;
      if(hullArea<=0||cv.contourArea(ap)/hullArea<0.88)continue;
      q=[];for(let k=0;k<4;k++)q.push([ap.data32S[k*2],ap.data32S[k*2+1]]);
      break;
    }
    ap.delete(); hull.delete();
    return q;
  }

  function rectErrOf(p) {
    var e = 0;
    for (var k = 0; k < 4; k++) {
      var a = p[(k + 3) % 4], b = p[k], d = p[(k + 1) % 4];
      var v1 = [a[0] - b[0], a[1] - b[1]], v2 = [d[0] - b[0], d[1] - b[1]];
      e += Math.abs((v1[0] * v2[0] + v1[1] * v2[1]) /
        ((Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1])) || 1));
    }
    return e / 4;
  }

  function supportOf(p, edges, w, h) {
    var hit = 0, tot = 0;
    for (var k = 0; k < 4; k++) {
      var a = p[k], b = p[(k + 1) % 4];
      var n = Math.max(10, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1])));
      for (var st = 0; st < n; st++) {
        var px = Math.round(a[0] + (b[0] - a[0]) * st / n);
        var py = Math.round(a[1] + (b[1] - a[1]) * st / n);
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
    return tot ? hit / tot : 0;
  }

  function detectBoundary(video) {
    if (!cvReady || !video || !video.videoWidth) return null;
    var w = CFG.workW;
    var h = Math.max(1, Math.round(video.videoHeight * (w / video.videoWidth)));
    if (detCanvas.width !== w || detCanvas.height !== h) { detCanvas.width = w; detCanvas.height = h; }
    detCtx.drawImage(video, 0, 0, w, h);
    return detectFromCanvas(detCanvas, w, h);
  }

  /* The same detection, run on any canvas already drawn at w by h. The live
   * camera and the still-image checks go through this one function, so what is
   * measured on a test photo is what runs on the phone. */
  function detectFromCanvas(drawn, w, h) {
    if (!cvReady) return null;
    var src = cv.imread(drawn);
    var gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);
    cv.Canny(blur, edges, 40, 120);
    var contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(edges, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    // A bright sheet may have a broken Canny outline. Add closed paper-mask
    // contours as candidates; both sources still need the same measured edge support.
    var mask=new cv.Mat(), maskContours=new cv.MatVector(), maskHier=new cv.Mat();
    var kernel=cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(5,5));
    cv.threshold(blur,mask,0,255,cv.THRESH_BINARY+cv.THRESH_OTSU);
    cv.morphologyEx(mask,mask,cv.MORPH_CLOSE,kernel);
    cv.findContours(mask,maskContours,maskHier,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE);
    var frame = w * h;
    var pad = CFG.borderPad;
    var quads = [];
    var bestArea = 0, bestIdx = -1, bestFromMask = false;
    for (var i = 0; i < contours.size()+maskContours.size(); i++) {
      var fromMask=i>=contours.size();
      var ct = fromMask?maskContours.get(i-contours.size()):contours.get(i);
      var area = cv.contourArea(ct);
      if (area > bestArea && area >= 0.025 * frame && area < 0.96 * frame) { bestArea = area; bestIdx = i; bestFromMask = fromMask; }
      if (area >= CFG.minArea * frame && area <= CFG.maxArea * frame) {
        var peri = cv.arcLength(ct, true);
        var ap = new cv.Mat();
        cv.approxPolyDP(ct, ap, 0.02 * peri, true);
        /* A bright page on a bright surface gives a rounded, slightly ragged
         * outline that never reduces to four points on its own. Its convex hull
         * does, and the hull's quad is the page: every other gate below still
         * has to pass, and the four corners must clear the frame edge. */
        var p = null, k;
        if (ap.rows === 4 && cv.isContourConvex(ap)) {
          p = [];
          for (k = 0; k < 4; k++) p.push([ap.data32S[k * 2], ap.data32S[k * 2 + 1]]);
        } else {
          p = hullQuad(ct);
        }
        if (p) {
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
            if (p[k][0] <= pad || p[k][0] >= w - 1 - pad ||
                p[k][1] <= pad || p[k][1] >= h - 1 - pad) onBorder = true;
          }
          var support = supportOf(p, edges, w, h);
          if (rectErr <= CFG.maxRectErr && support >= CFG.minSupport) {
            quads.push({ quad: p, areaFrac: area / frame, rectErr: rectErr,
                         support: support, onBorder: onBorder });
          }
        }
        ap.delete();
      }
      ct.delete();
    }
    /* Guidance needs a measurement of what is actually in the frame, not only
     * of frames that already pass every gate. The largest page-sized contour is
     * measured here; nothing measured here can ever be captured. */
    var probe = null;
    if (bestIdx >= 0) {
      var bct = bestFromMask ? maskContours.get(bestIdx - contours.size()) : contours.get(bestIdx);
      var box = cv.boundingRect(bct);
      probe = { areaFrac: bestArea / frame, w: w, h: h,
                cx: (box.x + box.width / 2) / w, cy: (box.y + box.height / 2) / h,
                onBorder: (box.x <= pad || box.y <= pad ||
                           box.x + box.width >= w - 1 - pad ||
                           box.y + box.height >= h - 1 - pad) };
      var hq = hullQuad(bct);
      if (hq) {
        var hc = centroid(hq);
        probe.cx = hc[0] / w; probe.cy = hc[1] / h;
        probe.rectErr = rectErrOf(hq);
        probe.support = supportOf(hq, edges, w, h);
        var pw = Math.hypot(hq[1][0]-hq[0][0], hq[1][1]-hq[0][1]);
        var qw = Math.hypot(hq[2][0]-hq[3][0], hq[2][1]-hq[3][1]);
        var ph = Math.hypot(hq[3][0]-hq[0][0], hq[3][1]-hq[0][1]);
        var qh = Math.hypot(hq[2][0]-hq[1][0], hq[2][1]-hq[1][1]);
        probe.tilt = Math.min(Math.min(pw, qw) / Math.max(pw, qw), Math.min(ph, qh) / Math.max(ph, qh));
      }
      bct.delete();
    }
    var edgeDensity = cv.countNonZero(edges) / frame;
    src.delete(); gray.delete(); blur.delete(); edges.delete(); contours.delete(); hier.delete(); mask.delete(); maskContours.delete();maskHier.delete();kernel.delete();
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
    return { quads: distinct, edgeDensity: edgeDensity, w: w, h: h, probe: probe };
  }

  /* ---------- straighten and crop with the four corners ---------- */

  function orderQuad(pts) {
    /* Clockwise from the top-left corner, by the sum and the difference of the
     * coordinates. A page photographed at an angle still has one corner in
     * each of the four quadrants of the frame, which is what this relies on. */
    var sum = pts.map(function (p) { return p[0] + p[1]; });
    var dif = pts.map(function (p) { return p[0] - p[1]; });
    var tl = pts[sum.indexOf(Math.min.apply(null, sum))];
    var br = pts[sum.indexOf(Math.max.apply(null, sum))];
    var tr = pts[dif.indexOf(Math.max.apply(null, dif))];
    var bl = pts[dif.indexOf(Math.min.apply(null, dif))];
    return [tl, tr, br, bl];
  }

  function cropToQuad(shot, quad, detW, detH) {
    if (!cvReady || !shot || !quad) return null;
    try {
      var sx = shot.width / detW, sy = shot.height / detH;
      var p = orderQuad(quad.map(function (q) { return [q[0] * sx, q[1] * sy]; }));
      if (new Set(p.map(pt=>pt.join(","))).size!==4) return null;
      var wt = Math.hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]);
      var wb = Math.hypot(p[2][0] - p[3][0], p[2][1] - p[3][1]);
      var hl = Math.hypot(p[3][0] - p[0][0], p[3][1] - p[0][1]);
      var hr = Math.hypot(p[2][0] - p[1][0], p[2][1] - p[1][1]);
      var W = Math.max(1, Math.round(Math.max(wt, wb)));
      var H = Math.max(1, Math.round(Math.max(hl, hr)));
      if (W < 100 || H < 100 || W*H < shot.width*shot.height*0.16 || W*H > shot.width*shot.height*1.3) return null;
      var src = cv.imread(shot);
      var dst = new cv.Mat();
      var from = cv.matFromArray(4, 1, cv.CV_32FC2,
        [p[0][0], p[0][1], p[1][0], p[1][1], p[2][0], p[2][1], p[3][0], p[3][1]]);
      var to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W - 1, 0, W - 1, H - 1, 0, H - 1]);
      var M = cv.getPerspectiveTransform(from, to);
      cv.warpPerspective(src, dst, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
      var out = document.createElement('canvas');
      out.width = W; out.height = H;
      cv.imshow(out, dst);
      src.delete(); dst.delete(); from.delete(); to.delete(); M.delete();
      return { canvas: out, w: W, h: H };
    } catch (e) {
      if (window.diagLog) window.diagLog('crop failed: ' + (e && e.name) + ' ' + (e && e.message ? String(e.message).slice(0, 80) : ''));
      return null;
    }
  }


  function find(video){
    if(!cvReady)return null;
    try{
      const r=detectBoundary(video);
      if(!r)return null;
      const candidates=r.quads.filter(q=>!q.onBorder);
      if(candidates.length!==1)return null;
      const q=candidates[0], points=orderQuad(q.quad);
      if(new Set(points.map(p=>p.join(','))).size!==4)return null;
      return {points,w:r.w,h:r.h,area:q.areaFrac};
    }catch(e){return null;}
  }
  /* One scan that returns both what may be captured (boundary, same gates as
   * find) and what the frame looks like (probe), so guidance costs no extra work. */
  function scan(video) {
    if (!cvReady || !video || !video.videoWidth) return { boundary: null, probe: null, count: 0 };
    try {
      var r = detectBoundary(video);
      if (!r) return { boundary: null, probe: null, count: 0 };
      var qs = r.quads.filter(function (q) { return !q.onBorder; });
      var boundary = null;
      if (qs.length === 1) {
        var pts = orderQuad(qs[0].quad);
        if (new Set(pts.map(function (p) { return p.join(','); })).size === 4)
          boundary = { points: pts, w: r.w, h: r.h, area: qs[0].areaFrac };
      }
      return { boundary: boundary, probe: r.probe, count: qs.length };
    } catch (e) { return { boundary: null, probe: null, count: 0 }; }
  }

  /* One instruction, from the first measurement that is not yet good enough.
   * Every line names a movement the reader can make; no line guesses distance
   * from text or page size, and none asks the phone to be moved further away. */
  function direct(p, count) {
    // One page, every gate passed: nothing to change, so the capture may go ahead.
    if (count === 1 && p) { var dx=p.cx-.5,dy=p.cy-.5; if(Math.abs(dx)>.105&&Math.abs(dx)>=Math.abs(dy))return dx<0?'move_left':'move_right'; if(Math.abs(dy)>.105)return dy<0?'move_top':'move_bottom'; return 'hold'; }
    // More than one page boundary: ask for one page, not a direction.
    if (count > 1) return 'one_page';
    if (!p) return 'plain';
    if(p.areaFrac<.10&&(!(p.support>=.50)||!(p.rectErr<=.39)))return 'plain';
    var dx = p.cx - 0.5, dy = p.cy - 0.5;
    // The largest error first: an off-centre page is the one thing that fixes most frames.
    if (Math.abs(dx) > 0.105 && Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'move_left' : 'move_right';
    if (Math.abs(dy) > 0.105) return dy < 0 ? 'move_top' : 'move_bottom';
    if (p.areaFrac < 0.30) return 'closer';
    // The page fills the picture or its outline reaches the frame edge: the one
    // movement that fixes it is distance, and it is the movement a reader cannot
    // guess. Saying it is the whole point of measuring.
    if (p.areaFrac > 0.92 || p.onBorder) return 'farther';
    if (p.rectErr > 0.39 || (p.tilt && p.tilt < 0.73)) return 'tilt';
    if (p.support < 0.45) return 'edges_unclear';
    return 'page_edges';
  }

  // Direction is based on a stable, credible quad, not pixel brightness.
  // "left" and "right" mean phone movement in the camera preview axes.
  function guidance(q){
    if(!q)return 'edges_unclear';
    const c=centroid(q.points), dx=c[0]/q.w-.5,dy=c[1]/q.h-.5;
    if(Math.abs(dx)>.105&&Math.abs(dx)>=Math.abs(dy))return dx<0?'move_left':'move_right';
    if(Math.abs(dy)>.105)return dy<0?'move_top':'move_bottom';
    const [tl,tr,br,bl]=q.points;
    const wt=Math.hypot(tr[0]-tl[0],tr[1]-tl[1]),wb=Math.hypot(br[0]-bl[0],br[1]-bl[1]);
    const hl=Math.hypot(bl[0]-tl[0],bl[1]-tl[1]),hr=Math.hypot(br[0]-tr[0],br[1]-tr[1]);
    if(Math.min(wt,wb)/Math.max(wt,wb)<.73||Math.min(hl,hr)/Math.max(hl,hr)<.73)return 'tilt';
    // No distance guess when the edges aren't visible or page size is unknown.
    // An adequately centered, credible quad can be perspective-corrected.
    return 'hold';
  }
  function same(a,b){
    if(!a||!b||a.w!==b.w||a.h!==b.h)return false;
    const d=Math.hypot(a.w,a.h);
    return Math.abs(a.area-b.area)<0.035 && a.points.every((p,i)=>Math.hypot(p[0]-b.points[i][0],p[1]-b.points[i][1])<0.025*d);
  }
  function straighten(shot,last){
    if(!last||!cvReady)return null;
    try{
      // Re-detect the exact captured canvas, not an earlier preview. The
      // previous stable corners must match; otherwise refuse the upload.
      const w=last.w,h=last.h;detCanvas.width=w;detCanvas.height=h;
      detCtx.drawImage(shot,0,0,w,h);
      const r=detectFromCanvas(detCanvas,w,h);
      const qs=r.quads.filter(q=>!q.onBorder);
      if(qs.length!==1)return null;
      const current={points:orderQuad(qs[0].quad),w,h,area:qs[0].areaFrac};
      if(!same(current,last))return null;
      // Inset rather than expand: interpolation must not pull in nearby documents.
      const center=centroid(current.points);
      const padded=current.points.map(pt=>[Math.max(0,Math.min(w-1,center[0]+(pt[0]-center[0])*0.98)),Math.max(0,Math.min(h-1,center[1]+(pt[1]-center[1])*0.98))]);
      return cropToQuad(shot,padded,w,h)?.canvas||null;
    }catch(e){return null;}
  }
  // Only called with the same immutable canvas that was just scanned.
  // The coordinates are the measured polygon, not a guessed full-frame box.
  function cropVerified(shot,q){
    if(!q||!shot||!cvReady)return null;
    const center=centroid(q.points);
    const inset=q.points.map(pt=>[center[0]+(pt[0]-center[0])*.98,center[1]+(pt[1]-center[1])*.98]);
    return cropToQuad(shot,inset,q.w,q.h)?.canvas||null;
  }
  function isolateStill(shot){
    if(!cvReady||!shot||!shot.width||!shot.height)return null;
    const w=CFG.workW,h=Math.max(1,Math.round(shot.height*w/shot.width));
    detCanvas.width=w;detCanvas.height=h;detCtx.drawImage(shot,0,0,w,h);
    try{
      const r=detectFromCanvas(detCanvas,w,h),qs=r.quads.filter(q=>!q.onBorder);
      if(qs.length!==1)return null;
      const points=orderQuad(qs[0].quad);
      if(new Set(points.map(p=>p.join(','))).size!==4)return null;
      return cropVerified(shot,{points,w,h,area:qs[0].areaFrac});
    }catch(e){return null;}
  }
  window.DocumentEdges={load:loadDetector,find,scan,direct,same,straighten,isolateStill,cropVerified,guidance,ready:()=>cvReady};
})();


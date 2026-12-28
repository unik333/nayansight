/* NayanSight: one camera session, one frame, one upload. No image-quality
 * heuristic may veto a frame; OCR determines whether there are readable words.
 * The full preview is the actual capture source. */
(function () {
  'use strict';
  const video = document.getElementById('preview');
  const sample = document.createElement('canvas');
  const ctx = sample.getContext('2d', {willReadFrequently: true});
  const outline=document.getElementById('pageOutline'), polygon=document.getElementById('pagePolygon');
  let boundary=null,boundaryTicks=0,ticks=0,lastGuide=null,lastGuideAt=0;
  let generation = 0, stream = null, timer = null, running = false, capturing = false;
  let startedAt = 0, last = null, steady = 0;
  const SETTLE_MS = 1750, FALLBACK_MS = 5200, DEADLINE_MS = 9500, TICK_MS = 150;
  function release() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
    video.pause(); video.srcObject = null; video.hidden = true;
    outline.hidden=true;
    running = false; capturing = false;
  }
  function stop() { generation++; release(); }
  async function start(onReady, onFrame, onError, onGuide) {
    stop();
    const id = generation;
    try {
      const granted = await navigator.mediaDevices.getUserMedia({
        video: {facingMode: {ideal: 'environment'}, width: {ideal: 1920}, height: {ideal: 1080}},
        audio: false
      });
      if (id !== generation) { granted.getTracks().forEach(t=>t.stop()); return; }
      stream = granted;
      video.srcObject = stream; video.hidden = false;
      await video.play();
      if (id !== generation) return;
      running = true; startedAt = performance.now(); last = null; steady = 0;boundary=null;boundaryTicks=0;ticks=0;lastGuide=null;lastGuideAt=0;
      window.DocumentEdges?.load();
      onReady();
      function loop() {
        if (id !== generation || !running || capturing) return;
        const elapsed = performance.now()-startedAt;
        if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
          sample.width = 160; sample.height = Math.max(1, Math.round(160*video.videoHeight/video.videoWidth));
          ctx.drawImage(video, 0, 0, sample.width, sample.height);
          const pixels = ctx.getImageData(0,0,sample.width,sample.height).data;
          let motion = 0;
          if (last && last.length === pixels.length) {
            for (let i=0;i<pixels.length;i+=4) motion += Math.abs(pixels[i]-last[i]);
            motion /= pixels.length/4;
            steady = motion < 8 ? steady+1 : 0;
          }
          last = pixels;
          if(++ticks%2===0){
            const current=window.DocumentEdges?.find(video)||null;
            if(current){
              boundaryTicks=window.DocumentEdges.same(current,boundary)?boundaryTicks+1:1;
              boundary=current;
              if(boundaryTicks>=2){
                outline.setAttribute('viewBox','0 0 '+current.w+' '+current.h);
                polygon.setAttribute('points',current.points.map(p=>p.join(',')).join(' '));
                outline.hidden=false;
                
              }
            } else {boundary=null;boundaryTicks=0;outline.hidden=true;}
          }
          const guide=boundaryTicks>=3?window.DocumentEdges.guidance(boundary):null;
          // Give one measured correction at a time. Never keep repeating the
          // same cue, and never let uncertain geometry veto a book page.
          if(guide && guide!==lastGuide && (lastGuide===null||elapsed-lastGuideAt>=2400)){
            lastGuide=guide;lastGuideAt=elapsed;onGuide?.(guide);
          } else if(!guide && elapsed>=2800 && lastGuide===null){
            lastGuide='edges_unclear';lastGuideAt=elapsed;onGuide?.(lastGuide);
          }
          const centered=guide==='hold';
          const needsAdjustment=guide&&guide!=='hold';
          if ((elapsed >= SETTLE_MS && steady>=3 && centered && elapsed-lastGuideAt>=800) ||
              (elapsed >= FALLBACK_MS && steady >= 5 && !needsAdjustment) ||
              elapsed >= DEADLINE_MS) {
            capture(id,onFrame,onError); return;
          }
        } else if (elapsed > 10000) {
          stop(); onError('The camera has not supplied an image. Please try again.'); return;
        }
        timer = setTimeout(loop,TICK_MS);
      }
      window.Guided.shootNow = () => capture(id,onFrame,onError);
      loop();
    } catch (e) {
      if (id !== generation) return;
      stop(); onError('Camera unavailable. Allow camera access or use the phone camera.');
    }
  }
  function capture(id,onFrame,onError) {
    if (id !== generation || capturing || !running || video.readyState < 2 || !video.videoWidth) return;
    capturing = true;
    try {
      const shot = document.createElement('canvas');
      const scale = Math.min(1,1800/Math.max(video.videoWidth,video.videoHeight));
      shot.width = Math.round(video.videoWidth*scale); shot.height = Math.round(video.videoHeight*scale);
      shot.getContext('2d').drawImage(video,0,0,shot.width,shot.height);
      // Recheck the exact captured frame to avoid a stale or wrong crop.
      const corrected=boundaryTicks>=3&&window.DocumentEdges.guidance(boundary)==='hold'?window.DocumentEdges?.straighten(shot,boundary):null;
      const output=corrected||shot;
      const mode=corrected?'perspective':'frame';
      release();
      output.toBlob(blob => {
        if (id !== generation) return;
        if (!blob) { onError('Could not take the photo. Please try again.'); return; }
        if (navigator.vibrate) {try {navigator.vibrate(80);}catch(e){}}
        onFrame(new File([blob],'page.jpg',{type:'image/jpeg'}),mode);
      },'image/jpeg',0.94);
    } catch(e) { release(); if (id===generation) onError('Could not take the photo. Please try again.'); }
  }
  window.Guided = {start,stop,shootNow:()=>{},running:()=>running};
  setTimeout(()=>window.DocumentEdges?.load(),100);
})();

/* One camera session, one isolated crop, one upload. No full-frame fallback. */
(function () {
  'use strict';
  const video=document.getElementById('preview');
  const sample=document.createElement('canvas'),ctx=sample.getContext('2d',{willReadFrequently:true});
  const outline=document.getElementById('pageOutline'),polygon=document.getElementById('pagePolygon');
  let boundary=null,boundaryTicks=0,ticks=0,attempts=0,lastGuideAt=0,probe=null,seenCount=0,lastGuideKey='';
  let region=null,regionTicks=0,allowRegion=false;
  let generation=0,stream=null,timer=null,running=false,capturing=false;
  let startedAt=0,last=null,steady=0;
  const TICK_MS=150,SETTLE_MS=1750,ATTEMPT_MS=3300,DETECTOR_WAIT_MS=7000;
  const noPage='I could not see the whole page. No photo was sent. Hold the phone further from the page so the table shows around it, then try again.';
  function release(){
    if(timer)clearTimeout(timer);timer=null;
    if(stream)stream.getTracks().forEach(t=>t.stop());stream=null;
    video.pause();video.srcObject=null;video.hidden=true;outline.hidden=true;running=false;capturing=false;
  }
  function stop(){generation++;release();}
  async function start(onReady,onFrame,onError,onGuide,options){
    stop();const id=generation;allowRegion=!!options?.visibleText;region=null;regionTicks=0;
    try{
      const granted=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}},audio:false});
      if(id!==generation){granted.getTracks().forEach(t=>t.stop());return;}
      stream=granted;video.srcObject=stream;video.hidden=false;await video.play();
      if(id!==generation)return;
      running=true;startedAt=performance.now();last=null;steady=0;boundary=null;boundaryTicks=0;ticks=0;attempts=0;lastGuideAt=0;probe=null;
      window.DocumentEdges?.load();onReady();
      let detectorStarted=false,holdSince=0;
      function loop(){
        if(id!==generation||!running||capturing)return;
        const now=performance.now(),elapsed=now-startedAt;
        if(!window.DocumentEdges?.ready()){
          if(elapsed>DETECTOR_WAIT_MS){stop();onError('Page detector not ready. No photo was sent. Please try again.');return;}
          timer=setTimeout(loop,TICK_MS);return;
        }
        if(!detectorStarted){detectorStarted=true;startedAt=now;}
        if(video.readyState>=2&&video.videoWidth&&video.videoHeight){
          sample.width=160;sample.height=Math.max(1,Math.round(160*video.videoHeight/video.videoWidth));
          ctx.drawImage(video,0,0,sample.width,sample.height);
          const pixels=ctx.getImageData(0,0,sample.width,sample.height).data;
          if(last&&last.length===pixels.length){
            let motion=0;for(let i=0;i<pixels.length;i+=4)motion+=Math.abs(pixels[i]-last[i]);
            steady=motion/(pixels.length/4)<8?steady+1:0;
          }
          last=pixels;
          if(++ticks%2===0){
            const seen=window.DocumentEdges.scan(video);
            probe=seen.probe;seenCount=seen.count;
            const candidate=allowRegion&&seenCount<=1?window.VisibleTextRegion?.inspect(video):null;
            if(candidate){regionTicks=window.VisibleTextRegion.same(candidate,region)?regionTicks+1:1;region=candidate;}
            else{region=null;regionTicks=0;}
            const current=seen.boundary;
            if(current){
              boundaryTicks=window.DocumentEdges.same(current,boundary)?boundaryTicks+1:1;boundary=current;
              if(boundaryTicks>=2){outline.setAttribute('viewBox','0 0 '+current.w+' '+current.h);polygon.setAttribute('points',current.points.map(p=>p.join(',')).join(' '));outline.hidden=false;}
              else outline.hidden=true;
            }else{boundary=null;boundaryTicks=0;outline.hidden=true;}
          }
          // One instruction from what the frame measures, whether or not it is
          // good enough to capture yet. 'hold' only when every gate passes.
          let guide=window.DocumentEdges.direct(probe,seenCount);
          // For a stable text column, guide using the observed column rather than
          // guessing a page edge. No premature auto-capture in experimental mode.
          if(allowRegion&&seenCount<=1&&regionTicks>=2&&region){
            const dx=(region.x+region.r)/2-.5,dy=(region.y+region.b)/2-.5;
            guide=Math.abs(dx)>.12&&Math.abs(dx)>=Math.abs(dy)?(dx<0?'move_left':'move_right'):Math.abs(dy)>.14?(dy<0?'move_top':'move_bottom'):'text_hold';
          }
          // A centered stable outline can be captured without waiting for retries.
          // The outline must also have been stable for three scans: capture()
          // straightens only from a stable boundary and refuses without one.
          if(!allowRegion&&guide==='hold'&&boundaryTicks>=3&&steady>=3){
            if(!holdSince){holdSince=now;onGuide?.('hold');}
            if(now-startedAt>=SETTLE_MS&&now-holdSince>=800){capture(id,onFrame,onError);return;}
          }else holdSince=0;
          // Two chances to adjust. After both, capture only if the same
          // credible boundary is still visible. Skew/off-centering is okay:
          // perspective correction works without a perfectly centered page.
          if(now-startedAt>=1500&&attempts<2&&(attempts===0||now-lastGuideAt>=ATTEMPT_MS)){
            if(guide!=='hold'||allowRegion){
              if(allowRegion&&guide==='hold')guide='edges_unclear';
              // Never the same sentence twice: the second try names the same
              // action with the detail the first one left out.
              let key=guide;
              if(key===lastGuideKey)key=key+'_2';
              lastGuideKey=key.replace(/_2$/,'');
              attempts++;lastGuideAt=now;onGuide?.(key);
            }
          }
          if(attempts===2&&now-lastGuideAt>=ATTEMPT_MS){
            if(allowRegion&&seenCount<=1&&regionTicks>=3&&steady>=3){capture(id,onFrame,onError,true);return;}
            if(!allowRegion&&boundaryTicks>=3&&steady>=3){capture(id,onFrame,onError);return;}
            stop();onError(noPage);return;
          }
          // Absolute upper bound also handles continuously moving frames.
          if(now-startedAt>12000){stop();onError(noPage);return;}
        }else if(now-startedAt>10000){stop();onError('The camera has not supplied an image. No photo was sent. Please try again.');return;}
        timer=setTimeout(loop,TICK_MS);
      }
      window.Guided.shootNow=()=>{
        // The shutter fires on one good look, not on the automatic stability
        // timer. Whatever it produces is re-checked before anything is encoded.
        if(allowRegion&&region&&seenCount<=1){capture(id,onFrame,onError,true);return;}
        if(boundary||region){capture(id,onFrame,onError,false,true);return;}
        onGuide?.(window.DocumentEdges.direct(probe,seenCount));
      };
      loop();
    }catch(e){if(id!==generation)return;stop();onError('Camera unavailable. Allow camera access or use the phone camera.');}
  }
  function capture(id,onFrame,onError,useRegion=false,manual=false){
    if(id!==generation||capturing||!running||video.readyState<2||!video.videoWidth)return;
    capturing=true;
    try{
      const shot=document.createElement('canvas'),scale=Math.min(1,1800/Math.max(video.videoWidth,video.videoHeight));
      shot.width=Math.round(video.videoWidth*scale);shot.height=Math.round(video.videoHeight*scale);
      shot.getContext('2d').drawImage(video,0,0,shot.width,shot.height);
      let mode=useRegion?'text_region':'perspective';
      let corrected=useRegion?window.VisibleTextRegion.crop(shot,region)
        :(boundary?window.DocumentEdges.straighten(shot,boundary):null);
      /* The shutter is the reader's own decision, so it also accepts a tight
       * text-column crop when the page boundary will not hold. Still a crop. */
      if(!corrected&&manual&&window.VisibleTextRegion){
        corrected=window.VisibleTextRegion.crop(shot,region);
        if(corrected)mode='text_region';
      }
      // No other frame may be encoded or uploaded.
      release();
      if(!corrected){onError(noPage);return;}
      corrected.toBlob(blob=>{
        if(id!==generation)return;
        if(!blob){onError('Could not prepare the cropped page. No photo was sent.');return;}
        if(navigator.vibrate){try{navigator.vibrate(80);}catch(e){}}
        onFrame(new File([blob],'page.jpg',{type:'image/jpeg'}),mode);
      },'image/jpeg',.94);
    }catch(e){release();if(id===generation)onError(noPage);}
  }
  window.Guided={start,stop,shootNow:()=>{},running:()=>running};
  setTimeout(()=>window.DocumentEdges?.load(),100);
})();


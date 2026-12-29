/* Scan and crop the SAME immutable frame. No full-camera-frame upload. */
(function(){
'use strict';
const video=document.getElementById('preview'),outline=document.getElementById('pageOutline'),polygon=document.getElementById('pagePolygon');
let generation=0,stream=null,timer=null,running=false,capturing=false,manual=null;
const TICK=250,WAIT=10000,ALIGN=4200;
const frame=document.createElement('canvas'), motion=document.createElement('canvas');
let priorPixels=null;
function snap(){
 if(video.readyState<2||!video.videoWidth||!video.videoHeight)return false;
 const scale=Math.min(1,1600/Math.max(video.videoWidth,video.videoHeight));
 frame.width=Math.round(video.videoWidth*scale);frame.height=Math.round(video.videoHeight*scale);
 frame.getContext('2d').drawImage(video,0,0,frame.width,frame.height);
 if(!Object.getOwnPropertyDescriptor(frame,'videoWidth'))Object.defineProperties(frame,{videoWidth:{get:()=>frame.width},videoHeight:{get:()=>frame.height}});
 return true;
}
function steadyFrame(){
 motion.width=120;motion.height=Math.max(1,Math.round(120*frame.height/frame.width));
 const c=motion.getContext('2d',{willReadFrequently:true});c.drawImage(frame,0,0,motion.width,motion.height);
 const pixels=c.getImageData(0,0,motion.width,motion.height).data;
 let delta=Infinity;
 if(priorPixels?.length===pixels.length){delta=0;for(let i=0;i<pixels.length;i+=4)delta+=Math.abs(pixels[i]-priorPixels[i]);delta/=pixels.length/4;}
 priorPixels=pixels;return delta<8;
}
function release(){priorPixels=null;
 clearTimeout(timer);timer=null;
 if(stream)stream.getTracks().forEach(t=>t.stop());stream=null;
 video.pause();video.srcObject=null;video.hidden=true;outline.hidden=true;running=false;capturing=false;manual=null;
}
function stop(){generation++;release();}
function fail(id,onError,message){if(id!==generation)return;stop();onError(message);}
function report(data){window.diagLog?.('capture '+JSON.stringify(data));}
function detect(visible){
 const e=window.DocumentEdges.scan(frame);
 // Text measurements guide the phone even when no exact page boundary is
 // available. Uploading a partial text crop remains an explicit opt-in.
 const t=!e.boundary&&e.count<=1?window.VisibleTextRegion?.inspect(frame):null;
 const mode=e.boundary?'perspective':visible&&t?'text_region':null;
 const candidate=e.boundary||(visible&&t);
 let guide=e.boundary?window.DocumentEdges.guidance(e.boundary):window.DocumentEdges.direct(e.probe,e.count);
 if(!e.boundary&&t&&e.count<=1){
   const dx=(t.x+t.r)/2-.5,dy=(t.y+t.b)/2-.5;
   if(Math.abs(dx)>.105&&Math.abs(dx)>=Math.abs(dy))guide=dx<0?'move_left':'move_right';
   else if(Math.abs(dy)>.13)guide=dy<0?'move_top':'move_bottom';
   else if(visible)guide='text_hold';
   else if(e.probe?.onBorder||t.y<.02||t.b>.98)guide='farther';
   else guide='edges_unclear';
 }
 return {e,t,mode,candidate,guide};
}
function draw(d){
 if(d.e.boundary){
   let q=d.e.boundary;outline.setAttribute('viewBox','0 0 '+q.w+' '+q.h);polygon.setAttribute('points',q.points.map(p=>p.join(',')).join(' '));outline.hidden=false;
 }else if(d.mode==='text_region'){
   let q=d.t;outline.setAttribute('viewBox','0 0 1000 1000');polygon.setAttribute('points',[[q.x,q.y],[q.r,q.y],[q.r,q.b],[q.x,q.b]].map(p=>p.map(x=>Math.round(x*1000)).join(',')).join(' '));outline.hidden=false;
 }else outline.hidden=true;
}
function exportCrop(id,d,onFrame,onError){
 if(id!==generation||capturing||!running||!d.mode)return;
 capturing=true;
 // The exact analyzed canvas has not been drawn again since detect().
 const crop=d.mode==='perspective'?window.DocumentEdges.cropVerified(frame,d.e.boundary):window.VisibleTextRegion.cropVerified(frame,d.t);
 report({event:'encode',mode:d.mode,width:crop?.width||0,height:crop?.height||0,frameWidth:frame.width,frameHeight:frame.height});
 release();
 if(!crop){onError('I found a possible page but could not isolate a safe crop. No photo was sent.');return;}
 crop.toBlob(blob=>{
   if(id!==generation)return;
   if(!blob){onError('Could not prepare the cropped page. No photo was sent.');return;}
   try{navigator.vibrate?.(80);}catch(e){}
   onFrame(new File([blob],'page.jpg',{type:'image/jpeg'}),d.mode);
 },'image/jpeg',.94);
}
async function start(onReady,onFrame,onError,onGuide,options){
 stop();const id=generation,visible=!!options?.visibleText;
 try{
   let granted=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}},audio:false});
   if(id!==generation){granted.getTracks().forEach(t=>t.stop());return;}
   stream=granted;video.srcObject=granted;video.hidden=false;await video.play();
   if(id!==generation)return;
   running=true;window.DocumentEdges.load();onReady();
   let opened=performance.now(),began=0,last=null,stable=0,attempts=0,lastGuideAt=0,lastGuide='',holdSpoken=false,cueUntil=0,cueToken=0;
   function speak(key){
     const token=++cueToken;cueUntil=performance.now()+10500;
     Promise.resolve(onGuide?.(key)).catch(()=>{}).finally(()=>{
       if(id!==generation||token!==cueToken)return;
       cueUntil=performance.now();lastGuideAt=cueUntil;
     });
   }
   function loop(){
     if(id!==generation||!running||capturing)return;
     const now=performance.now();
     try{
      if(!window.DocumentEdges.ready()||!snap()){
       if(now-opened>WAIT){fail(id,onError,'Camera or page detector not ready. No photo was sent.');return;}
       timer=setTimeout(loop,TICK);return;
      }
      if(!began)began=now;
      const d=detect(visible);
      const same=d.mode&&d.mode===last?.mode&&(d.mode==='perspective'?window.DocumentEdges.same(d.candidate,last.candidate):window.VisibleTextRegion.same(d.candidate,last.candidate));
      const motionOK=steadyFrame();stable=d.candidate?(same&&motionOK?stable+1:1):0; last=d;
      draw(d);
      report({event:'scan',width:frame.width,height:frame.height,mode:d.mode,count:d.e.count,probe:d.e.probe,text:d.t,guide:d.guide,stable});
      const centered=['hold','text_hold'].includes(d.guide);
      // Commit the exact frame at the instant the detector locks. Previously
      // we announced HOLD, kept replacing the frame for the duration of speech,
      // and lost the lock to normal hand motion. That restarted the hold cue
      // indefinitely. The existing 3-frame stable criterion is unchanged.
      const adjustmentsDone=attempts===2&&now>=cueUntil&&now-lastGuideAt>=ALIGN;
      if(d.candidate&&stable>=3&&(centered||adjustmentsDone)){
       report({event:'auto_lock',stable,mode:d.mode,attempts});
       exportCrop(id,d,onFrame,onError);return;
      }
      // The hold hint is advisory, and can never delay/undo a valid lock.
      // It is given once at most. read() announces the captured crop and
      // cancels any still-playing guidance when the actual capture commits.
      if(centered&&d.candidate&&!holdSpoken&&now>=cueUntil){
       holdSpoken=true;speak(d.mode==='perspective'?'hold':'text_hold');
      }
      if(!centered&&now>=cueUntil&&attempts<2&&(now-began>=1100)&&(attempts===0||now-lastGuideAt>=ALIGN)){
       let key=d.guide;if(lastGuide===key)key+='_2';
       lastGuide=d.guide;lastGuideAt=now;attempts++;speak(key);
      }
      if(adjustmentsDone||now-began>32000){
       // At the limit take a current, already-validated crop if consecutive
       // frames agree and movement is low. Never fall back to the raw image,
       // a vanished candidate, or a guessed boundary.
       if(d.candidate&&stable>=2&&motionOK){
        report({event:'auto_lock_after_adjustments',stable,mode:d.mode,attempts});
        exportCrop(id,d,onFrame,onError);return;
       }
       fail(id,onError,'I could not isolate a readable page safely. No photo was sent.');return;
      }
      timer=setTimeout(loop,TICK);
     }catch(e){report({event:'error',name:e?.name});fail(id,onError,'Camera analysis failed. No photo was sent.');}
   }
   manual=()=>{
     if(id!==generation||!running||capturing||!window.DocumentEdges.ready()||!snap())return;
     const d=detect(visible);
     report({event:'manual',mode:d.mode,width:frame.width,height:frame.height,guide:d.guide});
     if(d.mode)exportCrop(id,d,onFrame,onError);
     else speak(d.guide);
   };
   loop();
 }catch(e){fail(id,onError,'Camera unavailable. Allow camera access or use the phone camera.');}
}
window.Guided={start,stop,shootNow:()=>manual?.(),running:()=>running};
setTimeout(()=>window.DocumentEdges?.load(),100);
})();


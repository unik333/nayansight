/* A single owner of the reading session. Every asynchronous continuation checks
 * its generation before changing UI or speaking. No background tap starts a scan. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const ids = ['start','readPage','continueLast','recap','playDoc','stop','stopAll','resume','again','shutter','stopTrying','fallback'];
  const controls = Object.fromEntries(ids.map(k=>[k,$(k)]));
  const LANGS = {'te-IN':'Telugu','hi-IN':'Hindi','en-IN':'English','bn-IN':'Bengali','gu-IN':'Gujarati','kn-IN':'Kannada','ml-IN':'Malayalam','mr-IN':'Marathi','od-IN':'Odia','pa-IN':'Punjabi','ta-IN':'Tamil'};
  const LANG_KEY='telugu-page-reader.lang.v1', SAVE_KEY='nayansight.progress.v2', MODE_KEY='nayansight.speechmode.v2';
  const visibleTextMode=$('visibleTextMode');
  const select=$('lang'), status=$('status'), out=$('text'), startScreen=$('startScreen');
  const diagEnabled=new URLSearchParams(location.search).get('diag')==='1';
  let state='idle', generation=0, abort=null, chunks=[], position=0, readingLang='en-IN';
  /* Two ways to speak, chosen by the reader and remembered on the device.
   * 'sr': TalkBack does all the talking; the app plays only the document, on request.
   * 'app': the app speaks guidance and reads the page by itself, as before. */
  let speechMode='sr', lastSaid='';
  let audioCtx=null, source=null, media=null, finishPlayback=null, cueEpoch=0, speechCache=new Map(), stopped=false;
  function log(s) {
    if(!diagEnabled) return;
    const box=$('diag'); box.hidden=false; $('diagCopy').hidden=false;
    box.textContent=(box.textContent+'\n'+new Date().toISOString().slice(11,23)+' '+s).trim().split('\n').slice(-50).join('\n');
  }
  window.diagLog=log; // Local diagnostics contain geometry/timing only, never camera pixels.
  $('diagCopy').onclick=()=>navigator.clipboard?.writeText($('diag').textContent).catch(()=>{});
  function appVoice(){return speechMode==='app';}
  function setLive(){
    // In app voice mode the app itself speaks, so the live region stays quiet and
    // TalkBack does not repeat every line in a second voice.
    status.setAttribute('aria-live',appVoice()?'off':'polite');
  }
  function say(s,lang='en') {
    // Brief and deduplicated: the same sentence is never written twice in a row.
    const text=String(s||'').trim();
    if(!text||text===lastSaid)return;
    lastSaid=text;
    status.lang=lang.split('-')[0];status.textContent=text;
  }
  function focus(id) {
    // Screen reader mode never moves focus by itself: an automatic focus change
    // makes TalkBack talk over whatever is happening.
    if(!appVoice())return;
    try { controls[id]?.focus({preventScroll:true}); } catch(e){}
  }
  function show(name,visible,focusOn) {
    state=name;
    ids.forEach(id=>controls[id].hidden=!visible.includes(id));
    startScreen.hidden=!visible.includes('start');
    select.disabled=['opening','camera','reading','playing','paused','recap','readyToPlay'].includes(name);
    setLive();
    if(focusOn) focus(focusOn);
  }
  const GUIDE_TEXT={move_left:'Move the phone slightly left.',move_right:'Move the phone slightly right.',move_top:'Move the phone slightly towards its top edge.',move_bottom:'Move the phone slightly towards its bottom edge.',tilt:'Hold the phone parallel to the page.',hold:'Page edges detected. Hold still.',edges_unclear:'Page edges are unclear. Hold the phone flat over the page.',lift:'Keep the phone parallel to the page. Slowly lift it a little until the page edges are in view.',closer:'Move the phone a little closer to the page.',one_page:'Point the phone at one page only.',page_edges:'Turn the phone so the page edges are inside the picture.',farther:'Hold the phone a little further from the page so the whole page fits in the picture.',farther_2:'Move the phone a little farther away so more of the page fits.',closer_2:'Move the phone closer, until the page fills most of the picture.',page_edges_2:'Keep the phone parallel to the page and show more of the page.',tilt_2:'Straighten the phone so the top edge of the page runs level with the picture.',plain:'Point the phone towards one printed page. Hold it steady.'};
  GUIDE_TEXT.text_hold='One text column detected. Hold still; some of the page may be missing.';
  GUIDE_TEXT.text_hold_2='Keep the phone steady. Only the visible text column will be cropped.';
  const GUIDE_TE={move_left:'ఫోన్‌ను కొంచెం ఎడమ వైపుకు జరపండి.',move_right:'ఫోన్‌ను కొంచెం కుడి వైపుకు జరపండి.',move_top:'ఫోన్‌ను పై అంచు వైపుకు కొంచెం జరపండి.',move_bottom:'ఫోన్‌ను కింది అంచు వైపుకు కొంచెం జరపండి.',tilt:'ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకోండి.',hold:'పేజీ అంచులు కనిపిస్తున్నాయి. ఫోన్‌ను కదపకండి.',edges_unclear:'పేజీ అంచులు స్పష్టంగా కనిపించడం లేదు. ఫోన్‌ను పేజీ పైన సమాంతరంగా పట్టుకోండి.',lift:'ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకోండి. పేజీ అంచులు కనిపించే వరకు ఫోన్‌ను కొద్దిగా నెమ్మదిగా పైకి ఎత్తండి.',closer:'ఫోన్‌ను పేజీకి కొంచెం దగ్గరగా తీసుకురండి.',one_page:'ఒకే ఒక పేజీ మాత్రమే కనిపించేలా ఫోన్‌ను పట్టుకోండి.',page_edges:'పేజీ అంచులు చిత్రంలో కనిపించేలా ఫోన్‌ను తిప్పండి.',farther:'పేజీ మొత్తం చిత్రంలో కనిపించేలా ఫోన్‌ను కొంచెం దూరంగా పట్టుకోండి.',farther_2:'పేజీలో మరింత భాగం కనిపించేలా ఫోన్‌ను కొద్దిగా దూరంగా తీసుకెళ్లండి.',closer_2:'పేజీ చిత్రంలో ఎక్కువ భాగం నిండే వరకు ఫోన్‌ను దగ్గరగా తీసుకురండి.',page_edges_2:'ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకుని పేజీలో మరింత భాగం కనిపించేలా చేయండి.',tilt_2:'పేజీ పై అంచు చిత్రానికి సమాంతరంగా ఉండేలా ఫోన్‌ను నేరుగా పట్టుకోండి.',plain:'ఫోన్‌ను ఒకే ఒక ముద్రించిన పేజీ వైపు చూపించండి. ఫోన్‌ను కదపకుండా పట్టుకోండి.'};
  GUIDE_TE.text_hold='ఒక వచన భాగం కనిపిస్తోంది. ఫోన్‌ను కదపకండి. పేజీలో కొన్ని భాగాలు కనిపించకపోవచ్చు.';
  GUIDE_TE.text_hold_2='ఫోన్‌ను కదపకుండా పట్టుకోండి. కనిపిస్తున్న వచన భాగం మాత్రమే పంపబడుతుంది.';
  Object.assign(GUIDE_TEXT,{"move_left_2": "Move a little more to the left.", "move_right_2": "Move a little more to the right.", "move_top_2": "Move a little more towards the top of the phone.", "move_bottom_2": "Move a little more towards the bottom of the phone.", "one_page_2": "Aim at just one of the visible pages.", "plain_2": "Point towards the printed words and hold the phone steady.", "edges_unclear_2": "Hold the phone parallel to the paper and move slowly."});
  Object.assign(GUIDE_TE,{"move_left_2": "ఫోన్‌ను ఇంకొంచెం ఎడమ వైపుకు జరపండి.", "move_right_2": "ఫోన్‌ను ఇంకొంచెం కుడి వైపుకు జరపండి.", "move_top_2": "ఫోన్‌ను పై అంచు వైపుకు ఇంకొంచెం జరపండి.", "move_bottom_2": "ఫోన్‌ను కింది అంచు వైపుకు ఇంకొంచెం జరపండి.", "one_page_2": "కనిపిస్తున్న పేజీలలో ఒకే పేజీ వైపు ఫోన్‌ను చూపించండి.", "plain_2": "ముద్రించిన పదాల వైపు ఫోన్‌ను చూపించి కదపకుండా పట్టుకోండి.", "edges_unclear_2": "ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకుని నెమ్మదిగా కదపండి."});
  function currentLang(){return select.value||'en-IN';}
  function initialLang(){
    try{const saved=localStorage.getItem(LANG_KEY);if(LANGS[saved])return saved;}catch(e){}
    for(const tag of navigator.languages||[navigator.language||'en']){
      const prefix=tag.toLowerCase().split('-')[0];const found=Object.keys(LANGS).find(x=>x.startsWith(prefix+'-'))||(prefix==='or'?'od-IN':null);
      if(found)return found;
    }
    return 'en-IN';
  }
  function label(){
    const l=currentLang(), name=LANGS[l];
    $('langLabel').textContent='Reading language: '+name;
    select.setAttribute('aria-label','Reading language: '+name+'. Change reading language.');
    $('startHint').textContent='Reading in '+name+'.';
  }
  select.value=initialLang();label();
  select.addEventListener('change',()=>{
    invalidate();label();try{localStorage.setItem(LANG_KEY,currentLang());}catch(e){}
    show('idle',saved()?['start','continueLast']:['start']);
    // Native select announces the choice. Avoid adding a second voice across TalkBack.
    say('Reading language: '+LANGS[currentLang()]+'. Choose Start scanning.');
    focus('start');
  });
  function unlock(){
    try{const AC=window.AudioContext||window.webkitAudioContext;if(AC&&!audioCtx)audioCtx=new AC();
      if(audioCtx&&audioCtx.state==='suspended')audioCtx.resume().catch(()=>{});
    }catch(e){}
  }
  function silence(){
    cueEpoch++;
    if(source){try{source.onended=null;source.stop();source.disconnect();}catch(e){}source=null;}
    if(media){try{media.onended=null;media.onerror=null;media.pause();}catch(e){}media=null;}
    if(finishPlayback){const f=finishPlayback;finishPlayback=null;f('cancelled');}
    setLive();
  }
  function invalidate(){
    generation++;silence();
    if(abort)abort.abort();abort=new AbortController();
    window.Guided.stop();speechCache.clear();stopped=false;
    return generation;
  }
  const valid=id=>id===generation;
  function timeout(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
  async function playBlob(blob,id,epoch,preferElement){
    if(!valid(id)||epoch!==cueEpoch)return 'cancelled';
    /* A document paragraph plays through its own media element, not through the
     * shared AudioContext. A long buffer source is silent for as long as the
     * context is suspended, and a cue that lands mid-paragraph can stop the
     * node it shares. An element keeps the phone's audio focus and survives
     * both. Cues keep using the context, so the two never share a player. */
    if(audioCtx&&!preferElement){
      try{
        const decoded=await audioCtx.decodeAudioData(await blob.arrayBuffer());
        if(!valid(id)||epoch!==cueEpoch)return 'cancelled';
        if(audioCtx.state!=='running')await Promise.race([audioCtx.resume(),timeout(750)]);
        if(!valid(id)||epoch!==cueEpoch)return 'cancelled';
        if(audioCtx.state!=='running')throw Error('Audio context suspended');
        return await new Promise(resolve=>{
          const node=audioCtx.createBufferSource();node.buffer=decoded;node.connect(audioCtx.destination);source=node;
          const end=val=>{if(source===node)source=null;if(finishPlayback===end)finishPlayback=null;try{node.disconnect();}catch(e){}resolve(val);};
          finishPlayback=end;node.onended=()=>end('ended');
          try{node.start();}catch(e){end('failed');}
        });
      }catch(e){log('context unavailable');}
    }
    if(!valid(id)||epoch!==cueEpoch)return 'cancelled';
    return new Promise(resolve=>{
      const url=URL.createObjectURL(blob), el=new Audio(url);media=el;
      const end=val=>{URL.revokeObjectURL(url);if(media===el)media=null;if(finishPlayback===end)finishPlayback=null;resolve(val);};
      finishPlayback=end;el.onended=()=>end('ended');el.onerror=()=>end('failed');
      el.play().catch(e=>end(e.name==='NotAllowedError'?'blocked':'failed'));
    });
  }
  async function cue(key,id,limit=2500){
    if(!appVoice())return;   // screen reader mode: no duplicate app-generated guidance
    if(state==='playing'||state==='recap')return;   // never talk over the document
    const epoch=cueEpoch;
    try{
      const res=await Promise.race([fetch('/api/cue/'+key+'?lang='+encodeURIComponent(readingLang),{signal:abort.signal}),timeout(limit).then(()=>null)]);
      if(!res?.ok||!valid(id)||epoch!==cueEpoch)return;
      const blob=await Promise.race([res.blob(),timeout(limit).then(()=>null)]);
      if(!blob||!valid(id)||epoch!==cueEpoch)return;
      status.setAttribute('aria-live','off');
      await Promise.race([playBlob(blob,id,epoch),timeout(5000)]);
      if(valid(id)&&epoch===cueEpoch)silence();
    }catch(e){}
  }
  function saved(){
    try{const p=JSON.parse(localStorage.getItem(SAVE_KEY)||'null');return p&&Array.isArray(p.chunks)&&p.chunks.length&&p.lang===currentLang()&&p.index<p.chunks.length&&Date.now()-p.savedAt<604800000?p:null;}catch(e){return null;}
  }
  function save(){try{localStorage.setItem(SAVE_KEY,JSON.stringify({chunks,index:position,lang:readingLang,savedAt:Date.now()}));}catch(e){}}
  function clearSaved(){try{localStorage.removeItem(SAVE_KEY);}catch(e){}}
  function idle(message){
    if(message===undefined)message=appVoice()?'Tap anywhere to start, or choose Start scanning.':'Choose Start scanning to begin.';
    show('idle',saved()?['start','continueLast']:['start']);say(message);focus('start');
  }
  function failure(id,message){
    if(!valid(id))return;
    const errorId=invalidate();show('error',['start','fallback'],'start');
    say(message+' Choose Start scanning to try again, or Use the phone camera instead.');
    cue(message.includes('No photo was sent')?'no_page':message.startsWith('Camera')?'camera_error':'failed_read',errorId);
  }
  async function start(){
    // Only the explicit Start/Read another page controls can enter this state.
    if(['opening','camera','reading'].includes(state))return;
    unlock();
    const id=invalidate();readingLang=currentLang();chunks=[];position=0;out.textContent='';
    show('opening',['stopTrying'],'stopTrying');
    say('Only the detected page crop is sent to Sarvam. Hold your phone over one page. The photo is automatic.');
    await cue('privacy',id);
    if(!valid(id))return;
    if(appVoice())say('Starting the camera.');
    window.Guided.start(
      ()=>{if(!valid(id))return;show('camera',['shutter','stopTrying'],'shutter');say('Point the phone at one page. Hold still. The photo is automatic.');},
      (file,mode)=>{if(valid(id))read(file,id,mode);},
      msg=>failure(id,msg),
      key=>{
        const base=String(key||'').replace(/_2$/,'');
        if(!valid(id)||state!=="camera"||!GUIDE_TEXT[base])return;
        const map=readingLang==='te-IN'?GUIDE_TE:GUIDE_TEXT;
        silence(); log('guidance '+key);
        say(map[key]||map[base],readingLang==='te-IN'?'te-IN':'en-IN');
        return cue(GUIDE_TEXT[key]?key:base,id,6500);
      }, {visibleText:visibleTextMode.checked}
    );
  }
  function rejectMessage(code){
    if(code===422)return 'No document text could be confirmed in that photo.';
    if(code===402)return 'The reading service has no credits available.';
    if(code===413)return 'The photo is too large.';
    if(code===504)return 'The reading service took too long.';
    return 'The page could not be read. The image or network may be unclear.';
  }
  async function read(file,id,mode){
    if(!valid(id))return;
    if(mode!=='perspective'&&mode!=='text_region'){failure(id,'I could not isolate one page. No photo was sent.');return;}
    silence();window.Guided.stop();show('reading',['stopTrying'],'stopTrying');
    say(mode==='text_region'?'Visible text column cropped. Some parts of the page may be missing. Please wait.':'Page cropped. Reading the visible text. Please wait.');
    log('upload started; capture mode '+mode);
    let waiting=setTimeout(()=>{if(valid(id)&&state==='reading')say('Still reading the page. Please wait.');},8000);
    // Speak progress in the reader's chosen language while the server runs.
    // A new state cancels unfinished guidance before starting document audio.
    cue('reading',id);
    try{
      const form=new FormData();form.append('file',file,'page.jpg');form.append('lang',readingLang);form.append('capture_mode',mode);
      const res=await fetch('/api/read',{method:'POST',body:form,signal:abort.signal});
      const data=await res.json().catch(()=>({}));
      if(!valid(id))return;
      clearTimeout(waiting);silence();log('read '+res.status+' '+String(data.text||'').length+' characters');
      if(!res.ok){failure(id,rejectMessage(res.status));return;}
      if(data.target_language && data.target_language!==readingLang){failure(id,'The reading service returned the wrong language.');return;}
      const content=String(data.text||'').trim();
      if(!content||!Array.isArray(data.chunks)||!data.chunks.some(x=>String(x).trim())){failure(id,'No readable text was found.');return;}
      chunks=data.chunks.map(String).filter(x=>x.trim());position=0;
      out.textContent=content;out.lang=readingLang.split('-')[0];
      // Do not announce full-page success from a rectangular shape.
      save();
      if(!appVoice()){
        show('readyToPlay',['playDoc','again','recap']);
        say('Page read. Press Play document to hear it. Some parts of the page may be missing. AI-generated voice.');
        return;
      }
      show('playing',['stop','stopAll','again','recap'],'stop');
      say('Reading the visible text. Some parts of the page may be missing. AI-generated voice.');
      getSpeech(0,id).catch(()=>{});await cue('partial',id);if(valid(id)&&state==='playing')await playFrom(id);
    }catch(e){if(valid(id))failure(id,'The page could not be read. Check the connection.');}
    finally{clearTimeout(waiting);}
  }
  function getSpeech(i,id){
    if(i>=chunks.length||!valid(id))return Promise.reject(Error('No paragraph'));
    if(!speechCache.has(i)){
      const text=chunks[i], signal=abort.signal;
      const p=(async()=>{
        let last;
        for(let attempt=0;attempt<2;attempt++){
          if(!valid(id)||signal.aborted)throw Error('Cancelled');
          try{
            const r=await fetch('/api/speak',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,lang:readingLang}),signal});
            if(!r.ok)throw Error('Speech '+r.status);
            const b=await r.blob();if(!b.size)throw Error('Empty speech');
            return b;
          }catch(e){last=e;if(signal.aborted)throw e;}
        }
        throw last;
      })();
      // Promise caching deduplicates requests, including prefetch and play.
      speechCache.set(i,p);p.catch(()=>{});
    }
    return speechCache.get(i);
  }
  async function playFrom(id){
    const epoch=cueEpoch;stopped=false;
    while(valid(id)&&epoch===cueEpoch&&!stopped&&position<chunks.length){
      const i=position;save();
      if(i===0)say('Reading the page.');
      try{
        const blob=await getSpeech(i,id);
        if(!valid(id)||epoch!==cueEpoch||stopped)return;
        if(i+1<chunks.length)getSpeech(i+1,id).catch(()=>{});
        const outcome=await playBlob(blob,id,epoch,true);
        if(!valid(id)||epoch!==cueEpoch||stopped)return;
        if(outcome!=='ended'){
          show('paused',['resume','stopAll','again','recap'],'resume');
          say('Audio did not start. Choose Continue reading to retry this paragraph.');return;
        }
        speechCache.delete(i);position++;
        if(position<chunks.length)await timeout(400);
      }catch(e){
        if(!valid(id)||epoch!==cueEpoch||stopped)return;
        show('paused',['resume','stopAll','again','recap'],'resume');
        say('Could not play this paragraph. Choose Continue reading to retry.');return;
      }
    }
    if(valid(id)&&epoch===cueEpoch&&!stopped&&position>=chunks.length){
      clearSaved();show('finished',['again','recap'],'again');
      say('Finished reading the visible text. Choose Read another page.');
    }
  }
  function pause(){
    if(!['playing','recap'].includes(state))return;
    stopped=true;silence();save();show('paused',['resume','stopAll','again','recap'],'resume');
    say('Paused. Continue reading repeats the current paragraph.');
  }
  function resume(){
    if(state!=='paused')return;unlock();silence();speechCache.delete(position);show('playing',['stop','stopAll','again','recap'],'stop');playFrom(generation);
  }
  async function recap(){
    if(!chunks.length)return;unlock();silence();
    const id=generation, epoch=cueEpoch, wasPlaying=state==='playing';
    const idx=Math.max(0,Math.min(position,chunks.length-1));
    show('recap',['stop','stopAll','again'],'stop');say('Repeating the current paragraph.');
    try{
      const b=await getSpeech(idx,id);if(!valid(id)||epoch!==cueEpoch)return;
      await playBlob(b,id,epoch);
    }catch(e){}
    if(!valid(id)||epoch!==cueEpoch)return;
    if(wasPlaying){show('playing',['stop','stopAll','again','recap']);playFrom(id);}
    else if(position>=chunks.length){show('finished',['again','recap'],'again');say('Finished reading the visible text.');}
    else{show('paused',['resume','again','recap'],'resume');say('Choose Continue reading.');}
  }
  controls.start.onclick=start;controls.again.onclick=start;controls.readPage.onclick=start;
  /* One tap anywhere starts the scan, in app voice mode only. With TalkBack
   * running a single tap is how a reader explores the screen: it moves focus and
   * never activates anything, so a tap handler there would fire on exploration
   * and fight the focus box. In screen reader mode the Start scanning button
   * stays the one announced control, activated by TalkBack's own gesture. */
  document.addEventListener('click',e=>{
    if(!appVoice())return;
    if(state!=='idle'&&state!=='error')return;
    if(startScreen.hidden)return;
    if(e.target&&e.target.closest&&e.target.closest('button,select,input,label,a,summary'))return;
    start();
  },true);
  controls.stopTrying.onclick=()=>{invalidate();idle('Scanning cancelled. Choose Start scanning to try again.');};
  controls.shutter.onclick=()=>window.Guided.shootNow();
  controls.stop.onclick=pause;controls.resume.onclick=resume;controls.recap.onclick=recap;
  controls.playDoc.onclick=()=>{
    if(!chunks.length)return;
    unlock();silence();stopped=false;
    show('playing',['stop','stopAll','again','recap'],'stop');
    say('Playing the page.');
    playFrom(generation);
  };
  controls.stopAll.onclick=()=>{
    stopped=true;silence();save();
    show('finished',['again','recap'],'again');
    say('Stopped. Choose Read another page to scan again, or continue from last time later.');
  };
  controls.continueLast.onclick=()=>{
    const p=saved();if(!p){idle();return;}unlock();const id=invalidate();
    readingLang=p.lang;chunks=p.chunks;position=p.index;out.lang=readingLang.split('-')[0];out.textContent=chunks.join('\n\n');
    show('playing',['stop','stopAll','again','recap'],'stop');playFrom(id);
  };
  controls.fallback.onclick=()=>{unlock();$('camera').click();};
  $('camera').onchange=async()=>{
    const file=$('camera').files?.[0];$('camera').value='';if(!file)return;
    unlock();const id=invalidate();readingLang=currentLang();chunks=[];position=0;out.textContent='';
    show('opening',['stopTrying'],'stopTrying');say('Checking the page boundary on your phone.');
    try{
      window.DocumentEdges.load();
      const deadline=performance.now()+7000;
      while(valid(id)&&!window.DocumentEdges.ready()&&performance.now()<deadline)await timeout(150);
      if(!valid(id))return;
      if(!window.DocumentEdges.ready())throw Error('Detector unavailable');
      const image=await createImageBitmap(file);
      if(!valid(id)){image.close();return;}
      const shot=document.createElement('canvas'),scale=Math.min(1,1800/Math.max(image.width,image.height));
      shot.width=Math.round(image.width*scale);shot.height=Math.round(image.height*scale);shot.getContext('2d').drawImage(image,0,0,shot.width,shot.height);image.close();
      /* A photo the reader chose is a deliberate act, so it gets two chances:
       * the whole-page crop first, then an explicitly opted-in text-column crop. Both are
       * bounded crops; the full frame is never encoded. */
      let mode='perspective';
      let crop=window.DocumentEdges.isolateStill(shot);
      if(!crop&&visibleTextMode.checked&&window.VisibleTextRegion){crop=window.VisibleTextRegion.crop(shot,null);if(crop)mode='text_region';}
      if(!crop)throw Error('No isolated page');
      const blob=await new Promise(resolve=>crop.toBlob(resolve,'image/jpeg',.94));
      if(!valid(id))return;
      if(!blob)throw Error('Empty crop');
      read(new File([blob],'page.jpg',{type:'image/jpeg'}),id,mode);
    }catch(e){if(valid(id))failure(id,'I could not find one page or one text column in that photo. No photo was sent. Keep other documents out of the picture and try again.');}
  };
  /* v2 of the key on purpose: the first dot-26 build could write 'app' from a
   * browser-restored radio without the reader choosing it, so any value under v1
   * is untrustworthy and is deliberately ignored. Everyone lands on screen
   * reader mode once, then their own choice is remembered. */
  /* The speech mode control. Screen reader mode is the default on a fresh
   * device: the reader who needs TalkBack is the one who meets the page first.
   * The choice is remembered. */
  const modeRadios={sr:$('modeSr'),app:$('modeApp')};
  /* A radio group with a name the browser has never seen cannot have a stored
   * checked state to restore, so the default in the markup is what a fresh page
   * gets. Renaming keeps the two inputs grouped for a screen reader. */
  try{
    const group='speechmode-'+Math.random().toString(36).slice(2,8);
    modeRadios.sr.name=group;modeRadios.app.name=group;
  }catch(e){}
  function applyMode(next,announce){
    speechMode=(next==='app')?'app':'sr';
    try{localStorage.setItem(MODE_KEY,speechMode);}catch(e){}
    modeRadios.sr.checked=speechMode==='sr';modeRadios.app.checked=speechMode==='app';
    setLive();
    if(announce){
      invalidate();
      idle((speechMode==='sr'?'Screen reader mode. ':'App voice mode. ')+'Reading in '+LANGS[currentLang()]+'. Choose Start scanning.');
    }
  }
  /* Bind to click, not change. Chrome restores a radio's checked state on a
   * reload and that can arrive as a change event, which used to flip a fresh
   * visit into app voice mode without the reader touching anything. A click is
   * always a real choice; a restored state never is. */
  modeRadios.sr.addEventListener('click',()=>applyMode('sr',true));
  modeRadios.app.addEventListener('click',()=>applyMode('app',true));
  /* Restoration can also happen after this script runs, so the visible choice is
   * put back once the page has finished loading. No announcement, no delay. */
  window.addEventListener('load',()=>{
    modeRadios.sr.checked=speechMode==='sr';
    modeRadios.app.checked=speechMode==='app';
    setLive();
  });
  function showMode(){
    modeRadios.sr.checked=speechMode==='sr';
    modeRadios.app.checked=speechMode==='app';
    setLive();
  }
  window.addEventListener('pageshow',()=>showMode());
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)return;
    showMode();
    try{if(audioCtx&&audioCtx.state==='suspended')audioCtx.resume().catch(()=>{});}catch(e){}
  });
  let storedMode='sr';
  try{storedMode=localStorage.getItem(MODE_KEY)||'sr';}catch(e){}
  applyMode(storedMode,false);

  window.addEventListener('pagehide',()=>{invalidate();});
  fetch('/healthz').then(r=>r.json()).then(d=>{$('build').textContent='build '+d.build;}).catch(()=>{});
  idle('Reading in '+LANGS[currentLang()]+'. Choose Start scanning.');
  select.focus({preventScroll:true});
})();



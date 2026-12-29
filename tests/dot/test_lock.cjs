/* Deterministic regression of exact-frame lock and repeated-hold failure.
 * Run node tests/dot/test_lock.cjs from repo root. No photos or network. */
const fs=require('fs'),vm=require('vm'),assert=require('assert');
const source=fs.readFileSync(process.argv[2]||'guided.js','utf8');
const region={x:.2,y:.2,r:.8,b:.8,area:.36,lines:10};
async function run(mode){
 let now=0,seq=0,encoded=0,uploads=0,errors=[],cues=[],tasks=[],stopped=false;
 function later(fn,ms){let t={at:now+ms,fn,cancel:false};tasks.push(t);return t;}
 const canvas=()=>({width:0,height:0,getContext:()=>({drawImage(){},getImageData(){return {data:new Uint8ClampedArray(120*120*4)}}}),toBlob(fn){encoded++;fn({});}});
 const video={readyState:2,videoWidth:1200,videoHeight:1600,play:async()=>{},pause(){}};
 const outline={setAttribute(){},hidden:true},poly={setAttribute(){}};
 const stream={getTracks:()=>[{stop(){stopped=true}}]};
 const w={
   DocumentEdges:{load(){},ready:()=>true,scan:()=>({boundary:null,probe:null,count:0}),direct:()=> 'plain',same:()=>true},
   VisibleTextRegion:{inspect:()=>{seq++;if(mode==='blank')return null;if(mode==='jitter')return seq%5<=3&&seq%5!==0?region:null;if(mode==='first-lock')return seq<=3?region:null;return region;},same:()=>true,cropVerified:()=>canvas()},
   diagLog:()=>{}
 };
 const context={window:w,document:{getElementById:id=>({preview:video,pageOutline:outline,pagePolygon:poly})[id],createElement:canvas},navigator:{mediaDevices:{getUserMedia:async()=>stream}},performance:{now:()=>now},setTimeout:later,clearTimeout:t=>{if(t)t.cancel=true;},File:class{},console,Uint8ClampedArray,Math,Promise};
 vm.runInNewContext(source,context);
 const cue=k=>{cues.push(k);return new Promise(resolve=>later(resolve,5500));};
 await w.Guided.start(()=>{},()=>uploads++,e=>errors.push(e),cue,{visibleText:mode!=='strict'});
 if(mode==='manual')w.Guided.shootNow();
 while(now<45000&&!uploads&&!errors.length){
   tasks.sort((a,b)=>a.at-b.at);const t=tasks.shift();if(!t)break;if(t.cancel)continue;now=t.at;t.fn();
   await Promise.resolve();await Promise.resolve();await Promise.resolve();
 }
 return {mode,uploads,encoded,errors,cues,stopped,ms:now};
}
(async()=>{
 for(const k of ['first-lock','jitter','blank','strict','manual']){
  const r=await run(k);console.log(JSON.stringify(r));
  if(['first-lock','jitter','manual'].includes(k)){assert.equal(r.uploads,1,k);assert.equal(r.encoded,1,k);}
  else{assert.equal(r.uploads,0,k);assert.equal(r.encoded,0,k);assert.equal(r.errors.length,1,k);}
  assert(r.cues.filter(x=>x==='text_hold').length<=1,k);
 }
})().catch(e=>{console.error(e);process.exit(1)});

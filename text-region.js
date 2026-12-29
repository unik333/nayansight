/* Experimental visible-text isolator. Local-only image analysis.
 * Returns a tight crop around a single coherent, dominant text column,
 * not a whole page. It is opt-in and does not change the strict page detector.
 */
(function(){
'use strict';
const widths=[480,640,800];
const scratch=document.createElement('canvas'),cx=scratch.getContext('2d',{willReadFrequently:true});
const key=l=>l.join(',');
function med(a){a=[...a].sort((x,y)=>x-y);return a[Math.floor(a.length/2)]||0;}
function inspectAt(input,width){
  if(!window.DocumentEdges?.ready()||!input)return null;
  const iw=input.videoWidth||input.width,ih=input.videoHeight||input.height;
  if(!iw||!ih)return null;
  const w=width,h=Math.round(ih*w/iw);
  if(h<150||h>1500)return null;
  scratch.width=w;scratch.height=h;cx.drawImage(input,0,0,w,h);
  const mats=[];const own=m=>{mats.push(m);return m;};
  try{
    const src=own(cv.imread(scratch)),g=own(new cv.Mat()),bg=own(new cv.Mat()),ink=own(new cv.Mat()),m=own(new cv.Mat()),mm=own(new cv.Mat());
    cv.cvtColor(src,g,cv.COLOR_RGBA2GRAY);
    const k1=own(cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(23,15)));
    const k2=own(cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(15,3)));
    const k3=own(cv.getStructuringElement(cv.MORPH_RECT,new cv.Size(5,2)));
    cv.morphologyEx(g,bg,cv.MORPH_CLOSE,k1);
    cv.subtract(bg,g,ink);cv.threshold(ink,m,24,255,cv.THRESH_BINARY);
    cv.morphologyEx(m,mm,cv.MORPH_CLOSE,k2);cv.dilate(mm,mm,k3);
    const contour=own(new cv.MatVector()),hier=own(new cv.Mat());
    cv.findContours(mm,contour,hier,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE);
    const lines=[];
    for(let i=0;i<contour.size();i++){
      let c=contour.get(i),b=cv.boundingRect(c);c.delete();
      const {x,y,width:bw,height:bh}=b;
      if(bw<w*.09||bh<4||bh>h*.065||bw/bh<2.8)continue;
      let roi=m.roi(b),density=cv.countNonZero(roi)/(bw*bh);roi.delete();
      if(density>=.055&&density<=.65)lines.push([x,y,bw,bh]);
    }
    // Limit work on highly textured scenes; avoid latency and accidental clusters.
    if(lines.length>160)return null;
    const groups=[];
    for(const seed of lines){
      const [x,y,bw,bh]=seed;if(bw<.17*w)continue;
      const members=lines.filter(l=>l[2]>=.17*w&&Math.abs(l[0]-x)<=.07*w&&Math.abs(l[0]+l[2]-x-bw)<=.09*w).sort((a,b)=>a[1]-b[1]);
      let cur=[];
      for(const l of members){
        if(cur.length&&l[1]-(cur.at(-1)[1]+cur.at(-1)[3])>Math.max(36,h*.07)){if(cur.length>=6)groups.push(cur);cur=[];}
        cur.push(l);
      }
      if(cur.length>=6)groups.push(cur);
    }
    if(!groups.length)return null;
    groups.sort((a,b)=>b.length-a.length);
    const body=groups[0],meanX=q=>q.reduce((n,l)=>n+l[0],0)/q.length;
    const minY=q=>Math.min(...q.map(l=>l[1])),maxY=q=>Math.max(...q.map(l=>l[1]+l[3]));
    for(const q of groups.slice(1)){
      if(q.length>=body.length*.55&&(Math.abs(meanX(body)-meanX(q))>w*.15||maxY(q)<minY(body)||minY(q)>maxY(body)))return null;
    }
    let x0=Math.min(...body.map(l=>l[0])),x1=Math.max(...body.map(l=>l[0]+l[2])),y0=minY(body),y1=maxY(body);
    if(x0<5||x1>w-5||x1-x0>w*.84||y1-y0<h*.16)return null;
    // Require the target column to be plausibly central. The app cannot know
    // which of two remotely positioned documents a reader intended.
    if(Math.abs((x0+x1)/2/w-.5)>.23)return null;
    const selected=new Set(body.map(key));
    for(let i=0;i<4;i++){
      let changed=false;
      for(const l of lines){
        if(selected.has(key(l)))continue;
        const [x,y,bw,bh]=l;
        if(x<x0-4||x+bw>x1+4||y+bh<y0-Math.max(38,h*.105)||y>y1+Math.max(28,h*.045))continue;
        if(bw<.3*(x1-x0)&&Math.abs(x-x0)>.08*w&&Math.abs(x+bw/2-(x0+x1)/2)>.07*w)continue;
        selected.add(key(l));y0=Math.min(y0,y);y1=Math.max(y1,y+bh);changed=true;
      }
      if(!changed)break;
    }
    for(const [x,y,bw,bh] of lines){
      if(y<y1&&y+bh>y0&&(x<x0-8||x+bw>x1+8)&&Math.max(0,Math.min(x+bw,x1)-Math.max(x,x0))>Math.min(bw,x1-x0)*.25)return null;
    }
    // Bright paper continuity: upper-quartile background across horizontal
    // strips and columns. Reject a dark seam inside the text crop; do not
    // use text coordinates alone as proof of document identity.
    const vals=[]; const rowLevels=[];
    for(let y=y0;y<y1;y+=3){
      const row=[];for(let x=x0;x<x1;x+=3){let v=g.ucharPtr(y,x)[0];row.push(v);vals.push(v);}
      row.sort((a,b)=>a-b);rowLevels.push(row[Math.floor(.75*row.length)]);
    }
    vals.sort((a,b)=>a-b);const light=vals[Math.floor(.75*vals.length)]||0;
    if(light<95||rowLevels.some(v=>v<Math.max(55,light*.48)))return null;
    // Tight crop; never encode the original frame. No expansion toward other
    // documents beyond five analysis pixels of padding.
    x0=Math.max(0,x0-5);x1=Math.min(w,x1+5);y0=Math.max(0,y0-4);y1=Math.min(h,y1+4);
    // Reject sharp colour/luminance changes between neighboring paper patches.
    // This catches contrasting stickers/overlapping sheets inside the crop,
    // without treating a gradual shadow as a separate object.
    const rgb=own(new cv.Mat()),lab=own(new cv.Mat());
    cv.cvtColor(src,rgb,cv.COLOR_RGBA2RGB);cv.cvtColor(rgb,lab,cv.COLOR_RGB2Lab);
    const grid=[],step=(x1-x0)/12;
    for(let yy=y0;yy+step*.65<y1;yy+=step){
      const row=[];
      for(let xx=x0;xx+step*.65<x1;xx+=step){
        const pixels=[];
        for(let j=0;j<6;j++)for(let i=0;i<6;i++){
          const px=Math.min(x1-1,Math.floor(xx+(i+.5)*step/6)),py=Math.min(y1-1,Math.floor(yy+(j+.5)*step/6));
          const z=lab.ucharPtr(py,px);pixels.push([z[0],z[1],z[2]]);
        }
        pixels.sort((a,b)=>a[0]-b[0]);const bright=pixels.slice(25);
        row.push([med(bright.map(p=>p[0])),med(bright.map(p=>p[1])),med(bright.map(p=>p[2]))]);
      }
      grid.push(row);
    }
    const seam=(a,b)=>a&&b&&(Math.abs(a[0]-b[0])>28||Math.hypot(a[1]-b[1],a[2]-b[2])>15);
    for(let y=0;y<grid.length;y++)for(let x=0;x<grid[y].length;x++){
      const a=grid[y][x];if(seam(a,grid[y][x+1])||seam(a,grid[y+1]?.[x]))return null;
    }
    const area=(x1-x0)*(y1-y0)/(w*h);
    if(area>.76||area<.08)return null;
    return {x:x0/w,y:y0/h,r:x1/w,b:y1/h,area,lines:body.length};
  }catch(e){console.warn('Text region unavailable',e?.message);return null;}
  finally{for(const m of mats.reverse()){try{m.delete()}catch(e){}}}
}
function inspect(input){
 let found=null;
 for(const w of widths){
   const next=inspectAt(input,w);
   if(!next)continue;
   if(found){
     // Different scales must agree on the one intended column; a longer
     // crop of the same column may contain additional heading/body lines.
     const overlap=Math.max(0,Math.min(found.r,next.r)-Math.max(found.x,next.x))*Math.max(0,Math.min(found.b,next.b)-Math.max(found.y,next.y));
     if(overlap/Math.min(found.area,next.area)<.82||Math.abs(found.x-next.x)>.07||Math.abs(found.r-next.r)>.07)return null;
     if(next.area>found.area)found=next;
   }else found=next;
   if(found&&found.lines>=14)break;
 }
 return found;
}
function same(a,b){return !!(a&&b&&Math.abs(a.x-b.x)<.025&&Math.abs(a.y-b.y)<.032&&Math.abs(a.r-b.r)<.025&&Math.abs(a.b-b.b)<.032&&Math.abs(a.area-b.area)<.04);}
function crop(shot,prior){
 const p=inspect(shot);if(!p||(prior&&!same(p,prior)))return null;
 return cropVerified(shot,p);
}
function cropVerified(shot,p){
 if(!p||!shot||p.x<0||p.y<0||p.r>1||p.b>1)return null;
 const x=Math.ceil(p.x*shot.width),y=Math.ceil(p.y*shot.height),r=Math.floor(p.r*shot.width),b=Math.floor(p.b*shot.height);
 if(r-x<100||b-y<100||(r-x)*(b-y)>=shot.width*shot.height*.77)return null;
 const out=document.createElement('canvas');out.width=r-x;out.height=b-y;
 out.getContext('2d').drawImage(shot,x,y,r-x,b-y,0,0,out.width,out.height);
 return out;
}
window.VisibleTextRegion={inspect,same,crop,cropVerified};
})();


"""Offline Android-sized Chromium regression, with a synthetic camera and stub Sarvam."""
import asyncio, io, wave, math, struct, json, os, sys
from playwright.async_api import async_playwright
from PIL import Image, ImageDraw
BASE=os.environ.get("NAYANSIGHT_TEST_URL","http://127.0.0.1:8842")
def tone(seconds=.25):
    b=io.BytesIO()
    with wave.open(b,'wb') as w:
        w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000)
        w.writeframes(b''.join(struct.pack('<h',int(1200*math.sin(2*math.pi*440*i/16000))) for i in range(int(16000*seconds))))
    return b.getvalue()
TONE=tone()
CAMERA="""(() => {
  window.cameraCalls=0;window.edgePage=true;
  navigator.mediaDevices.getUserMedia=async () => {
    window.cameraCalls++;
    if (window.failCamera) throw new DOMException('Permission denied','NotAllowedError');
    const c=document.createElement('canvas');c.width=480;c.height=640;
    const g=c.getContext('2d');
    function draw(){
      g.fillStyle=window.edgePage?'#253241':'white';g.fillRect(0,0,480,640);
      if(window.ambiguousPage){
        g.fillStyle='white';g.fillRect(10,90,215,450);g.fillRect(255,90,215,450);
        return;
      }
      // Bright red rectangle is a synthetic unrelated document outside the page.
      g.fillStyle='#fa0000';g.fillRect(390,15,75,65);
      g.save();
      if(window.edgePage){g.translate(window.shiftedPage?170:240,320);g.rotate(-0.02);g.fillStyle='white';g.fillRect(-140,-230,280,460);g.translate(-130,-210);}
      g.fillStyle='black';g.font='20px Arial';g.fillText('Sample printed page',20,55);for(let i=0;i<10;i++)g.fillText('This is test text '+i,20,90+i*28);
      g.restore();
    }
    draw(); const t=setInterval(draw,90); const stream=c.captureStream(10);
    stream.getTracks()[0].addEventListener('ended',()=>clearInterval(t));return stream;
  };
})();"""
async def wait_finished(page,case,calls,errors):
    try: await page.wait_for_function("document.querySelector('#status').textContent.includes('Finished reading')",timeout=30000)
    except Exception:
        print(case, await page.locator('#status').text_content(), await page.locator('#diag').text_content(), calls, errors,flush=True)
        raise
async def run():
    async with async_playwright() as p:
        browser=await p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH','/usr/bin/chromium'),args=['--no-sandbox','--autoplay-policy=no-user-gesture-required'])
        for case in ('normal','rejected_then_retry','cancel_pending','speech_failure','camera_permission','stop_resume','language_change','page_edges','directional_guidance','two_attempt_crop','no_edges','ambiguous','still_no_edges','still_cropped'):
            context=await browser.new_context(viewport={'width':390,'height':844},is_mobile=True,has_touch=True)
            page=await context.new_page()
            await page.add_init_script(CAMERA)
            errors=[]; page.on('pageerror',lambda e:errors.append(str(e)))
            calls={'read':0,'speech':[],'cue':0,'modes':[],'outside':[]}
            async def api(route):
                url=route.request.url
                if '/api/cue/' in url:
                    calls['cue']+=1;await route.fulfill(body=TONE,content_type='audio/wav');return
                if '/api/read' in url:
                    calls['read']+=1
                    data=route.request.post_data_buffer or b''
                    calls['modes'].append('perspective' if b'\r\n\r\nperspective\r\n' in data else 'frame')
                    start=data.find(b'\xff\xd8');end=data.find(b'\xff\xd9',start)+2
                    try:
                        image=Image.open(io.BytesIO(data[start:end])).convert('RGB')
                        outside=sum(1 for r,g,b in image.getdata() if r>190 and g<65 and b<65)
                    except Exception:outside=-1
                    calls['outside'].append(outside)
                    if case=='cancel_pending': await asyncio.sleep(2)
                    if case=='rejected_then_retry' and calls['read']==1:
                        await route.fulfill(status=422,json={'detail':'No document'});return
                    try:await route.fulfill(json={'text':'First paragraph. Second paragraph.','chunks':['First paragraph.','Second paragraph.'],'source_language':'en-IN','target_language':'te-IN' if case=='language_change' else 'en-IN'})
                    except Exception:pass
                    return
                if '/api/speak' in url:
                    data=route.request.post_data_json;calls['speech'].append(data)
                    if case=='speech_failure':
                        await route.fulfill(status=502,json={'detail':'Test failure'});return
                    if case=='stop_resume':await asyncio.sleep(.6)
                    try:await route.fulfill(body=tone(0.7 if case=='stop_resume' else .25),content_type='audio/wav')
                    except Exception:pass
                    return
                await route.continue_()
            await page.route('**/api/**',api)
            await page.goto(BASE+'/?diag=1')
            await page.locator('h1').click();await page.wait_for_timeout(100)
            assert await page.evaluate('window.cameraCalls')==0,'unintentional scan'
            if case=='language_change':
                await page.select_option('#lang','te-IN')
                assert await page.locator('#lang').input_value()=='te-IN'
                assert await page.locator('#start').is_visible()
            if case in ('page_edges','directional_guidance','two_attempt_crop'):
                await page.evaluate('window.edgePage=true;window.shiftedPage='+('true' if case!='page_edges' else 'false'))
            if case=='no_edges':await page.evaluate('window.edgePage=false')
            if case=='ambiguous':await page.evaluate('window.ambiguousPage=true')
            await page.wait_for_function('window.DocumentEdges && window.DocumentEdges.ready()',timeout=20000)
            if case=='camera_permission':await page.evaluate('window.failCamera=true')
            if case in ('still_no_edges','still_cropped'):
                im=Image.new('RGB',(480,640),'white' if case=='still_no_edges' else '#253241')
                if case=='still_cropped':
                    d=ImageDraw.Draw(im);d.rectangle((100,90,380,550),fill='white');d.rectangle((400,15,465,80),fill='#fa0000')
                buf=io.BytesIO();im.save(buf,'JPEG')
                await page.locator('#camera').set_input_files({'name':'test.jpg','mimeType':'image/jpeg','buffer':buf.getvalue()})
            else:await page.locator('#start').click()
            if case=='directional_guidance':
                await page.wait_for_function("document.querySelector('#diag').textContent.includes('guidance move_left')",timeout=12000)
                await page.evaluate('window.shiftedPage=false')
            if case=='camera_permission':
                await page.wait_for_function("document.querySelector('#status').textContent.includes('Camera unavailable')",timeout=8000)
                assert await page.locator('#start').is_visible()
                await page.evaluate('window.failCamera=false');await page.locator('#start').click()
            if case in ('no_edges','ambiguous','still_no_edges'):
                await page.wait_for_function("document.querySelector('#status').textContent.includes('No photo was sent')",timeout=25000)
                assert calls['read']==0 and not calls['speech'] and await page.locator('#start').is_visible()
            elif case=='cancel_pending':
                await page.wait_for_function("document.querySelector('#status').textContent.includes('Reading the visible text')")
                await page.locator('#stopTrying').click();await page.wait_for_timeout(2600)
                assert await page.locator('#start').is_visible() and not calls['speech'];assert calls['read']==1
            elif case=='rejected_then_retry':
                await page.wait_for_function("document.querySelector('#status').textContent.includes('No document text')")
                assert not calls['speech'];await page.locator('#start').click()
                await wait_finished(page,case,calls,errors)
                assert calls['read']==2 and len(calls['speech'])==2
            elif case=='speech_failure':
                await page.wait_for_function("document.querySelector('#status').textContent.includes('Could not play this paragraph')",timeout=15000)
                await page.wait_for_timeout(1000)
                assert len(calls['speech'])==2 and await page.locator('#resume').is_visible()
            elif case=='stop_resume':
                await page.locator('#stop').wait_for(timeout=12000);await page.locator('#stop').click()
                await page.wait_for_timeout(1000);assert await page.locator('#resume').is_visible()
                await page.locator('#resume').click()
                await wait_finished(page,case,calls,errors)
                assert calls['read']==1
            else:
                await wait_finished(page,case,calls,errors)
                assert calls['read']==1 and len(calls['speech'])==2
                if case=='language_change':assert all(d['lang']=='te-IN' for d in calls['speech'])
                if case=='two_attempt_crop':
                    diag=await page.locator('#diag').text_content()
                    assert diag.count('guidance move_left')==2,diag
                assert await page.evaluate('window.cameraCalls')==(0 if case=='still_cropped' else 2 if case=='camera_permission' else 1)
            assert all(m=='perspective' for m in calls['modes']),calls
            assert all(n==0 for n in calls['outside']),calls
            assert not errors,errors
            print('PASS',case,'read',calls['read'],'speech',len(calls['speech']),'capture',calls['modes'],flush=True)
            await context.close()
        await browser.close()
if __name__=='__main__':asyncio.run(run())

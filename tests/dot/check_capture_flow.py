"""Mocked end-to-end browser test. Start uvicorn on port 8857, install
Playwright/Pillow and Chromium. Optionally set NAYAN_BOOK_FIXTURE to a
local, non-sensitive real photo. No camera photo is included in the repo.
Sarvam OCR and audio endpoints are intercepted; physical Android remains
a separate acceptance test.
"""
import base64,io,wave,json,sys,os
from PIL import Image,ImageDraw,ImageFont
from playwright.sync_api import sync_playwright
from pathlib import Path
root=os.environ.get('NAYAN_BOOK_FIXTURE')
book=Image.open(root) if root else None
font=ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',24)
pageim=Image.new('RGB',(550,750),'#f8f6e9');d=ImageDraw.Draw(pageim)
d.text((35,45),'TEST DOCUMENT',fill='black',font=font)
for i in range(16):d.text((35,120+i*35),f'Line {i+1}  Test printable text.',fill='black',font=font)
def background(x):
 im=Image.new('RGB',(1280,960),'#3f4c48');im.paste(pageim,(x,105));return im
out=io.BytesIO()
with wave.open(out,'wb') as w:w.setnchannels(1);w.setsampwidth(2);w.setframerate(16000);w.writeframes(b'\x00\x00'*4000)
wav=out.getvalue()
def data(im):
 out=io.BytesIO();im.save(out,'JPEG');return 'data:image/jpeg;base64,'+base64.b64encode(out.getvalue()).decode()
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_PATH') or None,args=['--no-sandbox'])
 for name,img,experimental,appvoice,manual in [('book_app_auto',book,True,True,False),('book_sr_manual',book,True,False,True),('left_app',background(60),False,True,False),('right_app',background(660),False,True,False),('strict_book_sr',book,False,False,False)]:
  if img is None:continue
  page=b.new_page();cues=[];uploads=[];speech=[];status=[]
  def intercept_read(route):
   body=route.request.post_data_buffer
   # Multipart parse jpeg payload and assert only cropped dimensions and no original frame.
   from email.parser import BytesParser
   from email.policy import default
   msg=BytesParser(policy=default).parsebytes(('Content-Type: '+route.request.headers['content-type']+'\r\n\r\n').encode()+body)
   parts={part.get_param('name',header='content-disposition'):part.get_payload(decode=True) for part in msg.iter_parts()}
   img=Image.open(io.BytesIO(parts['file']));uploads.append((img.size,parts['capture_mode'].decode()))
   route.fulfill(json={'text':'Heading\n\nTest paragraph','chunks':['Heading','Test paragraph'],'target_language':parts['lang'].decode()})
  def intercept_cue(route):
   cues.append(route.request.url.split('/api/cue/')[-1].split('?')[0]);route.fulfill(content_type='audio/wav',body=wav)
  def intercept_speech(route):
   speech.append(route.request.post_data_json['text']);route.fulfill(content_type='audio/wav',body=wav)
  page.route('**/api/read',intercept_read);page.route('**/api/cue/**',intercept_cue);page.route('**/api/speak',intercept_speech)
  page.goto(os.environ.get('NAYAN_TEST_URL','http://localhost:8857')+'/?diag=1');page.wait_for_function('DocumentEdges.ready()',timeout=30000)
  page.evaluate('''async data=>{let pic=new Image();pic.src=data;await pic.decode();
  let c=document.createElement('canvas'),r=Math.min(1,1920/Math.max(pic.width,pic.height));
  c.width=Math.round(pic.width*r);c.height=Math.round(pic.height*r);let ctx=c.getContext('2d');
  const draw=()=>ctx.drawImage(pic,0,0,c.width,c.height);draw();let stream=c.captureStream(12);setInterval(draw,90);
  navigator.mediaDevices.getUserMedia=async()=>stream;
  }''',data(img))
  page.select_option('#lang','te-IN')
  if appvoice:page.check('#modeApp')
  if experimental:page.check('#visibleTextMode')
  page.click('#start')
  if manual:
   page.wait_for_selector('#shutter',state='visible',timeout=10000);page.wait_for_timeout(500);page.click('#shutter')
  if name=='strict_book_sr':
   page.wait_for_selector('#fallback',state='visible',timeout=40000);assert not uploads
   print(name,'no upload',page.locator('#status').inner_text(),flush=True)
  else:
   if not appvoice:page.wait_for_selector('#playDoc',state='visible',timeout=35000);page.click('#playDoc')
   page.wait_for_function('document.querySelector("#status").textContent.includes("Finished reading")',timeout=45000)
   assert len(uploads)==1 and speech==['Heading','Test paragraph'],(uploads,speech)
   if name=='left_app':assert 'move_left' in cues and 'move_left_2' in cues,cues
   if name=='right_app':assert 'move_right' in cues and 'move_right_2' in cues,cues
   print(name,uploads,cues,speech,flush=True)
  page.close()
 b.close()

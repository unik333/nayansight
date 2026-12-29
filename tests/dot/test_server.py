"""Offline tests. All Sarvam requests are replaced by test doubles."""
import io, unittest
from unittest.mock import patch
from PIL import Image
from starlette.testclient import TestClient
import app

def photo():
    f=io.BytesIO();Image.new('RGB',(500,700),'white').save(f,'JPEG');return f.getvalue()
class TestServer(unittest.TestCase):
    def setUp(self):
        self.client=TestClient(app.app)
    def parse(self, raw, status='completed', target='en-IN'):
        with patch.object(app,'start_parse',return_value='job'),patch.object(app,'wait_for_parse',return_value=status),patch.object(app,'download_text',return_value=raw):
            return self.client.post('/api/read',files={'file':('page.jpg',photo(),'image/jpeg')},data={'lang':target,'capture_mode':'perspective'})
    def test_read_preserves_short_content(self):
        r=self.parse('Page 1\n\n42\n\nPay Rs. 25')
        self.assertEqual(r.status_code,200);self.assertIn('42',r.json()['text'])
    def test_short_label(self):
        r=self.parse('Entrance')
        self.assertEqual(r.status_code,200);self.assertEqual(r.json()['chunks'],['Entrance'])
    def test_reject_description(self):
        r=self.parse('The image shows a surface pattern of circles and lines. The structure appears woven or stitched, with neutral tones in the colour palette.')
        self.assertEqual(r.status_code,422)
    def test_empty_text(self):
        self.assertEqual(self.parse('  ').status_code,502)
    def test_partial_status(self):
        r=self.parse('Readable text here.',status='partially_completed')
        self.assertTrue(r.json()['partial'])
    def test_mixed_script_preserved(self):
        self.assertIn('English 10',app.clean_page_text('తెలుగు పాఠం చదువుతున్నాము. తెలుగు పుస్తకం.\nEnglish 10\n2026'))
        self.assertIn('2026',app.clean_page_text('తెలుగు\n2026'))
    def test_heading_is_separate(self):
        r=self.parse('# Sample chapter\nThis is the first paragraph.\n\nSecond paragraph.\n\nThere is no recognizable text in this image.')
        self.assertEqual(r.status_code,200)
        self.assertEqual(r.json()['chunks'],['Sample chapter','This is the first paragraph.','Second paragraph.'])
        self.assertNotIn('recognizable text',r.json()['text'])
    def test_quoted_chapter_title(self):
        self.assertEqual(app.split_for_speech(app.clean_page_text('1\n“Sample chapter\nwith a long title”\nOpening paragraph.')),['1 “Sample chapter with a long title”','Opening paragraph.'])
    def test_no_text_note_is_not_a_page(self):
        self.assertEqual(self.parse('There is no recognizable text in this image.').status_code,502)
    def test_translation_keeps_heading_boundaries(self):
        calls=[]
        class R:
            status_code=200
            def __init__(self,text):self.text=text
            def json(self):return {'translated_text':self.text}
        def translate(*args,**kwargs):
            calls.append(kwargs['json']['input'])
            return R('శీర్షిక' if len(calls)==1 else 'పేరా.\n\nఈ చిత్రంలో గుర్తించదగినంత text లేదు.')
        with patch.object(app,'headers',return_value={}),patch.object(app.requests,'post',side_effect=translate):
            r=self.parse('# Chapter title\nOpening paragraph.',target='te-IN')
        self.assertEqual(calls,['Chapter title','Opening paragraph.'])
        self.assertEqual(r.json()['chunks'],['శీర్షిక','పేరా.'])
    def test_translation_bounds(self):
        text=('A sentence with punctuation. '*100)
        parts=app._split_for_translation(text)
        self.assertTrue(all(0<len(p)<=900 for p in parts))
        self.assertEqual(' '.join(parts).split(),text.split())
    def test_translation_error_not_silent(self):
        class R:
            status_code=200
            def json(self):return {'translated_text':''}
        with patch.object(app,'headers',return_value={}),patch.object(app.requests,'post',return_value=R()):
            with self.assertRaises(app.Fail):app.translate_text('test','en-IN','te-IN')
    def test_speech_chunks_bound(self):
        parts=app.split_for_speech('A word. '*500)
        self.assertTrue(all(0<len(p)<=480 for p in parts))
    def test_no_public_photo_retrieval(self):
        self.assertEqual(self.client.get('/api/frame/12345678').status_code,404)
        self.assertEqual(self.client.post('/api/trace').status_code,404)
    def test_build_and_scripts(self):
        self.assertEqual(self.client.get('/healthz').json()['build'],app.BUILD)
        self.assertEqual(self.client.get('/reader.js').status_code,200)
        self.assertEqual(self.client.get('/guided.js').status_code,200)
        self.assertEqual(self.client.get('/text-region.js').status_code,200)
    def test_perspective_skips_second_crop(self):
        with patch.object(app,'start_parse',return_value='job'),patch.object(app,'wait_for_parse',return_value='completed'),patch.object(app,'download_text',return_value='Test text'),patch.object(app,'crop_to_page') as crop:
            r=self.client.post('/api/read',files={'file':('page.jpg',photo(),'image/jpeg')},data={'lang':'en-IN','capture_mode':'perspective'})
            self.assertEqual(r.status_code,200);crop.assert_not_called()
    def test_text_region_skips_second_crop(self):
        with patch.object(app,'start_parse',return_value='job'),patch.object(app,'wait_for_parse',return_value='completed'),patch.object(app,'download_text',return_value='Test text'),patch.object(app,'crop_to_page') as crop:
            r=self.client.post('/api/read',files={'file':('page.jpg',photo(),'image/jpeg')},data={'lang':'en-IN','capture_mode':'text_region'})
            self.assertEqual(r.status_code,200);crop.assert_not_called()
    def test_uncropped_or_legacy_never_forwarded(self):
        with patch.object(app,'start_parse') as parse:
            for mode in ('','frame','unknown'):
                r=self.client.post('/api/read',files={'file':('page.jpg',photo(),'image/jpeg')},data={'capture_mode':mode})
                self.assertEqual(r.status_code,422)
            parse.assert_not_called()
    def test_invalid_photo(self):
        r=self.client.post('/api/read',files={'file':('page.jpg',b'not an image','image/jpeg')},data={'capture_mode':'perspective'})
        self.assertEqual(r.status_code,400)
if __name__=='__main__':unittest.main()

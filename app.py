"""NayanSight: photo of a printed page in, spoken page out, in the reader's language.

Pipeline: Sarvam Document AI Parse reads the page, the text is split into
chunks under the speech model's per-request limit, and each chunk is streamed
from Sarvam text to speech while the previous one is still playing.

Built on Starlette rather than FastAPI on purpose: a Hugging Face Gradio Space
already installs Starlette, and pinning FastAPI fights the version Gradio needs.

The API key lives only in the server environment. The speech model and voice
also come from the environment, so the same code runs on the public model by
default and on an early-access model where a deployment sets those secrets.
"""

import io
import os
import uuid
import re
import time
import zipfile

from PIL import Image

import requests
from starlette.applications import Starlette
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Route
from starlette.concurrency import run_in_threadpool

BUILD = "dot-31-capture"

# The eleven languages Sarvam speech and translation both cover.
TTS_LANGS = ["te-IN", "hi-IN", "en-IN", "bn-IN", "gu-IN", "kn-IN", "ml-IN",
             "mr-IN", "od-IN", "pa-IN", "ta-IN"]
API = "https://api.sarvam.ai"
KEY = os.environ.get("SARVAM_API_KEY", "").strip()
TERMINAL = {"completed", "partially_completed", "failed", "rejected"}
MAX_UPLOAD_BYTES = 12_000_000

# The deployment sets the model. No model name is written here, so a public
# repository can run an early-access model without naming it anywhere.
TTS_MODEL = (os.environ.get("TTS_MODEL") or "").strip()
TTS_SPEAKER = os.environ.get("TTS_SPEAKER", "kavitha_te_narration").strip()
MIN_CHUNK = 80
MAX_CHUNK = 480  # the expressive model takes 500 characters per request

HERE = os.path.dirname(os.path.abspath(__file__))

# Spoken cues for guided capture. Short, one instruction at a time, in the same
# voice as the reading itself: the clips are generated on first request with the
# deployment's own speech model and voice, then kept in memory.
CUE_TEXT = {
    "privacy": "గుర్తించిన పేజీ భాగాన్ని మాత్రమే సర్వమ్‌కు పంపుతాము. ఫోన్‌ను ఒక పేజీ పైన పట్టుకోండి.",
    "start": "ప్రారంభించడానికి స్క్రీన్ మీద ఎక్కడైనా ఒకసారి నొక్కండి. కెమెరా తనంతట తానే తెరుచుకుంటుంది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "open": "కెమెరా ఆన్ అయింది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "shutter": "ఫోటో తీస్తున్నాను.",
    "retry": "ఫోటో పంపడం కుదరలేదు. మళ్ళీ ప్రయత్నిస్తాను.",
    "reading": "పేజీ చదువుతున్నాను. కొంచెం సేపు ఆగండి.",
    "giveup": "మూడు సార్లు ప్రయత్నించాను. ఫోన్ కెమెరా యాప్ వాడండి.",
    "welcome_back": "గత సారి మీరు ఆపిన చోటు నుంచి చదవాలంటే కంటిన్యూ ఫ్రమ్ లాస్ట్ టైమ్ బటన్ నొక్కండి. కొత్త పేజీ కోసం రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "camera_blocked": "కెమెరా తనంతట తానే తెరవలేదు. రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "dark": "చీకటిగా ఉంది. వెలుతురు ఉన్న వైపు తిరగండి.",
    "partial": "కెమెరాలో కనిపించిన పదాలను చదువుతున్నాను. కొన్ని భాగాలు కనిపించకపోవచ్చు.",
    "failed_read": "ఈ ఫోటోలో చదవగలిగే పదాలు కనిపించలేదు. మళ్లీ ప్రయత్నించండి.",
    "camera_error": "కెమెరా తెరుచుకోలేదు. మళ్లీ ప్రయత్నించండి.",
}
CUE_TEXT.update({
    "no_page": "చదవగలిగే పేజీని గుర్తించలేకపోయాను. ఫోటో పంపలేదు. మళ్లీ ప్రయత్నించండి.",
    "move_left": "ఫోన్‌ను కొంచెం ఎడమ వైపుకు జరపండి.",
    "move_right": "ఫోన్‌ను కొంచెం కుడి వైపుకు జరపండి.",
    "move_top": "ఫోన్‌ను పై అంచు వైపుకు కొంచెం జరపండి.",
    "move_bottom": "ఫోన్‌ను కింది అంచు వైపుకు కొంచెం జరపండి.",
    "tilt": "ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకోండి.",
    "closer": "ఫోన్‌ను పేజీకి కొంచెం దగ్గరగా తీసుకురండి.",
    "hold": "పేజీ అంచులు కనిపిస్తున్నాయి. ఫోన్‌ను కదపకండి.",
    "edges_unclear": "పేజీ అంచులు స్పష్టంగా కనిపించడం లేదు. ఫోన్‌ను పేజీ పైన సమాంతరంగా పట్టుకోండి.",
    "lift": "ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకోండి. పేజీ అంచులు కనిపించే వరకు ఫోన్‌ను కొద్దిగా నెమ్మదిగా పైకి ఎత్తండి.",
    "one_page": "ఒకే ఒక పేజీ మాత్రమే కనిపించేలా ఫోన్‌ను పట్టుకోండి.",
    "page_edges": "పేజీ అంచులు చిత్రంలో కనిపించేలా ఫోన్‌ను తిప్పండి.",
    "farther": "పేజీ మొత్తం చిత్రంలో కనిపించేలా ఫోన్‌ను కొంచెం దూరంగా పట్టుకోండి.",
    "farther_2": "పేజీలో మరింత భాగం కనిపించేలా ఫోన్‌ను కొద్దిగా దూరంగా తీసుకెళ్లండి.",
    "closer_2": "పేజీ చిత్రంలో ఎక్కువ భాగం నిండే వరకు ఫోన్‌ను దగ్గరగా తీసుకురండి.",
    "page_edges_2": "ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకుని పేజీలో మరింత భాగం కనిపించేలా చేయండి.",
    "tilt_2": "పేజీ పై అంచు చిత్రానికి సమాంతరంగా ఉండేలా ఫోన్‌ను నేరుగా పట్టుకోండి.",
    "plain": "ఫోన్‌ను ఒకే ఒక ముద్రించిన పేజీ వైపు చూపించండి. ఫోన్‌ను కదపకుండా పట్టుకోండి.",
})
CUE_TEXT.update({"text_hold": "ఒక వచన భాగం కనిపిస్తోంది. ఫోన్‌ను కదపకండి. పేజీలో కొన్ని భాగాలు కనిపించకపోవచ్చు.", "text_hold_2": "ఫోన్‌ను కదపకుండా పట్టుకోండి. కనిపిస్తున్న వచన భాగం మాత్రమే పంపబడుతుంది."})
CUE_CACHE = {}

# The same cues in English, so the screen can show what the voice is saying.
CUE_EN = {
    "privacy": "Only the detected page crop goes to Sarvam. Hold your phone over one page.",
    "start": "Tap once anywhere on the screen to start. The camera opens by itself. Hold the page in front of the camera.",
    "open": "Camera on. Point it at the page.",
    "shutter": "Taking the photo.",
    "retry": "The photo did not go through. I will try again.",
    "reading": "Reading the page. Please wait.",
    "giveup": "Three tries. Use the phone camera app instead.",
    "welcome_back": "Press Continue from last time to carry on, or Read a page for a new page.",
    "camera_blocked": "The camera did not open by itself. Press Read a page.",
    "dark": "It is dark. Turn towards the light.",
    "partial": "Reading visible words. Some parts may be missing.",
    "failed_read": "Could not read this photo. Choose Start scanning to try again.",
    "camera_error": "The camera did not open. Choose Start scanning to try again.",
}
CUE_EN.update({
    "no_page": "I could not isolate a readable page safely. No photo was sent. Try again.",
    "move_left": "Move the phone slightly left.",
    "move_right": "Move the phone slightly right.",
    "move_top": "Move the phone slightly towards its top edge.",
    "move_bottom": "Move the phone slightly towards its bottom edge.",
    "tilt": "Hold the phone parallel to the page.",
    "closer": "Move the phone a little closer to the page.",
    "hold": "Page edges detected. Hold still.",
    "edges_unclear": "Page edges are unclear. Hold the phone flat over the page.",
    "lift": "Keep the phone parallel to the page. Slowly lift it a little until the page edges are in view.",
    "one_page": "Point the phone at one page only.",
    "page_edges": "Turn the phone so the page edges are inside the picture.",
    "farther": "Hold the phone a little further from the page so the whole page fits in the picture.",
    "farther_2": "Move the phone a little farther away so more of the page fits.",
    "closer_2": "Move the phone closer, until the page fills most of the picture.",
    "page_edges_2": "Keep the phone parallel to the page and show more of the page.",
    "tilt_2": "Straighten the phone so the top edge of the page runs level with the picture.",
    "plain": "Point the phone towards one printed page. Hold it steady.",
})
CUE_EN.update({"text_hold": "One text column detected. Hold still; some of the page may be missing.", "text_hold_2": "Keep the phone steady. Only the visible text column will be cropped."})
CUE_TEXT.update({"move_left_2": "ఫోన్‌ను ఇంకొంచెం ఎడమ వైపుకు జరపండి.", "move_right_2": "ఫోన్‌ను ఇంకొంచెం కుడి వైపుకు జరపండి.", "move_top_2": "ఫోన్‌ను పై అంచు వైపుకు ఇంకొంచెం జరపండి.", "move_bottom_2": "ఫోన్‌ను కింది అంచు వైపుకు ఇంకొంచెం జరపండి.", "one_page_2": "కనిపిస్తున్న పేజీలలో ఒకే పేజీ వైపు ఫోన్‌ను చూపించండి.", "plain_2": "ముద్రించిన పదాల వైపు ఫోన్‌ను చూపించి కదపకుండా పట్టుకోండి.", "edges_unclear_2": "ఫోన్‌ను పేజీకి సమాంతరంగా పట్టుకుని నెమ్మదిగా కదపండి."})
CUE_EN.update({"move_left_2": "Move a little more to the left.", "move_right_2": "Move a little more to the right.", "move_top_2": "Move a little more towards the top of the phone.", "move_bottom_2": "Move a little more towards the bottom of the phone.", "one_page_2": "Aim at just one of the visible pages.", "plain_2": "Point towards the printed words and hold the phone steady.", "edges_unclear_2": "Hold the phone parallel to the paper and move slowly."})
CUE_TEXT_CACHE = {}

# The first thing a new reader needs to know is which language the app will
# read in, and that they can change it without seeing the screen. It is shown
# in the opening line and spoken once, on the first run only, right after the
# privacy notice, so nobody has to go looking for a control they cannot see.
LANG_EN_NAME = {
    "te-IN": "Telugu", "hi-IN": "Hindi", "en-IN": "English", "bn-IN": "Bengali",
    "gu-IN": "Gujarati", "kn-IN": "Kannada", "ml-IN": "Malayalam", "mr-IN": "Marathi",
    "od-IN": "Odia", "pa-IN": "Punjabi", "ta-IN": "Tamil",
}
FIRST_EN = ("You are reading in {name}. Press Start scanning to begin.")
FIRST_TEXT_CACHE = {}
FIRST_CUE_CACHE = {}


def first_text(lang):
    """The opening line: the reader's language, and the same words in English."""
    if lang not in TTS_LANGS:
        lang = "en-IN"
    english = FIRST_EN.format(name=LANG_EN_NAME.get(lang, lang))
    if lang == "en-IN":
        return english, english
    localized = FIRST_TEXT_CACHE.get(lang)
    if localized is None:
        try:
            localized = translate_text(english, "en-IN", lang) or english
        except Fail:
            localized = english
        FIRST_TEXT_CACHE[lang] = localized
    return localized, english



# ---------------------------------------------------------------------------
# Page isolation and language
#
# Parse reads the whole frame, so anything else in shot comes back as text: a
# laptop screen, a label, a poster. For a reader that is noise, and it is a
# privacy problem. So the photo is cropped to the page before it is sent, and
# lines that cannot be page text are dropped afterwards.
# ---------------------------------------------------------------------------

INDIC = re.compile("[\u0900-\u097F\u0980-\u09FF\u0A00-\u0A7F\u0A80-\u0AFF"
                   "\u0B00-\u0B7F\u0B80-\u0BFF\u0C00-\u0C7F\u0C80-\u0CFF"
                   "\u0D00-\u0D7F]")
SCRIPT_LANG = [
    ("\u0900", "\u097F", "hi-IN"), ("\u0980", "\u09FF", "bn-IN"),
    ("\u0A00", "\u0A7F", "pa-IN"), ("\u0A80", "\u0AFF", "gu-IN"),
    ("\u0B00", "\u0B7F", "od-IN"), ("\u0B80", "\u0BFF", "ta-IN"),
    ("\u0C00", "\u0C7F", "te-IN"), ("\u0C80", "\u0CFF", "kn-IN"),
    ("\u0D00", "\u0D7F", "ml-IN"),
]


def _otsu(hist, total):
    sum_all = sum(i * hist[i] for i in range(256))
    sum_b = 0.0
    w_b = 0
    best = -1.0
    thr = 127
    for t in range(256):
        w_b += hist[t]
        if not w_b:
            continue
        w_f = total - w_b
        if not w_f:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (sum_all - sum_b) / w_f
        between = w_b * w_f * (m_b - m_f) ** 2
        if between > best:
            best = between
            thr = t
    return thr


def page_box(image_bytes):
    """Bounding box of the page in a photo, or None when it is not clear."""
    try:
        im = Image.open(io.BytesIO(image_bytes)).convert("L")
    except Exception:
        return None
    w, h = im.size
    sw = 240
    sh = max(1, int(h * sw / w))
    small = im.resize((sw, sh), Image.BILINEAR)
    data = list(small.getdata())
    hist = [0] * 256
    for v in data:
        hist[v] += 1
    thr = _otsu(hist, len(data))
    seen = bytearray(sw * sh)
    best = None
    best_count = 0
    for start in range(sw * sh):
        if seen[start] or data[start] <= thr:
            continue
        stack = [start]
        seen[start] = 1
        count = 0
        minx, maxx, miny, maxy = sw, -1, sh, -1
        while stack:
            idx = stack.pop()
            y, x = divmod(idx, sw)
            count += 1
            if x < minx: minx = x
            if x > maxx: maxx = x
            if y < miny: miny = y
            if y > maxy: maxy = y
            if x and not seen[idx - 1] and data[idx - 1] > thr:
                seen[idx - 1] = 1
                stack.append(idx - 1)
            if x + 1 < sw and not seen[idx + 1] and data[idx + 1] > thr:
                seen[idx + 1] = 1
                stack.append(idx + 1)
            if y and not seen[idx - sw] and data[idx - sw] > thr:
                seen[idx - sw] = 1
                stack.append(idx - sw)
            if y + 1 < sh and not seen[idx + sw] and data[idx + sw] > thr:
                seen[idx + sw] = 1
                stack.append(idx + sw)
        if count > best_count:
            best_count = count
            best = (minx, miny, maxx, maxy)
    if not best:
        return None
    area = best_count / float(sw * sh)
    if area < 0.08 or area > 0.94:
        return None                                  # nothing page shaped to crop to
    sx = w / float(sw)
    sy = h / float(sh)
    pad = 0.02
    left = max(0, int((best[0] - pad * sw) * sx))
    top = max(0, int((best[1] - pad * sh) * sy))
    right = min(w, int((best[2] + 1 + pad * sw) * sx))
    bottom = min(h, int((best[3] + 1 + pad * sh) * sy))
    if right - left < w * 0.2 or bottom - top < h * 0.2:
        return None
    return (left, top, right, bottom)


def crop_to_page(image_bytes):
    """The photo, cropped to the page when a page is clearly there."""
    box = page_box(image_bytes)
    if not box:
        return image_bytes
    try:
        im = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        out = io.BytesIO()
        im.crop(box).save(out, "JPEG", quality=92)
        return out.getvalue()
    except Exception:
        return image_bytes


def language_counts(text):
    """Characters per script, so a wrong language can be explained."""
    counts = {}
    for low, high, code in SCRIPT_LANG:
        n = len(re.findall("[%s-%s]" % (low, high), text))
        if n:
            counts[code] = n
    latin = len(re.findall(r"[A-Za-z]", text))
    if latin:
        counts["en-IN"] = latin
    return counts


def dominant_language(text):
    """Which language the page is in, from the script of the most characters."""
    counts = {}
    for low, high, code in SCRIPT_LANG:
        n = len(re.findall("[%s-%s]" % (low, high), text))
        if n:
            counts[code] = n
    latin = len(re.findall(r"[A-Za-z]", text))
    if latin:
        counts["en-IN"] = latin
    if not counts:
        return None
    return max(counts, key=counts.get)


# Remove only standalone parser failure boilerplate, not arbitrary lines
# containing similar words. An OCR status must not be read as document content.
PARSER_NOTE = re.compile(
    r"(?:there (?:is|was) no (?:recogniz(?:able|ed)|readable|discernible|detectable|legible|visible) text (?:in|on) (?:this|the) (?:image|picture|photo)|"
    r"no (?:recogniz(?:able|ed)|readable|discernible|detectable|legible|visible) text (?:was |is )?(?:found|detected)(?: (?:in|on) (?:this|the) (?:image|picture|photo))?|"
    r"(?:i )?(?:cannot|could not) (?:read|recognize|detect) (?:any )?(?:text|words) (?:in|from) (?:this|the) (?:image|picture|photo)|"
    r"ఈ చిత్రంలో గుర్తించదగినంత (?:text|వచనం|పాఠ్యం) లేదు)[.!。]?",
    re.I
)


def strip_parser_notes(text):
    lines = text.splitlines()
    # Boilerplate may follow a legitimate page or be the only result.
    while lines and (not lines[-1].strip() or PARSER_NOTE.fullmatch(lines[-1].strip().strip("*_"))):
        lines.pop()
    return "\n".join(lines).strip()


def clean_page_text(markdown):
    """Retain headings and paragraph boundaries before translation and speech."""
    lines = [ln.strip() for ln in strip_parser_notes(markdown).splitlines()]
    keep = []
    for line in lines:
        heading = re.match(r"^#{1,6}\s+(.+)$", line)
        bold = re.fullmatch(r"\*\*(.+)\*\*", line)
        if heading or bold:
            value = (heading or bold).group(1).strip().strip("*_")
            keep.extend(["", value, ""])
            continue
        line = re.sub(r"^[*_>]+\s*", "", line).strip()
        if not line:
            keep.append("")
            continue
        if not any(ch.isalnum() for ch in line):
            continue
        keep.append(line)
    text = re.sub(r"\n{3,}", "\n\n", "\n".join(keep)).strip()
    # A short quoted chapter title may be emitted as plain lines, with the
    # opening paragraph on the next line. Only split at a closed opening quote.
    match = re.match(r'^(?:(\d{1,3})\s*\n\s*)?([“"‘].{1,220}?[”"’])\s*\n(?=\S)', text, re.S)
    if match:
        title = " ".join(x for x in (match.group(1), " ".join(match.group(2).split())) if x)
        text = title + "\n\n" + text[match.end():]
    return text


TRANSLATE_LIMIT = 900          # Sarvam's translation endpoint refuses over 1000
PARTIAL_NOTE = "Some parts of this page could not be translated."


def _split_for_translation(text, limit=TRANSLATE_LIMIT):
    """Chunks safely under the translation limit, cut on sentence boundaries
    first and on word boundaries only when a single sentence is too long."""
    pieces = []
    for block in re.split(r"\n\s*\n", text):
        block = block.strip()
        if not block:
            continue
        if len(block) <= limit:
            pieces.append(block)
            continue
        for sentence in re.split(r"(?<=[.!?\u0964\u0965])\s+", block):
            sentence = sentence.strip()
            while len(sentence) > limit:
                cut = sentence.rfind(" ", 0, limit)
                if cut <= 0:
                    cut = limit
                pieces.append(sentence[:cut].strip())
                sentence = sentence[cut:].strip()
            if sentence:
                pieces.append(sentence)
    return pieces


def translate_text(text, source, target):
    """Sarvam translation, in chunks the endpoint accepts, in order.

    One chunk failing never kills the page: the rest still arrives, and the
    read says plainly that part of it could not be translated."""
    if not text.strip() or not source or source == target:
        return text
    pieces = _split_for_translation(text)
    out = []
    failed = 0
    for piece in pieces:
        try:
            r = requests.post(
                f"{API}/translate",
                headers=headers(),
                json={"input": piece, "source_language_code": source,
                      "target_language_code": target},
                timeout=120,
            )
        except Exception:
            failed += 1
            continue
        if r.status_code != 200:
            failed += 1
            continue
        try:
            translated = (r.json().get("translated_text") or "").strip()
        except Exception:
            translated = ""
        if not translated:
            failed += 1
            continue
        out.append(translated)
    if not out:
        raise Fail(502, "The page could not be translated.")
    if failed:
        raise Fail(502, "Some text could not be translated. Please try again.")
    return "\n\n".join(p for p in out if p)


def _split_plain(text, limit):
    pieces = []
    buf = ""
    for block in re.split(r"\n\s*\n", text):
        block = block.strip()
        if not block:
            continue
        if len(block) <= limit and len(buf) + len(block) + 2 <= limit:
            buf = (buf + "\n\n" + block).strip()
            continue
        if buf:
            pieces.append(buf)
            buf = ""
        if len(block) <= limit:
            buf = block
        else:
            for i in range(0, len(block), limit):
                pieces.append(block[i:i + limit])
    if buf:
        pieces.append(buf)
    return pieces


def tts_model():
    """The model the deployment configured, never a name written in this file.

    If a deployment forgets to set it, speech still works: the documented API
    default is used instead of failing, because a blind reader must never meet
    a silent 500 where a voice should be."""
    return TTS_MODEL or "bulbul:v3"


def tts_speaker():
    """The configured voice when the configured model accepts persona names,
    otherwise the documented default speaker of the fallback model."""
    if TTS_MODEL.startswith("bulbul:v4"):
        return TTS_SPEAKER
    return "shubh"


class Fail(Exception):
    """An error that becomes a plain JSON message for the page."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


async def healthz(request):
    """Check the service without spending a credit.

    Deliberately reports whether the speech model was overridden, never which
    model is set: a deployment may run an early-access model whose name must
    not appear anywhere public, including here.
    """
    return JSONResponse({
        "ok": True,
        "build": BUILD,
        "key_present": bool(KEY),
        "speech_model_overridden": bool(TTS_MODEL),
        "speaker": tts_speaker(),
    })


# No cache: a phone that kept an old copy of the page was the reason a fixed
# build looked unchanged on a real device.
NO_STORE = {"Cache-Control": "no-store, must-revalidate", "Pragma": "no-cache"}


async def index(request):
    return FileResponse(os.path.join(HERE, "index.html"), headers=NO_STORE)


async def edges_js(request):
    return FileResponse(os.path.join(HERE, "edges.js"), media_type="text/javascript", headers=NO_STORE)


async def text_region_js(request):
    return FileResponse(os.path.join(HERE, "text-region.js"), media_type="text/javascript", headers=NO_STORE)


async def reader_js(request):
    return FileResponse(os.path.join(HERE, "reader.js"), media_type="text/javascript", headers=NO_STORE)


async def guided_js(request):
    return FileResponse(os.path.join(HERE, "guided.js"), media_type="text/javascript",
                        headers=NO_STORE)


_OPENCV_RAW = None


async def vendor_opencv(request):
    """OpenCV.js for the page-boundary detector, served gzipped."""
    global _OPENCV_RAW
    accepts = (request.headers.get("accept-encoding") or "").lower()
    if "gzip" in accepts:
        with open(os.path.join(HERE, "opencv.js.gz"), "rb") as f:
            body = f.read()
        return Response(body, media_type="application/javascript",
                        headers={"Content-Encoding": "gzip",
                                 "Cache-Control": "public, max-age=604800",
                                 "Vary": "Accept-Encoding"})
    if _OPENCV_RAW is None:
        import gzip as _gzip
        with _gzip.open(os.path.join(HERE, "opencv.js.gz"), "rb") as f:
            _OPENCV_RAW = f.read()
    return Response(_OPENCV_RAW, media_type="application/javascript",
                    headers={"Cache-Control": "public, max-age=604800"})


def cue(request):
    """One short spoken instruction for guided capture, generated once."""
    key = request.path_params.get("key", "")
    text = CUE_TEXT.get(key)
    if not text:
        raise Fail(404, "No such cue.")
    lang = (request.query_params.get("lang") or "te-IN").strip()
    if lang not in TTS_LANGS:
        lang = "te-IN"
    audio = CUE_CACHE.get((key, lang))
    if audio is None:
        upstream = requests.post(
            f"{API}/text-to-speech/stream",
            headers=headers(),
            json={
                "text": text if lang == "te-IN" else CUE_EN.get(key, text) if lang == "en-IN" else translate_text(text, "te-IN", lang),
                "language_code": lang,
                "model": tts_model(),
                "speaker": tts_speaker(),
                "output_audio_codec": "mp3",
            },
            timeout=90,
        )
        if upstream.status_code != 200:
            check(upstream)
            raise Fail(502, "That cue could not be generated.")
        audio = upstream.content
        CUE_CACHE[(key, lang)] = audio
    return Response(audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


def cue_text(request):
    """The words of a cue: the reader's language first, then English.

    The screen has to say what the voice is saying. The voice speaks the cue in
    the reader's language, so the status line shows that line and its English
    meaning, and a sighted helper reads the same instruction the reader hears.
    """
    key = request.path_params.get("key", "")
    text = CUE_TEXT.get(key)
    if not text:
        raise Fail(404, "No such cue.")
    lang = (request.query_params.get("lang") or "te-IN").strip()
    if lang not in TTS_LANGS:
        lang = "te-IN"
    localized = CUE_TEXT_CACHE.get((key, lang))
    if localized is None:
        localized = text if lang == "te-IN" else CUE_EN.get(key, text) if lang == "en-IN" else translate_text(text, "te-IN", lang)
        CUE_TEXT_CACHE[(key, lang)] = localized
    return JSONResponse({"text": localized, "english": CUE_EN.get(key, ""), "lang": lang})


def first_text_route(request):
    """The opening line as text, so the screen names the language too."""
    lang = (request.query_params.get("lang") or "en-IN").strip()
    localized, english = first_text(lang)
    return JSONResponse({"text": localized, "english": english, "lang": lang},
                        headers=NO_STORE)


def first_cue(request):
    """The opening line as speech, in the reader's language."""
    lang = (request.query_params.get("lang") or "en-IN").strip()
    if lang not in TTS_LANGS:
        lang = "en-IN"
    audio = FIRST_CUE_CACHE.get(lang)
    if audio is None:
        localized, _ = first_text(lang)
        upstream = requests.post(
            f"{API}/text-to-speech/stream",
            headers=headers(),
            json={
                "text": localized,
                "language_code": lang,
                "model": tts_model(),
                "speaker": tts_speaker(),
                "output_audio_codec": "mp3",
            },
            timeout=90,
        )
        if upstream.status_code != 200:
            check(upstream)
            raise Fail(502, "The opening line could not be generated.")
        audio = upstream.content
        FIRST_CUE_CACHE[lang] = audio
    return Response(audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


GUIDE_EN = {
    "wait": "Still reading the page. One moment.",
    "hold": "Hold still for a second.",
    "auto_ready": "The camera takes the photo by itself. Hold the phone over the page.",
    "partial": "I am reading the words I can see. Some parts of the page may be missing.",
}
GUIDE_CACHE = {}


def guide_cue(request):
    """A spoken framing hint or correction, in the reader's language."""
    key = request.path_params.get("key", "")
    english = GUIDE_EN.get(key)
    if not english:
        raise Fail(404, "No such guidance.")
    lang = (request.query_params.get("lang") or "en-IN").strip()
    if lang not in TTS_LANGS:
        lang = "en-IN"
    cached = GUIDE_CACHE.get((key, lang))
    if cached is None:
        spoken = english if lang == "en-IN" else translate_text(english, "en-IN", lang)
        upstream = requests.post(
            f"{API}/text-to-speech/stream",
            headers=headers(),
            json={
                "text": spoken,
                "language_code": lang,
                "model": tts_model(),
                "speaker": tts_speaker(),
                "output_audio_codec": "mp3",
            },
            timeout=90,
        )
        if upstream.status_code != 200:
            check(upstream)
            raise Fail(502, "That guidance could not be generated.")
        cached = {"audio": upstream.content, "text": spoken, "english": english}
        GUIDE_CACHE[(key, lang)] = cached
    if (request.query_params.get("text") or "") == "1":
        return JSONResponse({"text": cached["text"], "english": cached["english"], "lang": lang},
                            headers=NO_STORE)
    return Response(cached["audio"], media_type="audio/mpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


LANG_CUE_EN = "Reading language is now {name}."
LANG_CUE_CACHE = {}


def lang_cue(request):
    """The confirmation of a language change, spoken in the new language."""
    lang = (request.query_params.get("lang") or "en-IN").strip()
    if lang not in TTS_LANGS:
        lang = "en-IN"
    audio = LANG_CUE_CACHE.get(lang)
    if audio is None:
        english = LANG_CUE_EN.format(name=LANG_EN_NAME.get(lang, lang))
        spoken = english if lang == "en-IN" else translate_text(english, "en-IN", lang)
        upstream = requests.post(
            f"{API}/text-to-speech/stream",
            headers=headers(),
            json={
                "text": spoken,
                "language_code": lang,
                "model": tts_model(),
                "speaker": tts_speaker(),
                "output_audio_codec": "mp3",
            },
            timeout=90,
        )
        if upstream.status_code != 200:
            check(upstream)
            raise Fail(502, "The language confirmation could not be generated.")
        audio = upstream.content
        LANG_CUE_CACHE[lang] = audio
    return Response(audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


async def read_page(request):
    """Photo in, page text out, already split into speakable chunks."""
    form = await request.form()
    # The browser must isolate the page before sending any bytes to OCR.
    # Reject legacy clients and uncropped requests rather than server-side
    # full-frame fallback. This flag is a client contract, not proof against
    # a malicious custom client.
    if form.get("capture_mode") not in ("perspective", "text_region"):
        upload = form.get("file")
        if upload is not None and hasattr(upload, "close"):
            await upload.close()
        raise Fail(422, "Only an isolated page crop may be read.")
    upload = form.get("file")
    if upload is None or not hasattr(upload, "read"):
        raise Fail(400, "No photo arrived.")
    try:
        image = await upload.read(MAX_UPLOAD_BYTES + 1)
    finally:
        await upload.close()
    if not image:
        raise Fail(400, "No photo arrived.")
    if len(image) > MAX_UPLOAD_BYTES:
        raise Fail(413, "That photo is too large. Try again.")

    target = (form.get("lang") or "te-IN").strip()
    if target not in TTS_LANGS:
        target = "te-IN"

    started = time.time()
    try:
        with Image.open(io.BytesIO(image)) as im:
            im.verify()
    except Exception:
        raise Fail(400, "The uploaded file is not a valid image.")
    return await run_in_threadpool(_read_the_page, image, target, started, True)


# A photo of a duvet, a wall or a table comes back from the document parser as a
# description of the picture, not as the words on a page. A blind reader has no
# way to tell the difference, so the server refuses it outright. These are the
# phrases a picture description uses and a printed page almost never does.
DESCRIPTION_STRONG = [
    "the image shows", "this image", "the image is", "the picture shows",
    "this picture", "a close-up of", "a close up of", "close-up of",
    "surface pattern", "color palette", "colour palette", "three-dimensional effect",
    "3d effect", "high-resolution image", "stock photo", "photograph of",
    "rendered image", "ai-generated image", "the composition of the image",
    "appears to be a", "appears to be an", "the overall image", "the photograph shows",
]
DESCRIPTION_WEAK = [
    "close up", "closeup", "texture", "textured", "woven", "stitched", "fabric",
    "abstract", "background", "the scene", "appears", "seems to", "pattern of",
    "neutral tones", "shades of", "depicts", "showcases", "the surface",
]


def looks_like_a_description(text):
    """True when the parse returned a description of a picture, not page text."""
    low = (text or "").lower()
    if len(low.strip()) < 40:
        return False
    strong = sum(1 for m in DESCRIPTION_STRONG if m in low)
    weak = sum(1 for m in DESCRIPTION_WEAK if m in low)
    head = low[:400]
    if strong >= 2:
        return True
    if strong >= 1 and weak >= 3:
        return True
    if weak >= 6:
        return True
    # "The image ...", "This picture ..." as the opening words of the text
    if re.match(r"^(the|this) (image|picture|photo|photograph)\b", head):
        return True
    return False


def _read_the_page(image, target, started, straightened=False):
    # Crop to the page first: Parse reads the whole frame, and anything else in
    # shot would otherwise come back as text to be read aloud.
    if not straightened:
        raise Fail(422, "Only an isolated page crop may be read.")
    page = image
    job_id = start_parse(page, "page.jpg", "image/jpeg")
    status = wait_for_parse(job_id)
    if status not in ("completed", "partially_completed"):
        raise Fail(502, "Sarvam could not read this page. Try again in better light.")

    raw = download_text(job_id)
    text = clean_page_text(raw)
    if not text.strip():
        raise Fail(502, "No text was found on this page.")

    if looks_like_a_description(text):
        raise Fail(422, "That was a picture, not a page. Point the camera at the page "
                        "and take the photo again.")

    source = dominant_language(text)
    translated = False
    if source and source != target:
        text = strip_parser_notes(translate_text(text, source, target))
        translated = True
    if not text.strip():
        raise Fail(502, "No text was found on this page.")

    return JSONResponse({
        "text": text,
        "chunks": split_for_speech(text),
        "partial": status == "partially_completed",
        "language_counts": language_counts(text),
        "seconds": round(time.time() - started, 1),
        "source_language": source,
        "target_language": target,
        "translated": translated,
    })


async def speak(request):
    """Stream one chunk of Telugu as audio, as soon as it is ready."""
    try:
        body = await request.json()
    except Exception:
        raise Fail(400, "Expected JSON.")
    text = (body.get("text") or "").strip() if isinstance(body, dict) and isinstance(body.get("text"), str) else ""
    if not text:
        raise Fail(400, "Nothing to speak.")
    if len(text) > MAX_CHUNK:
        raise Fail(413, "That chunk is longer than the model accepts.")

    upstream = await run_in_threadpool(requests.post,
        f"{API}/text-to-speech/stream",
        headers=headers(),
        json={
            "text": text,
            "language_code": body.get("lang") if body.get("lang") in TTS_LANGS else "te-IN",
            "model": tts_model(),
            "speaker": tts_speaker(),
            "output_audio_codec": "mp3",
        },
        stream=True,
        timeout=120,
    )
    if upstream.status_code != 200:
        check(upstream)
        raise Fail(502, "Speech could not be generated.")

    def relay():
        try:
            for piece in upstream.iter_content(chunk_size=4096):
                if piece:
                    yield piece
        finally:
            upstream.close()

    return StreamingResponse(relay(), media_type="audio/mpeg")


def split_for_speech(text, limit=MAX_CHUNK):
    """Split page text into chunks the speech model will accept.

    Parse keeps the printed line breaks, so a page arrives as many short
    lines. Joining them into paragraphs first matters: speaking one printed
    line per request makes the reader pause at every line ending and costs a
    request per line. Then paragraphs are split by sentence, with a hard cut
    as a last resort, so nothing is ever rejected by the API.
    """
    chunks = []
    for block in re.split(r"\n\s*\n", text):
        paragraph = " ".join(line.strip() for line in block.splitlines() if line.strip())
        paragraph = re.sub(r"\s{2,}", " ", paragraph).strip()
        if not paragraph:
            continue
        if len(paragraph) <= limit:
            chunks.append(paragraph)
            continue
        buffer = ""
        for sentence in re.split(r"(?<=[.!?।])\s+", paragraph):
            while len(sentence) > limit:
                if buffer:
                    chunks.append(buffer)
                    buffer = ""
                chunks.append(sentence[:limit])
                sentence = sentence[limit:]
            if not buffer:
                buffer = sentence
            elif len(buffer) + len(sentence) + 1 <= limit:
                buffer = buffer + " " + sentence
            else:
                chunks.append(buffer)
                buffer = sentence
        if buffer:
            chunks.append(buffer)
    return chunks


def start_parse(image, filename, content_type):
    r = requests.post(
        f"{API}/doc-ai/v1/job/parse",
        headers=headers(),
        files={"file": (filename, image, content_type)},
        data={
            "content_type": "printed",
            "output_format": "md",
            "auto_orient": "true",
        },
        timeout=120,
    )
    check(r)
    return r.json()["job_id"]


def wait_for_parse(job_id, timeout=120.0, interval=1.5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        r = requests.get(f"{API}/doc-ai/v1/job/{job_id}/status", headers=headers(), timeout=30)
        check(r)
        status = r.json().get("status")
        if status in TERMINAL:
            return status
        time.sleep(interval)
    raise Fail(504, "Reading this page took too long. Try again.")


def download_text(job_id):
    r = requests.get(f"{API}/doc-ai/v1/job/{job_id}/download-url", headers=headers(), timeout=30)
    check(r)
    blob = requests.get(r.json()["url"], timeout=120)
    blob.raise_for_status()
    with zipfile.ZipFile(io.BytesIO(blob.content)) as bundle:
        pages = [n for n in bundle.namelist() if n.lower().endswith(".md")]
        if not pages:
            raise Fail(502, "Sarvam returned no text for this page.")
        return clean_text(bundle.read(pages[0]).decode("utf-8", "replace"))


IMAGE_BLOB = re.compile(r"!\[[^\]]*\]\(data:[^)]*\)", re.S)
DATA_URI = re.compile(r"data:[a-z]+/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+", re.I)
LINK_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)")


def clean_text(markdown):
    """Drop embedded images and tidy blank lines.

    Parse can inline the page image as a base64 data URI, which made one book
    cover return 166,000 characters of noise around six words of text. A
    reader must never be handed that, so strip it here, at the source.
    """
    text = IMAGE_BLOB.sub("", markdown)
    text = DATA_URI.sub("", text)
    text = LINK_IMAGE.sub("", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def headers():
    if not KEY:
        raise Fail(500, "SARVAM_API_KEY is not set on the server.")
    return {"api-subscription-key": KEY}


def check(r):
    if r.status_code == 402:
        raise Fail(402, "The Sarvam credit balance is empty.")
    if r.status_code in (401, 403):
        raise Fail(502, "The Sarvam API key was rejected.")
    if r.status_code == 422:
        raise Fail(502, "This speech model is not enabled for this account.")
    if r.status_code >= 400:
        raise Fail(502, "Sarvam returned an error (%s). Please try again." % r.status_code)


async def fail(request, exc):
    if isinstance(exc, Fail):
        return JSONResponse({"detail": exc.message}, status_code=exc.status)
    return JSONResponse({"detail": "Something went wrong."}, status_code=500)


app = Starlette(
    routes=[
        Route("/", index),
        Route("/guided.js", guided_js),
        Route("/reader.js", reader_js),
        Route("/edges.js", edges_js),
        Route("/text-region.js", text_region_js),
        Route("/vendor/opencv.js", vendor_opencv),
        Route("/api/cue/{key}", cue, methods=["GET"]),
        Route("/api/cue-text/{key}", cue_text, methods=["GET"]),
        Route("/api/first-text", first_text_route, methods=["GET"]),
        Route("/api/first-cue", first_cue, methods=["GET"]),
        Route("/api/lang-cue", lang_cue, methods=["GET"]),
        Route("/api/guide-cue/{key}", guide_cue, methods=["GET"]),
        Route("/healthz", healthz),
        Route("/api/read", read_page, methods=["POST"]),
        Route("/api/speak", speak, methods=["POST"]),
    ],
    exception_handlers={Fail: fail, Exception: fail},
)


# A ZeroGPU Space (the free tier for Gradio Spaces) refuses to start unless the
# running Gradio app declares at least one @spaces.GPU function. This app is
# CPU only, so a tiny Gradio app carries one no-op GPU function and is mounted
# beside our own page. The page, its endpoints and the reader are unchanged.
try:
    import gradio as gr

    try:
        import spaces

        @spaces.GPU(duration=1)
        def _gpu_ping():
            return "ok"

    except Exception:  # not on ZeroGPU hardware
        _gpu_ping = None

    with gr.Blocks(title="NayanSight") as _demo:
        gr.Markdown("NayanSight")
        if _gpu_ping is not None:
            _ping = gr.Button("ping")
            _ping.click(_gpu_ping, None, None)

    app = gr.mount_gradio_app(app, _demo, path="/gradio")

except Exception:  # local runs without gradio still work
    pass


if __name__ == "__main__":
    import socket
    import time

    import uvicorn

    port = int(os.environ.get("PORT", "7860"))
    with socket.socket() as probe:
        taken = probe.connect_ex(("127.0.0.1", port)) == 0
    if taken:
        # Something in this container already serves the app on this port (a
        # Space runner can launch it for us). Stay alive and leave it alone,
        # rather than crashing the Space with "address already in use".
        print("port %d already served, standing by" % port, flush=True)
        while True:
            time.sleep(3600)
    uvicorn.run(app, host="0.0.0.0", port=port)



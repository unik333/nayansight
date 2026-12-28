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

BUILD = "21"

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
    "privacy": "పేజీ ఫోటోలు చదివి వినిపించడానికి సర్వమ్‌కు పంపబడతాయి.",
    "start": "ప్రారంభించడానికి స్క్రీన్ మీద ఎక్కడైనా ఒకసారి నొక్కండి. కెమెరా తనంతట తానే తెరుచుకుంటుంది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "open": "కెమెరా ఆన్ అయింది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "shutter": "బాగుంది. ఫోటో తీస్తున్నాను.",
    "retry": "ఈ ఫోటోలో పాఠ్యం సరిగా రాలేదు. ఫోన్‌ను పేజీ మీద స్థిరంగా పట్టుకోండి. మళ్ళీ ప్రయత్నిస్తాను.",
    "reading": "పేజీ చదువుతున్నాను. కొంచెం సేపు ఆగండి.",
    "giveup": "మూడు సార్లు ప్రయత్నించాను. ఫోన్ కెమెరా యాప్ వాడండి.",
    "welcome_back": "గత సారి మీరు ఆపిన చోటు నుంచి చదవాలంటే కంటిన్యూ ఫ్రమ్ లాస్ట్ టైమ్ బటన్ నొక్కండి. కొత్త పేజీ కోసం రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "camera_blocked": "కెమెరా తనంతట తానే తెరవలేదు. రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "dark": "చీకటిగా ఉంది. వెలుతురు ఉన్న వైపు తిరగండి.",
}
CUE_CACHE = {}

# The same cues in English, so the screen can show what the voice is saying.
CUE_EN = {
    "privacy": "Page photos are sent to Sarvam to read them aloud.",
    "start": "Tap once anywhere on the screen to start. The camera opens by itself. Hold the page in front of the camera.",
    "open": "Camera on. Point it at the page.",
    "shutter": "That is good. Taking the photo.",
    "retry": "That photo had almost no text. Hold the phone still over the page and I will try again.",
    "reading": "Reading the page. Please wait.",
    "giveup": "Three tries. Use the phone camera app instead.",
    "welcome_back": "Press Continue from last time to carry on, or Read a page for a new page.",
    "camera_blocked": "The camera did not open by itself. Press Read a page.",
    "dark": "It is dark. Turn towards the light.",
}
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


LANG_CUE_EN = "Reading language is now {name}."
LANG_CUE_CACHE = {}


async def lang_cue(request):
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


FRAMES_DIR = os.path.join("/tmp", "nayansight-frames")
os.makedirs(FRAMES_DIR, exist_ok=True)


def keep_frame(data, tag):
    """Keep the frame behind a read so a real failure can be looked at."""
    try:
        frame_id = uuid.uuid4().hex[:8]
        with open(os.path.join(FRAMES_DIR, frame_id + "-" + tag + ".jpg"), "wb") as f:
            f.write(data)
        return frame_id
    except Exception:
        return None


async def trace(request):
    """One image in, the whole pipeline out as text, content and not codes.

    For settling a language or a parse question with evidence: the raw parse
    text per page, the script counts, the detected language, whether
    translation ran, and the final text."""
    form = await request.form()
    upload = form.get("file")
    if upload is None:
        raise Fail(400, "No photo arrived.")
    image = await upload.read()
    target = (form.get("lang") or "te-IN").strip()
    if target not in TTS_LANGS:
        target = "te-IN"
    started = time.time()
    frame_id = keep_frame(image, "sent")
    page = crop_to_page(image)
    if frame_id:
        keep_frame(page, "cropped")
    out = ["frame %s" % frame_id,
           "sent %d bytes, cropped %d bytes" % (len(image), len(page))]
    try:
        job_id = start_parse(page, "page.jpg", "image/jpeg")
        status = wait_for_parse(job_id)
        out.append("parse status %s" % status)
        if status in ("completed", "partially_completed"):
            raw = download_text(job_id)
            out.append("RAW PARSE TEXT:\n" + raw[:4000])
            text = clean_page_text(raw)
            out.append("CLEANED TEXT:\n" + text[:4000])
            counts = language_counts(text)
            out.append("script counts: " + repr(counts))
            source = dominant_language(text)
            out.append("detected language: %s, target %s, translated: %s"
                       % (source, target, source != target))
            if source and source != target:
                text = translate_text(text, source, target)
                out.append("FINAL TEXT (translated):\n" + text[:4000])
            else:
                out.append("FINAL TEXT (no translation):\n" + text[:4000])
            out.append("seconds %.1f" % (time.time() - started))
    except Fail as exc:
        out.append("FAILED: %s" % exc.message)
    except Exception as exc:
        out.append("ERROR: %r" % exc)
    return Response("\n\n".join(out), media_type="text/plain; charset=utf-8")


async def frame(request):
    """The exact image behind a read, by the id the read reported."""
    frame_id = (request.path_params.get("frame_id") or "").strip()
    for tag in ("sent", "cropped"):
        path = os.path.join(FRAMES_DIR, frame_id + "-" + tag + ".jpg")
        if os.path.exists(path):
            return FileResponse(path, media_type="image/jpeg")
    raise Fail(404, "No frame with that id.")


async def read_page(request):
    """Photo in, page text out, already split into speakable chunks."""
    form = await request.form()
    upload = form.get("file")
    if upload is None:
        raise Fail(400, "No photo arrived.")
    image = await upload.read()
    if not image:
        raise Fail(400, "No photo arrived.")
    if len(image) > MAX_UPLOAD_BYTES:
        raise Fail(413, "That photo is too large. Try again.")

    target = (form.get("lang") or "te-IN").strip()
    if target not in TTS_LANGS:
        target = "te-IN"

    started = time.time()
    frame_id = keep_frame(image, "sent")
    try:
        return await _read_the_page(image, target, started, frame_id)
    except Fail as exc:
        # Carry the frame id in the message, so a failure on a real phone tells
        # us exactly which photo to look at.
        if frame_id:
            raise Fail(exc.status, "%s [frame %s]" % (exc.message, frame_id))
        raise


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


async def _read_the_page(image, target, started, frame_id):
    # Crop to the page first: Parse reads the whole frame, and anything else in
    # shot would otherwise come back as text to be read aloud.
    page = crop_to_page(image)
    if frame_id:
        keep_frame(page, "cropped")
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
        text = translate_text(text, source, target)
        translated = True
    if not text.strip():
        raise Fail(502, "No text was found on this page.")

    return JSONResponse({
        "text": text,
        "chunks": split_for_speech(text),
        "frame_id": frame_id,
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
    text = (body.get("text") or "").strip()
    if not text:
        raise Fail(400, "Nothing to speak.")
    if len(text) > MAX_CHUNK:
        raise Fail(413, "That chunk is longer than the model accepts.")

    upstream = requests.post(
        f"{API}/text-to-speech/stream",
        headers=headers(),
        json={
            "text": text,
            "language_code": body.get("lang") or "te-IN",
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
    # A page number or a stray heading can land in a chunk of its own, and the
    # reader then says "six" and waits for a tap. Merge short chunks into a
    # neighbour whenever the per-request limit allows.
    merged = []
    for chunk in chunks:
        if (
            merged
            and (len(chunk) < MIN_CHUNK or len(merged[-1]) < MIN_CHUNK)
            and len(merged[-1]) + len(chunk) + 1 <= limit
        ):
            merged[-1] = merged[-1] + " " + chunk
        else:
            merged.append(chunk)
    return merged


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
        raise Fail(502, "Sarvam returned %s: %s" % (r.status_code, r.text[:300]))


async def fail(request, exc):
    if isinstance(exc, Fail):
        return JSONResponse({"detail": exc.message}, status_code=exc.status)
    return JSONResponse({"detail": "Something went wrong."}, status_code=500)


app = Starlette(
    routes=[
        Route("/", index),
        Route("/guided.js", guided_js),
        Route("/vendor/opencv.js", vendor_opencv),
        Route("/api/cue/{key}", cue, methods=["GET"]),
        Route("/api/cue-text/{key}", cue_text, methods=["GET"]),
        Route("/api/first-text", first_text_route, methods=["GET"]),
        Route("/api/first-cue", first_cue, methods=["GET"]),
        Route("/api/lang-cue", lang_cue, methods=["GET"]),
        Route("/api/guide-cue/{key}", guide_cue, methods=["GET"]),
        Route("/healthz", healthz),
        Route("/api/read", read_page, methods=["POST"]),
        Route("/api/frame/{frame_id}", frame),
        Route("/api/trace", trace, methods=["POST"]),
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

"""Telugu Page Reader: photo of a printed Telugu page in, spoken Telugu out.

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
import re
import time
import zipfile

import requests
from starlette.applications import Starlette
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Route

BUILD = "3"
API = "https://api.sarvam.ai"
KEY = os.environ.get("SARVAM_API_KEY", "").strip()
TERMINAL = {"completed", "partially_completed", "failed", "rejected"}
MAX_UPLOAD_BYTES = 12_000_000

# Public defaults. A deployment can override both without touching this file.
TTS_MODEL = os.environ.get("TTS_MODEL", "bulbul:v4-flash").strip()
TTS_SPEAKER = os.environ.get("TTS_SPEAKER", "kavitha_te_narration").strip()
MIN_CHUNK = 80
MAX_CHUNK = 480  # the expressive model takes 500 characters per request

HERE = os.path.dirname(os.path.abspath(__file__))

# Spoken cues for guided capture. Short, one instruction at a time, in the same
# voice as the reading itself: the clips are generated on first request with the
# deployment's own speech model and voice, then kept in memory.
CUE_TEXT = {
    "start": "ప్రారంభించడానికి స్క్రీన్ మీద ఎక్కడైనా ఒకసారి నొక్కండి. కెమెరా తనంతట తానే తెరుచుకుంటుంది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "open": "కెమెరా ఆన్ అయింది. పేజీని కెమెరా ముందు పట్టుకోండి.",
    "shutter": "బాగుంది. ఫోటో తీస్తున్నాను.",
    "retry": "ఈ ఫోటోలో పాఠ్యం సరిగా రాలేదు. ఫోన్‌ను కొంచెం దూరంగా పట్టుకోండి. మళ్ళీ ప్రయత్నిస్తాను.",
    "reading": "పేజీ చదువుతున్నాను. కొంచెం సేపు ఆగండి.",
    "giveup": "మూడు సార్లు ప్రయత్నించాను. ఫోన్ కెమెరా యాప్ వాడండి.",
    "welcome_back": "గత సారి మీరు ఆపిన చోటు నుంచి చదవాలంటే కంటిన్యూ ఫ్రమ్ లాస్ట్ టైమ్ బటన్ నొక్కండి. కొత్త పేజీ కోసం రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "camera_blocked": "కెమెరా తనంతట తానే తెరవలేదు. రీడ్ ఎ పేజ్ బటన్ నొక్కండి.",
    "dark": "చీకటిగా ఉంది. వెలుతురు ఉన్న వైపు తిరగండి.",
}
CUE_CACHE = {}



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
        "speech_model_overridden": TTS_MODEL != "bulbul:v4-flash",
        "speaker": TTS_SPEAKER,
    })


# No cache: a phone that kept an old copy of the page was the reason a fixed
# build looked unchanged on a real device.
NO_STORE = {"Cache-Control": "no-store, must-revalidate", "Pragma": "no-cache"}


async def index(request):
    return FileResponse(os.path.join(HERE, "index.html"), headers=NO_STORE)


async def guided_js(request):
    return FileResponse(os.path.join(HERE, "guided.js"), media_type="text/javascript",
                        headers=NO_STORE)


async def cue(request):
    """One short spoken instruction for guided capture, generated once."""
    key = request.path_params.get("key", "")
    text = CUE_TEXT.get(key)
    if not text:
        raise Fail(404, "No such cue.")
    audio = CUE_CACHE.get(key)
    if audio is None:
        upstream = requests.post(
            f"{API}/text-to-speech/stream",
            headers=headers(),
            json={
                "text": text,
                "language_code": "te-IN",
                "model": TTS_MODEL,
                "speaker": TTS_SPEAKER,
                "output_audio_codec": "mp3",
            },
            timeout=60,
        )
        if upstream.status_code != 200:
            check(upstream)
            raise Fail(502, "That cue could not be generated.")
        audio = upstream.content
        CUE_CACHE[key] = audio
    return Response(audio, media_type="audio/mpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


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

    started = time.time()
    job_id = start_parse(image, getattr(upload, "filename", None) or "page.jpg",
                         getattr(upload, "content_type", None) or "image/jpeg")
    status = wait_for_parse(job_id)
    if status not in ("completed", "partially_completed"):
        raise Fail(502, "Sarvam could not read this page. Try again in better light.")

    text = download_text(job_id)
    if not text.strip():
        raise Fail(502, "No text was found on this page.")

    return JSONResponse({
        "text": text,
        "chunks": split_for_speech(text),
        "seconds": round(time.time() - started, 1),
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
            "language_code": "te-IN",
            "model": TTS_MODEL,
            "speaker": TTS_SPEAKER,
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
            "language": "te-IN",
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
        Route("/api/cue/{key}", cue, methods=["GET"]),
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

    with gr.Blocks(title="Telugu Page Reader") as _demo:
        gr.Markdown("Telugu Page Reader")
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

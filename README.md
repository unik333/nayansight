# NayanSight — independent recovery candidate dot-23

NayanSight aims to let blind and low-vision readers photograph printed material and hear it in their selected reading language. It uses Sarvam Document AI, translation when applicable, and text-to-speech. This candidate is derived from the supplied build 21a handover (commit 188a3d0); it is **not deployed** and is not a proven Android/TalkBack release.

## What changed

- A single explicit Start scanning button, with native reading-language selector. No global tap handler that accidentally starts the camera.
- One camera session and one photo per user action. Live preview shows the full camera frame. The optional OpenCV detector shows a stable page outline and applies four-corner perspective correction only if the same boundary can be reconfirmed on the captured frame. If edges are absent or uncertain, the full camera frame is captured automatically after a brief steady period or bounded wait. No unreliable distance/brightness/edge test vetoes capture. The user can capture manually or cancel. This is an Adobe Scan-inspired feature, not a claim of equivalent performance.
- Image readability is decided on the server. The reader reports visible text only; it does not claim the entire page was captured. A heuristic rejects obvious image descriptions; it is not a complete hallucination detector.
- A single playback controller, cancellable work, promise deduplication for speech prefetch, continuous paragraph playback, and two attempts at speech retrieval per paragraph. A failed paragraph stops with an explicit Continue reading control, rather than silently skipping.
- Short spoken privacy/position guidance and visible status; TalkBack provides accessible control navigation. Dynamic cue pronunciations and real Android audio behavior still require testing.
- Disabled public diagnostic-photo storage/retrieval routes. The diagnostic log contains status, counts and timings, not document contents. Unfinished text can be kept locally for resume and is cleared after completion.
- Preserves mixed-script and numeric lines in the extracted text, and does not silently omit failed translation chunks.

## Run

Python 3.11+ recommended:

```sh
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Use your existing server environment variables (see .env.example). Keep SARVAM_API_KEY and TTS_MODEL server-side, never commit or share them. Camera permission needs a secure HTTPS origin or localhost. GET /healthz should report build dot-23.

## Verification

Offline server regression: `python -m unittest discover -s tests/dot -p test_server.py -v` (install httpx for tests). Browser regression harness: start the app and run `python tests/dot/test_browser.py` with Playwright/Chromium installed; set NAYANSIGHT_TEST_URL and CHROMIUM_PATH if necessary. Browser harness uses simulated camera frames and stub speech/read endpoints; neither test suite consumes Sarvam credits.

Real-device acceptance gate (required before deployment):

1. In Android Chrome, open a test URL with TalkBack on. Confirm the build footer is dot-23 and the start button is reachable. Choose Telugu, ensure it is selected, and activate Start scanning.
2. Hold the phone over a full printed page, including a Telugu page and an English page translated into Telugu. Confirm the first audible sentence matches source meaning; listen through all paragraphs without unexpected stops.
3. Scan a loose sheet on a contrasting background and an angled document. Confirm the green outline matches the page rather than furniture. In ?diag=1, expect capture mode perspective when a stable boundary is verified. Then scan an open book, where the full-frame fallback may be used. Confirm it reads visible words and does not claim page completeness.
4. Aim at a non-text patterned surface: it must fail honestly, not read a description. Confirm retry/cancel and camera permission recovery.
5. Test Stop, Continue, Read another page, and rapid cancel during reading. Check that no old document starts speaking after cancellation.
6. Test actual languages before claiming support. The selector exposes 11 options including English. OCR language is estimated by script, so Hindi/Marathi and mixed-script handling need additional validation.

The production service and existing 21a test service were not changed. Do not promote this candidate without a true-device pass. Update README/demo/public URL together with the deployed version. Do not claim validated accessibility without real blind/low-vision user testing.

## dot-23 changes
Headings are separate reading blocks when the parser marks them or returns a clear quoted chapter title. Translation preserves block boundaries, and narrowly matched trailing parser status messages are removed. Stable detected page outlines yield measured directional cues; unclear corners retain full-frame fallback rather than false precision. The exact phone behavior and spoken language need verification on Android before promotion.

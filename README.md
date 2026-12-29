# NayanSight

Point an Android phone at a printed page and it reads the page out loud in the
language you choose, translating first when the page is in another language. No app
to install, no account to make.

**Live: https://nayansight-lock-preview.onrender.com**

It runs on Render's free tier, which sleeps. After a quiet spell the next visitor
waits up to about a minute while the service wakes. That is the free tier, not the
app: once the page is open, a reading starts in a few seconds. If you are showing
this to someone, open the link a minute beforehand.

Built for the Sarvam Year-End Hackathon, 25 to 30 December 2026. Track: Read More Books.

## What a reader does

1. Choose a speech mode. In **Screen reader mode** TalkBack reads the guidance and
   the status, and the page is read only when the reader presses Play document. In
   **App voice mode** the app speaks the guidance itself and starts reading the page
   as soon as it has one.
2. Choose a reading language. Eleven Indian languages are offered.
3. Press Start scanning and allow the camera. Hold the phone over one page and keep
   still. The app isolates the page and takes the photo itself, so there is nothing
   to aim.
4. The isolated crop goes to Sarvam Document AI Parse. The text comes back in
   paragraphs, is translated when the page is printed in another language, and is
   spoken with Sarvam text to speech, one paragraph streaming while the next is
   generated.
5. Stop and continue. The paragraph the reader is on is kept on the device, and
   reopening the page offers Continue from last time.

## Two ways to isolate a page

- **Strict page mode**, the default: the whole page has to be visible with its edges
  in frame, and the crop is perspective-corrected.
- **Read visible text (experimental book mode)**: isolates a tight text column, so a
  curved book page can still be read. It cannot perspective-correct, and it can miss
  the outer lines of a page if the shot is badly framed.

**Crop only.** The full camera frame is never uploaded. If the app cannot isolate a
crop it says so and sends nothing, and it never sends a guessed region. When a page
cannot be isolated at all, "Use the phone camera instead" lets the reader take a photo
with the phone's own camera app or pick one from the gallery, and only the isolated
crop is uploaded from it.

## What the app says

Every state change is both shown and spoken. The status line is an assertive
`aria-live` region, and in app voice mode each cue is a real audio clip in the same
voice that reads the page. When it cannot find a readable page it says so rather than
reading something it is not sure of. The page states in words a screen reader
announces that the voice is AI generated.

## How it works

```
phone camera
   -> on-device page isolation, one crop per reading
   -> POST /doc-ai/v1/job/parse        (printed page, markdown out)
   -> poll /doc-ai/v1/job/{id}/status  (every 1.5s)
   -> GET  /doc-ai/v1/job/{id}/download-url, unzip, read the .md
   -> split into paragraphs under the speech model's per-request limit
   -> POST /text-to-speech/stream      (one paragraph at a time, streamed)
   -> browser plays paragraph N while paragraph N+1 is generated
```

## Run it locally

```bash
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt uvicorn
export SARVAM_API_KEY=your_key_here
python app.py
```

The app is plain Starlette, not FastAPI: Starlette is the whole dependency, and
FastAPI would add nothing here.

Open http://localhost:7860. On a phone, the camera opens from the Start scanning
button.

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `SARVAM_API_KEY` | none, required | The key. Never in the repo. |
| `TTS_MODEL` | set by the deployment | The speech model. |
| `TTS_SPEAKER` | `kavitha_te_narration` | The default voice. |

## Deploy

Render, free web service, no card. `render.yaml` describes it: build
`pip install -r requirements.txt`, start `python app.py`, health check `/healthz`,
and the three environment variables above.

## Repo layout

```
app.py                 the service: photo in, text and speech out, and the entry point
index.html             the one page, no framework, no build step
requirements.txt
.env.example           the variables you need
```

## Cost

Document AI Parse is about Rs 0.50 a page. Speech is billed per character; a page of
this size came to well under a rupee. Both come out of the same credit balance.

## Accessibility notes

- Every control is a native button or label, so TalkBack announces it.
- Status changes go into an `aria-live` region, so they are spoken, not just shown.
- In screen reader mode the app leaves all speech to TalkBack; in app voice mode it
  speaks its own cues.
- Nothing depends on colour, position, or a gesture that needs sight.
- The text of the page is marked with the language it is being read in, so a screen
  reader does not read it as English.
- The AI voice disclosure is visible text on the page, not a footnote.

## What has not been tested

- Built against blind-reader constraints, and tested with a low-vision family member.
  There has been no session with a blind reader yet. Next step: 30 minutes, three
  tasks, one person.
- Curved book pages work only through the experimental visible-text mode; heavy shadow
  and night photos have not been tried.
- The camera path and a page read aloud have been checked on a real Android phone in
  Chrome.

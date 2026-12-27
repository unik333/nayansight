# NayanSight

Point a cheap Android phone at a printed page. It reads the page out loud in the
language you choose, translating first when the page is in another language, and you
can stop and continue where you left off. No app to install, no account to make.

**Live: https://nayansight.onrender.com**

It runs on Render's free tier, which sleeps. After 15 minutes with no visitors the
service spins down, and the next visitor waits about 50 seconds while it wakes up.
That is Render's free tier, not the app: once the page is open, reading a page takes
about 7 seconds and the audio starts in under a second. If you are showing this to
someone, open the link a minute beforehand.

Built for the Sarvam Year-End Hackathon, 25 to 30 December 2026. Track: Read More Books.

## What works today

- Guided capture: the page is found in the camera view and the phone takes the
  photo itself when the shot is good, so nothing has to be aimed.
- Sarvam Document AI Parse turns the page into text, in whatever language the page is printed in.
- The text is split into paragraphs and spoken with Sarvam text to speech,
  streamed, one paragraph playing while the next one is generated.
- Stop and Continue.
- A photo that comes back with almost no text is spoken as a failure and the
  camera reopens, three times, then it offers the phone's own camera app.
- The page says, in words a screen reader announces, that the voice is AI generated.

## Guided capture

A blind reader cannot aim a camera at a page. The first two versions tried to
judge the shot before taking it and told him to come closer however close the
book got, so he never got a photo at all. Both of those gates are gone.

What happens now:

1. The page opens as one full-screen control and nothing else, labelled for a
   screen reader, and the status line announces itself. A tap anywhere on the
   screen starts it; there is no button to aim at.
2. The camera opens. It says one line: point it at the page.
3. It takes the photo when the frame has been steady for one second, or after
   five seconds regardless. Nothing about distance, tilt or brightness can stop
   the shutter. Darkness is mentioned once as advice, never as a gate.
4. The text decides whether the shot was any good. Fewer than 20 Telugu
   characters back from Parse and it says "that photo had almost no text, hold
   the phone a little further away, trying again" and shoots again, up to three
   times, then offers the phone's own camera app.

Every state change is both shown and spoken: the status line is an assertive
`aria-live` region, and each cue is a real audio clip in the same voice that
reads the page, generated once on the server and cached.

The page and its script are served `no-store`. A phone that kept an old copy was
the reason a fixed build looked unchanged on a real device; the footer now shows
the build number so this cannot be mistaken again.

### Remembering the place

The paragraph the reader is on is kept on the device. Reopening the page offers
"Continue from last time", which picks up at the same paragraph. A saved place
older than seven days is dropped. "What did I just read" repeats the last
paragraph or two, pausing the reading and resuming it afterwards.

### The one tap that cannot be avoided

Chrome will not start a camera or play audio without a touch. That is why the
first screen is a single full-screen control: one tap anywhere, and everything
after it runs hands free.

## How it works

```
phone camera
   -> POST /doc-ai/v1/job/parse        (language=te-IN, printed, md)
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
FastAPI would add nothing here. Four packages in total.

Open http://localhost:7860. On a phone, the camera opens from the big button.
To test without the browser, run the parser on a photo you already have:

```bash
python scripts/try_parse.py path/to/page.jpg
```

## Configuration

| Variable | Default | What it does |
| --- | --- | --- |
| `SARVAM_API_KEY` | none, required | The key. Never in the repo. |
| `TTS_MODEL` | set by the deployment | The speech model. The live service uses Sarvam's latest TTS model. |
| `TTS_SPEAKER` | `kavitha_te_narration` | The Telugu voice. |

## Deploy

Render, free web service, no card. `render.yaml` describes it: build
`pip install -r requirements.txt`, start `python app.py`, health check `/healthz`,
and three environment variables (`SARVAM_API_KEY`, `TTS_MODEL`, `TTS_SPEAKER`).

The live service was created from Render's "Public Git Repository" tab rather than a
connected GitHub account, so a push does not redeploy on its own: after pushing, use
Manual Deploy, Deploy latest commit. The live instance runs
`uvicorn app:app --host 0.0.0.0 --port $PORT`, which is the same server `python app.py`
starts.

### Sleeping on the free tier

Render's free web services spin down after 15 minutes without a request. The next
request then waits for a cold start of about 50 seconds before the page appears. The
app keeps nothing in memory between requests, so a wake loses nothing but time.

`.github/workflows/keepalive.yml` pings `/healthz` every 10 minutes, which keeps the
service awake during the hackathon week at no cost. GitHub's scheduler can run a few
minutes late and pauses the schedule after 60 days of repository inactivity; if a
demo matters, open the link first anyway.

Hugging Face was tried first and does not work for this app: compute Spaces need a
paid plan, and the free ZeroGPU slot only accepts a Gradio app that declares a GPU
function.

### Hugging Face (kept for reference)

1. Create the Space: Gradio, public.
2. Settings, Variables and secrets: add `SARVAM_API_KEY`, and `TTS_MODEL` if the
   deployment should use the early-access model.
3. Upload the files. `app.py` starts the server on port 7860, which is what a
   Gradio Space serves, so the Space runs this FastAPI app directly.
4. Wait for Running, open the app URL.

## Repo layout

```
app.py                 the service: photo in, text and speech out, and the entry point
index.html             the one page, no framework, no build step
requirements.txt
.env.example           the variables you need
```

## Cost

Document AI Parse is about Rs 0.50 a page. Speech is billed per character; a page
of this size came to well under a rupee. Both come out of the same credit balance.

## Accessibility notes

- Every control is a native button or label, so TalkBack announces it.
- Status changes go into an `aria-live` region, so they are spoken, not just shown.
- Nothing depends on colour, position, or a gesture that needs sight.
- The Telugu text is marked `lang="te"` so a screen reader does not read it as English.
- The AI voice disclosure is visible text on the page, not a footnote.

## Before anything goes public

- Listen to every clip before publishing. Sarvam asks for this, and the model can
  occasionally miss a word.
- The app states the voice is AI generated. Keep that in the demo video too.
- Do not name the early-access model in a commit, a post, a README or a screenshot.

## What we have not tested

- Built against blind-reader constraints, validated with sighted testers only.
- No session with a blind reader yet. Next step: 30 minutes, three tasks, one person.
- Only flat, well-lit pages have been tried. No shadow, no curved page, no night photo.
- Guided capture has been run end to end in desktop Chrome with a canvas standing
  in for the camera, not on a phone: auto start, the steady-or-five-second
  shutter, the upload, the three-try retry loop, the remembered place and the
  repeat-last-paragraph button are all verified there. The camera itself, and the
  cue audio on a phone speaker, are not.
- The steady check has never seen a real hand shake: a canvas stream does not
  wobble, so it took the one second path every time. On a phone the five second
  path may be the common one, which is fine, but it is untested.
- An upside-down page is not detected. Parse usually returns little text for one,
  which the retry loop catches, but not always.
- iOS is untested. The camera in a web page works from iOS 14.3, but the guided
  loop has only been run in Chrome.

## Credits

Sarvam Document AI (Sarvam Vision) for the page, Sarvam text to speech for the voice.

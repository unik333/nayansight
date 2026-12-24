# Telugu Page Reader

Point a cheap Android phone at a printed Telugu page. It reads the page out loud
in Telugu, and you can stop and continue where you left off. No app to install,
no account to make.

**Live: https://telugu-page-reader.onrender.com**

It runs on Render's free tier, which sleeps. After 15 minutes with no visitors the
service spins down, and the next visitor waits about 50 seconds while it wakes up.
That is Render's free tier, not the app: once the page is open, reading a page takes
about 7 seconds and the audio starts in under a second. If you are showing this to
someone, open the link a minute beforehand.

Built for the Sarvam Year-End Hackathon, 25 to 30 December 2026. Track: Beta Testers.

## What works today

- Guided capture: the page is found in the camera view and the phone takes the
  photo itself when the shot is good, so nothing has to be aimed.
- Sarvam Document AI Parse turns the page into Telugu text.
- The text is split into paragraphs and spoken with Sarvam text to speech,
  streamed, one paragraph playing while the next one is generated.
- Stop and Continue.
- A photo that comes back with almost no text is spoken as a failure and the
  camera reopens, three times, then it offers the phone's own camera app.
- The page says, in words a screen reader announces, that the voice is AI generated.

## Guided capture

A blind reader cannot aim a camera at a page. So the phone looks instead. It
watches the camera view about eight times a second, says one short instruction
at a time in Telugu, and presses the shutter itself when the shot is good.

Each instruction is a real audio clip, generated once with the same voice that
reads the page and cached on the server, so a cue is heard at once and costs
nothing to repeat.

| Cue | When it is said |
| --- | --- |
| "hold the page in front of the camera" | the camera opens |
| "more light" | mean brightness under 25, or under 70 once the page is close enough |
| "too much light, move a little" | more than 15% of the frame is blown out |
| "come closer" | the page fills less than 45% of the frame, or the bright region is not page shaped |
| "hold it square" | the page is more than 10 degrees off square |
| "keep the phone still" | the frame is changing by more than 6/255 between frames |
| "that is good, taking the photo" | all of the above held for 900 ms |
| "that photo had almost no text, let us try again" | Parse returned fewer than 20 Telugu characters |

Two deliberate omissions:

- **No "move back" cue.** On a white table the page and the table merge into one
  bright region, and a cue the reader cannot satisfy would leave them stuck with
  no way to read anything. A page that fills the frame is accepted and read.
- **No blur gate.** Sharpness measured on a downscaled frame is not reliable
  across page textures: an aged, grainy page reads as sharp even when blurred,
  while a clean modern page reads as soft when it is perfectly sharp. The
  honest judge of a blurred photo is the text that comes back, so a bad shot is
  caught after Parse and retried rather than guessed at before.

Thresholds were measured at 320 pixel analysis width, on a 1955 printed Telugu
page and its synthetic variants: blurred, darkened, rotated 9 degrees, shrunk to
a quarter of the frame on a dark background, and overexposed.

Measured on a real 1955 printed Telugu page: 6.7 seconds from photo to text,
under one second to the first audio of the first paragraph, 75 seconds of audio
for the whole page.

## Early access model

The deployment can run Sarvam's latest text to speech model, which Sarvam shared
with hackathon participants before public launch. Its name is withheld at
Sarvam's request and appears nowhere in this repo: the model comes from the
`TTS_MODEL` environment variable, and the default here is the public model
`bulbul:v4-flash`. Anyone cloning this repo gets a working app on the public
model. Our deployment sets the other one as a secret.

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
| `TTS_MODEL` | `bulbul:v4-flash` | The speech model. A deployment can point it at an early-access model. |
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
  in for the camera, not on a phone. The analysis, the auto-shutter, the upload
  and the three-try retry loop are all verified there; the camera itself, the
  handshake of a real hand, and the cue audio on a phone speaker are not.
- The "keep the phone still" cue has never fired for real: a still frame cannot
  shake, so it could only be tested by a phone in a hand.
- An upside-down page is not detected. Parse usually returns little text for one,
  which the retry loop catches, but not always.
- iOS is untested. The camera in a web page works from iOS 14.3, but the guided
  loop has only been run in Chrome.

## Credits

Sarvam Document AI (Sarvam Vision) for the page, Sarvam text to speech for the voice.

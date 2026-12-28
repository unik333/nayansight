# dot-22 independent recovery — verification

Base: handover ZIP for commit 188a3d0 (21a). The original ZIP matches the SHA-256 supplied by Drive. No production or candidate service has been changed.

## Results

**13/13 server regressions passed.** These use local mocks, not Sarvam credits, and cover valid/short/numeric/mixed text, empty text, image description rejection, partial status, translation boundaries and failure, speech chunk length, invalid image, disabled public frame access, route health, and avoiding a second crop of perspective-corrected frames.

**8/8 mobile-sized Chromium browser regressions passed** (synthetic camera feed and stub read/speech endpoints):

- Normal: one camera session, one upload, two paragraphs; full-frame capture.
- Failed image then Retry: two separate uploads, no speech for the refused result, successful retry.
- Cancel during pending read: one request, no speech after cancellation.
- Failed speech: two attempts, then an accessible Continue reading control, no uncontrolled retry.
- Camera permission denied, then recovered: retry launches a new session.
- Stop and Continue: cancelled playback does not keep talking; playback completes after explicit Continue.
- Language selection: reading request and both paragraph speech requests use the chosen Telugu code.
- Angled synthetic loose page: four corners detected, stable and rechecked, one perspective-corrected upload, two paragraphs.

These are **simulated tests**, not real-world accuracy or blind-user validation. The provider is stubbed and audio is a test tone, not document speech. Actual Sarvam OCR, translation and voice quality, Android camera focus and TalkBack must be measured before promotion.

## Deploy only to an isolated test service

Create a branch from the handover commit (or a separate repo if preferred), overlay the candidate files, and create a separate HTTPS Render test service. Reuse the owner's existing server-side environment values securely; do not expose them in chat or commit files. Health must say `dot-22`. Do not merge into main, change the existing public link, or overwrite the 21a service without owner approval. Test the URL from a signed-out Android browser. The real phone acceptance checklist is in README.md.

## Important limits

- The scanner borrows the interaction idea of Adobe Scan (stable page boundary, perspective warp, automatic capture), not its implementation. Page-boundary recognition can miss or mistake paper edges; full-frame fallback is intentional.
- Rejecting obvious scene descriptions is heuristic. A non-text scene test on the actual provider is essential. No guarantee of perfect OCR.
- The 11 language options include English; Devanagari-language discrimination and mixed-script language inference are not proven.
- The new browser camera flow is independent of the old global gesture handler. A true Android session is still needed to confirm consent, focus and playback.
- No early-access speech model details, API values, personal photos or old demo footage are included.

## Server test output

```
test_translation_error_not_silent (test_server.TestServer.test_translation_error_not_silent) ... ok

----------------------------------------------------------------------
Ran 13 tests in 0.968s

OK
```

## Browser test output

```
PASS normal read 1 speech 2 capture ['frame']
PASS rejected_then_retry read 2 speech 2 capture ['frame', 'frame']
PASS cancel_pending read 1 speech 0 capture ['frame']
PASS speech_failure read 1 speech 2 capture ['frame']
PASS camera_permission read 1 speech 2 capture ['frame']
PASS stop_resume read 1 speech 3 capture ['frame']
PASS language_change read 1 speech 2 capture ['frame']
PASS page_edges read 1 speech 2 capture ['perspective']
```

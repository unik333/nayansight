# dot-31-capture: isolated preview only

This candidate uses the existing dot-30 server/OCR/speech pipeline. It replaces the
live capture state machine, not the reading pipeline.

- Same immutable camera frame is analyzed and cropped; no stale-corner re-detection
  on a later frame. The app never encodes the original camera frame.
- Whole-page quadrilateral fit uses multiple hull simplification tolerances at
  higher analysis resolution. Existing area/edge/support validation remains.
- Optional book mode can use a validated visible-text column if no whole-page
  boundary is accepted. It also accepts an ordinary validated whole page.
  Multiscale analysis helps wide camera views. Partial text is explicitly
  disclosed; book mode is not a guarantee of page identity/completeness.
- A centered target locks and captures automatically after stable measurements
  and the hold cue. A valid off-centre crop can be taken after two corrections.
  Otherwise the app stops without an upload. Manual shutter checks a fresh frame
  rather than depending on an earlier cached candidate.
- Direction cues for left, right, closer, farther, top/bottom, hold and uncertain
  edges; second cues now have real server keys. No table requirement in wording.
  Allow the cue to complete before taking the next action.
- Local ?diag=1 logs frame dimensions, crop/geometry and guidance, not pixels.
- Native phone camera uses the rear-camera capture hint.

## Local verification
Browser camera simulation: 11 cases (8 captures, 3 refusals). Centered page,
left and right positions, separate adjacent dummy document, user-supplied
book photograph, manual shutter on same book, wide-frame book variant, and
padded-book perspective variant captured. Two equal documents, blank
background and very small page refused. Small page got closer guidance. Left
and right cases got corresponding guidance. Inspected JPEG crop outputs
for book, wide book, padded book, adjacent dummy: no adjacent sheet or
background was seen in those test outputs. Test fixtures are NOT the
same as physical Android camera or all possible document layouts.

19 existing mocked server tests pass. No actual Sarvam account or physical
Android device tested locally. Deployment must be isolated and checked on
Android before any claim of independent accessibility. For books without
a visible page boundary, select experimental book mode, use non-sensitive
test material and clear surrounding documents. Strict mode can legitimately
refuse clipped or ambiguous page outlines. Do not loosen the upload gate or
claim a general privacy guarantee.


## dot-32-lock
Physical Android recording at 22:37 showed a valid text lock and repeated
identical five-second hold cues before refusal. Manual camera upload read
correctly. The fix commits the immutable validated frame as soon as the
existing stable lock is reached, even if the advisory cue is playing.
Hold cue is issued at most once. After two alignment attempts, a current
validated crop can be committed after two agreeing stable scans; otherwise
refuse. No change to detector, crop, OCR, translation or text-to-speech code.

# Experimental visible-text book mode
Base: dot-29 (0295b1b8c92f6ee329c400789a8cae82bfaa2118).
Candidate build: dot-rescue-text-1. This is a separate preview candidate, not production.

Why: a curved book gutter and missing/clipped external edges make strict four-corner isolation refuse otherwise readable book text. The experimental checkbox deliberately chooses a different, tightly bounded text-column crop. Existing strict page mode remains the default and its boundary thresholds are untouched.

## User and privacy behavior
- Select "Read visible text (experimental book mode)" before Start scanning. Use a single, non-sensitive page and remove other documents. This is not full-page detection; page numbers, headings, short lines or cropped-out text may be missing.
- Keep existing speech-mode selection. Live analysis uses local OpenCV, two guidance opportunities, stable measured region, re-detection on the exact capture, then encodes only the tight crop. Camera import likewise encodes only the selected region. No raw/full-frame fallback. If multiple similarly prominent columns or a contrasting seam are found, refuse.
- This heuristic does NOT prove document identity, guarantee privacy against overlapping/lookalike paper or guarantee complete transcription. Do not use with sensitive material until broader real-device tests. User opt-in is required on each fresh page load. The capture_mode=text_region value is a browser contract, not a server-enforced proof of a crop.
- Server accepts only the two crop contract values; all other values are refused before OCR. Sarvam integration and strict detector remain unchanged.

## Evidence
Local Chromium/OpenCV.js: 17 image cases (six extracted camera-preview regions from the owner's failed recording, one earlier book photo, ten generated/derived tests). All seven book inputs produced tight text crops; single loose page and adjacent smaller dummy sheet passed. Equal side-by-side/stacked text blocks, a blank sheet, fabric, and three contrasting overlap cases refused. Visually inspected crops exclude the visible laptop, facing page and comb in the sampled frames. Some source text near margins/edges was clipped; do not claim a full-page scan.
Simulated browser camera + intercepted OCR: one text-region upload on a previously rejected book-preview frame; camera import on the same image also produced a single cropped upload. Strict mode and equally prominent documents refused with zero uploads. These are simulated browser flows, NOT a physical Android or live Sarvam test. No personal photos or video frames are included in the repository.
Next: deploy as a separate preview with the existing secret configuration, verify /healthz build, test once on Android in the selected speech mode with harmless pages, then record only the actual working behavior. Do not overwrite production or claim independent blind-user validation.

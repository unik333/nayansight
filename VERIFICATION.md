# NayanSight dot-23 candidate

Based on dot-22; separate preview, no production deployment. Addresses Android feedback from 28 Dec: merged title/body and a trailing parser no-text message despite successful extraction, plus insufficient directional guidance.

## Changes
- Preserve distinct Markdown headings and explicitly separated paragraphs before translation and speech. Recognize a short quoted opening chapter title when followed by a body line. Translate blocks separately rather than merging, and use independent speech chunks with a 400 ms pause between them.
- Strip a narrow allowlist of standalone trailing parser status messages before OCR content is translated, and the observed Telugu variant after translation. A page containing only such status text is rejected. Not a general guarantee against every possible OCR hallucination.
- On a stably detected page quadrilateral, give measured left/right/vertical movement or parallel-phone guidance, with localized spoken cues and accessible status. A centered stable page gets a green outline and perspective correction on the actual captured frame. No repeated distance guesses. When corners cannot be determined, clearly report uncertainty and retain the book-page/full-frame fallback with OCR validation. This is not an Adobe Scan parity claim; page edge detection and native voice still need actual Android verification.
- Camera, OCR, speech cancellation and separate preview service from dot-22 retained. No production changes or secret values included.

## Verification
- 17/17 mocked server tests passed, including title separated from following text before translation, chapter number/quoted heading, trailing parser notes, no-text failure, mixed-language content, translation limits and existing privacy endpoints.
- 9/9 Android-sized Chromium tests passed using synthetic camera and mocked OCR/audio: normal, rejected then retry, cancel pending, speech failure, camera permission, stop/resume, language change, centered perspective capture, and an off-center page moved into the center after a measured left correction.
- Real Sarvam and Android TalkBack are not verified for this revision. Use the same book page, then a loose page on contrasting background. Confirm the chapter title is separately spoken, no bogus final warning, guidance is appropriate when off-center, and the correct document is read. Do not promote until verified.

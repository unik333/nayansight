# NayanSight dot-24 candidate: privacy-first bounding-box capture

Based on dot-23. Keeps the heading and OCR/translation/speech fixes. Responds to the real-phone report that full-frame capture included an unrelated bank book. No actual credentials used in tests.

## Rules
- A stable on-device page boundary is required. If centered, capture automatically. Otherwise give two positioning attempts; if the same credible outline is still visible and steady, perspective-correct and crop even when off-center or tilted. Re-detect in the exact captured frame before encoding. Use a small inward margin rather than an expanded crop. No raw-frame fallback.
- If unable to isolate a document, no photo is uploaded; provide accessible Retry/Cancel and optional locally checked native phone-camera capture. Invalid or ambiguous native-camera imports are also blocked.
- The server rejects uncropped/legacy capture-mode requests before calling Sarvam. The client contract is not cryptographic proof of the crop or a claim to identify the user's intended page. If a different document lies inside the detected outline, it could still be included; keep unrelated materials separate. No claim of complete document isolation or Adobe Scan parity.
- Improved candidate detection with bright-paper mask contours plus existing edge support checks. A book with hidden/indistinct corners can still fail safely.
- 18/18 offline server tests passed, including rejecting legacy full-frame requests before OCR. Synthetic browser tests check outgoing JPEG pixels for an unrelated red marker outside the page, plus two-attempt capture and blocked uncertain frames.
- Real Android TalkBack, real Sarvam calls and document isolation on a variety of paper/backgrounds still need validation. Use harmless synthetic documents only. No production or prior preview changes made.

14/14 Android-sized browser tests passed, including both positioning attempts then crop capture, no edges and two ambiguous pages (zero uploads), and native-camera local crop or rejection. Every successful outgoing synthetic JPEG excluded the red unrelated-document marker outside the page. Local-only detector check on the previously supplied real book photo returned no credible outline; it is deliberately blocked, not misrepresented as a successful scan. No real photo was sent to Sarvam in this test.

# Review: Sub-In Connect intro (44 s, 1920x1080, 30 fps)

Checked with `hyperframes check` (0 errors) and snapshots at 2, 4, 7, 12, 16, 16.4, 19.5, 23, 26.5,
31, 34, 37.5, 42.5 s, then frames sampled from the rendered MP4.

Fixed after the first pass:
- The rising arrow covered "Connect" in the reveal: arrows moved to x 1600 and made smaller.
- Highlight rings missed their targets (result pill, VS Code pill, Stop, Emergency Stop): repositioned
  on the real capture coordinates.
- The bar capture showed a stray suggestion pill: cropped.
- Three lines were on screen below their reading floor: retimed; the phone scene grew to 4.5 s.
- Dim provider names failed 3:1 contrast: #3a4766 -> #5b6b94.
- End card lockup was right of centre and the wordmark crossed the action-safe edge: re-centred.

Known and accepted:
- Silent on purpose: the README shows it as a muted GIF.
- No phone screen in the film: there is no current capture of the Sub-In Remote app, so the phone
  beat states real facts instead of showing an invented mockup.
- `timeline_track_too_dense` lint warnings: scenes keep their few clips together for readability.

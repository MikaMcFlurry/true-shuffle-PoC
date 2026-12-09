# Fresh independent Mixtape UI review

Source: `75a917e546946821672f84a88db2e712ca098932` (PR43 integrated), compared independently against `c70e309a`. Isolated detached checkout: `/workspace/true-shuffle-ui-review-140-mixtape`. This reviewer made no application/source edits and no remote writes, and does not inherit earlier builder acceptance.

**Scoped verdict: PASS — no new material Mixtape UI/browser defect reproduced in this review. This is not overall release approval.** Parent/backend review retains its independent inherited backend failures; this report cannot waive those gates.

Read repository AGENTS.md, CODEX_START.md, HANDOFF_MAP.json, UI_UX_START.md and release/review evidence; used installed Impeccable audit/operate plus Verification and Red-Team instructions. Reviewed actual home/station changes and related CSS/test assertions. Functional client changes include saved-session retry routing, switching a station page to insertion first, and return-to-playing-session/Pause; these were considered functional behavior, not merely styling. No backend code edits are part of this UI diff review.

## Executed evidence

- Fresh `npm ci` and production `npm run build`: PASS (`npm-ci.log`, `build.log`). Full check/unit/Worker/160-browser suite belongs to parent run, not claimed here.
- Five unchanged `e2e/mixtape.spec.ts` assertions: 5/5 PASS. Includes 44px controls, three-tap insert/start separation without transport writes on insertion, small-phone state/action above navigation, keyboard dialog/cancel/pick/start and return focus.
- Actual production Preact assets on a real local Wrangler Worker with FakeSpotify, unique ports 8877/8878. Six added matrix cases PASS: 320x640, 390x844 and 1440x1000, each day/night. Navigation `/sender`, `/mehr`, `/verlauf`, Escape/dialog return focus, no horizontal overflow, deliberately long station/song/artist metadata and offline banner checked. No page JavaScript errors.
- Pending send and synthetic HTTP503 result case PASS: request state remains pending/unconfirmed, no false observed-playing claim, explicit retry remains available. `320-pending.png`, `320-failed.png`; HTTP503 was intercepted at client boundary for bounded UI rendering, not a provider reliability test.
- Saved paused A + inserted B + synthetic session.pending: retry request targets A station and A session, not inserted B; real Worker/FakeSpotify play succeeds. A fresh `/api/sync` observation then enables Pause. Insert B and return to A emit no provider play/pause/next writes; return focuses Pause; Pause stops FakeSpotify and retains saved A station/entry. PASS (`browser-observed-retry.log`). Scope uses default active Spotify device; explicit multi-device/native/privateHA routing is not additionally proven here.
- Impeccable detector: 18 advisory findings, zero blocking findings (`detector.json`). Type-ramp/design-registry advisories are not promoted to behavioral defects without reproducible impact.

## Visual inspection

Inspected actual rendered 320px paused view, 390px night view, desktop day dialog, narrow night dialog, 320px pathological-long-metadata viewport, and pending/unconfirmed viewport screenshots. Primary normal-state action and paused identity are legible; modal choices and close control read clearly in both themes. Extreme metadata wraps vertically without horizontal clipping; it requires scrolling to reach lower transport controls. Full-page screenshots contain fixed-navigation capture artifacts and are not treated as physical overlap defects. Existing small-phone assertions independently check normal-state action/navigation geometry.

## Harness corrections and retained failures

First attempt retained as `browser-first-attempt.log` and `results-first-attempt/`: five original tests passed; six matrix cases initially expected literal “Offline” while actual app says “Keine Verbindung”, and the added retry case reloaded before obtaining a fresh provider observation. These were review-harness mistakes, not demonstrated app failures. Long metadata injection was strengthened to actual `session.queue[].track`/`nowPlaying` fields, asserted visible, and rerun. Corrected matrix plus pending/503: 7 passed, one retry observation prerequisite failure (`browser-corrected.log`, `results-corrected-matrix/`). With explicit fresh `/api/sync`, the retry case passed separately. No original assertions were removed or weakened. Final review harness/config copies are archived beside this report.

## Limits

Physical iPhone/Safari, genuine Spotify latency or quota acceptance, privateHA and populated restore: **NOT_RUN**, no corresponding access. FakeSpotify and intercepted render states cannot substitute for those checks. This fresh scoped browser review establishes no release-wide backend safety, deployment identity or production traffic claims; parent must combine its own evidence and blockers.

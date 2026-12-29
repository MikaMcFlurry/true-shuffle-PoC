# PR50 history/export/UI independent review

Subject: `2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb` versus `cf81500d370023c59705b5df3e8c8662cb1430b8`.
INDEPENDENCE: FRESH (separate reviewer, no implementation or repair).
Scoped verdict: READY for reviewed history-audit/CLI/export-source changes. This is not a full release verdict: real Worker account-isolation runtime checks and rendered UI remain NOT_RUN in this reviewer scope; root owns those checks. No blocking or non-blocking code findings established.

## Scope and direct observations

Read the actual diff in `src/core/history-audit.ts`, `scripts/history-audit.ts`, `src/client/router.ts`, `src/client/screens/home.tsx`, `src/client/screens/menu.tsx`, `src/worker/index.ts`, `src/worker/userhub.ts`, and `HubCore.historyExport`. Read Mika Red Team/independence contract, Verification, and applicable repository instructions. No app or existing test modifications.

- Export is synchronous/read-only SQL on listener-specific HubCore. Worker middleware authenticates signed session, derives hub from that session UID, and UserHub.session checks epoch inside serialized operation before export. No UID selector is accepted by the new route. Successful result has no-store and attachment disposition. This is source evidence, not a runtime account-isolation PASS.
- CLI reads only local JSON files, imports pure audit module, uses no network library or application write API. Summary outputs counts, whitelisted reason keys and month-level coverage, while per-case IDs are opt-in local output.
- One-off synthetic CLI smoke: valid app export + Spotify JSON with synthetic track ID and sensitive sentinel in username/IP/unknown reason. Exit 0, one match, unknown reason classified `other`, stdout contains neither sentinel nor track ID. Optional cases file permission `0600`. Repeating same output path exits 1 and preserves existing file byte-for-byte (`wx`). Temporary synthetic input/output directory removed.
- Real targeted test command `npx vitest run test/core/history-audit.test.ts test/hub/jetzt-recovery.test.ts`: 24/24 PASS, 2/2 files, 2.42 seconds. Log: `history-ui-tests.log`. Includes 20k same-song history and 5k repeated-song performance, deterministic shuffle, counted/skip matching chain, duplicate proximity, summary privacy, HubCore export no-mutation and per-operation warning tests.
- Additional synthetic pure-module density probes with 1k/5k/12k closely spaced same-track distinct timestamps: all entries matched; elapsed approximately 51/357/780 ms. Not a realistic Spotify-load test or performance guarantee.
- Router excludes native API/download/auth links from SPA interception. New menu download link uses same-origin API with download attribute. Home changes separate devices/player recheck scope and expose existing auth/login navigation; they do not rewrite command state transitions or display projection.

## Limits and required integration checks

NOT_RUN here: rendered desktop/iPhone-size day/night/long-copy/accessibility states, real Worker unauthenticated export refusal and authenticated own/stale/foreign session export, actual Spotify extended-history interpretation, physical iPhone/private HA/populated restore. Existing unit export test exercises HubCore only. Parent should require runtime export and browser evidence before positive full-release claim.

The release record acknowledges a heuristic ±3-minute match window and live timestamp/snapshot behavior unmeasured. Audit output is diagnosis only; no canonical history is changed. No secret values or actual listening data used.

## Supplement: isolated real Worker and browser

Started current app on Worker8790 / FakeSpotify8792 with fresh separate storage (`wrangler.isolated.jsonc`, paths outside checkout). Main runner, source `runtime-ui.mjs`, output `runtime-ui.json`: anonymous export 401; authenticated export 200 correct schema, `cache-control: no-store`, attachment disposition; saved signed session replay after logout 401. Initial rows were empty, so the initial two-account query-selector equality check is a weak negative-selector check, not populated cross-account proof (see additional export-populated.json). No actual account/history used.

Eight rendered home/menu cases at 390/1440 widths, day/night: no horizontal overflow, menu export anchor visible; no page exceptions. Screenshots `ui/runtime-*.png`; inspected actual image content for mobile day menu, mobile night home, desktop day menu and desktop night home. New long download text wraps and the native download anchor is present.

Four presentation-only `/api/state` mock cases combine a long player429 warning, unknown device429 warning and auth reconnection warning at both widths/themes: no horizontal overflow; two distinct recheck buttons; auth link focusable with `/auth/login` target and visible focus ring. Actual images inspected for mobile day and desktop night. Source `warnings-ui.mjs`, `warnings-ui.json`, screenshots `ui/mocked-warnings-*.png`. This mock establishes rendering only, not real429/Spotify behavior or screenreader acceptance.

No imported-history race repro claimed: git diff confirms `e2e/app.spec.ts` and `src/client/screens/selection.tsx` unchanged versus cf81500. The strict two-row result reported by root remains an unresolved harness/runtime observation; source equality alone does not prove it pre-existing.

Populated isolation supplement: `export-populated.mjs` / `export-populated.json` forces the synthetic A song to finish, runs actual `/api/sync` (200), then reads A export: 1 row. B export: 0 rows. B request with foreign A selectors still 0 rows and identical to own B; A and B exports differ. This supplements the initial empty-account check and supports actual session-bound account isolation for the new export route. Only synthetic local state used.

Isolated servers stopped after checks. Config, scripts, synthetic SQLite state and screenshots remain outside checkout under this evidence directory for audit; no app/config/test modifications introduced.

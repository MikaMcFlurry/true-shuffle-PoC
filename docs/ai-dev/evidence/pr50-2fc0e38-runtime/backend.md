# Independent 1.4.2 backend review

INDEPENDENCE: FRESH. Reviewer did not implement the patch. Author reports and prior findings were used only as test leads; the actual source and tests were inspected and executed independently.

Subject: PR50 head `2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb`, compared with `cf81500d370023c59705b5df3e8c8662cb1430b8`. The head differs from deployed-source annotation d73c2b5 only in AGENTS/release documentation, as established by the parent review. No deployment writes by reviewer. Scope: HubCore automatic after-song continuation, Likes sync retries, exact operation holds, transport continuity and saved progress. This is a bounded technical review, not a whole-release or live Spotify acceptance.

Read AGENTS.md, protected requirements NN-01..NN-11 in MISSION, the Mika Red Team skill and independent-review contract. Relevant protected contracts are NN-02..NN-09: preserve queue occurrence/observed progress/history/account isolation and avoid commandeering unrelated playback; provider holds must remain exact and durable. UI, export analysis and public deployment checks belong to separate reviews.

## Direct evidence

- `backend-tests.log`: 17 PR regression cases plus 1 DO reads-budget test, 18/18 PASS. The attempted nonexistent confirmed-operation-holds filename matched no suite and contributes zero evidence.
- `backend-probes.log`: isolated temporary test file executed 17 inherited boundary cases plus 2 new independently written adversarial probes, 19/19 PASS. This is 19 tests, not 19 new tests. Archived source: `independent142-backend.test.ts`; removed from checkout afterward.
- Extra probe 1: after POST /playlists/:id/items 429 without Retry-After at confirmed900/1700, explicitly press retry, advance11min without running jobs, restart, settle and advance. No held POST or replacing PUT is sent and confirmed900 retained. Renewed explicit press plus restart completes exact ordered1700, pending=false/error=null.
- Extra probe 2: same confirmed900 with Retry-After3600; repeatedly press retry and restart, advancing only minutes. No playlist writes occur before deadline. After deadline playlist completes exact ordered1700.

Code inspection: due continuation is invalidated by newer contrary observations; continuation carries afterSong into resume, checks actual observations before pending preparation and immediately before each transport start/fallback; final request bounds age since observation start and suppresses automatic401 resending. Likes retry keeps acknowledged prefix only when revision/prefix, provider count and snapshot support it, otherwise restarts under an append-hold preflight. An unknown-operation allowance targets one endpoint operation and expires; known until values still block in SpotifyClient.guard. No stored schema or binding change in these source diffs.

Untested critical environments: physical iPhone/realSpotify latency and quotas, privateHA, populated production restore, live provider snapshot equivalence and pause-at-exact-end behavior NOT_RUN. These synthetic suites do not establish actual quota capacity or live behavior. The finite interval between final look and command remains documented, not an atomic Spotify guarantee.

App source and existing tests were not edited. Temporary probe was archived and removed; tracked checkout clean at review inspection.

Regression evidence: `backend-regressions.log`, 5 suites (quota, transport, Likes, resume-place, observed-player) **138/138 PASS**, exit0, 92.03s. These cover exact operation cooldown durability, retry boundary, unrelated operations, transport continuity, saved unfinished progress, and observer truth.

## Verdict

**READY for the bounded backend correction scope; INDEPENDENCE FRESH.** No open code findings were identified in this scope. Structured open findings: `[]`. The inherited DUE and Likes unknown-retry reproducers pass on this head, including the two additional independent restart/deadline probes. Do not translate this scoped verdict into whole-release, actual production source/asset equivalence, authenticated runtime or live Spotify acceptance. The parent must combine other required checks, independent export/UI review, source/target revalidation and completion authority gates.

Final observation: reviewer performed no tracked modifications. At handoff, five tracked .impeccable/review PNG files differ due to concurrent UI verification by the other task; reviewer did not touch or revert them. Temporary backend probe is absent from test/ and archived outside checkout. Observed at 2026-12-29T02:29Z UTC.

## Follow-up: full-suite robustness timeouts (2026-12-29T02:34:15Z)

Parent full `check.log` has 1402 PASS /5 FAIL, of which3 expected L2/L7 and2 extra robustness cases at test/hub/robustness.test.ts:525 (13h,20h). Direct failure text is `Test timed out in 20000ms`, not a functional assertion mismatch. The robustness source is unchanged cf81500→2fc0e38.

Independent sequential reproduction, same machine/dependencies, unchanged standard timeout/assertions, no simultaneous unit suite:

1. Head2fc0e382: `npx vitest run test/hub/robustness.test.ts`:117/117 PASS, exit0,95.83s (`robustness-head-independent.log`).
2. Baselinecf81500: same command in `/workspace/review-142-baseline`:117/117 PASS, exit0,124.36s (`robustness-baseline-independent.log`). Baseline uses same node_modules symlink.

Interpretation: the two original extra failures are not reproduced as logic failures; both exact revisions pass the complete117-case robustness suite at sequential load. This supports load-sensitive test timeout classification rather than a demonstrated patch regression. It does NOT make the original full-gate invocation PASS: keep that invocation FAIL and cite these separately passing comparable runs. No assertion, timeout, application or configuration was weakened. No need to add these timeouts to known-failures as product assertions.

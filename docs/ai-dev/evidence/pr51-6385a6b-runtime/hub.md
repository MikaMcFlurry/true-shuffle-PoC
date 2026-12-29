# Independent PR51 Hub/import/schema review

Subject: `6385a6bb764d133ca389fa2ebe14c2bc8ff08428` versus `2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb` (previous independently reviewed1.4.2), with combined target ancestry `cf81500d370023c59705b5df3e8c8662cb1430b8`.

INDEPENDENCE: FRESH. Separate reviewer, no implementation or repair. Read AGENTS.md, MISSION protected NN-01..NN-11, Handoff Map, Mika Red Team skill/independent-review contract. Original intelligence/handoff baseline09d772e remains historical navigation, not evidence of this source. Owner's current review/release instruction supplies standing authority; this review does not supply the missing author completion comment or an integration/deployment action.

## Scope

Actual hub/schema diff inspected: atomic saved-session retention through reshuffle/write/start refusal; restore intents and playlist replacement; pending-skip handling; staged/resumable source imports, completeness and changed-snapshot checks, bounded final-look retry/shared unknown429 handling; per-endpoint confirmed holds; additive schema9origin and schema10authorized_at derivation. Protected queue/observed-progress/history/guest/private/account contracts used as falsification targets. Auth/token/compliance and UI/CLI have separate reviewers.

## Direct evidence

`npx vitest run test/hub/review-143.test.ts test/hub/history-origin.test.ts test/hub/review141-boundaries.test.ts test/hub/do-reads-budget.test.ts`: **78/78 PASS**,4/4files,13.61s. Log `hub-targeted.log`. Includes original1.4.2DUE/Likes fixes on the combined1.4.3source, rejection and restart of reshuffles, exact saved occurrence/progress,404replacement/403refusal, import transaction crash/restart/completeness/snapshot boundaries, confirmed429deadlines, shared bounded unknown retries, origin no-write accounting and additive older-writer compatibility. This is real HubCore/node:sqlite with synthetic FakeSpotify, not provider acceptance.

Source observations:
- New order writes retain the old saved deck/session until complete; definitive start/mode errors restore old deck/session and note the required provider-order restoration. Uncertain start outcomes retain the possibly-running new order. Replacement playlist identity is rebound without discarding saved progress;403 is not treated as a missing playlist.
- Staged source pages replace stock inside a SQL transaction together with job deletion. Partial offsets remain inside `part`; legacy top-level offset0 makes an older writer restart rather than resume a last-page fragment. Missing pages and totals/snapshot changes restart within a bounded policy. Refused sources retain previous imported stock and are marked refused separately from empty.
- Final metadata look is one persisted step; named Retry-After is enforced by the shared Spotify operation policy. Unknown metadata-read429 has an explicit bounded/shared look policy, documented as a behavioral change rather than a provider reset promise. Its behavior does not establish real quota safety.
- Schema9 only adds nullable plays.origin; old rows remain unknown. Schema10 only inserts known latest sign-in from existing event evidence, without guessing when absent. Existing1.4.2insert shape writes successfully after migration; populated real production restore remains untested.

## Candidate rejected after reachability check

An independently written direct-helper probe showed `takeBackPasses` matching settled carried events by track ID, and a deliberately nested fresh HubCore.sync during a fake start could mark a later identical occurrence skipped and leave one early skip instead of two. These probes are archived (`independent143-occurrence.test.ts.txt`, `independent143-swap-occurrence-v2.test.ts.txt`, `independent143-swap-occurrence-v3.test.ts.txt` and associated logs) for transparency, **not release findings**.

Inspection of `src/worker/userhub.ts:118–166` and alarm at817 establishes all production session/state/alarm operations share the exclusive promise chain. The artificial nested sync in the fake transport callback bypasses that production serialization. Normal manual reshuffle has no internal fresh sync after carrying and before restoration; the needed partially-settled state was not established as reachable. Thus those artificial failures do not demonstrate production history loss and must not be counted as regression failures or acceptance evidence. Temporary probes removed; no app/existing-test edits.

## Limits

NOT_RUN: actual physical iPhone/Spotify endpoint behavior/latency/quota, private HA/MA, production populated restore, deployment asset/bundle identity and browser UI. Parent owns integrated gates and actual runtime identity. Source tests cannot prove a provider-atomic look/start or transactional Spotify playlist writes across requests; documented finite and interrupted-write windows remain limits.

## Verdict

**READY for the bounded Hub/import/schema scope; INDEPENDENCE FRESH.** No established blocking or non-blocking code findings; structured open findings `[]`. This does not grant whole-release readiness, external-provider acceptance, author completion or an application merge/deployment.

Review-orchestration limitation: the parent's initial full unit discovery saw my temporary `independent143-occurrence.test.ts` before it was archived/removed, then failed to import that removed file. That file-load failure was caused by reviewer workspace coordination, not this source. It is invalid as an application-defect signal. Parent is rerunning the full check from the clean test tree. No further probes are created in the shared checkout. `git status` after cleanup contains only PNG outputs from the concurrent UI run, which this reviewer did not touch.

Additional direct regression evidence: `npx vitest run test/hub/session.test.ts test/hub/resume-place.test.ts test/hub/recovery.test.ts test/hub/history-selection.test.ts test/hub/robustness.test.ts`: **191/191 PASS**,5/5files,157.94s,exit0; standard repository timeouts and assertions unchanged. Log `hub-regression.log`. These checks cover occurrence/checkpoint/unknown/refused-start continuity, interrupted recovery, selection persistence, long-stop/user-choice behavior, and the117-case robustness set. Observation2026-12-29T05:32Z UTC.

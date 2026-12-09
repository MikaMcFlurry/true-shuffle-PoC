# Independent technical review: integrated Mixtape 1.4.0

Subject: **75a917e546946821672f84a88db2e712ca098932**, squash integration of PR43, compared with c70e309a2893891d918bd061e3165a4d19071d90. Reviewed 2026-11-28 UTC in detached isolated worktree `/workspace/true-shuffle-mixtape-backend`.

**INDEPENDENCE = FRESH. VERDICT = BLOCKED.** Reviewer made no application changes, merge, remote comment, deployment or live-provider writes. Inherited reports were test leads; unchanged strict executable probes were run again against the actual integrated source. This is technical acceptance only; root owns browser matrix, current production identity, full gates and canonical ledger.

## Direct verification

- 89 HubCore/SQLite/SpotifyClient/FakeSpotify tests: **87 PASS, 2 FAIL**, seven files, 30.46 s. The existing 85 tests (17 earlier strict probes plus continue-after, Likes, storage-limit and UserHub cases) all pass; two additional confirmed-operation PUT/POST cooldown controls pass. The two old blocking boundary probes fail again.
- Seven protected client files: **62/62 PASS**, 986 ms (API mutation lifecycle, home answers, pending mutations, store refusal, observed playback, cassette label, release notice).
- `src/worker` tree is exactly `bf156866140724de91af41fefc0479f4d7ffcd02` in both c70e309 and75a917e. `src/core` tree is exactly `8af377092d7163d0223ef99af9fa4d8ca6b62d8a` in both. Store, API and playback-view modules are unchanged. No backend, scheduling, Auth, migration, binding or DB fix was integrated in this UI release.
- Raw logs `probes.log`, `client-protected.log`. Executable copies `boundaries.test.ts.txt`, `prior.test.ts.txt`, `original.test.ts.txt`; these are review artifacts, not application repairs. Boundary file SHA256 `b4de911478528caad8ce9e3d8aa497568487ce851716799ad8610eff21c81099`, byte-identical to previous strict probe.

## Open blocking findings (reproduced, inherited, not new Mixtape regressions)

### B9341-02 / R132B-DUE — P1 — automatic continuation cuts a newer already observed listener song

Affected `src/worker/hub/hub.ts:5008–5010,5089–5097`. Public sequence: save/play TrueShuffle session, observe outside B at60 s, arm continueAfter(B), observe B stopped exactly at its end (due=true), advance100 ms and start outside C, forced public sync already records Cplaying, then ordinary alarms5 s. Strict no-play assertion FAILS: one `PUT /v1/me/player/play`, actual song becomes TS1, continuation records ok=true.

Expected: a newer incompatible observation revokes/revalidates due intent before automatic playback. Actual `noteContinueAfter` returns when due=true; runner then calls play without validating newer facts. Preserve positive exact-end control but cancel track/device/session/occurrence/pause/no-player conflicts. Needed regression: same public sequence, restart and conflicting-session/device controls; keep all17 prior strict probes. Direct log has actual before.observedC assertion, not unobserved manual action. This remains an owner playback/continuity violation on75a917e.

### R132B-LIKES-UNKNOWN-RETRY — P2 blocking — explicit retry cannot recover a no-Retry-After POST hold

Affected `src/worker/hub/hub.ts:1484–1485,1522–1535,5202–5221`; SpotifyClient confirmed-operation guard and visible Likes retry. Seed1700 ordered Likes; after900 acknowledged inject exactly one POST playlist/items429 without Retry-After, thereafter provider accepts everything. Public retry + ordinary alarms +5 min + restart + two further retry presses: no outbound POST probe; three PUT replacements leave100/1700 items. Job run_after9007199254740991, pending=true and honest cooldown error. Exact eventual-content assertion FAILS.

Expected: bounded deliberate operation-specific unknown-reset retry, preserving all known Retry-After holds; exact ordered reconstruction if accepted, honest refusal if not, no automatic storm. This is failed recovery, not false-success or a claim that a normal temporarily partial write is inherently broken. Both confirmed PUT and POST120 s hold controls pass despite repeated presses and Like change, so do not claim a known cooldown bypass.

## Changed functional client scope

The design release also makes deliberate functional changes, which deserve explicit separate accounting under the owner scope boundary:

- Home `act(action,retry,saved)` now selects session.stationId for the saved-song retry when no active command. `retrySaved()` calls `act('play',true,true)`; prior code could select the newly inserted station. Active-command retries still target command.stationId. Existing API identity/session fences are preserved.
- A local `Zurück` action restores selected cassette to posterStation and focuses main transport, exposing Pause while a different cassette is inserted; selection itself sends no provider command.
- Station detail for a different cassette navigates to `/?sender=id` for visible insertion instead of directly calling playStation. Same saved cassette retains existing resume behavior.

These are not backend changes, but the PR's categorical “Wiedergabelogik unverändert” should not hide them. Source review finds the changes intent-consistent; the62 protected unit tests pass. A focused actual-browser pending savedA/selectedB recovery and Aplaying/Binserted/back/Pause proof belongs to the fresh UI review; source appearance alone does not establish it. No new functional regression is asserted from source alone.

## Limits

Physical iPhone/Safari/PWA, real Spotify latency/quota/writes/end/crossfade, private HomeAssistant/MA, five-account live capacity, populated production restore and rollback-forward are **NOT_RUN**. Synthetic failures establish application logic, not a live outage or need for rollback. Earlier1.3.2 also contains these defects; no verified safer rollback is established by this review.

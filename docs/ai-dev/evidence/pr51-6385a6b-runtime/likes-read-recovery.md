# PR51 focused incoming Spotify-heart recovery finding

INDEPENDENCE: FRESH. No implementation or repair. Exact head `6385a6bb764d133ca389fa2ebe14c2bc8ff08428`; comparison `2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb`.

Focused verdict: **NOT_READY**, one inherited P2 recovery finding. This addendum concerns incoming Spotify-heart reads/import only. It does not reopen the separately repaired unknown POST playlist-append defect, does not invalidate the earlier scoped auth/control READY result, and does not assert an absolute deadlock.

## R143-LIKES-READ-UNKNOWN

Severity: **P2**, blocking for required NN-08/NN-09 recovery/favourites continuity. Application defect is inherited and explicitly documented in1.4.3; it is not a new regression introduced by PR51.

Affected surfaces: `HubCore.peekLiked` (`src/worker/hub/hub.ts:2648`), automatic import client/runJobs (`:1688`), `handleJobError` (`:1745`), `retryLikesSync` (`:5870`), source selection/onboard (`:2863`), ordinary state refresh (`:9659`) and explicit operation recheck (`:1427`).

### Deterministic reproduction

Synthetic real HubCore/node:sqlite/FakeSpotify,12tracks, one12-track playlist, one existing Spotify heart, fully onboarded and playing that station. The following is executed identically on head and comparison:

1. Let the10-minute incoming-heart look become due (clock+601000ms), make exactly `GET /me/tracks` return one429 without Retry-After, and run ordinary sync.
2. Provider is then set to accept all requests. Add a different existing track as a new Spotify heart. Restart HubCore.
3. Invoke outgoing `retryLikesSync`, settle its job, reselect the existing playlist through `onboard` (which queues the full liked-source import), settle, advance3days, restart and process alarms/jobs.
4. Advance another10minutes, invoke ordinary `state({live:true,refresh:true})`, the exposed history recheck via `retryQuota('history')`, availability check, and normal Play of the existing station, then settle. These APIs are invoked directly on their real HubCore contracts; this probe does not claim a browser journey.
5. Assert the stable session ID is unchanged through these ordinary recovery actions.

Actual after those actions on **both revisions**:

```
reads of GET /me/tracks since the original failure = 1
newHeartKnown = false
import:liked.run_after = 9007199254740991 (Number.MAX_SAFE_INTEGER)
import:liked.error = Spotify hat diese Anfrage vorübergehend gesperrt
```

The only observed request was the original429. Thus an actual provider recovery does not help these ordinary non-reshuffling actions. The outgoing TrueShuffle Likes playlist can sync independently; this finding is about Spotify hearts that have not entered app memory and the full liked-source import parked behind the GET hold.

### Observed workaround and limit of the claim

After waiting10minutes so the local peek interval is due, explicit **newQueue:true** on the station sends the permitted forced full-sync GET probe, discovers the new heart and wakes/completes the parked import. Total GET/me/tracks count becomes3 (original failure + successful peek + successful full import), newHeartKnown=true. A new queue is therefore a real workaround; the system is not absolutely deadlocked. A new queue intentionally replaces the stable queue/session, so it is not an appropriate recovery prerequisite for a listener who wants to preserve the current queue.

Immediately asking for a new queue without waiting the local10-minute peek interval did not issue a GET. The initial exploratory probe expected it to and failed; that result is retained in `head.log`. The final deterministic probe explicitly waits the required interval and passes its assertions about the actual stall and workaround.

### Expected and repair direction

Offer a bounded explicit retry of exactly the held `GET /me/tracks` operation, preserving the saved queue/song instance and all confirmed Retry-After deadlines. A successful correctly revision-fenced read should resume the parked matching import job. Do not invent a provider reset time, clear confirmed holds globally, turn background loops into probes, or make a listener reshuffle to recheck hearts.

Required regression: unknown GET429 followed by provider recovery; ordinary explicit read recovery restores incoming new-heart memory/full source import across restart without a new session or duplicate playlist writes. Paired confirmed Retry-After case must send no matching request before its deadline. Preserve the existing POST-append retry regressions and request-budget assertions.

## Direct evidence

- `likes-read-probes/head-final.log`: PASS1/1,1.30s. The test asserts the actual stall under ordinary actions plus the separately observed new-queue workaround, not a green functional recovery contract.
- `likes-read-probes/baseline-final.log`: PASS1/1, same deterministic observed stall/workaround on2fc0e38. The first baseline attempt imported the other checkout's Vitest module and ran no tests; `baseline.log` retains that harness error, and contributes no behavioral evidence.
- Exact external probe sources/configs: `likes-read-probes/head.test.ts.txt`, `baseline.test.ts.txt`, corresponding external `*.config.mjs.txt`.
- All probe files are outside the reviewed checkout and excluded from its default full-suite discovery. No application or existing tests/assertions changed. Concurrent root-generated UI screenshots were observed as modified, and left untouched by this reviewer.
- These are synthetic local reproductions. Actual owner Spotify/provider timing, real iPhone/HA and production data recovery NOT_RUN.

Archived probe sources/configs carry a .txt suffix to exclude them from application test discovery.

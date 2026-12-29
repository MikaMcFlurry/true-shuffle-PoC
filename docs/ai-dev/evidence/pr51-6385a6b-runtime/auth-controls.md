# PR51 independent auth and feature-control review

Subject: `6385a6bb764d133ca389fa2ebe14c2bc8ff08428` versus `2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb`. Target implementation branch remains `cf81500d370023c59705b5df3e8c8662cb1430b8`; deployed source annotation is `3d07f635238b818d071f587249fc54aa2e2d734f` (deployment identity verification belongs to root).

INDEPENDENCE: **FRESH**. Separate reviewer, no implementation or repair. Author statements were test leads, not acceptance evidence.

Scoped verdict: **READY** for the examined token-error, OAuth-scope/date and app-wide feature-control changes. Structured open code findings: `[]`. This is not full-release acceptance: the parent must combine other independent scopes, full checks, actual deployment evidence and completion/integration authority.

## Read and scope

Read AGENTS.md, protected NN requirements in MISSION.md, Mika Red Team independence contract and actual changes in `src/worker/spotify/client.ts`, `src/worker/index.ts`, `src/worker/userhub.ts`, `src/worker/env.ts`, `src/shared/compliance.ts`, and relevant HubCore/discovery/genres paths. Scope preserves NN-02 account/data isolation, NN-04 saved state, NN-09 confirmed endpoint holds and NN-10 distinct HA/native control boundaries. No mathematical or cryptographic security research was performed; the review checks existing functional authentication/error and configuration contracts.

## Direct tests

Command: `npx vitest run test/worker/compliance.test.ts test/spotify/scopes.test.ts test/hub/spotify-december.test.ts`.

Result: **29/29 PASS**, 3 files, 1.39 seconds; `auth-controls-tests.log`.

Coverage includes each off/on API middleware boundary without downstream RPC while off; independent HA/native flags; existing native transport alarm pause/resume; state defaults; discovery-source/AI independence; explicit minimal-scope opt-in; foreign playlist refusal versus token error; invalid_grant clearing only unusable credentials; invalid_client/unknown/malformed refresh refusal preserving encrypted grant and recovery; grant-age boundary170days across refresh/restart and reset on reconnect.

Two additional independently written probes: **2/2 PASS**, 2.39 seconds; `auth-controls-probes.log`, archived source `independent143-auth.test.ts.txt`.

1. Obtain a populated listener, expire its token and return malformed401 from refresh. The operation reports auth_config, leaves saved encrypted credentials identical and stays connected. A subsequent explicit attempt receives token endpoint429 with Retry-After600. After restart, three further explicit device requests at120-second intervals send **zero** additional renewal requests. At601seconds a successful renewal/device read resumes and clears auth_config. This directly combines the newly introduced app-error state with an authoritative token endpoint deadline, rather than treating the new app wait as permission to bypass a confirmed429.
2. Malformed/unknown configuration entries and prototype-related names cannot mutate defaults or turn unrelated controls off; default configuration remains eight true values after parsing, and native_ma_bridge can be off while ha_resume remains on.

The temporary probe file was created at2026-12-29T05:27:21.466Z and removed after its targeted execution at approximately05:27:27Z. Parent had already begun full-suite discovery; parent was informed of exact path and test names to detect any accidental inclusion in full-run counts. No application or existing tests/assertions were changed.

## Actual source observations

- Refresh errors400/401 remove the saved grant only when the parsed OAuth error is exactly invalid_grant. Unknown/malformed errors instead produce a bounded, non-sensitive auth_config message and retain grant data. RequestBudget.refreshError coalesces refusals for one invocation.
- HubCore tokenStore persists auth_config retry state with2/10/30/60minute waits. Automatic clients honor it; explicit listener actions may attempt again, but SpotifyClient.refresh always passes through the existing `/api/token` operation guard first. A confirmed token endpoint429 therefore remains authoritative, including across restart, as independently tested. Successful refresh/connect clears app-configuration wait without clearing endpoint operation policy indiscriminately.
- The existing session identity/epoch and UID-to-Hub derivation are preserved. Token loss is distinguished from account deletion: stations/session/history are not removed by invalid_grant handling. New grant dates are recorded on actual connect; fallback adopts only an actual logged connect event, not elapsed time. Existing absent dates are not guessed. Full stale-date rollback behavior has documented limits and is not claimed proven here beyond the exercised fixtures.
- Original11 OAuth scopes remain default. The8-scope list is used only for the exact opt-in string `true`. No runtime environment variable is changed by the source diff.
- COMPLIANCE defaults all eight switches on, permits only recognized on/off pairs, and is read from Worker environment. There is no listener API to modify it. Feature gates return423 before affected RPC dispatch. State exposes booleans, not raw configuration. Profile/AI gates are reinforced in HubCore; discovery phases separately skip external sources/AI. Worker native routes and native bridge alarm check native_ma_bridge, while the HA resume route separately checks ha_resume. Existing saved transport is retained while disabled. Favorite-heart is intentionally a presentation switch, with rating functionality retained.
- Existing source handling for authorization, request-origin/CSRF checks and HA/remote key authentication is retained; the feature switches add functional availability controls rather than replacing those boundaries.

## Limits

NOT_RUN in this scope: live Spotify invalid_client/invalid_grant/provider180-day policy behavior; minimal scopes against a real Spotify account; physical iPhone/latency/quota; private HA/native bridge; actual populated production rollback/restore; rendered UI and production variable/secret readback. No tokens/secrets were obtained or printed. Synthetic fixtures are not provider capacity or real-account acceptance.

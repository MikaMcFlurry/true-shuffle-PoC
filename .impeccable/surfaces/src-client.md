---
version: 1
slug: "src-client"
primary_target: "src/client"
related_targets: []
---

# true-shuffle app
Mode: Operate. Build path: code-led (recorded default). Owner (2026-10-08): one system, four places (Jetzt, Kassetten, Verlauf, Mehr), plain German, Hell/Dunkel/Automatisch only. 1.4 redesign (2026-11-28, branch feat/true-shuffle-mixtape-ux): the brass deck of 1.3 and the walkman of PR #42 are anti-references; the owner pinned the film's hand-written mixtape (no film name, marks or imagery) and "Playlist ist Kassette: auswählen, sichtbar einlegen, starten". Visual brief taken from the owner's best-rated blind-test PWAs (s-sk, s-066-it2, d-ctrl, h-v2-it2), details in docs/design/MIXTAPE-1.4.md.
## Direction contract
THESIS: Jetzt is the mixtape's unfolded J-card: spine (lamp, counter, "Kassette wechseln"), the tape in its case, then song, saved place, state and keys. Refuses the device-around-a-cassette composition of 1.3 and PR #42.
OWN-WORLD: card stock #efece4 / paper #fbfaf6 / ink #141414 by day, #0e0e10 / #18181b by night; one ember #ff5b1f for the start key and section squares; smoked cassette shell with a paper label written in marker; 2 px ink contours; pill keys; mono data in tracked capitals; state as square + word (filled, hollow, dashed, dotted, "!").
STORY: Glance: spine and tape say which mixtape and how far; song, place and state sit right above the key that acts on them. Swap: spines of the cases, tap one, it drops into the bay, "Wiedergabe starten" has focus.
FIRST VIEWPORT: 390x844 and 320x640: spine, tape, song, saved place, state, main key above the tab bar (390 also the three keys).
FORM: concept-seed 4ee90f3e, assigned candidate "J-card" within the brief-pinned mixtape world, confirmed in the run. Contract recorded after the first build (process deviation, noted).
FINISH: two blind cross-provider reviews (OpenAI, Google), DESIGN.md from the built world.
## Verification boundary
Local Worker + FakeSpotify, WebKit/Chromium emulation. Live Spotify, physical iPhone and HA/MA remain NOT_RUN.

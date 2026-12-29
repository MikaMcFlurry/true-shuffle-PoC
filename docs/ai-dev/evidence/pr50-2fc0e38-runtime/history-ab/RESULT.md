# Independent history browser A/B reproduction

Subject: head2fc0e38243d0ccf7a96cdb7de750ed52d2e896bb vs baselinecf81500d370023c59705b5df3e8c8662cb1430b8. 2026-12-29 UTC. No application/test source modification. Head test and selection.tsx are byte-identical to baseline (git diff empty).

Exact selected original test: `e2e/app.spec.ts:743`, “the imported history can be looked through, narrowed, switched off and deleted”. Tests use isolated Worker8793/FakeSpotify8794, distinct persist directories, standard90000/15000ms timeouts, workers1/retries0. Root8787/8788 and other reviewer8790/8792 were not touched. Temporary configs archived here reference only e2e placeholder credentials; no live secrets.

The selected test does not invoke the app.spec.ts hardcoded8788 FAKE control helper. On pristine account it assumes onboarding completed by an earlier story test. First run therefore stopped before file upload at input[type=file] because /import displayed onboarding (trace screenshot actual Willkommen/“Nur mit Alles starten”). This run is preserved in head-prerequisite.log; it is not evidence for the reported strict-locator failure.

To satisfy only this prerequisite, external globalSetup `setup.mjs` signs in, checks original Indie & Gitarren/Lange Autofahrt options and presses “2 Kassetten anlegen”, then awaits Alles enabled. The unchanged selected test then signs in independently to same synthetic account. Baseline assets built from baseline with ordinary npm run build, log baseline-build.log. No injected response delays, no waits/assertion changes in selected test.

Sequential results:
- Head:1/1 PASS, test9.4s, total19.1s, head.log.
- Baseline:1/1 PASS, test9.7s, total21.4s, baseline.log.

Reported original full-suite strictness failure at row toContainText after grouping was NOT reproduced in either isolated run. Source permits retained old rows while new grouping request is pending and explicitly marks rows stale/controls disabled (selection.tsx819ff), which is consistent with a test-time observation race; these passing runs alone do not prove its precise cause or close the original failing whole-suite gate. Keep original invocation FAIL and isolated passes as distinct evidence. No functional assertion removed or softened. Additional forced-latency reproduction was not run.

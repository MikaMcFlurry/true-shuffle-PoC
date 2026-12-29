# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: cto-history-import.spec.ts >> CTO acceptance, real Worker >> CTO-04 Nie wieder from the Verlauf on the song playing rates only: playback stays
- Location: e2e/cto-history-import.spec.ts:234:2

# Error details

```
Error: expect(locator).not.toHaveText(expected) failed

Locator: locator('.hist-row').filter({ has: locator('.hist-row__title').filter({ hasText: /^Kaleidoskop & Rücklicht – Live$/ }) }).first().locator('.hist-rate__hint')
Expected pattern: not /überspringt/
Timeout: 15000ms
Error: element(s) not found

Call log:
  - Expect "not toHaveText" locator('.hist-row').filter({ has: locator('.hist-row__title').filter({ hasText: /^Kaleidoskop & Rücklicht – Live$/ }) }).first().locator('.hist-rate__hint') with timeout 15000ms
  - waiting for locator('.hist-row').filter({ has: locator('.hist-row__title').filter({ hasText: /^Kaleidoskop & Rücklicht – Live$/ }) }).first().locator('.hist-rate__hint')

```

```yaml
- link "Zum Inhalt":
  - /url: "#content"
- banner:
  - link "true-shuffle":
    - /url: /
- main:
  - heading "Verlauf" [level=1]
  - paragraph: Jeder Song ab 30 Sekunden, auch außerhalb von true-shuffle. Mit „Favorit“ oder „Nie wieder“ bewertest du ihn direkt.
  - link "Dein Hörprofil":
    - /url: /profil
  - status
  - paragraph
  - search:
    - text: Im Verlauf suchen
    - searchbox "Im Verlauf suchen"
  - region "Heute":
    - heading "Heute" [level=2]
    - list:
      - listitem:
        - time: 06:32
        - text: Nie mehr Nordsee Klara Sturm außerhalb von true-shuffle
        - list "Über diesen Song":
          - listitem: 2× gehört
        - group "Bewertung von „Nie mehr Nordsee“":
          - text: Bewertung von „Nie mehr Nordsee“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Nordsee“ von Klara Sturm"
        - link "Auf Spotify öffnen – „Nie mehr Nordsee“ von Klara Sturm":
          - /url: https://open.spotify.com/track/T00000000000000000006l
      - listitem:
        - time: 06:31
        - text: Nie mehr Nordsee Klara Sturm Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 2× gehört
        - group "Bewertung von „Nie mehr Nordsee“":
          - text: Bewertung von „Nie mehr Nordsee“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Nordsee“ von Klara Sturm"
        - link "Auf Spotify öffnen – „Nie mehr Nordsee“ von Klara Sturm":
          - /url: https://open.spotify.com/track/T00000000000000000006l
      - listitem:
        - time: 06:28
        - text: Kaleidoskop & Rücklicht – Live Moira Vale Kassette Indie & Gitarren Gast
        - group "Bewertung von „Kaleidoskop & Rücklicht – Live“":
          - text: Bewertung von „Kaleidoskop & Rücklicht – Live“
          - button "Favorit"
          - button "Nie wieder" [pressed]
          - paragraph: Kommt nie wieder.
        - button "Hörprobe – „Kaleidoskop & Rücklicht – Live“ von Moira Vale"
        - link "Auf Spotify öffnen – „Kaleidoskop & Rücklicht – Live“ von Moira Vale":
          - /url: https://open.spotify.com/track/T0000000000000000000AE
      - listitem:
        - time: 06:27
        - text: Sternschnuppe & Wasserfarben – Live The Weekday Saints Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Sternschnuppe & Wasserfarben – Live“":
          - text: Bewertung von „Sternschnuppe & Wasserfarben – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Sternschnuppe & Wasserfarben – Live“ von The Weekday Saints"
        - link "Auf Spotify öffnen – „Sternschnuppe & Wasserfarben – Live“ von The Weekday Saints":
          - /url: https://open.spotify.com/track/T00000000000000000008Y
      - listitem:
        - time: 06:23
        - text: Nie mehr Golden Hour Fjordlicht Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Golden Hour“":
          - text: Bewertung von „Nie mehr Golden Hour“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Golden Hour“ von Fjordlicht"
        - link "Auf Spotify öffnen – „Nie mehr Golden Hour“ von Fjordlicht":
          - /url: https://open.spotify.com/track/T00000000000000000005P
      - listitem:
        - time: 06:19
        - text: Autobahn Oak & Ash Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Autobahn“":
          - text: Bewertung von „Autobahn“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Autobahn“ von Oak & Ash"
        - link "Auf Spotify öffnen – „Autobahn“ von Oak & Ash":
          - /url: https://open.spotify.com/track/T00000000000000000007E
      - listitem:
        - time: 06:16
        - text: Nie mehr Asphalt Sunday Aviators Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Asphalt“":
          - text: Bewertung von „Nie mehr Asphalt“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Asphalt“ von Sunday Aviators"
        - link "Auf Spotify öffnen – „Nie mehr Asphalt“ von Sunday Aviators":
          - /url: https://open.spotify.com/track/T00000000000000000004x
      - listitem:
        - time: 06:12
        - text: Nie mehr Tanzfläche Mira & die Motoren Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Tanzfläche“":
          - text: Bewertung von „Nie mehr Tanzfläche“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Tanzfläche“ von Mira & die Motoren"
        - link "Auf Spotify öffnen – „Nie mehr Tanzfläche“ von Mira & die Motoren":
          - /url: https://open.spotify.com/track/T000000000000000000051
      - listitem:
        - time: 06:08
        - text: Fernweh (Kaleidoskop) – Live Kalte Küche Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Fernweh (Kaleidoskop) – Live“":
          - text: Bewertung von „Fernweh (Kaleidoskop) – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Fernweh (Kaleidoskop) – Live“ von Kalte Küche"
        - link "Auf Spotify öffnen – „Fernweh (Kaleidoskop) – Live“ von Kalte Küche":
          - /url: https://open.spotify.com/track/T0000000000000000000BB
      - listitem:
        - time: 06:05
        - text: Nie mehr Kilometer – Live Fjordlicht Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Kilometer – Live“":
          - text: Bewertung von „Nie mehr Kilometer – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Kilometer – Live“ von Fjordlicht"
        - link "Auf Spotify öffnen – „Nie mehr Kilometer – Live“ von Fjordlicht":
          - /url: https://open.spotify.com/track/T0000000000000000000AF
      - listitem:
        - time: 06:01
        - text: Satellit – Live Stadtrand Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Satellit – Live“":
          - text: Bewertung von „Satellit – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Satellit – Live“ von Stadtrand"
        - link "Auf Spotify öffnen – „Satellit – Live“ von Stadtrand":
          - /url: https://open.spotify.com/track/T0000000000000000000AW
      - listitem:
        - time: 05:58
        - text: Mitternacht & Slow Motion The Weekday Saints Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Mitternacht & Slow Motion“":
          - text: Bewertung von „Mitternacht & Slow Motion“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Mitternacht & Slow Motion“ von The Weekday Saints"
        - link "Auf Spotify öffnen – „Mitternacht & Slow Motion“ von The Weekday Saints":
          - /url: https://open.spotify.com/track/T00000000000000000005e
      - listitem:
        - time: 05:55
        - text: Nie mehr Satellit – Live Mira & die Motoren Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Satellit – Live“":
          - text: Bewertung von „Nie mehr Satellit – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Satellit – Live“ von Mira & die Motoren"
        - link "Auf Spotify öffnen – „Nie mehr Satellit – Live“ von Mira & die Motoren":
          - /url: https://open.spotify.com/track/T00000000000000000007v
      - listitem:
        - time: 05:52
        - text: Slow Motion (Sternschnuppe) – Live Glasfabrik Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Slow Motion (Sternschnuppe) – Live“":
          - text: Bewertung von „Slow Motion (Sternschnuppe) – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Slow Motion (Sternschnuppe) – Live“ von Glasfabrik"
        - link "Auf Spotify öffnen – „Slow Motion (Sternschnuppe) – Live“ von Glasfabrik":
          - /url: https://open.spotify.com/track/T0000000000000000000An
      - listitem:
        - time: 05:48
        - text: Wasserfarben (Paper Planes) Tiefgarage Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Wasserfarben (Paper Planes)“":
          - text: Bewertung von „Wasserfarben (Paper Planes)“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Wasserfarben (Paper Planes)“ von Tiefgarage"
        - link "Auf Spotify öffnen – „Wasserfarben (Paper Planes)“ von Tiefgarage":
          - /url: https://open.spotify.com/track/T000000000000000000053
      - listitem:
        - time: 05:45
        - text: Echo & Horizont Oak & Ash Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Echo & Horizont“":
          - text: Bewertung von „Echo & Horizont“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Echo & Horizont“ von Oak & Ash"
        - link "Auf Spotify öffnen – „Echo & Horizont“ von Oak & Ash":
          - /url: https://open.spotify.com/track/T00000000000000000006k
      - listitem:
        - time: 05:41
        - text: Wolkenkratzer Nachtbus Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Wolkenkratzer“":
          - text: Bewertung von „Wolkenkratzer“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Wolkenkratzer“ von Nachtbus"
        - link "Auf Spotify öffnen – „Wolkenkratzer“ von Nachtbus":
          - /url: https://open.spotify.com/track/T00000000000000000005o
      - listitem:
        - time: 05:37
        - text: Satellit – Live The Weekday Saints Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Satellit – Live“":
          - text: Bewertung von „Satellit – Live“
          - button "Favorit"
          - button "Nie wieder" [pressed]
          - paragraph: Kommt nie wieder.
        - button "Hörprobe – „Satellit – Live“ von The Weekday Saints"
        - link "Auf Spotify öffnen – „Satellit – Live“ von The Weekday Saints":
          - /url: https://open.spotify.com/track/T0000000000000000000A0
      - listitem:
        - time: 05:34
        - text: Nie mehr Satellit – Live Brausepulver Kassette Indie & Gitarren
        - list "Über diesen Song":
          - listitem: 1× gehört
        - group "Bewertung von „Nie mehr Satellit – Live“":
          - text: Bewertung von „Nie mehr Satellit – Live“
          - button "Favorit"
          - button "Nie wieder"
        - button "Hörprobe – „Nie mehr Satellit – Live“ von Brausepulver"
        - link "Auf Spotify öffnen – „Nie mehr Satellit – Live“ von Brausepulver":
          - /url: https://open.spotify.com/track/T00000000000000000009z
- navigation "Hauptnavigation":
  - link "Jetzt":
    - /url: /
  - link "Kassetten":
    - /url: /sender
  - link "Verlauf":
    - /url: /verlauf
  - link "Mehr":
    - /url: /mehr
```

# Test source

```ts
  146 | 		await signIn(page);
  147 | 		type St = {
  148 | 			stations: { id: number; name: string; ready: boolean }[];
  149 | 			session: { sessionId: string; entryId: string; status: string } | null;
  150 | 			nowPlaying: { id: string; isPlaying: boolean; thumb: -1 | 0 | 1 } | null;
  151 | 		};
  152 | 		type Snap = St & {
  153 | 			session: (St["session"] & { queue: { track: { id: string; thumb: -1 | 0 | 1 } }[] }) | null;
  154 | 		};
  155 | 		const state = async () =>
  156 | 			(await (await page.request.get("/api/state?live=1&refresh=1")).json()) as St;
  157 | 		const station = (await state()).stations.find((s) => s.name !== "Alles" && s.ready)!;
  158 | 		expect((await post(page, `/api/stations/${station.id}/play`)).ok()).toBe(true);
  159 | 		// The station plays, confirmed: the session's current entry is the song playing.
  160 | 		let st: St = await state();
  161 | 		await expect
  162 | 			.poll(
  163 | 				async () => {
  164 | 					st = await state();
  165 | 					return st.session?.status === "active" && st.nowPlaying?.isPlaying === true;
  166 | 				},
  167 | 				{ timeout: 30_000, intervals: [1_000, 3_000] },
  168 | 			)
  169 | 			.toBe(true);
  170 | 		const a = st.nowPlaying!.id;
  171 | 		const shown = { sessionId: st.session!.sessionId, entryId: st.session!.entryId };
  172 | 		expect((await fake("status")).current).toBe(a);
  173 | 		// Every rating this probe changes is read first and put back at the end, whatever happens:
  174 | 		// the specs after this one share the listener and pick their songs from the same station.
  175 | 		const was = new Map<string, -1 | 0 | 1>();
  176 | 		const remember = async (id: string) => {
  177 | 			if (was.has(id)) return;
  178 | 			const snap = (await state()) as Snap;
  179 | 			const t = [snap.nowPlaying, ...(snap.session?.queue ?? []).map((e) => e.track)].find(
  180 | 				(x) => x?.id === id,
  181 | 			);
  182 | 			expect(t, `rating of ${id} readable before the probe changes it`).toBeTruthy();
  183 | 			was.set(id, t!.thumb);
  184 | 		};
  185 | 		await remember(a);
  186 | 		try {
  187 | 			// The old payload, no occurrence ("Eher nicht"): stored, not skipped, still playing.
  188 | 			const legacyRetest = await post(page, `/api/tracks/${a}/retest`, { keep: false });
  189 | 			expect(legacyRetest.ok()).toBe(true);
  190 | 			expect(await legacyRetest.json()).toEqual({ skipped: false });
  191 | 			await page.waitForTimeout(1500);
  192 | 			expect((await fake("status")).current).toBe(a);
  193 | 			// A malformed occurrence is refused, nothing stored or skipped.
  194 | 			const bad = await post(page, `/api/tracks/${a}/thumb`, {
  195 | 				value: 1,
  196 | 				expected: { sessionId: 7 },
  197 | 			});
  198 | 			expect(bad.status()).toBe(400);
  199 | 			expect((await fake("status")).current).toBe(a);
  200 | 			// Bound to the occurrence playing: skipped once.
  201 | 			const bound = await post(page, `/api/tracks/${a}/thumb`, { value: -1, expected: shown });
  202 | 			expect(await bound.json()).toEqual({ skipped: true });
  203 | 			await expect.poll(async () => (await fake("status")).current).not.toBe(a);
  204 | 			const after = (await fake("status")).current;
  205 | 			await remember(after!);
  206 | 			// The same occurrence again, after it moved on: never a second skip.
  207 | 			await page.request.get("/api/state?live=1&refresh=1");
  208 | 			const old = await post(page, `/api/tracks/${a}/retest`, { keep: false, expected: shown });
  209 | 			expect(((await old.json()) as { skipped: boolean }).skipped).toBe(false);
  210 | 			await page.waitForTimeout(1500);
  211 | 			expect((await fake("status")).current).toBe(after);
  212 | 			// The old payload "Nie wieder" on the song playing now: stored, answered as not skipped.
  213 | 			// (Song-wide; the play running now is spared by the station guard as well — covered
  214 | 			// with the guard's later looks in test/hub/guard-occurrence.test.ts.)
  215 | 			const legacy = await post(page, `/api/tracks/${after}/thumb`, { value: -1 });
  216 | 			expect(legacy.ok()).toBe(true);
  217 | 			expect(await legacy.json()).toEqual({ skipped: false });
  218 | 		} finally {
  219 | 			// Put back what was there (an unbound thumb never skips). The retest answers
  220 | 			// ("Eher nicht") have no undo route; they leave no rating, only a retest verdict.
  221 | 			for (const [id, value] of was)
  222 | 				expect((await post(page, `/api/tracks/${id}/thumb`, { value })).ok()).toBe(true);
  223 | 			await fake("pause");
  224 | 		}
  225 | 		for (const [id, value] of was) {
  226 | 			const snap = (await state()) as Snap;
  227 | 			const t = [snap.nowPlaying, ...(snap.session?.queue ?? []).map((e) => e.track)].find(
  228 | 				(x) => x?.id === id,
  229 | 			);
  230 | 			if (t) expect(t.thumb).toBe(value);
  231 | 		}
  232 | 	});
  233 | 
  234 | 	test("CTO-04 Nie wieder from the Verlauf on the song playing rates only: playback stays", async ({
  235 | 		page,
  236 | 	}) => {
  237 | 		await signIn(page);
  238 | 		const song = songs.plain[0]!;
  239 | 		await playing(page, song.id);
  240 | 		const nexts: string[] = [];
  241 | 		page.on("request", (r) => {
  242 | 			if (/\/api\/player\//.test(r.url())) nexts.push(r.url());
  243 | 		});
  244 | 		await page.goto("/verlauf");
  245 | 		const row = rowsOf(page, song.name).first();
> 246 | 		await expect(row.locator(".hist-rate__hint")).not.toHaveText(/überspringt/);
      |                                                     ^ Error: expect(locator).not.toHaveText(expected) failed
  247 | 		await never(row).click();
  248 | 		await expect(line(row)).toHaveText(/^Gespeichert: Nie wieder\./);
  249 | 		await expect(line(row)).not.toHaveText(/übersprungen|Überspringen/);
  250 | 		expect(await thumbOf(page, song.id)).toBe(-1);
  251 | 		// Still the same song, still playing: the Verlauf never moved playback.
  252 | 		await page.waitForTimeout(1500);
  253 | 		const now = await fake("status");
  254 | 		expect(now.current).toBe(song.id);
  255 | 		expect(now.playing).toBe(true);
  256 | 		expect(nexts).toEqual([]);
  257 | 		// Taking back is a rating change only, too.
  258 | 		await expect(undo(row)).toHaveText("Rückgängig");
  259 | 		await undo(row).click();
  260 | 		await expect(line(row)).toHaveText(/^Zurückgenommen: wieder keine Bewertung\./);
  261 | 		expect((await fake("status")).current).toBe(song.id);
  262 | 		await fake("pause");
  263 | 	});
  264 | 
  265 | 	test("CTO-05 taking back from the song's other row, once; a reload never revives an old undo", async ({
  266 | 		page,
  267 | 	}) => {
  268 | 		await signIn(page);
  269 | 		const undos: string[] = [];
  270 | 		page.on("request", (r) => {
  271 | 			if (r.method() === "POST" && /\/api\/history\/ratings\/[^/]+\/undo$/.test(r.url()))
  272 | 				undos.push(r.url());
  273 | 		});
  274 | 		await page.goto("/verlauf");
  275 | 		const both = rowsOf(page, songs.twice.name);
  276 | 		await expect(both).toHaveCount(2);
  277 | 		await fav(both.nth(0)).click();
  278 | 		await expect(line(both.nth(0))).toHaveText(/^Gespeichert: Favorit\./);
  279 | 		await expect(line(both.nth(1))).toHaveText(/^Gespeichert: Favorit\./);
  280 | 		// Taken back from the other row of the same song: done once, shown in both.
  281 | 		await undo(both.nth(1)).click();
  282 | 		await expect(line(both.nth(1))).toHaveText(/^Zurückgenommen: wieder keine Bewertung\./);
  283 | 		await expect(line(both.nth(0))).toHaveText(/^Zurückgenommen: wieder keine Bewertung\./);
  284 | 		await expect(undo(both.nth(0))).toHaveCount(0);
  285 | 		await expect(undo(both.nth(1))).toHaveCount(0);
  286 | 		expect(undos.length).toBe(1);
  287 | 		expect(await thumbOf(page, songs.twice.id)).toBe(0);
  288 | 		// Rated again, reloaded: the stored rating shows; no undo of an action this page did not make.
  289 | 		await never(both.nth(0)).click();
  290 | 		await expect(line(both.nth(0))).toHaveText(/^Gespeichert: Nie wieder\./);
  291 | 		await page.reload();
  292 | 		const again = rowsOf(page, songs.twice.name);
  293 | 		await expect(never(again.nth(0))).toHaveAttribute("aria-pressed", "true");
  294 | 		await expect(undo(again.nth(0))).toHaveCount(0);
  295 | 		await expect(undo(again.nth(1))).toHaveCount(0);
  296 | 		expect(undos.length).toBe(1);
  297 | 		expect(await thumbOf(page, songs.twice.id)).toBe(-1);
  298 | 	});
  299 | 
  300 | 	test("CTO-05 delayed answer, another tab and Siri's route: the newer rating is never overwritten", async ({
  301 | 		page,
  302 | 		context,
  303 | 	}) => {
  304 | 		await signIn(page);
  305 | 		await page.goto("/verlauf");
  306 | 		const song = songs.plain[1]!;
  307 | 		const row = rowsOf(page, song.name).first();
  308 | 		await expect(fav(row)).toHaveAttribute("aria-pressed", "false");
  309 | 		// A slow answer: one write, then the stored state.
  310 | 		let release = () => {};
  311 | 		const held = new Promise<void>((r) => {
  312 | 			release = r;
  313 | 		});
  314 | 		const slow = async (route: Route) => {
  315 | 			if (route.request().method() !== "POST") return route.fallback();
  316 | 			const res = await route.fetch();
  317 | 			await held;
  318 | 			await route.fulfill({ response: res });
  319 | 		};
  320 | 		await page.route("**/api/history/ratings", slow);
  321 | 		await fav(row).click();
  322 | 		await expect(line(row)).toHaveText(/^Wird gespeichert: Favorit/);
  323 | 		// A real double tap on the greyed key while it saves (forced, as in history-ratings.spec.ts).
  324 | 		await fav(row).dblclick({ force: true });
  325 | 		await page.waitForTimeout(500);
  326 | 		release();
  327 | 		await expect(line(row)).toHaveText(/^Gespeichert: Favorit\./);
  328 | 		await page.unroute("**/api/history/ratings", slow);
  329 | 		expect(await thumbOf(page, song.id)).toBe(1);
  330 | 		// Another tab rates since: this tab's next tap is told so, nothing stored over it.
  331 | 		const tab = await context.newPage();
  332 | 		await tab.goto("/verlauf");
  333 | 		const there = rowsOf(tab, song.name).first();
  334 | 		await never(there).click();
  335 | 		await expect(line(there)).toHaveText(/^Gespeichert: Nie wieder\./);
  336 | 		await fav(row).click();
  337 | 		await expect(line(row)).toHaveText(/^Inzwischen anders bewertet \(jetzt: Nie wieder\)/);
  338 | 		expect(await thumbOf(page, song.id)).toBe(-1);
  339 | 		await tab.close();
  340 | 		// Siri's route (the thumb endpoint) since this page's own rating: taking back is refused.
  341 | 		const other = songs.plain[2]!;
  342 | 		const r2 = rowsOf(page, other.name).first();
  343 | 		await never(r2).click();
  344 | 		await expect(line(r2)).toHaveText(/^Gespeichert: Nie wieder\./);
  345 | 		expect((await post(page, `/api/tracks/${other.id}/thumb`, { value: 1 })).ok()).toBe(true);
  346 | 		await undo(r2).click();
```
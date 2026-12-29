import { type BrowserContext, expect, type Page, test } from "@playwright/test";

/**
 * 1.4 "Mixtape": Jetzt as the cassette's J-card and the swap through the
 * cases' spines, on touch phones and by keyboard. Real Worker, Spotify fake,
 * synthetic data only.
 */

const FAKE = `http://127.0.0.1:${process.env.FAKE_PORT ?? 8788}/__control`;

function acknowledgeRelease(context: BrowserContext): void {
	const handle = (p: Page) =>
		void p.addLocatorHandler(p.getByRole("dialog", { name: /^Neu in Version / }), (d) =>
			d.getByRole("button", { name: "Verstanden" }).click(),
		);
	for (const p of context.pages()) handle(p);
	context.on("page", handle);
}
test.beforeEach(({ context }) => acknowledgeRelease(context));

async function fake(action: string): Promise<{ playing: boolean; context: string | null }> {
	return (await fetch(`${FAKE}/${action}`)).json();
}

/** Signed in, two cassettes, Indie & Gitarren paused at 1:37 (the same start as capture.spec). */
async function pausedAt137(page: Page): Promise<void> {
	await page.goto("/");
	await page.getByRole("link", { name: "Mit Spotify anmelden" }).click();
	await page.waitForURL((u) => !u.pathname.startsWith("/auth"));
	const initial = await (await page.request.get("/api/state")).json();
	if (!initial.onboarded) {
		await page.getByRole("checkbox", { name: /Indie & Gitarren/ }).check();
		await page.getByRole("checkbox", { name: /Lange Autofahrt/ }).check();
		await page.getByRole("button", { name: "2 Kassetten anlegen" }).click();
	}
	const state = await (await page.request.get("/api/state")).json();
	const indie = state.stations.find((s: { name: string }) => s.name === "Indie & Gitarren");
	if (state.session?.stationId !== indie.id || state.session?.status !== "paused") {
		await page.goto(`/?sender=${indie.id}`);
		await expect(page.locator(".transport-main")).toBeEnabled({ timeout: 60000 });
		if ((await page.locator(".transport-main").getAttribute("aria-label")) !== "Pause")
			await page.locator(".transport-main").click();
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
		await expect.poll(async () => (await fake("status")).playing).toBe(true);
	}
	await fake("position?ms=97000&paused=1");
	await expect
		.poll(async () => {
			await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
			return (await (await page.request.get("/api/state")).json()).session?.progressMs;
		})
		.toBe(97000);
	await page.goto("/");
	await expect(page.getByText("1:37 gespeichert")).toBeVisible();
}

/** Where an element sits against the visible area above the tab bar. */
async function inFirstScreen(page: Page, selector: string): Promise<boolean> {
	return page.evaluate((sel) => {
		const bar = document.querySelector(".tabbar")?.getBoundingClientRect().top ?? innerHeight;
		const r = document.querySelector(sel)?.getBoundingClientRect();
		return !!r && r.top >= 0 && r.bottom <= bar;
	}, selector);
}

test.describe("mixtape on a touch phone", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("paused state reads at a glance; the swap takes three taps and sends nothing", async ({
		page,
	}) => {
		await pausedAt137(page);
		for (const sel of [
			".now-copy h2",
			".progress-labels",
			".session-status",
			".transport-main",
			".transport-keys",
		])
			expect(await inFirstScreen(page, sel), `${sel} in the first screen`).toBe(true);
		await expect(page.locator(".session-status")).toHaveText("Pausiert");
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);

		const before = await (await page.request.get("/api/state")).json();
		const mark = ((await (await fetch(`${FAKE}/status`)).json()) as { calls: number }).calls;

		await page.getByRole("button", { name: "Kassette wechseln" }).tap();
		const sheet = page.getByRole("dialog", { name: "Kassette wechseln" });
		await expect(sheet).toBeVisible();
		await expect(sheet.getByRole("button", { name: /^Indie & Gitarren/ })).toHaveAttribute(
			"aria-current",
			"true",
		);
		await sheet.getByRole("button", { name: /^Lange Autofahrt/ }).tap();
		await expect(sheet).toBeHidden();

		// Visibly inserted, not started: the words, the key, and the focus on that key.
		await expect(page.getByText("Eingelegt · noch nicht gestartet")).toBeVisible();
		const key = page.locator(".transport-main");
		await expect(key).toHaveAccessibleName("Wiedergabe starten");
		await expect(key).toBeFocused();
		expect(await inFirstScreen(page, ".transport-main")).toBe(true);
		// The spine counts the inserted tape; the song card says whose song and place it is.
		await expect(page.locator(".jcard__spine .counter .sr-only")).toHaveText(
			/^Lange Autofahrt: 0 von 600 Songs gehört$/,
		);
		await expect(page.locator(".jcard__from p")).toHaveText("Deine Stelle in Indie & Gitarren");
		await expect(page.locator(".player-state__line")).toHaveText(
			"„Wiedergabe starten“ spielt Lange Autofahrt. Die Stelle oben bleibt gespeichert.",
		);

		// Choosing is local: the saved place and Spotify are untouched until the start key.
		const after = await (await page.request.get("/api/state")).json();
		expect(after.session.stationId).toBe(before.session.stationId);
		expect(after.session.entryId).toBe(before.session.entryId);
		const sent = ((await (await fetch(`${FAKE}/calls?since=${mark}`)).json()) as { log: string[] })
			.log;
		expect(sent.filter((c) => /^(PUT|POST) \/v1\/me\/player\/(play|pause|next)/.test(c))).toEqual(
			[],
		);
	});

	test("every control on Jetzt and in the cases is a real touch target", async ({ page }) => {
		await pausedAt137(page);
		const small = async () =>
			page.evaluate(() =>
				[
					...document.querySelectorAll<HTMLElement>(
						".jcard button, .jcard select, dialog[open] button, .tabbar a",
					),
				]
					.filter((e) => e.offsetParent !== null || getComputedStyle(e).position === "fixed")
					.map((e) => ({
						name: e.getAttribute("aria-label") ?? e.textContent?.trim(),
						r: e.getBoundingClientRect(),
					}))
					.filter(({ r }) => r.width > 0 && (r.height < 44 || r.width < 44))
					.map(({ name, r }) => `${name}: ${Math.round(r.width)}x${Math.round(r.height)}`),
			);
		expect(await small()).toEqual([]);
		await page.getByRole("button", { name: "Kassette wechseln" }).tap();
		await expect(page.getByRole("dialog", { name: "Kassette wechseln" })).toBeVisible();
		expect(await small()).toEqual([]);
	});
});

test.describe("mixtape from the cassette page", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("another tape is inserted on Jetzt first, never started from its page", async ({ page }) => {
		await pausedAt137(page);
		const state = await (await page.request.get("/api/state")).json();
		const long = state.stations.find((s: { name: string }) => s.name === "Lange Autofahrt");
		const mark = ((await (await fetch(`${FAKE}/status`)).json()) as { calls: number }).calls;
		await page.goto(`/sender/${long.id}`);
		await expect(page.getByRole("button", { name: "Abspielen" })).toHaveCount(0);
		await page.getByRole("button", { name: "Einlegen", exact: true }).tap();
		await page.waitForURL((u) => u.pathname === "/");
		await expect(page.getByText("Eingelegt · noch nicht gestartet")).toBeVisible();
		await expect(page.locator(".transport-main")).toHaveAccessibleName("Wiedergabe starten");
		const sent = ((await (await fetch(`${FAKE}/calls?since=${mark}`)).json()) as { log: string[] })
			.log;
		expect(sent.filter((c) => /^(PUT|POST) \/v1\/me\/player\/play/.test(c))).toEqual([]);
	});
});

test.describe("mixtape on a small phone", () => {
	test.use({ viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true });

	test("the state and the key that acts on it stay above the tab bar", async ({ page }) => {
		await pausedAt137(page);
		expect(await inFirstScreen(page, ".session-status")).toBe(true);
		expect(await inFirstScreen(page, ".transport-main")).toBe(true);
		expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
		await page.getByRole("button", { name: "Kassette wechseln" }).tap();
		const sheet = page.getByRole("dialog", { name: "Kassette wechseln" });
		// The heading keeps its words whole; every case and "Neue Kassette" can be reached.
		const lines = await sheet
			.getByRole("heading", { name: "Kassette wechseln" })
			.evaluate((h) =>
				Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight)),
			);
		expect(lines).toBe(1);
		await sheet.getByRole("link", { name: "Neue Kassette" }).scrollIntoViewIfNeeded();
		await expect(sheet.getByRole("link", { name: "Neue Kassette" })).toBeInViewport();
	});
});

test.describe("mixtape by keyboard", () => {
	test.use({ viewport: { width: 390, height: 844 } });

	test("open, close, pick and start without a pointer", async ({ page }) => {
		await pausedAt137(page);
		const swap = page.getByRole("button", { name: "Kassette wechseln" });
		await swap.focus();
		await page.keyboard.press("Enter");
		const sheet = page.getByRole("dialog", { name: "Kassette wechseln" });
		await expect(sheet).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(sheet).toBeHidden();
		await expect(swap).toBeFocused();
		// Nothing was chosen: the paused tape is still the one in the bay.
		await expect(page.locator(".transport-main")).toHaveAccessibleName("Fortsetzen");

		await page.keyboard.press("Enter");
		await expect(sheet).toBeVisible();
		const pick = sheet.getByRole("button", { name: /^Lange Autofahrt/ });
		for (let i = 0; i < 8 && !(await pick.evaluate((e) => e === document.activeElement)); i++)
			await page.keyboard.press("Tab");
		await expect(pick).toBeFocused();
		await page.keyboard.press("Enter");
		const key = page.locator(".transport-main");
		await expect(key).toBeFocused();
		await expect(key).toHaveAccessibleName("Wiedergabe starten");
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled({
			timeout: 30000,
		});
		await expect.poll(async () => (await fake("status")).playing).toBe(true);
		const now = await (await page.request.get("/api/state")).json();
		const long = now.stations.find((s: { name: string }) => s.name === "Lange Autofahrt");
		expect(now.session.stationId).toBe(long.id);

		// Another tape inserted while this one plays: said plainly, the lamp still runs, one tap back to Pause.
		await page.getByRole("button", { name: "Kassette wechseln" }).click();
		await page
			.getByRole("dialog", { name: "Kassette wechseln" })
			.getByRole("button", { name: /^Indie & Gitarren/ })
			.click();
		await expect(page.locator(".jcard__from p")).toHaveText("Läuft noch: Lange Autofahrt");
		await expect(page.locator(".jcard__spine .led")).toHaveClass(/led--running/);
		await expect(page.locator(".player-state__line")).toContainText(
			"„Wiedergabe starten“ wechselt zu Indie & Gitarren",
		);
		await page.getByRole("button", { name: "Zurück zu Lange Autofahrt, Pause zeigen" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeFocused();
		await expect(page.locator(".jcard__from")).toHaveCount(0);
		await fake("pause");
	});
});

test.describe("Regel-Schalter und Spotify", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
	test("Hinweise, neutrale Taste und Quellen auf 390 px", async ({ page }) => {
		await pausedAt137(page);
		const state = await (await page.request.get("/api/state")).json();
		const assertNoOverflow = async () =>
			expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
		const link = async (type: string, id: string) => {
			const a = page.getByRole("link", { name: /^Auf Spotify öffnen/ }).first();
			await expect(a).toHaveAttribute("href", `https://open.spotify.com/${type}/${id}`);
			const box = await a.boundingBox();
			expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
			const contrast = await a.evaluate((element) => {
				const light = (rgb: string) => {
					const [r, g, b] = rgb
						.match(/\d+/g)!
						.map(Number)
						.map((c) => c / 255)
						.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
					return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
				};
				let bg = element;
				while (bg.parentElement && getComputedStyle(bg).backgroundColor === "rgba(0, 0, 0, 0)")
					bg = bg.parentElement;
				const x = light(getComputedStyle(element).color);
				const y = light(getComputedStyle(bg).backgroundColor);
				return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
			});
			expect(contrast).toBeGreaterThanOrEqual(4.5);
			await assertNoOverflow();
		};
		await expect(page.getByRole("button", { name: "Daumen hoch: Favorit" })).toBeVisible();
		await link(
			"track",
			state.session.queue.find((q: { entryId: string }) => q.entryId === state.session.entryId)
				.track.id,
		);
		await page.goto("/mehr");
		// Folded away under "App" while everything is allowed.
		const rules = page.locator("section[aria-labelledby=mehr-app] details#mehr-rules");
		const rows = rules.locator("li");
		await expect(rules.locator("summary")).toContainText("Alle 8 Funktionen freigegeben");
		await expect(rows.first()).toBeHidden();
		await rules.locator("summary").click();
		await expect(rows.first()).toBeVisible();
		await expect(rows).toHaveCount(8);
		await expect(rows.locator("svg")).toHaveCount(8);
		await expect(rows.filter({ hasText: "· An" })).toHaveCount(8);
		await assertNoOverflow();
		const blocked: string[] = [];
		page.on("request", (r) => {
			const path = new URL(r.url()).pathname;
			if (/^\/api\/(profile|remote|native|history\/(preview|listens))\b/.test(path))
				blocked.push(path);
		});
		await page.route("**/api/state*", async (route) => {
			const response = await route.fetch();
			const json = await response.json();
			await route.fulfill({
				response,
				json: {
					...json,
					compliance: {
						...json.compliance,
						ai: false,
						remote: false,
						ha_resume: false,
						native_ma_bridge: false,
						profile_import_plays: false,
						external_discovery: false,
						deezer_preview: false,
						favorite_heart: false,
					},
				},
			});
		});
		await page.goto("/mehr");
		await expect(rules.locator("summary")).toContainText("8 von 8 Funktionen ausgeschaltet");
		await expect(rows.first()).toBeVisible();
		await assertNoOverflow();
		await page.goto("/");
		const neutral = page.getByRole("button", { name: "Öfter spielen" });
		await expect(neutral).toBeVisible();
		await expect(neutral.locator(".lucide-heart")).toHaveCount(0);
		await expect(neutral).toHaveText("Öfter spielen");
		await expect(page.getByText(/allen Kassetten.*TrueShuffle Likes/)).toBeVisible();
		await page.screenshot({ path: "e2e/.artifacts/switches-now.png" });
		await assertNoOverflow();
		for (const [path, name] of [
			["fernbedienung", "Fernbedienung"],
			["profil", "Hörprofil"],
			["import", "Hörprofil"],
			["geraete", "Home Assistant"],
		] as const) {
			await page.goto(`/${path}`);
			await expect(
				page.getByText(new RegExp(`${name}.*Daten bleiben.*wieder einschalten`)),
			).toBeVisible();
			await assertNoOverflow();
		}
		await expect(page.getByText(/Music Assistant.*Daten bleiben/)).toBeVisible();
		await page.goto("/import");
		await page.locator('input[type="file"]').setInputFiles({
			name: "Streaming_History_Audio_test.json",
			mimeType: "application/json",
			buffer: Buffer.from(
				JSON.stringify([
					{
						ts: "2020-01-01T10:00:00Z",
						ms_played: 200000,
						spotify_track_uri: `spotify:track:${"T".repeat(22)}`,
						master_metadata_track_name: "Test",
						master_metadata_album_artist_name: "Test",
					},
				]),
			),
		});
		const accept = page.getByRole("checkbox", { name: /Nur Song-Summen/ });
		const submit = page.getByRole("button", { name: "Übernehmen", exact: true });
		// One line: the box, then its words beside it.
		expect(
			await accept.evaluate((box) => {
				const label = box.closest("label")!;
				return label.classList.contains("check") && getComputedStyle(box).width === "22px";
			}),
		).toBe(true);
		const imports: unknown[] = [];
		let refuse = true;
		await page.route("**/api/history/import", (route) => {
			if (refuse)
				return route.fulfill({
					status: 409,
					json: { error: { code: "confirm_totals", message: "Bitte neu bestätigen." } },
				});
			imports.push(route.request().postDataJSON());
			return route.fulfill({ json: { stored: 1, upload: "fixture" } });
		});
		await expect(accept).not.toBeChecked();
		await expect(submit).toBeDisabled();
		expect(imports).toEqual([]);
		await accept.check();
		await expect(submit).toBeEnabled();
		// Refused because a switch changed meanwhile: the page asks for the state that counts now.
		const fresh = page.waitForRequest((r) => new URL(r.url()).pathname === "/api/state");
		await submit.click();
		await fresh;
		await expect(page.getByText("Bitte neu bestätigen.")).toBeVisible();
		refuse = false;
		await submit.click();
		await expect(page.getByRole("heading", { name: /^Übernommen/ })).toBeVisible();
		expect(imports).toEqual([expect.objectContaining({ confirmTotalsOnly: true })]);
		await assertNoOverflow();
		await page.goto(`/sender/${state.session.stationId}`);
		await link(
			"playlist",
			state.stations.find((s: { id: number }) => s.id === state.session.stationId).playlistId,
		);
		// A key like the one beside it: no underlined text link inside it.
		const key = page.locator(".deck-hero__acts a.key.spotify-link");
		expect(
			await key.evaluate((a) => {
				const own = getComputedStyle(a);
				const other = getComputedStyle(a.parentElement!.querySelector(".key:not(.spotify-link)")!);
				return own.textDecorationLine === "none" && own.fontSize === other.fontSize;
			}),
		).toBe(true);
		await expect(
			page.getByText(/mehr von Künstlern, die du magst, und ihre neuen Veröffentlichungen\. Jeder/),
		).toBeVisible();
		await expect(page.getByText(/Last.fm.*Daten bleiben/)).toBeVisible();
		await expect(page.getByText(/KI.*Daten bleiben/)).toBeVisible();
		const id = "a".repeat(22);
		await page.route("**/api/history?*", (route) =>
			route.fulfill({
				json: [
					{
						...state.session.queue[0].track,
						id,
						playedAt: Date.now(),
						ignored: false,
						stationName: null,
					},
				],
			}),
		);
		await page.goto("/verlauf");
		await link("track", id);
		// Its own full line under the song, whole on the narrowest phone, named for its song.
		await page.setViewportSize({ width: 320, height: 640 });
		const own = page.getByRole("link", { name: /^Auf Spotify öffnen – „.+“ von / });
		expect((await own.boundingBox())!.height).toBeLessThan(48);
		await assertNoOverflow();
		await page.setViewportSize({ width: 390, height: 844 });
		const more = page.locator(".hist-row").getByRole("button", { name: "Öfter spielen" });
		await expect(more.locator(".lucide-heart")).toHaveCount(0);
		await expect(page.locator("#content").getByText(/Favorit/)).toHaveCount(0);
		await expect(page.getByText(/Hörproben.*Daten bleiben/)).toBeVisible();
		await expect(page.getByRole("button", { name: /Hörprobe/ })).toHaveCount(0);
		expect(blocked).toEqual([]);
		await page.screenshot({ path: "e2e/.artifacts/switches-history.png" });
		await page.unroute("**/api/state*");
		await page.goto("/");
		await expect(page.getByRole("button", { name: "Daumen hoch: Favorit" })).toBeVisible();
	});
});

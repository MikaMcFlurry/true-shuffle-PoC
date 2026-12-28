/**
 * One listener's story, start to finish, against the real Worker and the
 * Spotify stand-in (synthetic demo library, see e2e/fake-server.ts).
 */

import { type BrowserContext, expect, type Page, type Route, test } from "@playwright/test";
import type { SpotifyUsageReport, SpotifyUsageTotals } from "../src/shared/spotify-usage";

/** The release notice (e2e/release-notes.spec.ts) is closed the normal way, by its own key, wherever it opens. */
function acknowledgeRelease(context: BrowserContext): void {
	const handle = (p: Page) =>
		void p.addLocatorHandler(p.getByRole("dialog", { name: /^Neu in Version / }), (d) =>
			d.getByRole("button", { name: "Verstanden" }).click(),
		);
	for (const p of context.pages()) handle(p);
	context.on("page", handle);
}
test.beforeEach(({ context }) => acknowledgeRelease(context));

const FAKE = "http://127.0.0.1:8788/__control";

interface FakeStatus {
	current: string | null;
	context: string | null;
	playing: boolean;
	shuffle: boolean;
}

async function fake(action: string): Promise<FakeStatus> {
	const res = await fetch(`${FAKE}/${action}`);
	return (await res.json()) as FakeStatus;
}

async function signIn(page: Page): Promise<void> {
	await page.goto("/");
	await page.getByRole("link", { name: "Mit Spotify anmelden" }).click();
}

/** No sideways scrolling, and every control says what it does. */
async function checkPage(page: Page, where: string): Promise<void> {
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - window.innerWidth,
	);
	expect(overflow, `${where}: horizontal overflow`).toBeLessThanOrEqual(0);
	const unnamed = await page.evaluate(() =>
		[...document.querySelectorAll("button, a[href], input, select")]
			.filter((el) => {
				const h = el as HTMLElement;
				if (h.offsetParent === null && getComputedStyle(h).position !== "fixed") return false;
				const label =
					h.getAttribute("aria-label") ??
					(h.id ? document.querySelector(`label[for="${h.id}"]`)?.textContent : null) ??
					h.closest("label")?.textContent ??
					h.textContent;
				return !label?.trim();
			})
			.map((el) => el.outerHTML.slice(0, 120)),
	);
	expect(unnamed, `${where}: controls without a name`).toEqual([]);
}

/** Nothing sticks out of the box it sits in, where a clipping box would cut it off. */
async function checkContained(page: Page, where: string): Promise<void> {
	const out = await page.evaluate(() =>
		[...document.querySelectorAll("body *")]
			.filter((el) => {
				const p = el.parentElement;
				if (!p || el.closest("svg")) return false;
				const cs = getComputedStyle(el);
				// Placed or turned on purpose (lamps, needles, knob caps): not flow content.
				if (cs.position === "absolute" || cs.position === "fixed" || cs.transform !== "none")
					return false;
				const r = el.getBoundingClientRect();
				const pr = p.getBoundingClientRect();
				if (r.width === 0 || pr.width === 0) return false;
				return r.right > pr.right + 1 || r.left < pr.left - 1;
			})
			.map((el) => `${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""}`),
	);
	expect(out, `${where}: wider than its box`).toEqual([]);
}

/** No words cut off: text that does not fit wraps; it is never clipped or ended with "…". */
async function checkText(page: Page, where: string): Promise<void> {
	const cut = await page.evaluate(() =>
		[...document.querySelectorAll("body *")]
			.filter((el) => {
				const h = el as HTMLElement;
				if (![...h.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim())) return false;
				const cs = getComputedStyle(h);
				if (h.offsetParent === null && cs.position !== "fixed") return false;
				// Visually hidden text for screen readers is 1 px on purpose.
				if (h.clientWidth <= 2) return false;
				if (cs.overflowX === "visible" && cs.overflowY === "visible") return false;
				return h.scrollWidth > h.clientWidth + 1 || h.scrollHeight > h.clientHeight + 2;
			})
			.map((el) => `${el.getAttribute("class") ?? el.tagName}: ${el.textContent?.trim()}`),
	);
	expect(cut, `${where}: text cut off`).toEqual([]);
}

/** Pages whose explanations arrive after the heading: wait for them. */
const EXPLAINED: Record<string, RegExp> = {
	"/suchlauf": /Zugriff wird beim Einlesen geprüft/,
	"/sender/neu": /Zugriff wird beim Einlesen geprüft/,
	"/geraete": /Das gerade aktive Gerät, sonst dein Handy/,
};

/**
 * The selection page against the local Worker, with requests held or failed
 * on purpose (never a made-up answer): a synthetic two-song import, and a page
 * whose reload failed so that "Neu laden" is offered.
 */
async function selectionRace(page: Page) {
	await signIn(page);
	const ids = ["T000000000000000000000", "T000000000000000000001"];
	const post = (url: string, data: unknown) =>
		page.request.post(url, { headers: { "x-ts": "1" }, data });
	const selection = async () =>
		(await (await page.request.get("/api/history/selection")).json()) as {
			revision: number;
			commit: number;
			selection: { enabled: boolean; rules: { id?: string }[] };
			dataset: { hasImport: boolean; key: string };
		};
	const at = Date.parse("2024-03-01T12:00:00Z");
	/** Stores the synthetic import (replacing one stored), as another tab would. */
	const importSynthetic = async () => {
		const old = await selection();
		if (old.dataset.hasImport) await post("/api/history/delete", { dataset: old.dataset.key });
		const start = ((await (await post("/api/history/begin", {})).json()) as { start: number })
			.start;
		const totals = (await (
			await post("/api/history/import", {
				start,
				rows: ids.map((id) => [id, 2, 0, at, 0, 2]),
				part: 0,
				parts: 1,
			})
		).json()) as { upload: string };
		const first = (await (
			await post("/api/history/listens", {
				importId: totals.upload,
				part: 0,
				parts: 2,
				tracks: 2,
				kind: "tracks",
				data: ids.map((id, i) => [
					id,
					i ? "Beta" : "Alpha",
					`Artist ${i ? "Beta" : "Alpha"}`,
					"Synthetic",
				]),
			})
		).json()) as { upload: string };
		await post("/api/history/listens", {
			upload: first.upload,
			part: 1,
			parts: 2,
			tracks: 2,
			kind: "rows",
			data: [at / 1000, at / 1000 + 1].flatMap((t) => ids.map((_, i) => [t, i, 200_000, 132, 0])),
		});
	};
	const exclude = (name: string) =>
		page.getByRole("button", { name: `Ausschließen: ${name}`, exact: true });
	/** The synthetic import, nothing left out, then the page opened fresh. */
	const fresh = async () => {
		await importSynthetic();
		const now = await selection();
		await post("/api/history/selection", {
			baseRevision: now.revision,
			enabled: true,
			rules: [],
			dataset: now.dataset.key,
		});
		await page.goto("/auswahl");
		await expect(exclude("Alpha")).toBeEnabled();
	};
	const ui = {
		takeOver: page.getByRole("button", { name: "Auswahl übernehmen" }),
		computing: page.getByRole("button", { name: "Wird berechnet …" }),
		discard: page.getByRole("button", { name: "Entwurf verwerfen" }),
		rules: page.locator(".selection__rules"),
		applied: page.getByRole("status").filter({ hasText: /Übernommen \(Stand/ }),
		switchOff: page.getByRole("button", { name: "Import ausschalten", exact: true }),
		switchOn: page.getByRole("button", { name: "Import wieder einschalten", exact: true }),
		inForce: page.locator(".notice", { hasText: "Jetzt in Kraft" }).first(),
		openDelete: page.getByRole("button", { name: "Import löschen …", exact: true }),
		confirm: page.getByRole("button", { name: "Endgültig löschen", exact: true }),
		deleted: page.getByRole("status").filter({ hasText: "Import gelöscht" }),
		noImport: page.getByText("Kein Import gespeichert.", { exact: false }),
		loadFailed: page.getByRole("alert").filter({ hasText: "ließ sich nicht laden" }),
		reload: page.getByRole("button", { name: "Neu laden" }),
	};
	const gate = () => {
		let open = () => {};
		const shut = new Promise<void>((r) => {
			open = r;
		});
		return { open, shut };
	};
	const failure = (message: string) => ({
		status: 503,
		contentType: "application/json",
		body: JSON.stringify({ error: { code: "busy", message } }),
	});
	// Loads of the page go to the local Worker unless a step is queued for the next one.
	const loads: ((route: Route) => Promise<void>)[] = [];
	await page.route(/\/api\/history\/selection$/, (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const step = loads.shift();
		return step ? step(route) : route.fallback();
	});
	/** The next load fails with `message` once `after` is open. */
	const failLoad = (message: string, after?: Promise<void>) => {
		loads.push(async (route) => {
			if (after) await after;
			await route.fulfill(failure(message));
		});
	};
	/** The next load is answered by the Worker at once and delivered once `after` is open. */
	const holdLoad = (after: Promise<void>) => {
		let answered = () => {};
		const read = new Promise<void>((r) => {
			answered = r;
		});
		loads.push(async (route) => {
			const response = await route.fetch();
			answered();
			await after;
			await route.fulfill({ response });
		});
		return read;
	};
	/**
	 * A change (POST to `path`) reaches the Worker only once `after` is open
	 * (`commitFirst`: at once, its answer held until then); its real answer is
	 * passed on — or, with `outcome`, it never reaches the Worker and fails so.
	 */
	const holdChange = async (
		path: RegExp,
		after: Promise<void>,
		opts: { commitFirst?: boolean; outcome?: "503" | "offline" } = {},
	) => {
		let reached = () => {};
		const sent = new Promise<void>((r) => {
			reached = r;
		});
		const handler = async (route: Route) => {
			if (route.request().method() !== "POST") return route.fallback();
			if (opts.outcome) {
				reached();
				await after;
				return opts.outcome === "offline"
					? route.abort("internetdisconnected")
					: route.fulfill(failure("Gerade nicht erreichbar."));
			}
			if (opts.commitFirst) {
				const response = await route.fetch();
				reached();
				await after;
				return route.fulfill({ response });
			}
			reached();
			await after;
			await route.fulfill({ response: await route.fetch() });
		};
		await page.route(path, handler);
		return { sent, done: () => page.unroute(path, handler) };
	};
	/** A deletion refused, then its reload failed: the page offers "Neu laden". */
	const failedReload = async () => {
		const refuse = (route: Route) => route.fulfill(failure("Löschen gerade nicht möglich."));
		await page.route(/\/api\/history\/delete$/, refuse);
		failLoad("Laden gerade nicht möglich.");
		if (await ui.confirm.isHidden()) await ui.openDelete.click();
		await ui.confirm.click();
		await expect(page.getByRole("alert").filter({ hasText: "Nicht gelöscht" })).toBeVisible();
		await expect(ui.loadFailed).toContainText("Laden gerade nicht möglich.");
		await page.unroute(/\/api\/history\/delete$/, refuse);
		expect((await selection()).dataset.hasImport).toBe(true);
	};
	/**
	 * While a change is held before the Worker: one reload read by the Worker at
	 * once but delivered only when the returned gate opens, then one passing —
	 * both read the state before the change, and the page shows the second.
	 */
	const readBeforeChange = async () => {
		const late = gate();
		const read = holdLoad(late.shut);
		await ui.reload.click();
		await read;
		await ui.reload.click();
		await expect(ui.loadFailed).toHaveCount(0);
		return late;
	};
	return {
		ids,
		post,
		selection,
		importSynthetic,
		exclude,
		fresh,
		ui,
		gate,
		failLoad,
		holdLoad,
		holdChange,
		failedReload,
		readBeforeChange,
	};
}

test.describe.configure({ mode: "serial" });

test.describe("a listener's day", () => {
	test.use({ viewport: { width: 390, height: 844 } });

	test("shows signed-out users as online after a normal authentication response", async ({
		page,
	}) => {
		const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/state");
		await page.goto("/");
		expect((await response).status()).toBe(401);
		await expect(page.getByRole("link", { name: "Mit Spotify anmelden" })).toBeVisible();
		await expect(
			page.getByText("Der letzte Stand bleibt sichtbar.", { exact: false }),
		).toBeHidden();
	});

	test("signs in with Spotify and saves playlists as stations", async ({ page }) => {
		await signIn(page);
		await expect(page.getByText("Wähle, welche Playlists Kassetten werden")).toBeVisible();
		await checkPage(page, "Sendersuchlauf");
		// Ownership alone does not establish whether Spotify will share the items.
		await expect(
			page.getByRole("checkbox", { name: /Today's Top Hits.*Zugriff wird beim Einlesen geprüft/ }),
		).toBeEnabled();
		await page.getByRole("checkbox", { name: /Indie & Gitarren/ }).check();
		await page.getByRole("checkbox", { name: /Lange Autofahrt/ }).check();
		await page.getByRole("button", { name: "2 Kassetten anlegen" }).click();

		// Home: the automatic "Alles" plus the two stations, ready once imported.
		for (const name of ["Alles", "Indie & Gitarren", "Lange Autofahrt"]) {
			await expect(page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeEnabled({
				timeout: 60_000,
			});
		}
		await checkPage(page, "home");
	});

	test("starts a station in Spotify, in true-shuffle's order", async ({ page }) => {
		await signIn(page);
		await page.getByRole("button", { name: /^Indie & Gitarren/ }).click();
		await page.getByRole("button", { name: "Wiedergabe starten" }).click();
		const display = page.locator(".player");
		await expect(page.locator(".station-actions")).toContainText("Indie & Gitarren");
		await expect(page.locator(".promise")).toContainText("Deine Stelle bleibt");
		await expect(display).toContainText("Läuft auf Mikas iPhone");
		await expect(page.locator(".session-status")).toHaveText("Spielt");

		const s = await fake("status");
		expect(s.playing).toBe(true);
		expect(s.shuffle).toBe(false);
		expect(s.context).toMatch(/^spotify:playlist:/);
		// Playing now: a tap opens the station instead of starting it over.
		const tile = page.getByRole("link", { name: "Indie & Gitarren: Mix und Regeln" });
		await expect(tile).toBeVisible();
		await tile.click();
		await expect(page.getByRole("heading", { name: "Indie & Gitarren", level: 1 })).toBeVisible();
		await expect(page.getByText("Läuft gerade").first()).toBeVisible();
		expect((await fake("status")).playing).toBe(true);
	});

	test("counts song time locally without additional API requests", async ({ page }) => {
		await signIn(page);
		const progress = page.getByRole("progressbar", { name: "Geschätzte Songposition" });
		await expect(progress).toBeVisible();
		const before = await progress.evaluate((el) => (el as HTMLProgressElement).value);
		let calls = 0;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname.startsWith("/api/")) calls++;
		});
		await expect
			.poll(
				async () => (await progress.evaluate((el) => (el as HTMLProgressElement).value)) - before,
			)
			.toBeGreaterThanOrEqual(1000);
		expect(calls).toBe(0);
		await expect(page.locator(".progress-labels")).not.toContainText("gespeichert");
	});

	test("skips and bans a song from the transport keys", async ({ page }) => {
		await signIn(page);
		const song = page.locator(".now-copy h2");
		await expect(song).not.toBeEmpty();
		const first = (await fake("status")).current;
		expect(first).not.toBeNull();

		await page.getByRole("button", { name: "Weiter: Nächster Song" }).click();
		await expect(page.getByRole("button", { name: "Weiter: Nächster Song" })).toBeEnabled();
		// Synthetic tracks reuse titles; Spotify track identity must change.
		await expect.poll(async () => (await fake("status")).current).not.toBe(first);

		const before = (await fake("status")).current;
		await page.getByRole("button", { name: "Daumen runter: diesen Song nie wieder" }).click();
		await expect(page.getByText("Kommt nie wieder")).toBeVisible();
		await expect.poll(async () => (await fake("status")).current).not.toBe(before);
	});

	test("shows the station with its round, mix and next songs", async ({ page }) => {
		await signIn(page);
		// Every cassette is set up from the shelf (Kassetten).
		await page.getByRole("link", { name: "Kassetten" }).click();
		await page.getByRole("link", { name: "Indie & Gitarren einstellen" }).click();
		await expect(page.getByRole("heading", { name: "Indie & Gitarren", level: 1 })).toBeVisible();
		const panel = page.locator(".page");
		await expect(panel.getByText(/von 400 Songs gehört/).first()).toBeVisible();
		// Song rows only: each row also holds its own list of tags.
		const next = page
			.getByRole("region", { name: "Als Nächstes" })
			.getByRole("listitem")
			.filter({ has: page.getByRole("button", { name: / bewerten$/ }) });
		await expect(next.first()).toBeVisible();
		await checkPage(page, "station");

		// On the sheet the mix is printed as the knob's three positions to choose from.
		await page.getByRole("radio", { name: "Vertraut" }).check();
		await expect(page.getByText(/50 % ungehört/)).toBeVisible();
		await page.getByRole("radio", { name: "Entdecker" }).check();
		await expect(page.getByText(/60 % ungehört/)).toBeVisible();
		// Stepless: any value between the presets, with the shares printed below.
		await page.getByRole("slider", { name: /Genau einstellen/ }).fill("40");
		await expect(page.getByText(/62 % ungehört/)).toBeVisible();
		await expect(page.getByText("Eigene Mischung zwischen den Stufen.")).toBeVisible();
		await page.getByRole("radio", { name: "Entdecker" }).check();
		await expect(page.getByText(/60 % ungehört/)).toBeVisible();

		// Rated afterwards, not only while it plays: a song further down the list.
		const third = next.nth(2);
		await third.getByRole("button", { name: / bewerten$/ }).click();
		const sheet = page.getByRole("dialog");
		await expect(sheet).toBeVisible();
		await sheet.getByRole("button", { name: "Daumen runter: nie wieder" }).click();
		await expect(sheet).toBeHidden();
		await expect(third.getByRole("img", { name: "Kommt nie wieder" })).toBeVisible();
	});

	test("the favourite share keeps every step, also past 60 % and when a save fails", async ({
		page,
	}) => {
		await signIn(page);
		const st = (await (await page.request.get("/api/state")).json()) as {
			stations: { id: number; name: string }[];
		};
		const sid = st.stations.find((x) => x.name === "Indie & Gitarren")!.id;
		const rulesNow = async () =>
			(
				(await (await page.request.get(`/api/stations/${sid}`)).json()) as {
					rules: { favoriteShare: number | null };
				}
			).rules.favoriteShare;
		const setShare = (v: number | null) =>
			page.request.patch(`/api/stations/${sid}`, {
				headers: { "x-ts": "1" },
				data: { rules: { favoriteShare: v } },
			});

		// Two quick key steps while each save takes over a second: 37 → 38 → 39.
		await setShare(0.37);
		const bodies: unknown[] = [];
		await page.route(`**/api/stations/${sid}`, async (route) => {
			if (route.request().method() !== "PATCH") return route.fallback();
			bodies.push(
				(route.request().postDataJSON() as { rules: { favoriteShare: number } }).rules
					.favoriteShare,
			);
			await new Promise((r) => setTimeout(r, 1200));
			await route.fallback();
		});
		await page.goto(`/sender/${sid}`);
		await page.locator("summary", { hasText: "Erweitert" }).click();
		const slider = page.getByRole("slider", { name: /Fester Anteil/ });
		await expect(page.locator(".fine__label", { hasText: "Fester Anteil" })).toContainText("37 %");
		await slider.focus();
		await page.keyboard.press("ArrowRight");
		await page.waitForTimeout(30);
		await page.keyboard.press("ArrowRight");
		await expect(page.locator(".fine__label", { hasText: "Fester Anteil" })).toContainText("39 %");
		await expect.poll(rulesNow, { timeout: 15_000 }).toBe(0.39);
		expect(bodies).toEqual([0.38, 0.39]);
		await page.waitForTimeout(500);
		await expect(page.locator(".fine__label", { hasText: "Fester Anteil" })).toContainText("39 %");
		await page.unroute(`**/api/stations/${sid}`);

		// A share above 60 % from before: shown as it is, one step down is 84.
		await setShare(0.85);
		await page.reload();
		await page.locator("summary", { hasText: "Erweitert" }).click();
		await expect(page.locator(".fine__label", { hasText: "Fester Anteil" })).toContainText("85 %");
		await expect(slider).toHaveValue("85");
		await slider.focus();
		await page.keyboard.press("ArrowLeft");
		await expect.poll(rulesNow).toBe(0.84);

		// A refused save: the page goes back to what is stored.
		await page.route(`**/api/stations/${sid}`, (route) =>
			route.request().method() === "PATCH"
				? route.fulfill({ status: 500, json: { error: { code: "x", message: "kaputt" } } })
				: route.fallback(),
		);
		await page.keyboard.press("ArrowLeft");
		await expect(page.getByText(/Nicht gespeichert/)).toBeVisible();
		await expect(page.locator(".fine__label", { hasText: "Fester Anteil" })).toContainText("84 %");
		await page.unroute(`**/api/stations/${sid}`);
		expect(await rulesNow()).toBe(0.84);
		await setShare(null);
	});

	test("guest mode keeps someone else's music out of the memory", async ({ page }) => {
		await signIn(page);
		await page.getByRole("link", { name: "Mehr" }).click();
		await checkPage(page, "menu");
		await page.getByRole("switch", { name: /Gast-Modus/ }).check();
		await expect(page.getByText(/Gast-Modus an/)).toBeVisible();
		await page.getByRole("link", { name: "Jetzt" }).click();
		await expect(page.locator(".player-heading").getByText(/Gast-Modus/)).toBeVisible();

		await page.getByRole("link", { name: "Mehr" }).click();
		await page.getByRole("switch", { name: /Gast-Modus/ }).uncheck();
		await expect(page.getByText(/Gast-Modus aus/)).toBeVisible();
	});

	test("a device can count as guest for good, and back", async ({ page }) => {
		await signIn(page);
		await page.goto("/geraete");
		const section = page.getByRole("region", { name: "Immer im Gast-Modus" });
		const sw = section.getByRole("switch").first();
		await expect(sw).toBeVisible();
		const name = (await section.locator(".row__title").first().textContent())!.trim();
		await sw.check();
		await expect(page.getByText(`„${name}“ zählt ab jetzt nie mit.`)).toBeVisible();
		await expect(sw).toBeChecked();
		await checkPage(page, "devices with a guest device");
		await sw.uncheck();
		await expect(page.getByText(`„${name}“ zählt wieder mit.`)).toBeVisible();
		await expect(sw).not.toBeChecked();
	});

	test("a personal key likes the playing song from Siri or a widget", async ({ page }) => {
		await signIn(page);
		await page.getByRole("link", { name: "Mehr" }).click();
		await page.getByRole("link", { name: /Fernbedienung/ }).click();
		await expect(page.getByRole("heading", { name: "Fernbedienung", level: 1 })).toBeVisible();
		await page.getByRole("button", { name: "Schlüssel erstellen" }).click();
		const field = page.getByRole("textbox", { name: "Dein Schlüssel" });
		await expect(field).toHaveValue(/^Bearer tsr_/);
		await checkPage(page, "/fernbedienung");
		const key = (await field.inputValue()).replace(/^Bearer /, "");

		// A Shortcut sends a POST with the key; nothing else gets in.
		const bad = await page.request.post("/remote/like", {
			headers: { authorization: "Bearer tsr_made-up" },
		});
		expect(bad.status()).toBe(401);
		expect(await bad.text()).toMatch(/Kein gültiger Schlüssel/);
		const res = await page.request.post("/remote/like", {
			headers: { authorization: `Bearer ${key}` },
		});
		expect(res.status()).toBe(200);
		expect(res.headers()["content-type"]).toMatch(/^text\/plain/);
		expect(await res.text()).toMatch(/ist jetzt Favorit\.$/);

		// P14: the three Shortcuts the owner uses ("Favorit", "Nie wieder",
		// "Weiter") keep their exact URL, method, header and spoken answers.
		const before = (await fake("status")).current;
		const never = await page.request.post("/remote/dislike", {
			headers: { authorization: `bearer ${key}` },
		});
		expect(never.status()).toBe(200);
		expect(await never.text()).toMatch(/kommt nie wieder\. Nächster Song\.$/);
		await expect.poll(async () => (await fake("status")).current).not.toBe(before);
		const skipped = (await fake("status")).current;
		const next = await page.request.post("/remote/skip", {
			headers: { authorization: `Bearer ${key}` },
		});
		expect(next.status()).toBe(200);
		expect(await next.text()).toBe("Nächster Song.");
		await expect.poll(async () => (await fake("status")).current).not.toBe(skipped);
		expect((await page.request.get("/remote/skip")).status()).toBe(405);
		expect(
			(
				await page.request.post("/remote/play", { headers: { authorization: `Bearer ${key}` } })
			).status(),
		).toBe(404);
		expect((await page.request.post("/remote/like")).status()).toBe(401);

		// A new key ends the old one.
		await page.getByRole("button", { name: "Neuer Schlüssel" }).click();
		await page.getByRole("button", { name: "Neu erstellen" }).click();
		await expect(field).not.toHaveValue(key);
		const old = await page.request.post("/remote/skip", {
			headers: { authorization: `Bearer ${key}` },
		});
		expect(old.status()).toBe(401);
	});

	test("an imported history becomes a Hörprofil for any period, with hours, months and top artists", async ({
		page,
	}) => {
		await signIn(page);
		await page.goto("/import");
		const plays = Array.from({ length: 40 }, (_, i) => ({
			ts: new Date(Date.UTC(2024, i % 12, 1 + (i % 27), 7 + (i % 14))).toISOString(),
			ms_played: 180_000,
			spotify_track_uri: `spotify:track:${String(i % 9).padStart(22, "Q")}`,
			master_metadata_track_name: `Alter Song ${i % 9}`,
			master_metadata_album_artist_name: i % 3 === 0 ? "Glasfabrik" : "Nachtbus",
		}));
		await page.locator('input[type="file"]').setInputFiles({
			name: "Streaming_History_Audio_2024.json",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify(plays)),
		});
		await page.getByRole("button", { name: "Übernehmen" }).click();
		await page.getByRole("link", { name: "Dein Hörprofil ansehen" }).click();
		await expect(page.getByRole("heading", { name: "Dein Hörprofil", level: 1 })).toBeVisible();
		// The last 30 days: none of the 2024 plays.
		await expect(page.getByRole("radio", { name: "30 Tage" })).toBeChecked();
		await expect(page.locator(".profile__source")).toContainText(
			"aus deinem importierten Spotify-Verlauf",
		);
		await page.getByRole("radio", { name: "Alles" }).check();
		await expect(page.locator(".figure--hero")).toContainText("2 Stunden");
		await expect(page.locator(".figure--hero")).toContainText("so lange lief sie wirklich");
		await expect(page.getByRole("region", { name: "Am meisten gehört" })).toContainText("Nachtbus");
		await expect(page.getByRole("region", { name: "Im Verlauf" })).toBeVisible();
		// Every value the charts draw can be read as a table: 24 hours by 7 days, every month.
		for (const t of await page.getByText("Als Tabelle").all()) await t.click();
		const week = page.getByRole("table", { name: /Uhrzeit .* Wochentag/ });
		await expect(week.getByRole("columnheader")).toHaveCount(8);
		await expect(week.locator("tbody tr")).toHaveCount(24);
		await expect(week.locator("tbody td")).toHaveCount(168);
		const perDay = await week.locator("tfoot td").allInnerTexts();
		expect(perDay.reduce((sum, v) => sum + Number(v), 0)).toBe(40);
		const months = page.getByRole("table", { name: "Hören pro Monat" });
		await expect(months.locator("tbody tr")).toHaveCount(12);
		await expect(months.getByRole("row", { name: /Januar 2024/ })).toHaveText(
			/Januar 2024\s*0,2\s*4/,
		);
		await checkPage(page, "Hörprofil");
		// The year in review, and a range of one's own.
		await page.getByRole("radio", { name: "2024" }).check();
		await expect(page.locator(".figure--hero")).toContainText("im Jahr 2024");
		await expect(page.getByRole("region", { name: "Am meisten gehört" })).toContainText("Nachtbus");
		await page.getByRole("radio", { name: "Eigener" }).check();
		await page.getByLabel("Von").fill("2024-03-01");
		await page.getByLabel("Bis").fill("2024-03-31");
		await page.getByRole("button", { name: "Anzeigen" }).click();
		await expect(page.locator(".figure--hero")).toContainText("vom 1. März 2024 bis 31. März 2024");
		await expect(page.locator(".figure").nth(1)).toContainText(/^\s*\d+\s*Songs gehört/);
		await checkPage(page, "Hörprofil, eigener Zeitraum");
	});

	test("an export from after the first sign-in says there is nothing new to take", async ({
		page,
	}) => {
		await signIn(page);
		await page.goto("/import");
		const sent: string[] = [];
		page.on("request", (r) => {
			if (/\/api\/history\/(import|listens)/.test(r.url())) sent.push(r.url());
		});
		// Every play lies after the cutoff fixed at the first sign-in: outside the import's
		// weighting, whether or not true-shuffle saw it live.
		const soon = Date.now() + 5 * 60_000;
		const plays = Array.from({ length: 6 }, (_, i) => ({
			ts: new Date(soon + i * 200_000).toISOString(),
			ms_played: 180_000,
			spotify_track_uri: `spotify:track:${String(i).padStart(22, "R")}`,
			master_metadata_track_name: `Neuer Song ${i}`,
			master_metadata_album_artist_name: "Nachtbus",
		}));
		await page.locator('input[type="file"]').setInputFiles({
			name: "Streaming_History_Audio_2026.json",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify(plays)),
		});
		await expect(page.getByRole("alert")).toContainText(
			"außerhalb der aktuellen Import-Gewichtung und werden deshalb nicht übernommen",
		);
		await expect(page.getByRole("alert")).not.toContainText("selbst gezählt");
		await expect(page.getByRole("button", { name: "Übernehmen" })).toHaveCount(0);
		expect(sent).toEqual([]);
	});

	test("a Hörprofil that could not be saved says so and is sent again alone", async ({ page }) => {
		await signIn(page);
		await page.goto("/import");
		const imports: string[] = [];
		page.on("request", (r) => {
			if (r.url().includes("/api/history/import")) imports.push(r.url());
		});
		let refuse = true;
		await page.route(/\/api\/history\/listens$/, (route) => {
			if (!refuse) return route.continue();
			refuse = false;
			return route.fulfill({
				status: 503,
				contentType: "application/json",
				body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
			});
		});
		const plays = Array.from({ length: 12 }, (_, i) => ({
			ts: new Date(Date.UTC(2023, i, 3, 20)).toISOString(),
			ms_played: 200_000,
			spotify_track_uri: `spotify:track:${String(i % 4).padStart(22, "S")}`,
			master_metadata_track_name: `Alter Song ${i % 4}`,
			master_metadata_album_artist_name: "Glasfabrik",
		}));
		await page.locator('input[type="file"]').setInputFiles({
			name: "Streaming_History_Audio_2023.json",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify(plays)),
		});
		await page.getByRole("button", { name: "Übernehmen" }).click();
		await expect(
			page.getByRole("heading", { name: "Übernommen. Das ist jetzt anders:" }),
		).toBeVisible();
		await expect(page.getByRole("alert")).toContainText(
			"Das Hörprofil wurde nicht gespeichert: Gerade nicht erreichbar.",
		);
		await expect(page.getByRole("link", { name: "Dein Hörprofil ansehen" })).toHaveCount(0);
		expect(imports).toHaveLength(1);
		await page.getByRole("button", { name: "Hörprofil erneut speichern" }).click();
		await page.getByRole("link", { name: "Dein Hörprofil ansehen" }).click();
		await page.getByRole("radio", { name: "Alles" }).check();
		await expect(page.getByRole("region", { name: "Am meisten gehört" })).toContainText(
			"Glasfabrik",
		);
		expect(imports).toHaveLength(1);
	});

	test("the imported history can be looked through, narrowed, switched off and deleted", async ({
		page,
	}) => {
		await signIn(page);
		await page.goto("/import");
		// Synthetic plays: one artist's songs in 2022 and 2023, another's in 2022.
		const at = (y: number, i: number) => new Date(Date.UTC(y, i % 12, 2 + i, 18)).toISOString();
		const song = (n: string, artist: string, ts: string) => ({
			ts,
			ms_played: 200_000,
			spotify_track_uri: `spotify:track:${n.padStart(22, "W")}`,
			master_metadata_track_name: `Auswahl ${n}`,
			master_metadata_album_artist_name: artist,
		});
		const plays = [
			...Array.from({ length: 6 }, (_, i) => song("1", "Probeband Ost", at(2022, i))),
			...Array.from({ length: 4 }, (_, i) => song("2", "Probeband West", at(2022, i + 6))),
			...Array.from({ length: 2 }, (_, i) => song("3", "Probeband Ost", at(2023, i))),
			// Under 30 seconds and not skipped: kept, shown, counted for nothing.
			{ ...song("4", "Kiesel", at(2023, 5)), ms_played: 4000 },
		];
		await page.locator('input[type="file"]').setInputFiles({
			name: "Streaming_History_Audio_2022.json",
			mimeType: "application/json",
			buffer: Buffer.from(JSON.stringify(plays)),
		});
		await page.getByRole("button", { name: "Übernehmen" }).click();
		await expect(page.getByRole("link", { name: "Dein Hörprofil ansehen" })).toBeVisible();
		const api = async () =>
			(await (await page.request.get("/api/history/selection")).json()) as {
				revision: number;
				selection: { enabled: boolean; rules: unknown[] };
				counts: { plays: number; includedPlays: number } | null;
				dataset: { hasImport: boolean; key: string };
			};

		await page.goto("/mehr");
		await page.getByRole("link", { name: /Hörverlauf auswählen/ }).click();
		await expect(
			page.getByRole("heading", { name: "Hörverlauf auswählen", level: 1 }),
		).toBeVisible();
		await expect(page.getByText("12 von 12 Wiedergaben zählen").first()).toBeVisible();
		await expect(page.getByText(/1 Wiedergabe kürzer als 30 Sekunden/)).toBeVisible();
		await checkPage(page, "Auswahl");

		// Looking: a search and a grouping change nothing.
		await page.getByLabel("Song, Künstler oder Album").fill("Probeband Ost");
		await page.getByLabel("Gruppieren").selectOption("artist");
		const row = page.locator(".selection__item", { hasText: "Probeband Ost" });
		await expect(row).toContainText("zählt");
		await expect(row).toContainText("8 von 8 Wiedergaben");
		expect((await api()).revision).toBe(0);

		// Drafting: a preview of the new draft that fails leaves nothing to take over.
		let failPreview = true;
		await page.route(/\/api\/history\/selection\/preview$/, (route) =>
			failPreview
				? route.fulfill({
						status: 503,
						contentType: "application/json",
						body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
					})
				: route.continue(),
		);
		await page.getByRole("button", { name: "Ausschließen: Probeband Ost" }).click();
		await expect(page.getByText("Künstler „Probeband Ost“ ausgeschlossen")).toBeVisible();
		await expect(
			page.getByRole("alert").filter({ hasText: "Zählen nicht möglich: Gerade nicht erreichbar." }),
		).toBeVisible();
		await expect(page.locator(".notice", { hasText: "Mit deinem Entwurf:" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Auswahl übernehmen" })).toBeDisabled();
		// The preview works again (a new look of the same draft): now it can be taken over.
		failPreview = false;
		await page.getByLabel("Sortieren").selectOption("name");
		await expect(page.getByRole("button", { name: "Auswahl übernehmen" })).toBeEnabled();

		// Answers in reverse order: the newest search stays on screen.
		let release = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let seenFirst = () => {};
		const seen = new Promise<void>((r) => {
			seenFirst = r;
		});
		await page.route(/\/api\/history\/selection\/preview$/, async (route) => {
			if ((route.request().postDataJSON() as { query: { q: string } }).query.q === "Probeband W") {
				seenFirst();
				await gate;
			}
			await route.fallback();
		});
		const search = page.getByLabel("Song, Künstler oder Album");
		await search.fill("Probeband W");
		await seen;
		await search.fill("Probeband Ost");
		await expect(row).toBeVisible();
		const late = page.waitForResponse(
			(r) =>
				r.url().includes("/selection/preview") &&
				(r.request().postDataJSON() as { query: { q: string } }).query.q === "Probeband W",
		);
		release();
		await late;
		await expect(page.locator(".selection__items").first()).toContainText("Probeband Ost");
		await expect(page.locator(".selection__items").first()).not.toContainText("Probeband West");

		// The preview shows the effect before anything is taken over.
		await expect(page.locator(".notice", { hasText: "Mit deinem Entwurf:" })).toContainText(
			"4 von 12 Wiedergaben zählen",
		);
		await expect(row).toContainText("ausgeschlossen");
		expect((await api()).revision).toBe(0);

		// A failure does not pretend to have taken it over.
		let fail = true;
		await page.route(/\/api\/history\/selection$/, (route) => {
			if (route.request().method() !== "POST" || !fail) return route.continue();
			fail = false;
			return route.fulfill({
				status: 500,
				contentType: "application/json",
				body: JSON.stringify({ error: { code: "selection_failed", message: "Rechenfehler." } }),
			});
		});
		await page.getByRole("button", { name: "Auswahl übernehmen" }).click();
		await expect(page.getByRole("alert")).toContainText("Nicht übernommen: Rechenfehler.");
		expect((await api()).revision).toBe(0);

		await page.getByRole("button", { name: "Auswahl übernehmen" }).click();
		await expect(
			page.getByRole("status").filter({ hasText: "Übernommen (Stand 1)" }),
		).toBeVisible();
		expect(await api()).toMatchObject({ revision: 1, counts: { plays: 12, includedPlays: 4 } });

		// The Hörprofil follows: the excluded artist's imported plays are gone from it.
		const profile = (await (await page.request.get("/api/profile?tz=Europe%2FBerlin")).json()) as {
			topArtists: { name: string }[];
		};
		expect(profile.topArtists.map((a) => a.name)).toContain("Probeband West");
		expect(profile.topArtists.map((a) => a.name)).not.toContain("Probeband Ost");
		await page.goto("/profil");
		await page.getByRole("radio", { name: "Alles" }).check();
		await expect(page.locator(".profile__source")).toContainText(
			"8 importierte Wiedergaben sind ausgeschlossen",
		);

		// Another tab changes it meanwhile: this one's older state is refused, not taken over.
		await page.goto("/auswahl");
		await page.getByLabel("Gruppieren").selectOption("artist");
		await page.getByRole("button", { name: "Ausschließen: Probeband West" }).click();
		const other = await page.request.post("/api/history/selection", {
			headers: { "x-ts": "1", "content-type": "application/json" },
			data: { baseRevision: 1, enabled: true, rules: [], dataset: (await api()).dataset.key },
		});
		expect(other.ok()).toBe(true);
		await page.getByRole("button", { name: "Auswahl übernehmen" }).click();
		await expect(page.getByRole("alert")).toContainText("inzwischen geändert");
		expect(await api()).toMatchObject({ revision: 2, counts: { includedPlays: 12 } });

		// Switched off and on again: data and rules stay.
		await page.reload();
		await page.getByRole("button", { name: "Import ausschalten" }).click();
		await expect(
			page.getByRole("status").filter({ hasText: "Import ausgeschaltet" }),
		).toBeVisible();
		expect(await api()).toMatchObject({
			selection: { enabled: false },
			counts: { includedPlays: 0 },
		});
		await page.getByRole("button", { name: "Import wieder einschalten" }).click();
		await expect(page.getByRole("button", { name: "Import ausschalten" })).toBeVisible();
		expect(await api()).toMatchObject({
			selection: { enabled: true },
			counts: { includedPlays: 12 },
		});

		// On a phone, in the dark: readable, named, nothing sticking out.
		await page.setViewportSize({ width: 360, height: 760 });
		await page.emulateMedia({ colorScheme: "dark" });
		await page.reload();
		await expect(
			page.getByRole("heading", { name: "Hörverlauf auswählen", level: 1 }),
		).toBeVisible();
		await expect(page.getByText("12 von 12 Wiedergaben zählen").first()).toBeVisible();
		await checkPage(page, "Auswahl, Handy dunkel");
		await checkContained(page, "Auswahl, Handy dunkel");
		await page.emulateMedia({ colorScheme: "light" });
		await page.setViewportSize({ width: 1280, height: 900 });

		// Deleting: the scope is named first; cancelling changes nothing.
		const key = (await api()).dataset.key;
		await page.getByRole("button", { name: "Import löschen …" }).focus();
		await page.keyboard.press("Enter");
		const warn = page.getByRole("alert").filter({ hasText: "nicht rückgängig" });
		await expect(warn).toContainText("13 Wiedergaben einzeln");
		await expect(warn).toContainText("deine Spotify-Dateien");
		await page.getByRole("button", { name: "Abbrechen" }).click();
		expect(await api()).toMatchObject({ dataset: { hasImport: true, key } });
		await page.getByRole("button", { name: "Import löschen …" }).click();
		await page.getByRole("button", { name: "Endgültig löschen" }).click();
		await expect(page.getByRole("status").filter({ hasText: "Import gelöscht" })).toBeVisible();
		await page.reload();
		await expect(page.getByText(/Kein Import gespeichert/)).toBeVisible();
		expect(await api()).toMatchObject({ dataset: { hasImport: false }, counts: null });
	});

	test("the selection page acts only on what it shows, keeps newer edits and refuses a replaced import", async ({
		page,
	}) => {
		await signIn(page);
		const ids = ["T000000000000000000000", "T000000000000000000001"];
		const post = (url: string, data: unknown) =>
			page.request.post(url, { headers: { "x-ts": "1" }, data });
		const selection = async () =>
			(await (await page.request.get("/api/history/selection")).json()) as {
				revision: number;
				selection: { enabled: boolean; rules: { id?: string; name?: string; kind: string }[] };
				counts: { plays: number; includedPlays: number } | null;
				dataset: { hasImport: boolean; key: string };
			};
		const existing = await selection();
		if (existing.dataset.hasImport)
			await post("/api/history/delete", { dataset: existing.dataset.key });
		// A synthetic import: two songs by two artists, two plays each.
		const at = Date.parse("2024-03-01T12:00:00Z");
		const begin = async () =>
			((await (await post("/api/history/begin", {})).json()) as { start: number }).start;
		const totals = (await (
			await post("/api/history/import", {
				start: await begin(),
				rows: ids.map((id) => [id, 2, 0, at, 0, 2]),
				part: 0,
				parts: 1,
			})
		).json()) as { upload: string };
		const first = (await (
			await post("/api/history/listens", {
				importId: totals.upload,
				part: 0,
				parts: 2,
				tracks: 2,
				kind: "tracks",
				data: ids.map((id, i) => [
					id,
					i ? "Beta" : "Alpha",
					`Artist ${i ? "Beta" : "Alpha"}`,
					"Synthetic",
				]),
			})
		).json()) as { upload: string };
		await post("/api/history/listens", {
			upload: first.upload,
			part: 1,
			parts: 2,
			tracks: 2,
			kind: "rows",
			data: [at / 1000, at / 1000 + 1].flatMap((t) => ids.map((_, i) => [t, i, 200_000, 132, 0])),
		});
		const rev = (await selection()).revision;
		await post("/api/history/selection", {
			baseRevision: rev,
			enabled: true,
			rules: [],
			dataset: (await selection()).dataset.key,
		});
		await page.goto("/auswahl");
		const search = page.getByRole("searchbox", { name: "Song, Künstler oder Album" });
		const takeOver = page.getByRole("button", { name: "Auswahl übernehmen" });
		const rules = page.locator(".selection__rules");
		await expect(
			page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }),
		).toBeEnabled();

		// R7: while the list for a new search is on its way, nothing of the old one can be acted on.
		await search.fill("Alpha");
		await expect(page.locator(".selection__items").first()).not.toContainText("Beta");
		let release = () => {};
		let hold: (q: { q: string; group: string }) => boolean = (q) => q.q === "Beta";
		let seenHeld = () => {};
		let held = new Promise<void>((r) => {
			seenHeld = r;
		});
		let gate = new Promise<void>((r) => {
			release = r;
		});
		await page.route(/\/api\/history\/selection\/preview$/, async (route) => {
			const body = route.request().postDataJSON() as { query: { q: string; group: string } };
			if (hold(body.query)) {
				hold = () => false;
				seenHeld();
				await gate;
			}
			await route.fallback();
		});
		await search.fill("Beta");
		await held;
		await expect(
			page.getByText("Die Liste wird für deine Suche und deinen Entwurf aktualisiert"),
		).toBeVisible();
		await expect(page.getByRole("button", { name: /^Alle \d+ Treffer ausschließen$/ })).toHaveCount(
			0,
		);
		await expect(
			page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }),
		).toBeDisabled();
		release();
		const bulk = page.getByRole("button", { name: "Alle 1 Treffer ausschließen" });
		await expect(bulk).toBeEnabled();
		await bulk.click();
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		await expect(rules).not.toContainText("Alpha");
		await page.getByRole("button", { name: "Entwurf verwerfen" }).click();

		// R7: a grouping on its way leaves the old track rows inert; the artist rows then act as artists.
		await search.fill("Alpha");
		await expect(
			page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }),
		).toBeEnabled();
		held = new Promise<void>((r) => {
			seenHeld = r;
		});
		gate = new Promise<void>((r) => {
			release = r;
		});
		hold = (q) => q.group === "artist";
		await page.getByLabel("Gruppieren").selectOption("artist");
		await held;
		await expect(
			page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }),
		).toBeDisabled();
		release();
		await page.getByRole("button", { name: "Ausschließen: Artist Alpha", exact: true }).click();
		await expect(rules).toContainText("Künstler „Artist Alpha“ ausgeschlossen");
		await expect(rules).not.toContainText("Song „Alpha“");
		await page.getByRole("button", { name: "Entwurf verwerfen" }).click();
		await page.getByLabel("Gruppieren").selectOption("track");
		await search.fill("");

		// R7: a rule edited under a status filter locks the rows until they are counted again.
		const alpha = page.getByRole("button", { name: "Ausschließen: Alpha", exact: true });
		const beta = page.getByRole("button", { name: "Ausschließen: Beta", exact: true });
		await page.getByLabel("Zeigen").selectOption("included");
		await expect(alpha).toBeEnabled();
		held = new Promise<void>((r) => {
			seenHeld = r;
		});
		gate = new Promise<void>((r) => {
			release = r;
		});
		hold = () => true;
		await alpha.click();
		await held;
		await expect(beta).toBeDisabled();
		release();
		await expect(beta).toBeEnabled();
		await expect(page.locator(".selection__items").first()).not.toContainText("Alpha");

		// R7: a new revision (taken over here) locks them too until counted on it.
		held = new Promise<void>((r) => {
			seenHeld = r;
		});
		gate = new Promise<void>((r) => {
			release = r;
		});
		hold = () => true;
		await takeOver.click();
		await expect(page.getByRole("status").filter({ hasText: /Übernommen \(Stand/ })).toBeVisible();
		await held;
		await expect(beta).toBeDisabled();
		release();
		await expect(beta).toBeEnabled();
		await page.unroute(/\/api\/history\/selection\/preview$/);
		// Back to nothing left out, on purpose (another tab), and a fresh page.
		const now = await selection();
		await post("/api/history/selection", {
			baseRevision: now.revision,
			enabled: true,
			rules: [],
			dataset: now.dataset.key,
		});
		await page.reload();
		await expect(alpha).toBeEnabled();

		// R8: an edit made while taking over is on its way stays the draft.
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await expect(takeOver).toBeEnabled();
		let ack = () => {};
		const ackGate = new Promise<void>((r) => {
			ack = r;
		});
		let posted = () => {};
		const committed = new Promise<void>((r) => {
			posted = r;
		});
		await page.route(/\/api\/history\/selection$/, async (route) => {
			if (route.request().method() !== "POST") return route.fallback();
			const response = await route.fetch();
			posted();
			await ackGate;
			await route.fulfill({ response });
		});
		await takeOver.click();
		await committed;
		await expect(page.getByText("Wird übernommen …")).toBeVisible();
		await page.getByRole("button", { name: "Ausschließen: Beta", exact: true }).click();
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		ack();
		await expect(
			page.getByRole("status").filter({ hasText: "noch nicht übernommen" }),
		).toBeVisible();
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		await expect(rules).toContainText("Song „Alpha“ ausgeschlossen");
		expect((await selection()).selection.rules.map((r) => r.id)).toEqual([ids[0]]);
		await page.unroute(/\/api\/history\/selection$/);

		// R10: a preview of the import as it was cannot be taken over once another tab replaced it.
		await expect(takeOver).toBeEnabled();
		await post("/api/history/import", {
			start: await begin(),
			rows: [[ids[1], 20, 0, Date.parse("2025-01-01T00:00:00Z"), 0, 20]],
			part: 0,
			parts: 1,
		});
		const before = await selection();
		await takeOver.click();
		await expect(page.getByRole("alert")).toContainText("seit der Vorschau geändert");
		expect((await selection()).revision).toBe(before.revision);
		// Counted again on the new import, the same draft can then be taken over on purpose.
		await expect(page.locator(".notice", { hasText: "Mit deinem Entwurf:" })).toContainText(
			"0 von 20 Wiedergaben zählen",
		);
		await takeOver.click();
		await expect(page.getByRole("status").filter({ hasText: /Übernommen \(Stand/ })).toBeVisible();
		expect(await selection()).toMatchObject({ counts: { plays: 20, includedPlays: 0 } });
		await post("/api/history/delete", { dataset: (await selection()).dataset.key });
	});

	test("the selection page never lets an older answer bring back a deleted import or claim a success", async ({
		page,
	}) => {
		await signIn(page);
		const ids = ["T000000000000000000000", "T000000000000000000001"];
		const post = (url: string, data: unknown) =>
			page.request.post(url, { headers: { "x-ts": "1" }, data });
		const selection = async () =>
			(await (await page.request.get("/api/history/selection")).json()) as {
				revision: number;
				selection: { enabled: boolean; rules: { id?: string }[] };
				dataset: { hasImport: boolean; key: string };
			};
		const at = Date.parse("2024-03-01T12:00:00Z");
		const begin = async () =>
			((await (await post("/api/history/begin", {})).json()) as { start: number }).start;
		/** A synthetic two-song import, nothing left out, then the page opened fresh. */
		const fresh = async () => {
			const old = await selection();
			if (old.dataset.hasImport) await post("/api/history/delete", { dataset: old.dataset.key });
			const totals = (await (
				await post("/api/history/import", {
					start: await begin(),
					rows: ids.map((id) => [id, 2, 0, at, 0, 2]),
					part: 0,
					parts: 1,
				})
			).json()) as { upload: string };
			const first = (await (
				await post("/api/history/listens", {
					importId: totals.upload,
					part: 0,
					parts: 2,
					tracks: 2,
					kind: "tracks",
					data: ids.map((id, i) => [
						id,
						i ? "Beta" : "Alpha",
						`Artist ${i ? "Beta" : "Alpha"}`,
						"Synthetic",
					]),
				})
			).json()) as { upload: string };
			await post("/api/history/listens", {
				upload: first.upload,
				part: 1,
				parts: 2,
				tracks: 2,
				kind: "rows",
				data: [at / 1000, at / 1000 + 1].flatMap((t) => ids.map((_, i) => [t, i, 200_000, 132, 0])),
			});
			const now = await selection();
			await post("/api/history/selection", {
				baseRevision: now.revision,
				enabled: true,
				rules: [],
				dataset: now.dataset.key,
			});
			await page.goto("/auswahl");
			await expect(
				page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }),
			).toBeEnabled();
		};
		const takeOver = page.getByRole("button", { name: "Auswahl übernehmen" });
		const rules = page.locator(".selection__rules");
		const applied = page.getByRole("status").filter({ hasText: /Übernommen \(Stand/ });
		const switchOff = page.getByRole("button", { name: "Import ausschalten", exact: true });
		/** Lets the server take the change, holds its answer until released. */
		const holdAck = async () => {
			let release = () => {};
			const gate = new Promise<void>((r) => {
				release = r;
			});
			let committed = () => {};
			const seen = new Promise<void>((r) => {
				committed = r;
			});
			let posts = 0;
			await page.route(/\/api\/history\/selection$/, async (route) => {
				if (route.request().method() !== "POST") return route.fallback();
				posts++;
				const response = await route.fetch();
				committed();
				await gate;
				await route.fulfill({ response });
			});
			return { release, seen, posts: () => posts };
		};

		// While a takeover is on its way, an already open deletion cannot be confirmed;
		// edits made meanwhile stay the draft; a double tap sends one request.
		await fresh();
		await page.getByRole("button", { name: "Import löschen …", exact: true }).click();
		const confirm = page.getByRole("button", { name: "Endgültig löschen", exact: true });
		await expect(confirm).toBeEnabled();
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await expect(takeOver).toBeEnabled();
		let held = await holdAck();
		await takeOver.dblclick();
		await held.seen;
		await expect(confirm).toBeDisabled();
		await expect(
			page.getByText("Löschen geht, sobald die Übernahme abgeschlossen ist."),
		).toBeVisible();
		await confirm.focus();
		await page.keyboard.press("Enter");
		expect((await selection()).dataset.hasImport).toBe(true);
		await page.getByRole("button", { name: "Ausschließen: Beta", exact: true }).click();
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		held.release();
		await expect(applied).toBeVisible();
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		expect(held.posts()).toBe(1);
		await expect(confirm).toBeEnabled();
		await page.unroute(/\/api\/history\/selection$/);

		// The same for switching off.
		await page.getByRole("button", { name: "Entwurf verwerfen" }).click();
		held = await holdAck();
		await switchOff.click();
		await held.seen;
		await expect(confirm).toBeDisabled();
		await expect(
			page.getByText("Löschen geht, sobald das Umschalten abgeschlossen ist."),
		).toBeVisible();
		held.release();
		await expect(
			page.getByRole("button", { name: "Import wieder einschalten", exact: true }),
		).toBeVisible();
		await expect(confirm).toBeEnabled();
		await page.unroute(/\/api\/history\/selection$/);

		// Another tab deletes while a takeover's answer is still on its way. The page
		// learns of it, its re-count then fails, and the late answer arrives: the import
		// stays deleted on the page, and no success is claimed for it.
		await fresh();
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await expect(takeOver).toBeEnabled();
		held = await holdAck();
		await takeOver.click();
		await held.seen;
		await post("/api/history/delete", { dataset: (await selection()).dataset.key });
		// An edit asks for a new count; it is made on the deleted import, so the page loads anew.
		await page.getByRole("button", { name: "Ausschließen: Beta", exact: true }).click();
		await expect(page.getByText("Kein Import gespeichert.", { exact: false })).toBeVisible();
		let offline = false;
		await page.route(/\/api\/history\/selection\/preview$/, (route) =>
			offline
				? route.abort("internetdisconnected")
				: route.fulfill({
						status: 503,
						contentType: "application/json",
						body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
					}),
		);
		held.release();
		await expect(page.getByRole("button", { name: "Wird berechnet …" })).toHaveCount(0);
		offline = true;
		await page.waitForTimeout(800);
		expect((await selection()).dataset.hasImport).toBe(false);
		await expect(page.getByText("Kein Import gespeichert.", { exact: false })).toBeVisible();
		await expect(switchOff).toHaveCount(0);
		await expect(applied).toHaveCount(0);
		await page.unroute(/\/api\/history\/selection$/);
		await page.unroute(/\/api\/history\/selection\/preview$/);

		// Leaving the page and coming back while an answer is on its way: the page
		// shows what is stored, never the late answer's message.
		await fresh();
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await expect(takeOver).toBeEnabled();
		held = await holdAck();
		await takeOver.click();
		await held.seen;
		// Inside the app (no reload): the page is left and opened anew.
		await page.getByRole("button", { name: "Zurück" }).click();
		await page.getByRole("link", { name: /Hörverlauf auswählen/ }).click();
		await expect(rules).toContainText("Song „Alpha“ ausgeschlossen");
		held.release();
		await page.waitForTimeout(500);
		await expect(applied).toHaveCount(0);
		expect((await selection()).selection.rules.map((r) => r.id)).toEqual([ids[0]]);
		await page.unroute(/\/api\/history\/selection$/);

		// A newer load answered by the server before a takeover is committed, but
		// delivered after the takeover's answer, never takes the page back.
		await fresh();
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await expect(takeOver).toBeEnabled();
		const before = await selection();
		let sendApply = () => {};
		const applyGate = new Promise<void>((r) => {
			sendApply = r;
		});
		await page.route(/\/api\/history\/selection$/, async (route) => {
			if (route.request().method() !== "POST") return route.fallback();
			await applyGate;
			await route.fulfill({ response: await route.fetch() });
		});
		await takeOver.click();
		let deliverLoad = () => {};
		const loadGate = new Promise<void>((r) => {
			deliverLoad = r;
		});
		let loadAnswered = () => {};
		const answered = new Promise<void>((r) => {
			loadAnswered = r;
		});
		await page.route(/\/api\/history\/selection$/, async (route) => {
			if (route.request().method() !== "GET") return route.fallback();
			const response = await route.fetch();
			loadAnswered();
			await loadGate;
			await route.fulfill({ response });
		});
		// One count reports another stored import: the page asks for a new load.
		let twist = true;
		await page.route(/\/api\/history\/selection\/preview$/, async (route) => {
			if (!twist) return route.fallback();
			twist = false;
			const response = await route.fetch();
			const body = (await response.json()) as Record<string, unknown>;
			await route.fulfill({ response, json: { ...body, dataset: "other|import" } });
		});
		await page.getByRole("button", { name: "Ausschließen: Beta", exact: true }).click();
		await answered;
		sendApply();
		await expect(applied).toBeVisible();
		const appliedText = await applied.innerText();
		expect(appliedText).toContain(`Stand ${before.revision + 1}`);
		const inForce = page.locator(".notice", { hasText: "Jetzt in Kraft" }).first();
		await expect(inForce).toContainText("2 von 4 Wiedergaben zählen");
		deliverLoad();
		await page.waitForTimeout(800);
		await expect(inForce).toContainText("2 von 4 Wiedergaben zählen");
		await expect(applied).toHaveText(appliedText);
		await expect(rules).toContainText("Song „Beta“ ausgeschlossen");
		await page.unroute(/\/api\/history\/selection$/);
		await page.unroute(/\/api\/history\/selection\/preview$/);

		// A deletion answered, but the page cannot load what is stored now: nothing of
		// the deleted import is shown as current or can be acted on, the failure is said.
		await fresh();
		await page.getByRole("button", { name: "Ausschließen: Alpha", exact: true }).click();
		await page.getByRole("button", { name: "Import löschen …", exact: true }).click();
		let down: "503" | "offline" | null = "503";
		await page.route(/\/api\/history\/selection$/, (route) => {
			if (route.request().method() !== "GET" || !down) return route.fallback();
			return down === "offline"
				? route.abort("internetdisconnected")
				: route.fulfill({
						status: 503,
						contentType: "application/json",
						body: JSON.stringify({ error: { code: "busy", message: "Gerade nicht erreichbar." } }),
					});
		});
		await page.getByRole("button", { name: "Endgültig löschen", exact: true }).click();
		await expect(page.getByRole("status").filter({ hasText: "Import gelöscht" })).toBeVisible();
		await expect(
			page.getByRole("alert").filter({ hasText: "ließ sich nicht laden" }),
		).toBeVisible();
		await expect(page.getByText("Kein Import gespeichert.", { exact: false })).toBeVisible();
		await expect(switchOff).toHaveCount(0);
		await expect(page.getByText("Jetzt in Kraft")).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Ausschließen: Beta", exact: true })).toHaveCount(
			0,
		);
		await expect(takeOver).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Endgültig löschen", exact: true })).toHaveCount(
			0,
		);
		down = "offline";
		await page.getByRole("button", { name: "Neu laden" }).click();
		await expect(
			page.getByRole("alert").filter({ hasText: "ließ sich nicht laden" }),
		).toBeVisible();
		await expect(switchOff).toHaveCount(0);
		down = null;
		await page.getByRole("button", { name: "Neu laden" }).click();
		await expect(page.getByRole("alert").filter({ hasText: "ließ sich nicht laden" })).toHaveCount(
			0,
		);
		await expect(page.getByText("Kein Import gespeichert.", { exact: false })).toBeVisible();
		// The rule drafted before the deletion stays for a later import (said on the page).
		await expect(
			page.getByText(
				/gespeicherten Regeln gelten dann für den neuen Import|Spotify-Verlauf importieren/,
			),
		).toBeVisible();
		expect((await selection()).dataset.hasImport).toBe(false);
		await page.unroute(/\/api\/history\/selection$/);

		// A new import afterwards, begun on purpose, works as before.
		await fresh();
		await page.getByRole("button", { name: "Ausschließen: Beta", exact: true }).click();
		await takeOver.click();
		await expect(applied).toBeVisible();
		expect((await selection()).selection.rules.map((r) => r.id)).toEqual([ids[1]]);
		await post("/api/history/delete", { dataset: (await selection()).dataset.key });
	});

	test("a takeover answered after a reload read the state before it still shows what is in force", async ({
		page,
	}) => {
		const r = await selectionRace(page);
		const { ui } = r;
		await r.fresh();
		await r.exclude("Alpha").click();
		await expect(ui.takeOver).toBeEnabled();
		await r.failedReload();
		const before = await r.selection();
		const release = r.gate();
		const change = await r.holdChange(/\/api\/history\/selection$/, release.shut);
		await ui.takeOver.click();
		await change.sent;
		const late = await r.readBeforeChange();
		expect((await r.selection()).revision).toBe(before.revision);
		// An edit while the takeover is on its way stays the draft.
		await r.exclude("Beta").click();
		release.open();
		await expect(ui.applied).toContainText(`Stand ${before.revision + 1}`);
		await expect(ui.applied).toContainText("Deine Änderungen von danach");
		await expect(ui.inForce).toContainText("2 von 4 Wiedergaben zählen");
		await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
		expect((await r.selection()).revision).toBe(before.revision + 1);
		// The read of the older state, delivered after the answer, changes nothing.
		late.open();
		await page.waitForTimeout(800);
		await expect(ui.applied).toContainText(`Stand ${before.revision + 1}`);
		await expect(ui.inForce).toContainText("2 von 4 Wiedergaben zählen");
		await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
		await change.done();
		await r.post("/api/history/delete", { dataset: (await r.selection()).dataset.key });
	});

	test("switching off answered after a reload read the state before it shows the import off", async ({
		page,
	}) => {
		const r = await selectionRace(page);
		const { ui } = r;
		await r.fresh();
		await r.failedReload();
		const release = r.gate();
		const change = await r.holdChange(/\/api\/history\/selection$/, release.shut);
		await ui.switchOff.click();
		await change.sent;
		const late = await r.readBeforeChange();
		expect((await r.selection()).selection.enabled).toBe(true);
		await r.exclude("Beta").click();
		release.open();
		await expect(ui.switchOn).toBeVisible();
		await expect(
			page.getByRole("status").filter({ hasText: "Import ausgeschaltet" }),
		).toBeVisible();
		await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
		expect((await r.selection()).selection.enabled).toBe(false);
		late.open();
		await page.waitForTimeout(800);
		await expect(ui.switchOn).toBeVisible();
		await expect(ui.switchOff).toHaveCount(0);
		await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
		await change.done();
		await r.post("/api/history/delete", { dataset: (await r.selection()).dataset.key });
	});

	test("a deletion answered after a reload read the state before it leaves nothing of the import", async ({
		page,
	}) => {
		const r = await selectionRace(page);
		const { ui } = r;
		await r.fresh();
		await r.failedReload();
		const release = r.gate();
		const change = await r.holdChange(/\/api\/history\/delete$/, release.shut);
		await ui.confirm.click();
		await change.sent;
		const late = await r.readBeforeChange();
		await expect(ui.switchOff).toBeVisible();
		expect((await r.selection()).dataset.hasImport).toBe(true);
		// The load the deletion's answer asks for is held: the answer alone already
		// leaves nothing of the import shown as current or to act on.
		const after = r.gate();
		const afterRead = r.holdLoad(after.shut);
		release.open();
		await expect(ui.deleted).toBeVisible();
		await afterRead;
		for (const gone of [
			ui.switchOff,
			ui.switchOn,
			ui.takeOver,
			ui.confirm,
			ui.openDelete,
			page.getByText("Jetzt in Kraft"),
			r.exclude("Alpha"),
		])
			await expect(gone).toHaveCount(0);
		await expect(ui.noImport).toBeVisible();
		expect((await r.selection()).dataset.hasImport).toBe(false);
		after.open();
		late.open();
		await page.waitForTimeout(800);
		await expect(ui.noImport).toBeVisible();
		await expect(ui.switchOff).toHaveCount(0);
		await expect(page.getByText("Jetzt in Kraft")).toHaveCount(0);
		await change.done();
	});

	test("an import replaced meanwhile keeps an older takeover's answer, refusal or loss from claiming anything", async ({
		page,
	}) => {
		const r = await selectionRace(page);
		const { ui } = r;
		await r.fresh();
		await r.exclude("Alpha").click();
		await expect(ui.takeOver).toBeEnabled();
		await r.failedReload();
		const first = await r.selection();
		// Stored, its answer held; another tab replaces the import; the page loads it.
		let release = r.gate();
		let change = await r.holdChange(/\/api\/history\/selection$/, release.shut, {
			commitFirst: true,
		});
		await ui.takeOver.click();
		await change.sent;
		await r.importSynthetic();
		await ui.reload.click();
		await expect(ui.loadFailed).toHaveCount(0);
		release.open();
		await expect(ui.computing).toHaveCount(0);
		await page.waitForTimeout(500);
		await expect(ui.applied).toHaveCount(0);
		await change.done();
		// Refused or lost on its way after such a replacement: nothing claimed either.
		for (const outcome of ["503", "offline"] as const) {
			await r.exclude("Beta").click();
			await expect(ui.takeOver).toBeEnabled();
			await r.failedReload();
			release = r.gate();
			change = await r.holdChange(/\/api\/history\/selection$/, release.shut, { outcome });
			await ui.takeOver.click();
			await change.sent;
			await r.importSynthetic();
			await ui.reload.click();
			await expect(ui.loadFailed).toHaveCount(0);
			release.open();
			await expect(ui.computing).toHaveCount(0);
			await page.waitForTimeout(500);
			await expect(ui.applied).toHaveCount(0);
			await change.done();
			await ui.discard.click();
		}
		// The page acts on the import stored now: deleting names it, and it goes.
		expect((await r.selection()).dataset.key).not.toBe(first.dataset.key);
		if (await ui.confirm.isHidden()) await ui.openDelete.click();
		await ui.confirm.click();
		await expect(ui.deleted).toBeVisible();
		expect((await r.selection()).dataset.hasImport).toBe(false);
	});

	test("an older reload failure never replaces a newer failure or answer, and a new import works", async ({
		page,
	}) => {
		const r = await selectionRace(page);
		const { ui } = r;
		await r.fresh();
		await r.failedReload();
		// Two reloads failing in reverse order: the newer failure stays.
		const older = r.gate();
		r.failLoad("Ältere Antwort: nicht erreichbar.", older.shut);
		await ui.reload.click();
		r.failLoad("Neuere Antwort: nicht erreichbar.");
		await ui.reload.click();
		await expect(ui.loadFailed).toContainText("Neuere Antwort");
		older.open();
		await page.waitForTimeout(500);
		await expect(ui.loadFailed).toContainText("Neuere Antwort");
		await expect(ui.loadFailed).not.toContainText("Ältere Antwort");
		// After a newer answer.
		const stale = r.gate();
		r.failLoad("Veraltet: nicht erreichbar.", stale.shut);
		await ui.reload.click();
		await ui.reload.click();
		await expect(ui.loadFailed).toHaveCount(0);
		stale.open();
		await page.waitForTimeout(500);
		await expect(ui.loadFailed).toHaveCount(0);
		// After a takeover: no failure back, nothing kept busy.
		await r.failedReload();
		const beforeTakeover = r.gate();
		r.failLoad("Veraltet: nicht erreichbar.", beforeTakeover.shut);
		await ui.reload.click();
		await r.exclude("Alpha").click();
		await ui.takeOver.click();
		await expect(ui.applied).toBeVisible();
		await expect(ui.loadFailed).toHaveCount(0);
		beforeTakeover.open();
		await page.waitForTimeout(500);
		await expect(ui.loadFailed).toHaveCount(0);
		await expect(ui.switchOff).toBeEnabled();
		// After a deletion.
		await r.failedReload();
		const beforeDelete = r.gate();
		r.failLoad("Veraltet: nicht erreichbar.", beforeDelete.shut);
		await ui.reload.click();
		await ui.confirm.click();
		await expect(ui.deleted).toBeVisible();
		await expect(ui.noImport).toBeVisible();
		await expect(ui.loadFailed).toHaveCount(0);
		beforeDelete.open();
		await page.waitForTimeout(500);
		await expect(ui.loadFailed).toHaveCount(0);
		await expect(ui.noImport).toBeVisible();
		// A new import afterwards, begun on purpose, works as before.
		await r.fresh();
		await r.exclude("Beta").click();
		await ui.takeOver.click();
		await expect(ui.applied).toBeVisible();
		expect((await r.selection()).selection.rules.map((x) => x.id)).toEqual([r.ids[1]]);
		await r.post("/api/history/delete", { dataset: (await r.selection()).dataset.key });
	});

	for (const kind of ["takeover", "switch", "delete"] as const)
		test(`a ${kind} refused or lost after a reload of the same stored state says so, and can be sent again`, async ({
			page,
		}) => {
			const r = await selectionRace(page);
			const { ui } = r;
			const refused = page
				.getByRole("alert")
				.filter({ hasText: kind === "delete" ? "Nicht gelöscht" : "Nicht übernommen" });
			for (const outcome of ["503", "offline"] as const) {
				await r.fresh();
				if (kind === "takeover") {
					await r.exclude("Alpha").click();
					await expect(ui.takeOver).toBeEnabled();
				}
				await r.failedReload();
				const before = await r.selection();
				const release = r.gate();
				const change = await r.holdChange(
					kind === "delete" ? /\/api\/history\/delete$/ : /\/api\/history\/selection$/,
					release.shut,
					{ outcome },
				);
				await (kind === "takeover"
					? ui.takeOver
					: kind === "switch"
						? ui.switchOff
						: ui.confirm
				).click();
				await change.sent;
				// A reload while the change is on its way: the Worker answers with the same stored state.
				await ui.reload.click();
				await expect(ui.loadFailed).toHaveCount(0);
				expect((await r.selection()).commit).toBe(before.commit);
				// An edit (by keyboard) while it is on its way stays the draft.
				if (kind !== "delete") {
					await r.exclude("Beta").focus();
					await page.keyboard.press("Enter");
					await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
				}
				await expect(refused).toHaveCount(0);
				release.open();
				await expect(refused).toBeVisible();
				await expect(ui.applied).toHaveCount(0);
				await expect(ui.deleted).toHaveCount(0);
				const after = await r.selection();
				expect(after).toEqual(before);
				if (kind !== "delete") await expect(ui.rules).toContainText("Song „Beta“ ausgeschlossen");
				await change.done();
				// Sent again on purpose, it goes through.
				if (kind === "takeover") {
					await expect(ui.takeOver).toBeEnabled();
					await ui.takeOver.click();
					await expect(ui.applied).toBeVisible();
					expect((await r.selection()).selection.rules.map((x) => x.id)).toEqual([
						r.ids[0],
						r.ids[1],
					]);
				} else if (kind === "switch") {
					await expect(ui.switchOff).toBeEnabled();
					await ui.switchOff.click();
					await expect(ui.switchOn).toBeVisible();
					expect((await r.selection()).selection.enabled).toBe(false);
				} else {
					await expect(ui.confirm).toBeEnabled();
					await ui.confirm.click();
					await expect(ui.deleted).toBeVisible();
					await expect(ui.noImport).toBeVisible();
					expect((await r.selection()).dataset.hasImport).toBe(false);
				}
				await expect(refused).toHaveCount(0);
			}
			const last = await r.selection();
			if (last.dataset.hasImport)
				await r.post("/api/history/delete", { dataset: last.dataset.key });
		});

	test("every page reads well on a phone", async ({ page }) => {
		await signIn(page);
		await expect(page.getByRole("button", { name: /^Alles/ })).toBeVisible();
		for (const path of [
			"/verlauf",
			"/import",
			"/auswahl",
			"/geraete",
			"/fernbedienung",
			"/info",
			"/sender/neu",
			"/suchlauf",
		]) {
			await page.goto(path);
			await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
			const why = EXPLAINED[path];
			if (why) await expect(page.getByText(why).first()).toBeVisible();
			await checkPage(page, path);
			await checkText(page, path);
		}
		// The playlist access hint, or what a device setting means,
		// is read in full on small phones too.
		for (const w of [320, 360, 390]) {
			await page.setViewportSize({ width: w, height: 700 });
			for (const [path, why] of Object.entries(EXPLAINED)) {
				await page.goto(path);
				await expect(page.getByText(why).first()).toBeVisible();
				await checkPage(page, `${path} at ${w} px`);
				await checkText(page, `${path} at ${w} px`);
			}
		}
		// The smallest phones reflow too (WCAG 1.4.10): home and a station page at 320 px.
		await page.setViewportSize({ width: 320, height: 700 });
		await page.goto("/");
		await expect(page.getByRole("button", { name: /^Alles/ })).toBeVisible();
		await checkPage(page, "/ at 320 px");
		await page.goto("/sender");
		const station = await page
			.getByRole("link", { name: "Indie & Gitarren einstellen" })
			.getAttribute("href");
		await checkPage(page, "/sender at 320 px");
		await page.goto(station ?? "/");
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		await checkPage(page, `${station} at 320 px`);

		// A long name with no break in it still reflows: on the dial, the back panel, its page.
		const long = "Donaudampfschifffahrtsgesellschaftskapitänsmützenhalterungen";
		expect(long).toHaveLength(60);
		const st = (await (await page.request.get("/api/state")).json()) as {
			stations: { id: number; name: string }[];
		};
		const lange = st.stations.find((x) => x.name === "Lange Autofahrt");
		expect(lange).toBeDefined();
		const rename = (name: string) =>
			page.request.patch(`/api/stations/${lange?.id}`, {
				headers: { "x-ts": "1", "content-type": "application/json" },
				data: { name },
			});
		expect((await rename(long)).ok()).toBe(true);
		try {
			for (const path of ["/", "/sender", `/sender/${lange?.id}`]) {
				await page.goto(path);
				await expect(page.getByText(long).first()).toBeVisible();
				await checkPage(page, `${path} at 320 px with a 60-character name`);
			}
		} finally {
			expect((await rename("Lange Autofahrt")).ok()).toBe(true);
		}

		// Opened up — the station's advanced settings, and any folds on the menu
		// and the remote page — every page still fits at 320 and 360 px.
		for (const w of [320, 360]) {
			await page.setViewportSize({ width: w, height: 700 });
			for (const path of [`/sender/${lange?.id}`, "/menu", "/fernbedienung"]) {
				await page.goto(path);
				await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
				if (path.startsWith("/sender/"))
					await expect(page.getByText("Erweitert", { exact: true })).toBeVisible();
				const folds = await page.evaluate(() => {
					const all = [...document.querySelectorAll("details")];
					for (const d of all) d.open = true;
					return all.length;
				});
				if (path.startsWith("/sender/")) expect(folds).toBeGreaterThan(0);
				await checkPage(page, `${path} at ${w} px, opened up`);
				await checkContained(page, `${path} at ${w} px, opened up`);
			}
		}

		// The song about to be rated shows its whole title, however long: here the
		// next song on the station page is given a 159-character one.
		const title =
			"Leuchtturm im Nebel über dem alten Hafen (Live aus der Waldbühne Berlin, 14. Juli 1987, mit dem Rundfunk-Sinfonieorchester und Gästen) – 2024 Remaster (Deluxe)";
		expect(title.length).toBeGreaterThan(150);
		await page.route(`**/api/stations/${lange?.id}`, async (route) => {
			if (route.request().method() !== "GET") return route.fallback();
			const response = await route.fetch();
			const json = (await response.json()) as { upcoming: { name: string }[] };
			if (json.upcoming[0]) json.upcoming[0].name = title;
			await route.fulfill({ response, json });
		});
		await page.setViewportSize({ width: 320, height: 700 });
		await page.goto(`/sender/${lange?.id}`);
		const rows = page
			.getByRole("region", { name: "Als Nächstes" })
			.getByRole("listitem")
			.filter({ has: page.getByRole("button", { name: / bewerten$/ }) });
		await expect(rows.first()).toContainText(title);
		await checkText(page, "a 159-character title in the running order");
		await rows
			.first()
			.getByRole("button", { name: / bewerten$/ })
			.click();
		const sheet = page.getByRole("dialog");
		await expect(sheet).toBeVisible();
		await expect(sheet.locator("#rate-title")).toHaveText(title);
		await checkText(page, "rating sheet at 320 px with a 159-character title");
		await checkContained(page, "rating sheet at 320 px");
		await sheet.getByRole("button", { name: "Abbrechen" }).click();
		await expect(sheet).toBeHidden();
		await page.unroute(`**/api/stations/${lange?.id}`);

		// A device with a long name wraps inside the card.
		const device = "Wohnzimmerlautsprecheranlagenverstärkerfernbedienungsempfänger";
		await fake(`devices?name=${encodeURIComponent(device)}`);
		try {
			await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
			for (const w of [320, 390]) {
				await page.setViewportSize({ width: w, height: 700 });
				await page.goto("/");
				await expect(
					page.locator(".device-note").getByText(`Zuletzt auf ${device}`, { exact: true }),
				).toBeVisible({ timeout: 20_000 });
				await checkPage(page, `/ at ${w} px with a long device name`);
				await checkContained(page, `/ at ${w} px with a long device name`);
			}
		} finally {
			await fake("devices");
			await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
		}
	});

	test("every cassette name stays on its label, whatever script or font draws it", async ({
		page,
	}) => {
		await signIn(page);
		const NAMES = [
			"東京東京東京東京東",
			"Sommer 🌞🎸 Roadtrip ☀️ mit Freunden",
			"Ελληνικά Лето مرحبا",
			"WWWWWWWWWWWWWWWWWWWWWWWWWWWW",
			"Wohnzimmer Wochenende Mitternachtsmix für lange Abende",
		];
		// The app asks for /api/state with a query string, so a plain glob would miss it.
		const STATE = /\/api\/state(\?|$)/;
		await page.route(STATE, async (route) => {
			const response = await route.fetch();
			const json = (await response.json()) as { stations: { name: string }[] };
			json.stations.forEach((s, i) => {
				s.name = NAMES[i % NAMES.length]!;
			});
			await route.fulfill({ response, json });
		});
		for (const [width, scheme] of [
			[390, "light"],
			[390, "dark"],
			[1440, "light"],
			[1440, "dark"],
		] as const) {
			await page.setViewportSize({ width, height: 900 });
			await page.emulateMedia({ colorScheme: scheme });
			for (const path of ["/sender", "/"]) {
				await page.goto(path);
				await expect(page.locator(".cassette__name").getByText(NAMES[0]!).first()).toBeAttached();
				await page.evaluate(() => document.fonts.ready);
				// The label is the rect x 22..298 in the cassette's own units.
				const out = await page.locator(".cassette__name tspan").evaluateAll((spans) =>
					spans
						.map((el) => {
							const b = (el as SVGGraphicsElement).getBBox();
							return { text: el.textContent, left: b.x, right: b.x + b.width };
						})
						.filter((b) => b.left < 21.5 || b.right > 298.5),
				);
				expect(out, `${path} at ${width} px, ${scheme}`).toEqual([]);
			}
		}
		await page.unroute(STATE);
	});

	test("a station held paused plays on from its page, never starts over", async ({ page }) => {
		await signIn(page);
		const playing = await fake("status");
		expect(playing.playing).toBe(true);
		await fake("pause");
		// Let the hub look at the player now instead of at its next regular look.
		await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
		await expect
			.poll(
				async () => {
					const st = (await (await page.request.get("/api/state?live=1")).json()) as {
						nowPlaying: { isPlaying: boolean; stationId: number | null } | null;
					};
					return st.nowPlaying && !st.nowPlaying.isPlaying ? st.nowPlaying.stationId : null;
				},
				{ timeout: 30_000 },
			)
			.not.toBeNull();
		const st = (await (await page.request.get("/api/state")).json()) as {
			nowPlaying: { stationId: number };
		};
		await page.goto(`/sender/${st.nowPlaying.stationId}`);
		await expect(page.getByRole("heading", { name: "Pausiert" })).toBeVisible();
		await page.getByRole("button", { name: "Fortsetzen" }).click();
		await expect.poll(async () => (await fake("status")).playing).toBe(true);
		expect((await fake("status")).current).toBe(playing.current);
	});

	test("says clearly when Spotify refuses: no Premium, no device", async ({ page }) => {
		await signIn(page);
		await fake("pause");

		await fake("premium?on=0");
		try {
			await page.getByRole("button", { name: /^Lange Autofahrt/ }).click();
			await page.locator(".transport-main").click();
			await expect(page.getByText(/nur mit Premium/)).toBeVisible();
		} finally {
			await fake("premium?on=1");
		}
		await fake("devices?none=1");
		try {
			await page.getByRole("button", { name: /^Lange Autofahrt/ }).click();
			await expect(page.locator(".transport-main")).toBeEnabled();
			await page.locator(".transport-main").click();
			await expect(page.getByText(/Öffne Spotify|Kein Spotify-Gerät/)).toBeVisible();
		} finally {
			await fake("devices?none=0");
		}
	});

	test("signs out and keeps the memory", async ({ page }) => {
		await signIn(page);
		const before = await page.context().cookies();
		await page.getByRole("link", { name: "Mehr" }).click();
		await page.getByRole("button", { name: /Abmelden/ }).click();
		await expect(page.getByRole("link", { name: "Mit Spotify anmelden" })).toBeVisible();

		// A copy of the old session cookie no longer opens anything.
		await page.context().addCookies(before);
		const res = await page.request.get("/api/state");
		expect(res.status()).toBe(401);
		await page.context().clearCookies();
		await page.goto("/");

		await page.getByRole("link", { name: "Mit Spotify anmelden" }).click();
		await expect(page.getByRole("button", { name: /^Indie & Gitarren/ })).toBeVisible();
	});
});

test.describe("calm player", () => {
	test.use({ viewport: { width: 1440, height: 900 } });
	test("shows current music and ordered queue beside the library", async ({ page }) => {
		await signIn(page);
		await expect(page.locator(".player")).toBeVisible();
		await expect(page.getByRole("region", { name: "Andere Kassette einlegen" })).toBeVisible();
		await expect(page.getByRole("heading", { name: "Als Nächstes" })).toBeVisible();
		await checkPage(page, "desktop player");
		await page.screenshot({ path: ".impeccable/review/desktop.png", fullPage: true });
		await page.getByRole("link", { name: "Mehr", exact: true }).click();
		await expect(page.getByRole("heading", { name: "Mehr", level: 1 })).toBeVisible();
		await checkPage(page, "desktop settings");
	});
	test("keeps saved song, progress and queue across reload and another browser", async ({
		page,
		browser,
	}) => {
		await signIn(page);
		await page.getByRole("button", { name: /^Indie & Gitarren/ }).click();
		await page.getByRole("button", { name: /Fortsetzen|Wiedergabe starten/ }).click();
		await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
		await expect.poll(async () => (await fake("status")).playing).toBe(true);
		await fake("position?ms=97000&paused=1");
		await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
		await page.reload();
		await expect(page.getByText("1:37 gespeichert")).toBeVisible();
		const before = await (await page.request.get("/api/state")).json();
		await page.reload();
		await expect(page.getByText("1:37 gespeichert")).toBeVisible();
		const context = await browser.newContext({
			baseURL: new URL(page.url()).origin,
			locale: "de-DE",
			timezoneId: "Europe/Berlin",
		});
		acknowledgeRelease(context);
		try {
			const other = await context.newPage();
			await signIn(other);
			await expect(other.getByText("1:37 gespeichert")).toBeVisible();
			await other.getByRole("button", { name: "Fortsetzen" }).click();
			await expect.poll(async () => (await fake("status")).playing).toBe(true);
			const after = await (await other.request.get("/api/state")).json();
			expect(after.session.sessionId).toBe(before.session.sessionId);
			expect(after.session.entryId).toBe(before.session.entryId);
			expect(after.session.queue.map((e: { entryId: string }) => e.entryId)).toEqual(
				before.session.queue.map((e: { entryId: string }) => e.entryId),
			);
		} finally {
			await context.close();
		}
	});
	test("handles offline state, light and dark mobile, keyboard and deliberate new queue", async ({
		page,
	}) => {
		await signIn(page);
		await page.setViewportSize({ width: 390, height: 844 });
		await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
		await checkPage(page, "dark mobile");
		await page.screenshot({
			path: ".impeccable/review/mobile.png",
			fullPage: true,
		});
		await page.emulateMedia({ colorScheme: "light" });
		await page.screenshot({
			path: ".impeccable/review/mobile-light.png",
			fullPage: true,
		});
		await page.getByRole("button", { name: /neu mischen …$/ }).click();
		await expect(page.getByRole("button", { name: "Ja, neu mischen" })).toBeVisible();
		await page.getByRole("button", { name: "Abbrechen", exact: true }).click();
		await page.context().setOffline(true);
		await page.getByRole("button", { name: "Geräte aktualisieren" }).click();
		await expect(page.getByText(/Geräte nicht geladen/)).toBeVisible();
		await page.screenshot({ path: ".impeccable/review/mobile-offline.png", fullPage: true });
		await page.context().setOffline(false);
		await page.keyboard.press("Tab");
		const focused = await page.evaluate(() => document.activeElement?.tagName);
		expect(["BUTTON", "A", "SELECT"]).toContain(focused);
	});
});

test.describe("confirmed Spotify operations and shared usage", () => {
	test.use({ viewport: { width: 390, height: 844 }, timezoneId: "Europe/Berlin" });
	async function openDiagnostics(page: Page): Promise<void> {
		await signIn(page);
		await page.goto("/mehr");
		const onboarding = page.getByText("Wähle, welche Playlists Kassetten werden", { exact: true });
		const details = page.getByText("Spotify-Freigabe & Anfragestatus", { exact: true });
		await expect(onboarding.or(details)).toBeVisible();
		if (await onboarding.isVisible()) {
			await page.getByRole("button", { name: "Nur mit „Alles“ starten" }).click();
			await expect(page.getByRole("button", { name: /^Alles/ })).toBeEnabled({ timeout: 60000 });
			await page.goto("/mehr");
		}
		await details.click();
	}
	function usage(now: number): SpotifyUsageReport {
		const day: SpotifyUsageTotals = {
			sent: 5,
			read: 3,
			write: 1,
			refresh: 1,
			blocked: 9,
			quota: 1,
			rate: 0,
			network: 0,
		};
		const older: SpotifyUsageTotals = {
			sent: 10,
			read: 7,
			write: 2,
			refresh: 1,
			blocked: 0,
			quota: 0,
			rate: 0,
			network: 0,
		};
		const totals: SpotifyUsageTotals = {
			sent: 15,
			read: 10,
			write: 3,
			refresh: 2,
			blocked: 9,
			quota: 1,
			rate: 0,
			network: 0,
		};
		return {
			policy: "confirmed-operation-v1",
			generatedAt: now,
			startedAt: now - 40 * 3600_000,
			retentionHours: 720,
			listenerCapacity: 5,
			registeredListeners: 5,
			observedListeners: 2,
			overflowObserved: false,
			totals,
			listeners: [
				{ listener: "Nutzer 1", totals: day },
				{ listener: "Nutzer 2", totals: older },
			],
			operations: [
				{
					operation: "GET /artists/:id/albums",
					totals: day,
					responses: { "429:quota": 1, "200:none": 2 },
				},
				{ operation: "PUT /me/player/play", totals: older, responses: { "204:none": 2 } },
			],
			hours: [
				{ hour: Math.floor(now / 3600_000), totals: day },
				{ hour: Math.floor(now / 3600_000) - 40, totals: older },
			],
			episodes: [
				{
					id: 1,
					listener: "Nutzer 1",
					operation: "GET /artists/:id/albums",
					firstFailureAt: now - 60_000,
					lastFailureAt: now - 50_000,
					reason: "QUOTA_EXCEEDED",
					retryAfter: "49",
					earliestRetryAt: now - 1000,
					attempts: 3,
					lastAttemptAt: now,
					lastStatus: 200,
					firstSuccessAt: now,
				},
			],
		};
	}
	test("shows app-wide observations without exposing identities or inventing remaining capacity", async ({
		page,
	}) => {
		const now = Date.now();
		const report = usage(now);
		let reads = 0;
		await page.route("**/api/spotify/usage", (route) => {
			reads++;
			return route.fulfill({ json: report });
		});
		await page.route("**/api/spotify/diagnostics", (route) =>
			route.fulfill({
				json: { policyVersion: 2, cooldown: null, operationCooldowns: [], requests: null },
			}),
		);
		await openDiagnostics(page);
		const tracker = page.getByRole("region", { name: "Gemeinsame Spotify-Nutzung" });
		await expect(tracker).toContainText("2 Konten mit beobachteten Anfragen");
		await expect(tracker).toContainText("5 angemeldete Konten");
		await expect(tracker).toContainText("Bis zu 5 Konten");
		await expect(tracker).toContainText(
			"3 Leseversuche · 1 Schreibversuch · 1 Token-Erneuerung · 9 lokal zurückgehalten · 1 echte 429-Antwort",
		);
		await expect(tracker).toContainText(
			"10 Leseversuche · 3 Schreibversuche · 2 Token-Erneuerungen",
		);
		await expect(tracker).toContainText("720 Stundenblöcke");
		await expect(tracker).toContainText("Andere Apps und deren Anfragen sind hier nicht sichtbar");
		await tracker.getByText("Operationen und anonyme Konten", { exact: true }).click();
		await expect(tracker.getByText("Nutzer 1", { exact: true })).toBeVisible();
		await expect(tracker.getByText("Nutzer 2", { exact: true })).toBeVisible();
		await tracker.getByText("Bestätigte 429 und beobachtete Erholung", { exact: true }).click();
		await tracker
			.getByText(/Nutzer 1 · GET \/artists\/:id\/albums · Erfolg danach beobachtet/)
			.click();
		await expect(tracker.getByText("Erster anschließender Erfolg", { exact: true })).toBeVisible();
		await expect(tracker).toContainText("nicht den genauen Reset-Zeitpunkt");
		await expect(tracker).toContainText("HTTP 200 · 3 Versuche");
		expect(await tracker.textContent()).not.toMatch(
			/spotify:user:|Bearer|access_token|mika@|remainingcapacity|übrige Anfragen/,
		);
		expect(reads).toBeGreaterThan(0);
		await checkPage(page, "shared usage mobile");
		await checkText(page, "shared usage mobile");
		for (const theme of ["light", "dark"] as const) {
			await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
			await page.evaluate(async () => {
				(document.activeElement as HTMLElement)?.blur();
				window.scrollTo(0, 0);
				await new Promise(requestAnimationFrame);
				await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})));
			});
			await page.screenshot({
				path: `.impeccable/review/spotify-usage-${theme}.png`,
				fullPage: true,
			});
		}
	});
	test("holds only confirmed operations and never revives a legacy inferred global gate", async ({
		page,
	}) => {
		let until: number | null = Date.now() + 30363_000;
		const legacy = {
			until: Date.now() + 300_000,
			kind: "quota",
			reason: "LEGACY_INFERRED",
			retryAfter: "300",
			observedAt: Date.now(),
		};
		await page.route("**/api/spotify/usage", (route) => route.fulfill({ json: usage(Date.now()) }));
		await page.route("**/api/spotify/diagnostics", (route) =>
			route.fulfill({
				json: {
					policyVersion: 2,
					cooldown: legacy,
					catalogQuarantine: legacy,
					operationCooldowns: [
						{
							operation: "GET /me/player/devices",
							until,
							kind: "quota",
							reason: "QUOTA_EXCEEDED",
							retryAfter: until === null ? null : "30363",
							observedAt: Date.now(),
						},
					],
					availability: {
						testedAt: Date.now(),
						outcomes: {
							devices: { state: "held", status: 429, reason: "QUOTA_EXCEEDED" },
							player: { state: "available", status: 204 },
							history: { state: "available", status: 200 },
						},
						catalog: "untested",
						controls: "untested",
						stopped: false,
					},
					requests: null,
				},
			}),
		);
		await openDiagnostics(page);
		await expect(page.getByText("Abfrage erfolgreich · 204", { exact: true })).toBeVisible();
		await expect(page.getByText("Abfrage erfolgreich · 200", { exact: true })).toBeVisible();
		await expect(page.getByText(/Bestätigte 429 · diese Abfrage wartet/)).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Geräte-Freigabe prüfen", exact: true }),
		).toBeDisabled();
		await expect(
			page.getByText("8 Stunden, 26 Minuten, 3 Sekunden (30.363 Sekunden)", { exact: true }),
		).toBeVisible();
		await expect(page.getByText(/Europe\/Berlin/).first()).toBeVisible();
		expect(await page.locator(".more__body").first().textContent()).not.toContain(
			"LEGACY_INFERRED",
		);
		await expect(
			page.getByText(/Starten, Pausieren und Übertragen wurden nicht geprüft/),
		).toBeVisible();
		until = Date.now() - 1;
		await page.getByRole("button", { name: "Status aktualisieren", exact: true }).click();
		await expect(
			page.getByRole("button", { name: "Geräte-Freigabe prüfen", exact: true }),
		).toBeEnabled();
		until = null;
		await page.getByRole("button", { name: "Status aktualisieren", exact: true }).click();
		await expect(page.getByText("Nicht von Spotify angegeben", { exact: true })).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Geräte-Freigabe prüfen", exact: true }),
		).toBeEnabled();
		await checkPage(page, "confirmed operation gates");
		await checkText(page, "confirmed operation gates");
	});
	test("shows tracking failure with a retry and does not turn it into a Spotify block", async ({
		page,
	}) => {
		let fail = true;
		await page.route("**/api/spotify/usage", (route) =>
			route.fulfill(
				fail
					? {
							status: 503,
							json: {
								error: { code: "tracking_unavailable", message: "Messdaten nicht erreichbar" },
							},
						}
					: { json: usage(Date.now()) },
			),
		);
		await page.route("**/api/spotify/diagnostics", (route) =>
			route.fulfill({
				json: { policyVersion: 2, cooldown: null, operationCooldowns: [], requests: null },
			}),
		);
		await openDiagnostics(page);
		await expect(page.getByRole("alert")).toContainText("Messdaten nicht erreichbar");
		await expect(
			page.getByRole("button", { name: "Funktionen gezielt testen", exact: true }),
		).toBeEnabled();
		fail = false;
		await page.getByRole("button", { name: "Status aktualisieren", exact: true }).click();
		await expect(page.getByRole("region", { name: "Gemeinsame Spotify-Nutzung" })).toBeVisible();
	});
	test("requires authentication and request protection for the availability trial", async ({
		request,
	}) => {
		expect((await request.post("/api/spotify/availability-test")).status()).toBe(403);
		expect(
			(await request.post("/api/spotify/availability-test", { headers: { "x-ts": "1" } })).status(),
		).toBe(401);
		expect((await request.get("/api/spotify/usage")).status()).toBe(401);
	});
});

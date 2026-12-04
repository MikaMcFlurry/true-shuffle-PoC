/**
 * Home Assistant „letzte Kassette fortsetzen“ (1.4.1) against the real Worker
 * (wrangler dev) and the Spotify stand-in: the route answers without a session
 * cookie, only with the HA key, only for its bound listener, and continues the
 * last cassette — not the song Spotify played outside true-shuffle since.
 * A listener of its own (ha-hoerer), so the other specs' state stays apart.
 */
import { type BrowserContext, expect, type Page, test } from "@playwright/test";

const CONTROL = "http://127.0.0.1:8788/__control";
const KEY = "e2e-ha-key-e2e-ha-key-e2e-ha-key-0001";
const PATH = "/api/integrations/ha/resume";

function acknowledgeRelease(context: BrowserContext): void {
	const handle = (p: Page) =>
		void p.addLocatorHandler(p.getByRole("dialog", { name: /^Neu in Version / }), (d) =>
			d.getByRole("button", { name: "Verstanden" }).click(),
		);
	for (const p of context.pages()) handle(p);
	context.on("page", handle);
}

async function signIn(page: Page): Promise<void> {
	await page.goto("/");
	await page.getByRole("link", { name: "Mit Spotify anmelden" }).click();
	const onboarding = page.getByText("Wähle, welche Playlists Kassetten werden");
	const home = page.getByRole("button", { name: /^Alles/ });
	await expect(onboarding.or(home)).toBeVisible();
	if (await onboarding.isVisible()) {
		await page.getByRole("checkbox", { name: /Indie & Gitarren/ }).check();
		await page.getByRole("button", { name: /Kassetten? anlegen/ }).click();
	}
	await expect(home).toBeEnabled({ timeout: 60_000 });
}

type Control = { current: string | null; context: string | null; playing: boolean };
const control = async (page: Page, path: string): Promise<Control> =>
	(await (await page.request.get(`${CONTROL}/${path}`)).json()) as Control;

test.afterAll(async ({ request }) => {
	await request.get(`${CONTROL}/listener?id=mika`);
});

test("HA setzt die letzte Kassette fort, nicht die Spotify-Wiedergabe danach", async ({
	page,
	playwright,
}) => {
	acknowledgeRelease(page.context());
	await control(page, "listener?id=ha-hoerer");
	await signIn(page);

	// A cookie-free client, as Home Assistant is.
	const ha = await playwright.request.newContext({ baseURL: "http://127.0.0.1:8787" });
	const post = (data: unknown, key = KEY) =>
		ha.post(PATH, {
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			data: data as Record<string, unknown>,
		});

	// No cassette played yet: refused, nothing started.
	const none = await post({ device_name: "Schreibtisch" });
	expect(none.status()).toBe(409);
	expect((await none.json()).error.code).toBe("no_cassette");
	expect((await control(page, "status")).playing).toBe(false);

	// The edge: key, body, method.
	expect((await post({ device_name: "Schreibtisch" }, `${KEY}x`)).status()).toBe(401);
	expect((await ha.post(PATH, { data: { device_name: "Schreibtisch" } })).status()).toBe(401);
	expect((await post({})).status()).toBe(400);
	// Body read only after the key, at most 1 KB of it.
	const big = { device_name: "Schreibtisch", pad: "x".repeat(2_000) };
	expect((await post(big, `${KEY}x`)).status()).toBe(401);
	const tooLarge = await post(big);
	expect(tooLarge.status()).toBe(413);
	expect((await tooLarge.json()).error.code).toBe("too_large");
	expect((await ha.get(PATH)).status()).toBe(405);

	// Mika plays „Alles“ in the app for a while, then pauses.
	const state = await (await page.request.get("/api/state")).json();
	const alles = state.stations.find((s: { kind: string }) => s.kind === "all");
	// A fresh listener's cassette may still be prepared: the app's start, until it plays.
	await expect
		.poll(
			async () => {
				const r = await page.request.post(`/api/stations/${alles.id}/play`, {
					headers: { "x-ts": "1" },
					data: { deviceId: "mika-phone" },
				});
				const b = await r.json();
				return b.ok === true ? "ok" : (b.error?.code ?? b.error?.message ?? r.status());
			},
			{ timeout: 60_000, intervals: [3_000] },
		)
		.toBe("ok");
	await control(page, "advance?ms=400000");
	await page.request.get("/api/state?live=1&refresh=1");
	const cassette = await control(page, "status");
	expect(cassette.context).toMatch(/^spotify:playlist:/);
	expect(
		(await page.request.post("/api/player/pause", { headers: { "x-ts": "1" }, data: {} })).ok(),
	).toBe(true);
	await page.request.get("/api/state?live=1&refresh=1");

	// Then something else in Spotify itself, outside true-shuffle.
	await control(page, `play-song?id=${cassette.current}&context=spotify:album:fremd`);
	await page.request.get("/api/state?live=1&refresh=1");
	expect((await control(page, "status")).context).toBe("spotify:album:fremd");

	// Unknown device: refused, the outside playback untouched.
	const unknown = await post({ device_name: "Badezimmer" });
	expect(unknown.status()).toBe(404);
	expect((await unknown.json()).devices).toContain("Schreibtisch");
	expect((await control(page, "status")).context).toBe("spotify:album:fremd");

	// The saved place as the app shows it: the song its own „Fortsetzen“ would start.
	const savedPlace = (await (await page.request.get("/api/state")).json()).session;
	expect(savedPlace.stationId).toBe(alles.id);
	const savedSong = savedPlace.queue[0].track.id as string;

	// Home Assistant: the cassette again, on the desk.
	const r = await post({ device_name: "schreibtisch" });
	expect(r.status()).toBe(200);
	const body = await r.json();
	expect(body).toMatchObject({
		ok: true,
		cassette: { id: alles.id },
		track: { id: savedSong },
		device: { id: "mika-desk", name: "Schreibtisch" },
	});
	expect(body.message).toContain("läuft weiter auf „Schreibtisch“");
	const after = await control(page, "status");
	expect(after.context).toBe(cassette.context);
	expect(after.current).toBe(savedSong);
	expect(after.playing).toBe(true);
	await ha.dispose();
});

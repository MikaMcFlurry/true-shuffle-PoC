/**
 * 1.4.4: the Verlauf list in the real app, with synthetic pages answered by
 * the test (no real plays, no Spotify): a fast second tap or a late answer
 * never shows a play twice, two real plays of a song in one minute stay two
 * rows told apart by their seconds, and a short page is not the end. Phone
 * sizes down to 320 px: nothing runs out of the row.
 */

import { type BrowserContext, expect, type Page, type Route, test } from "@playwright/test";
import type { HistoryEntry, HistoryPage } from "../src/shared/api";

function acknowledgeRelease(context: BrowserContext): void {
	const handle = (p: Page) =>
		void p.addLocatorHandler(p.getByRole("dialog", { name: /^Neu in Version / }), (d) =>
			d.getByRole("button", { name: "Verstanden" }).click(),
		);
	for (const p of context.pages()) handle(p);
	context.on("page", handle);
}
test.beforeEach(({ context }) => acknowledgeRelease(context));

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

// Noon today (Berlin and UTC alike are the same day at noon): one day group.
const NOON = (() => {
	const d = new Date();
	d.setHours(12, 0, 0, 0);
	return d.getTime();
})();
const id = (n: number) => `syn${String(n).padStart(19, "0")}`;
const entry = (n: number, playedAt: number): HistoryEntry => ({
	id: id(n),
	name: `Testsong ${n}`,
	artists: "Testband",
	album: "Testalbum",
	imageUrl: null,
	durationMs: 180_000,
	thumb: 0,
	playedAt,
	stationName: null,
	ignored: false,
});

/** Page 1: 60 plays, the newest two the same song 20 s apart in one minute. */
const page1: HistoryEntry[] = [entry(1, NOON + 40_000), entry(1, NOON + 20_000)];
for (let i = 2; i < 60; i++) page1.push(entry(i, NOON - i * 60_000));
/** Page 2 overlaps page 1 by its last five plays (a late, shifted answer). */
const page2: HistoryEntry[] = [...page1.slice(55)];
for (let i = 60; i < 115; i++) page2.push(entry(i, NOON - i * 60_000));

async function answer(page: Page, olderDelayMs: number, older: () => void) {
	await page.route("**/api/history?*", async (route: Route) => {
		const url = new URL(route.request().url());
		if (url.pathname !== "/api/history") return route.fallback();
		// An app from before 1.4.4 asks without v=2 and reads a bare list (for the counter-check).
		const bare = !url.searchParams.has("v");
		if (!url.searchParams.has("before")) {
			if (bare) return route.fulfill({ json: page1 });
			const p: HistoryPage = {
				entries: page1,
				next: { at: page1[59]!.playedAt, id: page1[59]!.id },
			};
			return route.fulfill({ json: p });
		}
		older();
		await new Promise((r) => setTimeout(r, olderDelayMs));
		if (bare) return route.fulfill({ json: page2 });
		const p: HistoryPage = { entries: page2, next: null };
		return route.fulfill({ json: p });
	});
}

const rows = (page: Page) => page.locator("ol.list.hist > li.hist-row");

for (const [label, viewport] of [
	["320", { width: 320, height: 640 }],
	["375", { width: 375, height: 667 }],
	["desktop", { width: 1280, height: 800 }],
] as const)
	test.describe(label, () => {
		test.use({ viewport });

		test(`1.4.4 Verlauf: no play twice, repeats in one minute told apart (${label})`, async ({
			page,
		}) => {
			test.setTimeout(120_000);
			await signIn(page);
			let olderAsked = 0;
			await answer(page, 800, () => olderAsked++);
			await page.getByRole("link", { name: "Verlauf", exact: true }).click();
			await expect(rows(page)).toHaveCount(60);
			// Two real plays of one song in one minute: two rows, with seconds.
			for (const n of [0, 1]) await expect(rows(page).nth(n)).toContainText("Testsong 1");
			await expect(rows(page).nth(0).locator("time")).toHaveText(/^\d\d:\d\d:40$/);
			await expect(rows(page).nth(1).locator("time")).toHaveText(/^\d\d:\d\d:20$/);
			// Any other row shows the time without seconds.
			await expect(rows(page).nth(2).locator("time")).toHaveText(/^\d\d:\d\d$/);
			// Covers and titles stay in one line, with and without seconds.
			const lefts = await rows(page)
				.locator(".hist-row__main")
				.evaluateAll((els) => els.slice(0, 4).map((e) => Math.round(e.getBoundingClientRect().x)));
			expect(new Set(lefts).size).toBe(1);
			// Two taps in one go, before the button can show „Lädt …“.
			const more = page.getByRole("button", { name: "Ältere laden" });
			await more.evaluate((b: HTMLButtonElement) => {
				b.click();
				b.click();
			});
			await expect(rows(page)).toHaveCount(115);
			await page.waitForTimeout(1200);
			expect(olderAsked).toBe(1);
			await expect(rows(page)).toHaveCount(115);
			const keys = await rows(page).evaluateAll((els) =>
				els.map((e) => `${e.querySelector("time")?.getAttribute("datetime")}|${e.textContent}`),
			);
			expect(new Set(keys).size).toBe(115);
			// Nothing older: no button.
			await expect(more).toHaveCount(0);
			// Nothing runs out of a row or makes the page scroll sideways.
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth,
			);
			expect(overflow).toBeLessThanOrEqual(0);
			const box = await rows(page).first().locator("time").boundingBox();
			expect(box!.x).toBeGreaterThanOrEqual(0);
			expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
			if (label === "375") {
				await page.screenshot({ path: "e2e/.artifacts/history-dedupe-375.png", fullPage: false });
			}
		});
	});

test.describe("keyboard and a short page", () => {
	test.use({ viewport: { width: 375, height: 667 } });
	test("1.4.4 Verlauf: a short page with more stored keeps „Ältere laden“; Enter loads it once", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		await signIn(page);
		let olderAsked = 0;
		await page.route("**/api/history?*", async (route: Route) => {
			const url = new URL(route.request().url());
			if (url.pathname !== "/api/history") return route.fallback();
			if (!url.searchParams.has("before")) {
				// Only 40 shown (20 plays could not be named), but more is stored.
				const p: HistoryPage = {
					entries: page1.slice(0, 40),
					next: { at: page1[59]!.playedAt, id: page1[59]!.id },
				};
				return route.fulfill({ json: p });
			}
			olderAsked++;
			const p: HistoryPage = { entries: page2.slice(5), next: null };
			return route.fulfill({ json: p });
		});
		await page.getByRole("link", { name: "Verlauf", exact: true }).click();
		await expect(rows(page)).toHaveCount(40);
		const more = page.getByRole("button", { name: "Ältere laden" });
		await expect(more).toBeVisible();
		await more.focus();
		await page.keyboard.press("Enter");
		await expect(rows(page)).toHaveCount(95);
		expect(olderAsked).toBe(1);
	});

	test("1.4.4 Verlauf: a first page with nothing to show but more stored is not „Noch nichts gehört“", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		await signIn(page);
		await page.route("**/api/history?*", async (route: Route) => {
			const url = new URL(route.request().url());
			if (url.pathname !== "/api/history") return route.fallback();
			// 60 stored, none of them could be named: an empty page with a cursor.
			const p: HistoryPage = url.searchParams.has("before")
				? { entries: page2.slice(5), next: null }
				: { entries: [], next: { at: page1[59]!.playedAt, id: page1[59]!.id } };
			return route.fulfill({ json: p });
		});
		await page.getByRole("link", { name: "Verlauf", exact: true }).click();
		const more = page.getByRole("button", { name: "Ältere laden" });
		await expect(more).toBeVisible();
		await expect(page.getByText("Noch nichts gehört")).toHaveCount(0);
		await expect(page.getByText(/Ältere\s+sind gespeichert/)).toBeVisible();
		await more.click();
		await expect(rows(page)).toHaveCount(55);
		await expect(more).toHaveCount(0);
		await expect(page.getByText(/Ältere\s+sind gespeichert/)).toHaveCount(0);
	});
});

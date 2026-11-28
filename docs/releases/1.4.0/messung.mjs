// Measures the two journeys on the running build (390x844, fresh sign-in on the
// local fake): node measure.mjs <label> > out.json
import { createRequire } from "node:module";
const require = createRequire(process.cwd() + "/package.json");
const { chromium } = require("@playwright/test");
const label = process.argv[2];
const browser = await chromium.launch();
const ctx = await browser.newContext({
	baseURL: "http://127.0.0.1:8787",
	locale: "de-DE",
	viewport: { width: 390, height: 844 },
	reducedMotion: "reduce",
});
const page = await ctx.newPage();
await page.goto("/");
await page.getByRole("link", { name: "Mit Spotify anmelden" }).click();
await page.waitForLoadState("networkidle");
await page.waitForTimeout(1500);
const ok = page.getByRole("button", { name: "Verstanden" });
if (await ok.isVisible()) await ok.click();
await page.evaluate(() => scrollTo(0, 0));
const r = { label };

// J1: paused state — what of song, saved place, state and the key is in the first screen?
r.firstScreen = await page.evaluate(() => {
	const H = innerHeight - (document.querySelector(".tabbar")?.getBoundingClientRect().height ?? 0);
	const vis = (sel) => {
		const e = document.querySelector(sel);
		if (!e) return "missing";
		const b = e.getBoundingClientRect();
		return b.top >= 0 && b.bottom <= H ? "full" : b.top < H ? "partly" : "below";
	};
	const y = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().top ?? -1);
	return {
		visibleHeight: H,
		songTitle: vis(".now-copy h2"),
		savedPlace: vis(".progress-labels"),
		state: vis(".session-status"),
		stateSentence: vis(".player-state__line"),
		mainKey: vis(".transport-main"),
		otherKeys: vis(".transport-keys"),
		y_songTitle: y(".now-copy h2"),
		y_state: y(".session-status"),
		y_mainKey: y(".transport-main"),
		// distance between the state line and the key that acts on it
		stateToKeyPx: Math.abs(y(".session-status") - y(".transport-main")),
	};
});

// J2: insert another cassette and get to its start key.
const steps = [];
const mainY = async () =>
	page.evaluate(() => Math.round(document.querySelector(".transport-main").getBoundingClientRect().top + scrollY));
const caseBtn = page.getByRole("button", { name: /^Kassette wechseln/ });
if (await caseBtn.count()) {
	await caseBtn.click();
	steps.push({ action: "tap", what: "Kassettenfenster", scrollPx: 0 });
	await page.getByRole("dialog", { name: "Kassettentasche" }).getByRole("button", { name: /^Lange Autofahrt/ }).click();
	steps.push({ action: "tap", what: "Kassette Lange Autofahrt", scrollPx: 0 });
	await page.waitForTimeout(300);
	r.focusAfterPick = await page.evaluate(() => document.activeElement?.className ?? null);
} else {
	const tape = page.getByRole("region", { name: "Andere Kassette einlegen" }).getByRole("button", { name: /^Lange Autofahrt/ });
	const docY = await tape.evaluate((e) => Math.round(e.getBoundingClientRect().top + scrollY));
	const scrollDown = Math.max(0, docY - 400);
	steps.push({ action: "scroll", what: "bis Andere Kassette einlegen", scrollPx: scrollDown });
	await tape.scrollIntoViewIfNeeded();
	await tape.click();
	steps.push({ action: "tap", what: "Kassette Lange Autofahrt", scrollPx: 0 });
	const keyY = await mainY();
	const now = await page.evaluate(() => scrollY);
	const back = Math.max(0, Math.round(now - Math.max(0, keyY - 400)));
	if (back > 0) steps.push({ action: "scroll", what: "zurück zur Starttaste", scrollPx: back });
	await page.locator(".transport-main").scrollIntoViewIfNeeded();
}
await page.waitForTimeout(300);
const keyText = (await page.locator(".transport-main").getAttribute("aria-label")) ?? (await page.locator(".transport-main").textContent());
const keyInView = await page.evaluate(() => {
	const b = document.querySelector(".transport-main").getBoundingClientRect();
	return b.top >= 0 && b.bottom <= innerHeight;
});
steps.push({ action: "tap", what: `Starttaste „${keyText?.trim()}“ (im Blick: ${keyInView})`, scrollPx: 0 });
r.changeTape = {
	steps,
	taps: steps.filter((s) => s.action === "tap").length,
	scrolls: steps.filter((s) => s.action === "scroll").length,
	scrollPx: steps.reduce((a, s) => a + s.scrollPx, 0),
};

// J3: /sender — how many cassettes start in the first screen?
await page.goto("/sender");
await page.waitForTimeout(1200);
r.shelf = await page.evaluate(() => {
	const H = innerHeight - (document.querySelector(".tabbar")?.getBoundingClientRect().height ?? 0);
	const cards = [...document.querySelectorAll(".tapecard")].map((c) => c.getBoundingClientRect());
	return {
		cards: cards.length,
		fullyInFirstScreen: cards.filter((b) => b.top >= 0 && b.bottom <= H).length,
		startedInFirstScreen: cards.filter((b) => b.top < H).length,
		cardHeightPx: Math.round(cards[0]?.height ?? 0),
	};
});
// Page length of Jetzt, as a measure of how much the listener scrolls through.
await page.goto("/");
await page.waitForTimeout(1200);
r.homePageHeightPx = await page.evaluate(() => document.documentElement.scrollHeight);
console.log(JSON.stringify(r, null, 2));
await browser.close();

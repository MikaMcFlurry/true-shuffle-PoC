// Same state, three clients: live 1.3.2, PR #42 ("Walkman") and this branch ("Mixtape").
//
// One Worker and one Spotify fake hold ONE listener state; between captures only
// the served client files are swapped (run.sh use <build>). So "paused at 1:37",
// "plays" and "another cassette inserted" are byte-for-byte the same server state
// for all three clients, the same song included.
//
// node docs/releases/1.4.0/vergleich.mjs <out-dir> <base-url> <fake-url> <run.sh>
// Synthetic data only (e2e/fake-server.ts). No real account, no network beyond 127.0.0.1.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// WebKit needs a Playwright whose browser is installed: PW_FROM=<dir with node_modules/playwright>.
const require = createRequire(`${process.env.PW_FROM ?? process.cwd()}/package.json`);
const { webkit, devices } = require(process.env.PW_FROM ? "playwright" : "@playwright/test");
const [OUT, BASE, FAKE, RUN] = process.argv.slice(2);
const BUILDS = ["live", "pr42", "mixtape"];
mkdirSync(OUT, { recursive: true });
const use = (b) => execFileSync(RUN, ["use", b]);
const fake = async (q) => (await fetch(`${FAKE}/__control/${q}`)).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await webkit.launch();
const report = {
	profile: "WebKit, iPhone 15 (touch, DPR 3), 390x844, de-DE, reduced motion",
	builds: {},
	start: new Date().toISOString(),
};

async function context(scheme = "light") {
	const ctx = await browser.newContext({
		...devices["iPhone 15"],
		viewport: { width: 390, height: 844 },
		baseURL: BASE,
		locale: "de-DE",
		timezoneId: "Europe/Berlin",
		colorScheme: scheme,
		reducedMotion: "reduce",
	});
	return ctx;
}
const ctx = await context();
const page = await ctx.newPage();
const external = [];
page.on("request", (r) => {
	const u = r.url();
	if (!u.startsWith(BASE) && !/^(data|blob|about):/.test(u)) external.push(u);
});

/** Closes the release notice the normal way, by its own key, when it is open. */
async function dismiss() {
	const d = page.getByRole("dialog", { name: /^Neu in Version / });
	if (await d.isVisible().catch(() => false))
		await d.getByRole("button", { name: "Verstanden" }).tap().catch(() => {});
}

async function waitFor(text) {
	for (let i = 0; i < 90; i++) {
		await dismiss();
		if (await page.evaluate((t) => document.body.innerText.includes(t), text)) return;
		await sleep(500);
	}
	await page.screenshot({ path: join(OUT, "abbruch.png"), fullPage: true });
	throw new Error(`not seen: ${text}`);
}

const saved = () => waitFor("1:37 gespeichert");

async function settle() {
	await page.evaluate(async () => {
		await new Promise(requestAnimationFrame);
		await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})));
	});
	await sleep(400);
}

async function metrics() {
	return page.evaluate(() => {
		const tab = document.querySelector(".tabbar");
		const H = innerHeight - (tab ? tab.getBoundingClientRect().height : 0);
		const box = (sel) => {
			const e = document.querySelector(sel);
			if (!e) return null;
			const b = e.getBoundingClientRect();
			return {
				top: Math.round(b.top),
				bottom: Math.round(b.bottom),
				state: b.top >= 0 && b.bottom <= H ? "ganz" : b.top < H ? "angeschnitten" : "darunter",
			};
		};
		const keys = [...document.querySelectorAll(".transport-main, .transport-keys button")].map(
			(b) => {
				const r = b.getBoundingClientRect();
				return {
					name: (b.getAttribute("aria-label") ?? b.textContent ?? "").trim(),
					w: Math.round(r.width),
					h: Math.round(r.height),
				};
			},
		);
		return {
			sichtbareHoehe: Math.round(H),
			songtitel: box(".now-copy h2"),
			stelle: box(".progress-labels"),
			status: box(".session-status"),
			statussatz: box(".player-state__line"),
			haupttaste: box(".transport-main"),
			weitereTasten: box(".transport-keys"),
			kleinsteTaste: keys.reduce((m, k) => (k.h < m.h ? k : m), keys[0] ?? { h: 0 }),
			seitenhoehe: document.documentElement.scrollHeight,
			querUeberlauf: document.documentElement.scrollWidth - innerWidth,
		};
	});
}

async function shot(build, name) {
	await page.evaluate(() => scrollTo(0, 0));
	await settle();
	await page.screenshot({ path: join(OUT, `${name}__${build}.png`) });
	report.builds[build][name] = await metrics();
}

// --- setup once, with the live client (onboarding is the same in all three)
use("live");
await page.goto("/");
await page.getByRole("link", { name: "Mit Spotify anmelden" }).tap();
await page.waitForURL((u) => !u.pathname.startsWith("/auth"));
await page.locator("nav.tabbar, .scan-page").first().waitFor({ timeout: 30000 });
await sleep(1500);
await dismiss();
const initial = await (await page.request.get("/api/state")).json();
if (!initial.onboarded) {
	await page.getByRole("checkbox", { name: /Indie & Gitarren/ }).check();
	await page.getByRole("checkbox", { name: /Lange Autofahrt/ }).check();
	await page.getByRole("button", { name: "2 Kassetten anlegen" }).tap();
}
await page.waitForTimeout(3000);
await page.goto("/");
await waitFor("Andere Kassette einlegen");
await page.getByRole("button", { name: /^Indie & Gitarren/ }).first().tap();
await page.locator(".transport-main").waitFor();
await page.waitForFunction(() => !document.querySelector(".transport-main")?.disabled, null, {
	timeout: 60000,
});
await page.locator(".transport-main").tap();
for (let i = 0; i < 60 && !(await fake("status")).playing; i++) await sleep(500);
await fake("position?ms=97000&paused=1");
for (let i = 0; i < 30; i++) {
	await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
	const s = await (await page.request.get("/api/state")).json();
	if (s.session?.progressMs === 97000) break;
	await sleep(500);
}

// --- 1 paused, 2 swap (client only, nothing is sent), light
for (const b of BUILDS) {
	report.builds[b] = {};
	use(b);
	await page.goto("/");
	await saved();
	await dismiss();
	await shot(b, "1-pausiert");

	// Swap: open the way to another cassette, pick "Lange Autofahrt", reach the start key.
	const steps = [];
	const swap = page.getByRole("button", { name: /^Kassette wechseln/ });
	if (await swap.count()) {
		await swap.first().tap();
		steps.push({ aktion: "tippen", was: "Kassette wechseln", scrollPx: 0 });
		const sheet = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: /^Lange Autofahrt/ }) });
		await sheet.waitFor();
		await settle();
		await page.screenshot({ path: join(OUT, `3-auswahl__${b}.png`) });
		await sheet.getByRole("button", { name: /^Lange Autofahrt/ }).tap();
		steps.push({ aktion: "tippen", was: "Lange Autofahrt", scrollPx: 0 });
	} else {
		const region = page.getByRole("region", { name: "Andere Kassette einlegen" });
		const tape = region.getByRole("button", { name: /^Lange Autofahrt/ });
		const y = await tape.evaluate((e) => Math.round(e.getBoundingClientRect().top + scrollY));
		steps.push({ aktion: "scrollen", was: "bis Andere Kassette einlegen", scrollPx: Math.max(0, y - 400) });
		await tape.scrollIntoViewIfNeeded();
		await settle();
		await page.screenshot({ path: join(OUT, `3-auswahl__${b}.png`) });
		await tape.tap();
		steps.push({ aktion: "tippen", was: "Lange Autofahrt", scrollPx: 0 });
		const keyY = await page.locator(".transport-main").evaluate((e) => e.getBoundingClientRect().top + scrollY);
		const now = await page.evaluate(() => scrollY);
		const back = Math.max(0, Math.round(now - Math.max(0, keyY - 400)));
		if (back > 0) steps.push({ aktion: "scrollen", was: "zurück zur Starttaste", scrollPx: back });
	}
	await sleep(500);
	const focus = await page.evaluate(() => document.activeElement?.className ?? null);
	const keyInView = await page.locator(".transport-main").evaluate((e) => {
		const r = e.getBoundingClientRect();
		return r.top >= 0 && r.bottom <= innerHeight;
	});
	const keyName = (await page.locator(".transport-main").getAttribute("aria-label"))?.trim();
	steps.push({ aktion: "tippen", was: `Starttaste „${keyName}“`, scrollPx: 0 });
	await shot(b, "4-eingelegt");
	report.builds[b].wechsel = {
		schritte: steps,
		taps: steps.filter((s) => s.aktion === "tippen").length,
		scrollwege: steps.filter((s) => s.aktion === "scrollen").length,
		scrollPx: steps.reduce((a, s) => a + s.scrollPx, 0),
		fokusNachWahl: focus,
		starttasteImBlickOhneScrollen: keyInView,
		starttaste: keyName,
	};
}

// --- 5 dark, paused
await page.emulateMedia({ colorScheme: "dark" });
for (const b of BUILDS) {
	use(b);
	await page.goto("/");
	await saved();
	await shot(b, "5-pausiert-nacht");
}
await page.emulateMedia({ colorScheme: "light" });

// --- 2 plays: resume in the fake, let the Worker see it, capture each client
await fake("resume");
for (let i = 0; i < 30; i++) {
	await page.request.post("/api/sync", { headers: { "x-ts": "1" } });
	const s = await (await page.request.get("/api/state")).json();
	if (s.session?.status === "active") break;
	await sleep(500);
}
for (const b of BUILDS) {
	use(b);
	await page.goto("/");
	await waitFor("Pause");
	await dismiss();
	await shot(b, "2-spielt");
}
await fake("pause");

report.fremdanfragen = external;
report.ende = new Date().toISOString();
writeFileSync(join(OUT, "vergleich.json"), JSON.stringify(report, null, 1));
console.log(JSON.stringify(Object.fromEntries(Object.entries(report.builds).map(([k, v]) => [k, v.wechsel])), null, 1));
await browser.close();

/**
 * 1.4.2: what Jetzt says when Spotify holds playback back or the login is
 * gone. Since the per-operation policy (v2) the old global "backoff" was never
 * written, so Jetzt said nothing about a confirmed 429 (repo audit 28.12.2026).
 * Synthetic data only.
 */
import { expect, it } from "vitest";
import { RequestBudget } from "../../src/worker/spotify/client";
import { onboarded } from "./harness";

it("a 429 on the start without Retry-After is said on Jetzt, as an unknown wait", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.fake.failWhen = (m, path) =>
		m === "PUT" && path === "/me/player/play" ? { status: 429 } : null;
	const r = await h.hub.play(h.stationIds[0]!);
	expect(r.ok).toBe(false);
	const w = (await h.hub.state()).warnings.find((x) => x.code.endsWith("_command"));
	expect(w?.code).toBe("rate_command");
	expect(w?.message).toMatch(/Spotify bremst gerade: Spotify kann diese Tasten ablehnen/);
	expect(w?.message).toMatch(/Starten: Wann Spotify wieder annimmt, hat es nicht gesagt/);
	expect(w?.message).toMatch(/nicht gesagt/);
	expect(w?.message).toMatch(/Deine Stelle bleibt gespeichert/);
	expect(w?.message).toMatch(/Ein Tipp auf die Taste versucht es einmal/);
});

it("a confirmed wait with Retry-After names the time, and the warning goes once it has passed", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	let once = true;
	h.fake.failWhen = (m, path) => {
		if (!once || m !== "PUT" || path !== "/me/player/play") return null;
		once = false;
		return { status: 429, headers: { "retry-after": "120" } };
	};
	await h.hub.play(h.stationIds[0]!);
	const w = (await h.hub.state()).warnings.find((x) => x.code === "rate_command");
	expect(w?.message).toMatch(/Frühestens ab (\d\d\.\d\d\.\d\d, )?\d\d:\d\d Uhr/);
	h.clock.t += 181_000;
	expect((await h.hub.state()).warnings.some((x) => /^(rate|quota)/.test(x.code))).toBe(false);
});

it("a 429 on the player read offers the recheck of exactly that function", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.fake.failWhen = (m, path) =>
		m === "GET" && path === "/me/player/devices"
			? { status: 429, headers: { "retry-after": "600" } }
			: null;
	await h.hub.devices().catch(() => undefined);
	const w = (await h.hub.state()).warnings.find((x) => /^(rate|quota)_devices$/.test(x.code));
	expect(w?.message).toMatch(/die Geräteliste wird nicht aktualisiert/);
});

it("player and device list held at once: each its own line, its own time and its own recheck", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.fake.failWhen = (m, path) =>
		m === "GET" && path === "/me/player/devices"
			? { status: 429 }
			: m === "GET" && path === "/me/player"
				? { status: 429, headers: { "retry-after": "600" } }
				: null;
	await h.hub.devices().catch(() => undefined);
	await h.hub.sync(new RequestBudget(8), { force: true }).catch(() => undefined);
	const warnings = (await h.hub.state()).warnings;
	const devices = warnings.find((x) => x.code === "rate_devices");
	const player = warnings.find((x) => x.code === "rate");
	expect(devices?.message).toMatch(/Geräteliste.*nicht gesagt/);
	expect(player?.message).toMatch(/Wiedergabestand.*Frühestens ab/);
});

it("an unknown wait on Pause never hides the known time on Starten", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.fake.failWhen = (m, path) =>
		m === "PUT" && path === "/me/player/play"
			? { status: 429, headers: { "retry-after": "600" } }
			: null;
	await h.hub.play(h.stationIds[0]!);
	h.fake.failWhen = (m, path) =>
		m === "PUT" && path === "/me/player/pause" ? { status: 429 } : null;
	await h.hub.playerAction("pause").catch(() => undefined);
	const w = (await h.hub.state()).warnings.find((x) => x.code === "rate_command");
	expect(w?.message).toMatch(/Starten: Frühestens ab/);
	expect(w?.message).toMatch(/Pause: Wann Spotify wieder annimmt, hat es nicht gesagt/);
});

it("a lost login is said on Jetzt (the app shows „Neu mit Spotify verbinden“ for this code)", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.sql.run(
		`INSERT INTO kv(k,v) VALUES('auth_lost', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`,
		String(h.clock.t),
	);
	const w = (await h.hub.state()).warnings.find((x) => x.code === "auth");
	expect(w?.message).toMatch(/neu verbinden/);
});

it("the Verlauf export lists the own plays in a fixed shape and changes nothing", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	expect(await h.hub.play(h.stationIds[0]!)).toMatchObject({ ok: true });
	for (let i = 0; i < 3; i++) await h.listen(240_000);
	const count = () => h.sql.first<{ n: number }>("SELECT COUNT(*) AS n FROM plays")!.n;
	const before = count();
	const out = h.hub.historyExport();
	expect(out.schema).toBe("ts-plays-export/3");
	expect(out.rows).toHaveLength(before);
	expect(before).toBeGreaterThan(0);
	for (const r of out.rows) {
		expect(r).toHaveLength(7);
		expect(typeof r[0]).toBe("number");
		expect(typeof r[1]).toBe("string");
		// Only the song length leaves the stored metadata, never names.
		expect(r[5] === null || (typeof r[5] === "number" && r[5] > 0)).toBe(true);
	}
	expect(out.rows.some((r) => typeof r[5] === "number")).toBe(true);
	expect(JSON.stringify(out)).not.toMatch(/"name"|album|image/i);
	expect(count()).toBe(before);
	expect(h.hub.historyExport().rows).toEqual(out.rows);
});

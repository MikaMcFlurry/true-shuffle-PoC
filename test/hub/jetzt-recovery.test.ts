/**
 * 1.4.2: what Jetzt says when Spotify holds playback back or the login is
 * gone. Since the per-operation policy (v2) the old global "backoff" was never
 * written, so Jetzt said nothing about a confirmed 429 (repo audit 28.12.2026).
 * Synthetic data only.
 */
import { expect, it } from "vitest";
import { onboarded } from "./harness";

it("a 429 on the start without Retry-After is said on Jetzt, as an unknown wait", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.fake.failWhen = (m, path) => (m === "PUT" && path === "/me/player/play" ? { status: 429 } : null);
	const r = await h.hub.play(h.stationIds[0]!);
	expect(r.ok).toBe(false);
	const w = (await h.hub.state()).warnings.find((x) => x.code === "rate" || x.code === "quota");
	expect(w?.code).toBe("rate");
	expect(w?.message).toMatch(/Spotify bremst die Wiedergabe/);
	expect(w?.message).toMatch(/nicht gesagt/);
	expect(w?.message).toMatch(/deine Stelle bleibt gespeichert/);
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
	const w = (await h.hub.state()).warnings.find((x) => x.code === "rate");
	expect(w?.message).toMatch(/ab \d\d:\d\d Uhr wieder an/);
	h.clock.t += 121_000;
	expect((await h.hub.state()).warnings.some((x) => x.code === "rate" || x.code === "quota")).toBe(
		false,
	);
});

it("a lost login is said on Jetzt (the app shows „Neu mit Spotify verbinden“ for this code)", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	h.sql.run(`INSERT INTO kv(k,v) VALUES('auth_lost', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`, String(h.clock.t));
	const w = (await h.hub.state()).warnings.find((x) => x.code === "auth");
	expect(w?.message).toMatch(/neu verbinden/);
});

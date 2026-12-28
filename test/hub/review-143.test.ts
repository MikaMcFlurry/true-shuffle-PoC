/** Regressions from the independent review of 1.4.3 (28.12.2026). Synthetic data only. */
import { describe, expect, it } from "vitest";
import { type Harness, onboarded } from "./harness";

const MINUTE = 60_000;
const items = (id: string) => `/playlists/${id}/items`;

type SavedRow = {
	sessionId: string;
	currentIndex: number;
	entryIds: string[];
	contextUri: string;
	progressMs: number;
};
const session = (h: Harness, id: number): SavedRow | null => {
	const row = h.sql.first<{ data: string }>(
		"SELECT data FROM playback_sessions WHERE station_id = ?",
		id,
	);
	return row ? JSON.parse(row.data) : null;
};
const deckIds = (h: Harness, id: number): string[] =>
	JSON.parse(
		h.sql.first<{ deck: string }>("SELECT deck FROM stations WHERE id = ?", id)!.deck,
	).items.map((it: { id: string }) => it.id);
const deckPlaylist = (h: Harness, id: number): string =>
	h.sql.first<{ playlist_id: string }>("SELECT playlist_id FROM stations WHERE id = ?", id)!
		.playlist_id;

/** Playing the third song of the cassette, 40 s in, paused there and seen there. */
async function midway(tracks = 150) {
	const h = await onboarded({ tracks, playlists: [tracks], durationMs: 200_000 });
	const id = h.stationIds[0]!;
	expect(await h.hub.play(id)).toMatchObject({ ok: true });
	await h.listen(440_000);
	expect(await h.hub.playerAction("pause")).toMatchObject({ ok: true });
	await h.listen(MINUTE);
	const before = session(h, id)!;
	expect(before.currentIndex).toBeGreaterThan(0);
	expect(before.progressMs).toBeGreaterThan(20_000);
	const song = deckIds(h, id)[before.currentIndex]!;
	/** The place is untouched, and „fortsetzen“ goes on with that song from there. */
	const resumesThere = async () => {
		const kept = session(h, id);
		expect(kept).toMatchObject({ sessionId: before.sessionId, progressMs: before.progressMs });
		expect(deckIds(h, id)[kept!.currentIndex]).toBe(song);
		expect(await h.hub.play(id)).toMatchObject({ ok: true });
		const p = h.fake.user("mika").player;
		expect(h.fake.current()).toBe(song);
		expect(p.progressMs).toBe(before.progressMs);
		expect(p.contextUri).toBe(`spotify:playlist:${deckPlaylist(h, id)}`);
		// Spotify holds exactly the order the app shows.
		expect(h.fake.playlists.get(deckPlaylist(h, id))!.items).toEqual(deckIds(h, id));
		expect(deckIds(h, id)[session(h, id)!.currentIndex]).toBe(song);
	};
	return { h, id, before, song, resumesThere };
}

describe("„Neu mischen“ never costs the saved place", () => {
	it("keeps place and session when access to the source was lost", async () => {
		const h = await onboarded({ tracks: 24, playlists: [12], durationMs: 200_000 });
		const foreign = h.fake.addPlaylist("other", "Fremd", [...h.fake.tracks.keys()].slice(12, 24));
		foreign.followedBy.add("mika");
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		await h.hub.onboard([foreign.id]);
		await h.settle();
		const id = (await h.hub.state()).stations.find((s) => s.name === "Fremd")!.id;
		expect(await h.hub.play(id)).toMatchObject({ ok: true });
		await h.listen(30_000);
		expect(await h.hub.playerAction("pause")).toMatchObject({ ok: true });
		await h.listen(MINUTE);
		const before = session(h, id)!;
		const song = deckIds(h, id)[before.currentIndex]!;
		foreign.public = false;
		foreign.snapshot++;
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		h.restart();
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: false });
		h.restart();
		expect(session(h, id)).toMatchObject({
			sessionId: before.sessionId,
			currentIndex: before.currentIndex,
			progressMs: before.progressMs,
		});
		expect(await h.hub.play(id)).toMatchObject({ ok: true });
		expect(h.fake.current()).toBe(song);
		expect(h.fake.user("mika").player.progressMs).toBe(before.progressMs);
	});

	it("keeps it when Spotify breaks off in the middle of the new order", async () => {
		const { h, id, resumesThere } = await midway();
		h.fake.failWhen = (m, path) =>
			m === "POST" && path === items(deckPlaylist(h, id)) ? { status: 500 } : null;
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: false });
		h.restart();
		h.fake.failWhen = null;
		await resumesThere();
	});

	it("resumes without any playlist write while Spotify refuses those", async () => {
		const { h, id, resumesThere } = await midway();
		h.fake.failWhen = (m, path) =>
			m === "PUT" && path.endsWith("/items")
				? { status: 429, headers: { "retry-after": "3600" } }
				: null;
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: false });
		h.restart();
		await resumesThere();
	});

	it("keeps it when the deleted playlist cannot be made again yet", async () => {
		const { h, id, resumesThere } = await midway();
		h.fake.playlists.delete(deckPlaylist(h, id));
		h.fake.failWhen = (m, path) =>
			m === "POST" && path === "/me/playlists" ? { status: 500 } : null;
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: false });
		expect(await h.hub.play(id)).toMatchObject({ ok: false });
		h.restart();
		h.fake.failWhen = null;
		await resumesThere();
	});

	it("still replaces the place once the new order stands, even after a broken attempt", async () => {
		const { h, id, before } = await midway();
		h.fake.failWhen = (m, path) =>
			m === "POST" && path === items(deckPlaylist(h, id)) ? { status: 500 } : null;
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: false });
		h.fake.failWhen = null;
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({ ok: true });
		const now = session(h, id)!;
		expect(now.sessionId).not.toBe(before.sessionId);
		expect(now.currentIndex).toBe(0);
		expect(h.fake.playlists.get(deckPlaylist(h, id))!.items).toEqual(deckIds(h, id));
		expect(h.fake.current()).toBe(deckIds(h, id)[0]);
	});
});

const tokenCalls = (h: Harness) => h.fake.calls.filter((c) => c.endsWith("/api/token")).length;

describe("a refused app login (invalid_client) is asked rarely", () => {
	async function refused() {
		const h = await onboarded({ tracks: 12, playlists: [6] });
		await h.hub.play(h.stationIds[0]!);
		await h.listen(MINUTE);
		const handle = h.fake.handle.bind(h.fake);
		h.fake.handle = async (req) => {
			if (!new URL(req.url).pathname.endsWith("/api/token")) return handle(req);
			h.fake.calls.push("POST /accounts/api/token");
			return Response.json({ error: "invalid_client" }, { status: 401 });
		};
		h.clock.t += 3_600_000;
		return { h, start: tokenCalls(h), handle };
	}

	it("at most as often as 1.4.2, across restarts, and grows rarer", async () => {
		const { h, start } = await refused();
		const saved = h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='tokens'")!.v;
		await h.hub.alarm();
		await h.listen(MINUTE);
		h.restart();
		const minute = tokenCalls(h) - start;
		await h.listen(9 * MINUTE);
		const ten = tokenCalls(h) - start;
		await h.listen(24 * 60 * MINUTE);
		const day = tokenCalls(h) - start;
		expect(minute).toBeGreaterThan(0);
		// 1.4.2 in this very scenario: 2, 2 and 38 (1.4.3 as reviewed: 10, 82 and 11608).
		expect(minute).toBeLessThanOrEqual(2);
		expect(ten).toBeLessThanOrEqual(2);
		// Still tried by itself: a repaired app needs no visit.
		expect(day).toBeGreaterThan(ten);
		expect(day).toBeLessThanOrEqual(38);
		expect(h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='tokens'")!.v).toBe(saved);
		expect(h.hub.isConnected()).toBe(true);
	});

	it("sends one renewal per tap, and a 429 there still holds everything", async () => {
		const { h, start } = await refused();
		expect(await h.hub.play(h.stationIds[0]!)).toMatchObject({ ok: false });
		expect(tokenCalls(h) - start).toBe(1);
		// The wait it noted lets a tap through, once.
		expect(await h.hub.play(h.stationIds[0]!)).toMatchObject({ ok: false });
		expect(tokenCalls(h) - start).toBe(2);

		const other = await refused();
		const base = other.handle;
		other.h.fake.handle = async (req) => {
			if (!new URL(req.url).pathname.endsWith("/api/token")) return base(req);
			other.h.fake.calls.push("POST /accounts/api/token");
			return Response.json({}, { status: 429, headers: { "retry-after": "600" } });
		};
		await other.h.hub.alarm();
		await other.h.hub.devices().catch(() => {});
		other.h.restart();
		await other.h.listen(9 * MINUTE);
		expect(tokenCalls(other.h) - other.start).toBe(1);
	});

	it("recovers by itself, and a new sign-in forgets the wait", async () => {
		const { h, handle } = await refused();
		await h.hub.alarm();
		await h.listen(30 * MINUTE);
		h.fake.handle = handle;
		await h.listen(61 * MINUTE);
		expect((await h.hub.state()).warnings.filter((w) => w.code === "auth_config")).toEqual([]);
		expect(h.sql.first("SELECT v FROM kv WHERE k='auth_config'")).toBeNull();

		const again = await refused();
		await again.h.hub.alarm();
		await again.h.listen(10 * MINUTE);
		again.h.fake.handle = again.handle;
		await again.h.hub.connect(
			{ id: "mika", name: "Test", imageUrl: null },
			{
				accessToken: again.h.fake.issueToken("mika"),
				refreshToken: "new",
				expiresAt: again.h.clock.t + 3_600_000,
				scope: "all",
			},
		);
		expect(again.h.sql.first("SELECT v FROM kv WHERE k='auth_config'")).toBeNull();
		expect((await again.h.hub.devices()).length).toBeGreaterThan(0);
	});
});

describe("a re-read playlist changes as a whole or not at all", () => {
	const stock = (h: Harness, id: string) =>
		h.sql
			.all<{ data: string }>("SELECT data FROM pages WHERE source = ? ORDER BY page", `pl:${id}`)
			.flatMap((r) => (JSON.parse(r.data) as [string][]).map((t) => t[0]));

	async function sixty() {
		const h = await onboarded({ tracks: 60, playlists: [60] });
		const p = [...h.fake.playlists.values()].find((x) => x.name === "Playlist 1")!;
		const before = stock(h, p.id);
		expect(new Set(before).size).toBe(60);
		const meta = () =>
			h.sql.first("SELECT imported_snapshot, imported_count FROM playlists WHERE id = ?", p.id);
		p.items = p.items.slice().reverse();
		p.snapshot++;
		return { h, p, before, meta, metaBefore: meta() };
	}
	const rescan = async (h: Harness) => {
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
	};

	it.each([403, 404])(
		"keeps the complete old stock when page 2 is refused with %i",
		async (status) => {
			const { h, p, before, meta, metaBefore } = await sixty();
			const handle = h.fake.handle.bind(h.fake);
			h.fake.handle = async (req) => {
				const url = new URL(req.url);
				return url.pathname.endsWith(items(p.id)) &&
					req.method === "GET" &&
					Number(url.searchParams.get("offset") ?? 0) > 0
					? Response.json({ error: { status, message: "no" } }, { status })
					: handle(req);
			};
			await rescan(h);
			h.restart();
			expect(stock(h, p.id)).toEqual(before);
			expect(meta()).toEqual(metaBefore);
			expect(h.sql.all("SELECT DISTINCT source FROM pages WHERE source LIKE 'stage:%'")).toEqual(
				[],
			);
		},
	);

	it("goes on after an interruption and then shows the new stock in one step", async () => {
		const { h, p, before } = await sixty();
		const handle = h.fake.handle.bind(h.fake);
		let broken = true;
		h.fake.handle = async (req) => {
			const url = new URL(req.url);
			return broken &&
				url.pathname.endsWith(items(p.id)) &&
				Number(url.searchParams.get("offset") ?? 0) > 0
				? Response.json({ error: { status: 503, message: "later" } }, { status: 503 })
				: handle(req);
		};
		await rescan(h);
		expect(stock(h, p.id)).toEqual(before);
		h.restart();
		broken = false;
		await h.listen(2 * 60 * MINUTE);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(h.sql.all("SELECT DISTINCT source FROM pages WHERE source LIKE 'stage:%'")).toEqual([]);
	});
});

describe("a playlist Spotify answers for, but without one playable song", () => {
	it("is said as that, not as refused and not as still being prepared", async () => {
		const h = await onboarded({ tracks: 12, playlists: [6] });
		const p = h.fake.addPlaylist("mika", "Leer", [...h.fake.tracks.keys()].slice(6, 12));
		for (const id of p.items) h.fake.tracks.get(id)!.playable = false;
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		await h.hub.onboard([p.id]);
		await h.settle();
		const state = await h.hub.state();
		expect(h.hub.listPlaylists().find((x) => x.id === p.id)).toMatchObject({ readable: true });
		const st = state.stations.find((s) => s.name === "Leer")!;
		expect(st).toMatchObject({ ready: false, sourceEmpty: true });
		expect(st.sourceDenied).toBeFalsy();
		expect(state.warnings.map((w) => w.message).join()).toContain("keine abspielbaren Songs");
		expect(await h.hub.play(st.id)).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("keine abspielbaren Songs") },
		});
		// One song is released: the message goes and the cassette plays.
		h.fake.tracks.get(p.items[0]!)!.playable = true;
		p.snapshot++;
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		const after = await h.hub.state();
		expect(after.stations.find((s) => s.name === "Leer")).toMatchObject({ ready: true });
		expect(after.warnings.some((w) => w.message.includes("keine abspielbaren"))).toBe(false);
	});
});

describe("the reminder before a sign-in runs out", () => {
	it("knows a sign-in from before 1.4.3 when the log still has it, and guesses nothing", async () => {
		const h = await onboarded({ tracks: 12, playlists: [6] });
		const at = Number(h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='authorized_at'")!.v);
		h.sql.run("DELETE FROM kv WHERE k='authorized_at'");
		const upgrade = () => {
			h.sql.run("UPDATE kv SET v='9' WHERE k='schema_version'");
			h.restart();
		};
		upgrade();
		expect(Number(h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='authorized_at'")?.v)).toBe(
			at,
		);
		// Already known: left as it is.
		h.sql.run("UPDATE kv SET v='5' WHERE k='authorized_at'");
		upgrade();
		expect(h.sql.first("SELECT v FROM kv WHERE k='authorized_at'")).toMatchObject({ v: "5" });
		// No longer in the log: unknown stays unknown.
		h.sql.run("DELETE FROM kv WHERE k='authorized_at'");
		h.sql.run("DELETE FROM events WHERE kind='connect'");
		upgrade();
		expect(h.sql.first("SELECT v FROM kv WHERE k='authorized_at'")).toBeNull();
	});
});

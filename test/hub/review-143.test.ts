/** Regressions from the independent review of 1.4.3 (28.12.2026). Synthetic data only. */
import { describe, expect, it } from "vitest";
import { Keys } from "../../src/worker/lib/crypto";
import { FakeSpotify } from "../fakes/fake-spotify";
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

describe("„Neu mischen“ whose start Spotify refuses keeps the old place too", () => {
	const intent = (h: Harness, id: number) =>
		h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k = ?", `deck_intent:${id}`);

	it("without a device: nothing is written, nothing is lost", async () => {
		const { h, id, resumesThere } = await midway();
		const user = h.fake.user("mika");
		const devices = user.devices.splice(0);
		user.player.deviceId = null;
		h.clock.t += 5 * MINUTE;
		h.sql.run("DELETE FROM kv WHERE k IN ('spotify_devices', 'player')");
		const order = h.fake.playlists.get(deckPlaylist(h, id))!.items.slice();
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({
			ok: false,
			error: { code: "no_device" },
		});
		expect(h.fake.playlists.get(deckPlaylist(h, id))!.items).toEqual(order);
		h.restart();
		user.devices.push(...devices);
		h.sql.run("DELETE FROM kv WHERE k = 'spotify_devices'");
		await resumesThere();
	});

	it.each([
		["403 on the start", "/me/player/play", { status: 403 }],
		["429 on the start", "/me/player/play", { status: 429, headers: { "retry-after": "60" } }],
		["404 on the start", "/me/player/play", { status: 404 }],
		["429 on the modes before it", "/me/player/shuffle", { status: 429 }],
	])("%s: old session and order, put back into the playlist", async (_n, path, answer) => {
		const { h, id, before, resumesThere } = await midway();
		h.fake.user("mika").player.shuffle = true;
		const count = h.fake.playlists.size;
		const oldDeck = deckIds(h, id);
		h.fake.failWhen = (m, p) => (m === "PUT" && p === path ? answer : null);
		const refused = await h.hub.play(id, null, { newQueue: true });
		expect(refused).toMatchObject({ ok: false });
		expect(refused.uncertain).toBeFalsy();
		expect(session(h, id)).toMatchObject({
			...before,
			contextUri: expect.any(String),
			observedAt: expect.any(Number),
		});
		expect(session(h, id)).toMatchObject({ pending: null });
		expect(deckIds(h, id)).toEqual(oldDeck);
		h.restart();
		h.fake.failWhen = null;
		h.clock.t += 2 * MINUTE;
		// „429“ without a time: only a listener's tap tries it again.
		await resumesThere();
		expect(intent(h, id)).toBeNull();
		if (path !== "/me/player/play" || answer.status !== 404)
			expect(h.fake.playlists.size).toBe(count);
	});

	it("an unclear answer keeps the new order: it may be playing", async () => {
		const { h, id, before } = await midway();
		h.fake.failWhen = (m, p) => (m === "PUT" && p === "/me/player/play" ? { status: 502 } : null);
		expect(await h.hub.play(id, null, { newQueue: true })).toMatchObject({
			ok: false,
			uncertain: true,
		});
		expect(session(h, id)!.sessionId).not.toBe(before.sessionId);
		expect(h.fake.playlists.get(deckPlaylist(h, id))!.items).toEqual(deckIds(h, id));
	});

	it("a skip still waiting for its booking is neither lost nor counted twice", async () => {
		const run = async (refuse: boolean) => {
			const { h, id } = await midway();
			expect(await h.hub.play(id)).toMatchObject({ ok: true });
			expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
			await h.listen(5_000);
			const early = h.fake.current()!;
			expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
			await h.listen(20_000);
			const passed = JSON.parse(
				h.sql.first<{ deck: string }>("SELECT deck FROM stations WHERE id = ?", id)!.deck,
			).items.filter((it: { state: string }) => it.state === "passed");
			expect(passed.map((it: { id: string }) => it.id)).toContain(early);
			h.fake.failWhen = (m, p) =>
				refuse && m === "PUT" && p === "/me/player/play" ? { status: 403 } : null;
			await h.hub.play(id, null, { newQueue: true });
			h.fake.failWhen = null;
			await h.listen(60 * MINUTE);
			return (
				h.sql.first<{ early_skips: number }>("SELECT early_skips FROM memory WHERE id = ?", early)
					?.early_skips ?? 0
			);
		};
		expect(await run(false)).toBe(1);
		expect(await run(true)).toBe(1);
	});

	it.each([
		["accepted, then the instance ends before the answer arrives", true],
		["never reached Spotify, and the instance ends", false],
	])("a waiting skip is booked exactly once: %s", async (_, accepted) => {
		const { h, id } = await midway();
		expect(await h.hub.play(id)).toMatchObject({ ok: true });
		expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
		await h.listen(5_000);
		const early = h.fake.current()!;
		expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
		await h.listen(20_000);
		const handle = h.fake.handle.bind(h.fake);
		let hanging = false;
		const reached = new Promise<void>((seen) => {
			h.fake.handle = async (req) => {
				if (req.method !== "PUT" || !req.url.includes("/me/player/play")) return handle(req);
				if (accepted) await handle(req);
				hanging = true;
				seen();
				return new Promise<Response>(() => {});
			};
		});
		void h.hub.play(id, null, { newQueue: true });
		await reached;
		expect(hanging).toBe(true);
		h.fake.handle = handle;
		h.restart();
		await h.hub.alarm();
		await h.listen(60 * MINUTE);
		h.restart();
		await h.listen(60 * MINUTE);
		expect(
			h.sql.first<{ early_skips: number }>("SELECT early_skips FROM memory WHERE id = ?", early)
				?.early_skips ?? 0,
		).toBe(1);
	});

	it("a skip booked while Spotify still thinks about it is not booked again after the refusal", async () => {
		const { h, id } = await midway();
		expect(await h.hub.play(id)).toMatchObject({ ok: true });
		expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
		await h.listen(5_000);
		const early = h.fake.current()!;
		expect(await h.hub.playerAction("next")).toMatchObject({ ok: true });
		await h.listen(20_000);
		const handle = h.fake.handle.bind(h.fake);
		const booked = () =>
			h.sql.first<{ early_skips: number }>("SELECT early_skips FROM memory WHERE id = ?", early)
				?.early_skips ?? 0;
		let during = -1;
		h.fake.handle = async (req) => {
			if (req.method !== "PUT" || !req.url.includes("/me/player/play")) return handle(req);
			h.fake.handle = handle;
			h.clock.t += 25 * MINUTE;
			await h.hub.alarm();
			during = booked();
			return Response.json({ error: { status: 403, message: "no" } }, { status: 403 });
		};
		await h.hub.play(id, null, { newQueue: true });
		expect(during).toBe(1);
		await h.listen(60 * MINUTE);
		expect(booked()).toBe(1);
	});
});

describe("a refused playlist write makes no new playlist", () => {
	it.each([403, 404])("permanent %i: never more playlists than 1.4.2 made", async (status) => {
		const { h, id, before } = await midway();
		const count = h.fake.playlists.size;
		const refuse = (m: string, p: string) =>
			m === "PUT" && p.endsWith("/items") ? { status } : null;
		h.fake.failWhen = refuse;
		await h.hub.play(id, null, { newQueue: true });
		for (let i = 0; i < 3; i++) {
			h.restart();
			await h.hub.play(id);
		}
		// 1.4.2 in this scenario: 1.
		expect(h.fake.playlists.size - count).toBeLessThanOrEqual(status === 403 ? 0 : 1);
		expect(session(h, id)).toMatchObject({
			sessionId: before.sessionId,
			currentIndex: before.currentIndex,
			progressMs: before.progressMs,
		});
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

describe("a long import never leaves half a stock", () => {
	const source = (id: string) => `pl:${id}`;
	const stock = (h: Harness, id: string) =>
		h.sql
			.all<{ data: string }>("SELECT data FROM pages WHERE source = ? ORDER BY page", source(id))
			.flatMap((r) => (JSON.parse(r.data) as [string][]).map((t) => t[0]));
	const staged = (h: Harness) =>
		h.sql.all<{ source: string }>("SELECT DISTINCT source FROM pages WHERE source LIKE 'stage:%'");
	const row = (h: Harness, id: string) =>
		h.sql.first<{ imported_count: number }>(
			"SELECT imported_count FROM playlists WHERE id = ?",
			id,
		);
	const offset = (h: Harness, id: string) => {
		const job = h.sql.first<{ state: string }>(
			"SELECT state FROM jobs WHERE key = ?",
			`import:${source(id)}`,
		);
		return job ? ((JSON.parse(job.state).part?.offset ?? 0) as number) : null;
	};
	/** A changed playlist of `n` songs whose second round breaks off at `at`. */
	async function long(n: number, at: number) {
		const h = await onboarded({ tracks: n, playlists: [n] });
		const p = [...h.fake.playlists.values()].find((x) => x.name === "Playlist 1")!;
		const before = stock(h, p.id);
		expect(before.length).toBe(n);
		p.items = p.items.slice().reverse();
		p.snapshot++;
		const handle = h.fake.handle.bind(h.fake);
		const gate = { broken: true };
		h.fake.handle = async (req) => {
			const url = new URL(req.url);
			return gate.broken &&
				req.method === "GET" &&
				url.pathname.endsWith(items(p.id)) &&
				Number(url.searchParams.get("offset") ?? 0) >= at
				? Response.json({ error: { status: 503, message: "later" } }, { status: 503 })
				: handle(req);
		};
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		const saved = offset(h, p.id)!;
		expect(saved).toBeGreaterThan(1000);
		expect(saved).toBeLessThan(at);
		expect(stock(h, p.id)).toEqual(before);
		return { h, p, before, gate };
	}

	it("takeover and end of the job are one step (1.860 songs, the job's end fails)", async () => {
		const { h, p, before, gate } = await long(1860, 1800);
		h.sql.run(
			`CREATE TRIGGER hold BEFORE DELETE ON jobs WHEN old.key = 'import:${source(p.id)}' BEGIN SELECT RAISE(ABORT, 'broken'); END`,
		);
		gate.broken = false;
		try {
			await h.listen(20 * MINUTE);
		} catch {
			// The instance ends here, as in production.
		}
		expect(stock(h, p.id)).toEqual(before);
		h.sql.run("DROP TRIGGER hold");
		h.restart();
		await h.hub.alarm();
		await h.listen(3 * 60 * MINUTE);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(row(h, p.id)!.imported_count).toBe(1860);
		expect(staged(h)).toEqual([]);
		expect(offset(h, p.id)).toBeNull();
	});

	it("a playlist shortened in between is read again, not mixed (503 at 1.950, then 1.820 songs)", async () => {
		const { h, p, gate } = await long(2100, 1950);
		p.items = p.items.slice(0, 1820);
		p.snapshot++;
		gate.broken = false;
		h.restart();
		await h.listen(3 * 60 * MINUTE);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(row(h, p.id)!.imported_count).toBe(1820);
		expect(staged(h)).toEqual([]);
	});

	it("a page lost on the way is noticed before the takeover", async () => {
		const { h, p, gate } = await long(1860, 1800);
		h.sql.run("DELETE FROM pages WHERE source = ? AND page = 7", `stage:${source(p.id)}`);
		gate.broken = false;
		h.restart();
		await h.listen(3 * 60 * MINUTE);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(row(h, p.id)!.imported_count).toBe(1860);
	});

	it("a total Spotify always reports wrongly does not keep the playlist out", async () => {
		const h = await onboarded({ tracks: 60, playlists: [60] });
		const p = [...h.fake.playlists.values()].find((x) => x.name === "Playlist 1")!;
		p.items = p.items.slice().reverse();
		p.snapshot++;
		const handle = h.fake.handle.bind(h.fake);
		h.fake.handle = async (req) => {
			const res = await handle(req);
			if (req.method !== "GET" || !new URL(req.url).pathname.endsWith(items(p.id))) return res;
			return Response.json({ ...((await res.json()) as object), total: 63 });
		};
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		await h.listen(60 * MINUTE);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(offset(h, p.id)).toBeNull();
		expect(
			h.fake.calls.filter((c) => c.startsWith("GET") && c.includes(items(p.id))).length,
		).toBeLessThanOrEqual(6);
	});

	it("a playlist put in another order in between is read again, not mixed", async () => {
		const { h, p, gate } = await long(1860, 1800);
		// Same songs, same length: what was read ends up behind, the rest in front.
		p.items = [...p.items.slice(1700), ...p.items.slice(0, 1700)];
		p.snapshot++;
		gate.broken = false;
		h.restart();
		await h.listen(3 * 60 * MINUTE);
		expect(new Set(stock(h, p.id)).size).toBe(1860);
		expect(stock(h, p.id)).toEqual(p.items);
		expect(staged(h)).toEqual([]);
	});

	it("an empty page with more to come is a hole, not the end", async () => {
		const h = await onboarded({ tracks: 120, playlists: [120] });
		const p = [...h.fake.playlists.values()].find((x) => x.name === "Playlist 1")!;
		const before = stock(h, p.id);
		p.items = p.items.slice().reverse();
		p.snapshot++;
		const handle = h.fake.handle.bind(h.fake);
		let holes = 2;
		h.fake.handle = async (req) => {
			const res = await handle(req);
			const url = new URL(req.url);
			if (
				holes === 0 ||
				req.method !== "GET" ||
				!url.pathname.endsWith(items(p.id)) ||
				url.searchParams.get("offset") !== "50"
			)
				return res;
			holes--;
			expect(stock(h, p.id)).toEqual(before);
			return Response.json({ ...((await res.json()) as object), items: [] });
		};
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		expect([before.length, 120]).toContain(stock(h, p.id).length);
		await h.listen(60 * MINUTE);
		expect(holes).toBe(0);
		expect(stock(h, p.id)).toEqual(p.items);
	});

	it("clears waiting pages nobody will take over (left by a stay on 1.4.2)", async () => {
		const h = await onboarded({ tracks: 60, playlists: [30, 30] });
		const [a, b] = [...h.fake.playlists.values()].filter((x) => x.name.startsWith("Playlist"));
		for (const page of [0, 1])
			h.sql.run(
				"INSERT INTO pages (source, page, data) VALUES (?, ?, '[]')",
				`stage:${source(a!.id)}`,
				page,
			);
		b!.items = b!.items.slice().reverse();
		b!.snapshot++;
		h.clock.t += 601_000;
		await h.hub.refreshPlaylistsSoon();
		await h.settle();
		expect(stock(h, b!.id)).toEqual(b!.items);
		expect(staged(h)).toEqual([]);
	});
});

describe("the last look before a long import is taken over", () => {
	type Failure = { status: number; headers?: Record<string, string> } | null;
	const isLook = (m: string, path: string) => m === "GET" && /^\/playlists\/[^/]+$/.test(path);
	/** First import of a playlist of `n` songs; `look` decides what each last look gets. */
	async function first(n: number, look: (nth: number, at: number) => Failure) {
		const fake = new FakeSpotify();
		const looks: number[] = [];
		const begun = { at: 0 };
		fake.failWhen = (m, path) => {
			if (!isLook(m, path)) return null;
			begun.at ||= fake.now();
			looks.push(fake.now() - begun.at);
			return look(looks.length, fake.now() - begun.at);
		};
		const h = await onboarded({ fake, tracks: n, playlists: [n] });
		const p = [...fake.playlists.values()].find((x) => x.name === "Playlist 1")!;
		return {
			h,
			p,
			looks,
			pages: () => fake.calls.filter((c) => c === `GET /v1${items(p.id)}`).length,
			stock: () =>
				h.sql
					.all<{ data: string }>(
						"SELECT data FROM pages WHERE source = ? ORDER BY page",
						`pl:${p.id}`,
					)
					.flatMap((r) => (JSON.parse(r.data) as [string][]).map((t) => t[0])),
			ready: async () => {
				const st = await h.hub.state();
				return st.stations.every((x) => x.ready);
			},
		};
	}
	const later = async (h: Harness, minutes: number) => {
		for (let i = 0; i < minutes; i++) {
			if (i % 5 === 0) h.restart();
			await h.hub.state({ live: true });
			await h.listen(MINUTE);
		}
	};

	it("one 429 without a time does not lock the first import (1.860 songs)", async () => {
		const x = await first(1860, (nth) => (nth === 1 ? { status: 429 } : null));
		await later(x.h, 20);
		expect(x.stock()).toEqual(x.p.items);
		expect(await x.ready()).toBe(true);
		expect(x.pages()).toBe(38);
		expect(x.looks.length).toBe(2);
		expect(await x.h.hub.play(x.h.stationIds[0]!)).toMatchObject({ ok: true });
	});

	it("nor does one that never goes away: a few looks, then as 1.4.2 did", async () => {
		const x = await first(1860, () => ({ status: 429 }));
		await later(x.h, 30);
		expect(x.stock()).toEqual(x.p.items);
		expect(await x.ready()).toBe(true);
		expect(x.pages()).toBe(38);
		expect(x.looks.length).toBeLessThanOrEqual(4);
	});

	it("35 minutes of 503 cost a few looks and not one page again (3.300 songs)", async () => {
		const x = await first(3300, (_, at) => (at < 35 * MINUTE ? { status: 503 } : null));
		await later(x.h, 95);
		expect(x.stock()).toEqual(x.p.items);
		expect(await x.ready()).toBe(true);
		// 1.4.2 read 66 pages and never looked.
		expect(x.pages()).toBe(66);
		expect(x.looks.length).toBeLessThanOrEqual(8);
	});

	it("a named wait is kept, and one too long for it is not waited out", async () => {
		const short = await first(1860, (nth) =>
			nth === 1 ? { status: 429, headers: { "retry-after": "180" } } : null,
		);
		await later(short.h, 10);
		expect(short.looks.length).toBe(2);
		expect(short.looks[1]).toBeGreaterThanOrEqual(180_000);
		expect(short.stock()).toEqual(short.p.items);
		const long = await first(1860, () => ({
			status: 429,
			headers: { "retry-after": "30363" },
		}));
		await later(long.h, 10);
		expect(long.looks.length).toBe(1);
		expect(long.pages()).toBe(38);
		expect(await long.ready()).toBe(true);
	});

	it("a change it does confirm is still read afresh, also after a failed look", async () => {
		let p: { items: string[]; snapshot: number } | null = null;
		const x = await first(1860, (_, at) => (at < 2 * MINUTE ? { status: 503 } : null));
		p = x.p;
		// While the next look is waited for: same songs, another order.
		expect(x.stock()).toEqual([]);
		p.items = [...p.items.slice(1700), ...p.items.slice(0, 1700)];
		p.snapshot++;
		await later(x.h, 30);
		expect(x.stock()).toEqual(p.items);
		expect(x.pages()).toBe(76);
	});

	/** Holds without an end that Spotify's 429 left behind, by operation. */
	const locked = (h: Harness) =>
		Object.entries(
			JSON.parse(
				h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k = 'spotify_operation_cooldowns'")?.v ??
					"{}",
			) as Record<string, { cooldown: { until: number | null } | null }>,
		)
			.filter(([, s]) => s.cooldown && s.cooldown.until === null)
			.map(([op]) => op);

	it("four 429 without a time on it do not lock the Likes for good (1.860)", async () => {
		const fake = new FakeSpotify();
		let nth = 0;
		fake.failWhen = (m, path) => {
			if (m !== "GET" || path !== "/me/tracks") return null;
			nth++;
			return nth > 38 && nth <= 42 ? { status: 429 } : null;
		};
		const h = await onboarded({ fake, tracks: 1870, playlists: [5], liked: 1860 });
		await later(h, 10);
		expect(nth).toBe(42);
		const u = fake.user("mika");
		const stock = () =>
			h.sql
				.all<{ data: string }>("SELECT data FROM pages WHERE source = 'liked' ORDER BY page")
				.flatMap((r) => (JSON.parse(r.data) as [string][]).map((t) => t[0]));
		expect(stock()).toEqual(u.liked);
		const heart = [...fake.tracks.keys()].find((id) => !u.liked.includes(id))!;
		u.liked = [heart, ...u.liked];
		h.clock.t += 4 * 24 * 60 * MINUTE;
		await later(h, 30);
		expect(stock().length).toBe(1861);
		expect(stock()).toEqual(u.liked);
		expect(locked(h)).toEqual([]);
	});

	it("nor the playlists; a named wait stays in force to its end", async () => {
		const x = await first(1860, () => ({ status: 429 }));
		await later(x.h, 10);
		expect(await x.ready()).toBe(true);
		expect(locked(x.h)).toEqual([]);
		const named = await first(1860, () => ({ status: 429, headers: { "retry-after": "30363" } }));
		await later(named.h, 10);
		const hold = JSON.parse(
			named.h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k = 'spotify_operation_cooldowns'")!
				.v,
		)["GET /playlists/:id"].cooldown;
		expect(hold.until - named.h.clock.t).toBeGreaterThan(8 * 60 * MINUTE);
	});

	it("five long playlists share the few looks an unknown 429 allows", async () => {
		const fake = new FakeSpotify();
		let looks = 0;
		fake.failWhen = (m, path) => {
			if (!isLook(m, path)) return null;
			looks++;
			return { status: 429 };
		};
		const h = await onboarded({ fake, tracks: 1860, playlists: [1860, 1860, 1860, 1860, 1860] });
		await later(h, 20);
		expect((await h.hub.state()).stations.every((s) => s.ready)).toBe(true);
		const own = [...fake.playlists.values()].filter((p) => p.name.startsWith("Playlist "));
		const pages = fake.calls.filter((c) => own.some((p) => c === `GET /v1${items(p.id)}`)).length;
		expect(pages).toBe(190);
		expect(looks).toBeLessThanOrEqual(4);
	});

	it("once Spotify answers again, every one of them is looked at", async () => {
		const fake = new FakeSpotify();
		const looked = new Set<string>();
		let nth = 0;
		fake.failWhen = (m, path) => {
			if (!isLook(m, path)) return null;
			if (++nth <= 2) return { status: 429 };
			looked.add(path);
			return null;
		};
		const h = await onboarded({ fake, tracks: 1860, playlists: [1860, 1860, 1860] });
		await later(h, 20);
		expect((await h.hub.state()).stations.every((s) => s.ready)).toBe(true);
		expect(looked.size).toBe(3);
		expect(nth).toBe(5);
	});

	it("a cassette waits for its import instead of asking every 30 s", async () => {
		const fake = new FakeSpotify();
		let broken = true;
		fake.failWhen = (m, path) =>
			broken && m === "GET" && path.endsWith("/items") ? { status: 503 } : null;
		const h = await onboarded({ fake, tracks: 60, playlists: [60] });
		const at = (like: string) =>
			h.sql.first<{ t: number }>("SELECT MIN(run_after) AS t FROM jobs WHERE key LIKE ?", like)!.t;
		await h.listen(5 * MINUTE);
		expect(at("import:pl:%") - h.clock.t).toBeGreaterThan(31_000);
		expect(at("deck:%")).toBeGreaterThanOrEqual(at("import:pl:%"));
		broken = false;
		await h.listen(10 * MINUTE);
		expect((await h.hub.state()).stations.every((s) => s.ready)).toBe(true);
	});
});

describe("the Likes are not read over and over", () => {
	const DAY = 24 * 60 * MINUTE;
	const reads = (h: Harness) => h.fake.calls.filter((c) => c === "GET /v1/me/tracks").length;
	const stock = (h: Harness) =>
		h.sql
			.all<{ data: string }>("SELECT data FROM pages WHERE source = 'liked' ORDER BY page")
			.flatMap((r) => (JSON.parse(r.data) as [string][]).map((t) => t[0]));
	/** Likes due again, changed in the way `change` says from here on. */
	async function due(n: number, change: (offset: number, body: { total: number }) => unknown) {
		const h = await onboarded({ tracks: n + 10, playlists: [5], liked: n });
		const before = stock(h);
		expect(before.length).toBe(n);
		const handle = h.fake.handle.bind(h.fake);
		h.fake.handle = async (req) => {
			const res = await handle(req);
			const url = new URL(req.url);
			if (req.method !== "GET" || !url.pathname.endsWith("/me/tracks")) return res;
			const body = (await res.json()) as { total: number };
			const out = change(Number(url.searchParams.get("offset") ?? 0), body);
			return out instanceof Response ? out : Response.json(out);
		};
		h.clock.t += 4 * DAY;
		h.fake.calls.length = 0;
		return { h, before };
	}
	/** The app is open and looks every 30 s. */
	const watch = async (h: Harness, minutes: number) => {
		for (let i = 0; i < minutes * 2; i++) {
			await h.hub.state({ live: true });
			await h.listen(30_000);
		}
	};

	it("a total that changes from page to page costs no more than 1.4.2 (3 an hour)", async () => {
		let k = 0;
		const { h, before } = await due(120, (offset, body) =>
			offset > 0 ? { ...body, total: 120 + (++k % 7) + 1 } : body,
		);
		for (let hour = 0; hour < 3; hour++) {
			h.fake.calls.length = 0;
			await watch(h, 60);
			expect(reads(h)).toBeLessThanOrEqual(hour === 0 ? 3 : 0);
			h.restart();
		}
		expect(k).toBeGreaterThan(0);
		expect(stock(h)).toEqual(before);
		// Read again later, and taken once the list holds still.
		await h.listen(10 * 60 * MINUTE);
		expect(reads(h)).toBeLessThanOrEqual(3);
	});

	it("a total that is always off does not keep the Likes out", async () => {
		const { h } = await due(120, (_, body) => ({ ...body, total: 123 }));
		const u = h.fake.user("mika");
		u.liked = u.liked.slice().reverse();
		await watch(h, 60);
		expect(stock(h)).toEqual(u.liked);
	});

	it("a wait before the next try is not cut short by the app looking", async () => {
		const { h } = await due(120, (offset, body) =>
			offset > 0
				? Response.json({ error: { status: 503, message: "later" } }, { status: 503 })
				: body,
		);
		// Tries after 0, 1, 3 and 7 minutes; each reads page 1 and asks twice for page 2.
		await watch(h, 14);
		expect(reads(h)).toBeLessThanOrEqual(12);
		expect(reads(h)).toBeGreaterThan(0);
	});

	it("a Like added and one removed during an interruption never mix two lists", async () => {
		let broken = true;
		const { h, before } = await due(1860, (offset, body) =>
			broken && offset >= 1800
				? Response.json({ error: { status: 503, message: "later" } }, { status: 503 })
				: body,
		);
		await watch(h, 1);
		const job = h.sql.first<{ state: string }>(
			"SELECT state FROM jobs WHERE key = 'import:liked'",
		)!;
		expect(JSON.parse(job.state).part.offset).toBeGreaterThan(1000);
		const u = h.fake.user("mika");
		const added = [...h.fake.tracks.keys()].find((id) => !u.liked.includes(id))!;
		u.liked = [added, ...u.liked.slice(0, -1)];
		broken = false;
		await watch(h, 60);
		expect([before, u.liked]).toContainEqual(stock(h));
		await h.listen(13 * 60 * MINUTE);
		await watch(h, 10);
		expect(stock(h)).toEqual(u.liked);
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

	it("a sign-in made while 1.4.2 ran again counts, and no old date warns", async () => {
		const h = await onboarded({ tracks: 12, playlists: [6] });
		const DAY = 24 * 60 * MINUTE;
		const kv = (k: string) =>
			h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k = ?", k)?.v ?? null;
		const first = kv("authorized_at");
		h.clock.t += 171 * DAY;
		const warned = async () =>
			(await h.hub.state()).warnings.some((w) => w.code === "auth_expiring");
		expect(await warned()).toBe(true);
		const at = h.clock.t;
		// What 1.4.2 leaves behind: tokens as Spotify gave them and its log line, no date.
		const keys = new Keys("test-secret-test-secret-test-secret-42");
		const tokens = {
			accessToken: h.fake.issueToken("mika"),
			refreshToken: "again",
			expiresAt: at + 3_600_000,
			scope: "all",
		};
		h.sql.run(
			"UPDATE kv SET v = ? WHERE k = 'tokens'",
			JSON.stringify(await keys.encrypt(JSON.stringify(tokens))),
		);
		h.sql.run(
			"INSERT INTO events (at, level, kind, message) VALUES (?, 'info', 'connect', 'Mit Spotify verbunden als Test')",
			at,
		);
		expect(kv("authorized_at")).toBe(first);
		h.restart();
		expect(await warned()).toBe(false);
		expect(Number(kv("authorized_at"))).toBe(at);
	});

	it("notes that sign-in on the first use, before the log forgets it", async () => {
		const h = await onboarded({ tracks: 12, playlists: [6] });
		const at = h.clock.t;
		const keys = new Keys("test-secret-test-secret-test-secret-42");
		const box = JSON.parse(h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='tokens'")!.v);
		const { accessToken, refreshToken, expiresAt, scope } = JSON.parse(await keys.decrypt(box));
		h.sql.run(
			"UPDATE kv SET v = ? WHERE k = 'tokens'",
			JSON.stringify(
				await keys.encrypt(JSON.stringify({ accessToken, refreshToken, expiresAt, scope })),
			),
		);
		h.sql.run("UPDATE kv SET v = '5' WHERE k = 'authorized_at'");
		h.sql.run(
			"INSERT INTO events (at, level, kind, message) VALUES (?, 'info', 'connect', 'Mit Spotify verbunden als Test')",
			at,
		);
		h.restart();
		await h.hub.devices();
		expect(Number(h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='authorized_at'")!.v)).toBe(
			at,
		);
	});
});

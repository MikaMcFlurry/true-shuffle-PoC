/**
 * Every path that writes a `plays` row, driven through the real hub with
 * synthetic observations: when it writes, what it stamps, which origin it
 * stores, and what the local audit makes of the export beside the simulated
 * player's own record of what really played (the Spotify download).
 */
import { describe, expect, it } from "vitest";
import {
	type AppPlay,
	auditHistory,
	type PlayOrigin,
	type SpotifyEntry,
} from "../../src/core/history-audit";
import { MINUTE_MS } from "../../src/core/types";
import { migrate } from "../../src/worker/hub/schema";
import { onboarded } from "./harness";

type H = Awaited<ReturnType<typeof onboarded>>;
interface Row {
	at: number;
	ignored: number;
	origin: PlayOrigin | null;
}
const rowsOf = (h: H, id: string) =>
	h.sql.all<Row>(
		`SELECT played_at AS at, ignored, origin FROM plays WHERE track_id = ? ORDER BY played_at`,
		id,
	);

/** What the player really played, whatever Spotify lists: the streaming history. */
function streamed(h: H): SpotifyEntry[] {
	const out: SpotifyEntry[] = [];
	type Rec = (user: { player: { listenedMs: number } }, id: string | null, at: number) => void;
	const fake = h.fake as unknown as { recordIfHeard: Rec };
	const orig = fake.recordIfHeard.bind(h.fake);
	fake.recordIfHeard = (user, id, at) => {
		if (id && user.player.listenedMs > 0)
			out.push({
				ts: new Date(at).toISOString(),
				ms_played: user.player.listenedMs,
				spotify_track_uri: `spotify:track:${id}`,
			});
		orig(user, id, at);
	};
	return out;
}
const exported = (h: H): AppPlay[] =>
	h.hub
		.historyExport()
		.rows.map(([at, trackId, context, station, ignored, durationMs, origin]) => ({
			at,
			trackId,
			context,
			station,
			ignored: ignored === 1 ? 1 : 0,
			durationMs,
			origin,
		}));
const audit = (h: H, spotify: SpotifyEntry[]) => auditHistory(exported(h), spotify, {}, true);

/** Listen on until another song plays. */
async function nextSong(h: H): Promise<string> {
	const was = h.fake.current();
	while (h.fake.current() === was) await h.listen(1_000);
	return h.fake.current()!;
}

/** The station's own player reports progress (no Spotify involved). */
function native(h: H) {
	const id = h.stationIds[0]!;
	const session = h.hub.nativeSession(id);
	const track = h.hub.sessionView(id)!.queue[0]!.track.id;
	let sequence = 0;
	const at = (progressMs: number) =>
		h.hub.acceptSessionObservation(id, {
			sessionId: session.sessionId,
			entryId: session.entryIds[0]!,
			playbackEpoch: session.playbackEpoch,
			sequence: ++sequence,
			progressMs,
			isPlaying: true,
		});
	const look = (ms: number, progress: number) => {
		h.clock.t += ms;
		at(progress);
	};
	return { track, at, look };
}

describe("where a play row comes from", () => {
	it("Spotify's list: „recent“, stamped at the end; the audit pairs every row", async () => {
		const h = await onboarded({ tracks: 60 });
		const spotify = streamed(h);
		expect((await h.hub.play(h.stationIds[0]!)).ok).toBe(true);
		await h.listen(30 * MINUTE_MS);
		const { summary } = audit(h, spotify);
		expect(summary.app.rows).toBeGreaterThan(4);
		expect(summary.app.origin.estimated.rows).toBe(0);
		expect(summary.app.origin.recorded.byOrigin.recent).toMatchObject({
			rows: summary.app.rows,
			guestRows: 0,
			stampVsSpotifyEnd: { atEnd: summary.app.rows },
		});
		expect(summary.app.families.matched).toBe(summary.app.rows);
	});

	it("Spotify's list in guest time: also „recent“, only marked ignored", async () => {
		const h = await onboarded({ tracks: 60 });
		await h.hub.setGuest(true, 6);
		expect((await h.hub.play(h.stationIds[0]!)).ok).toBe(true);
		await h.listen(20 * MINUTE_MS);
		const { summary } = audit(h, []);
		expect(summary.app.rows).toBeGreaterThan(2);
		expect(summary.app.origin.recorded.byOrigin.recent).toMatchObject({
			rows: summary.app.rows,
			guestRows: summary.app.rows,
		});
	});

	for (const listed of [false, true])
		it(`a private session writes at the change of song, not at 30 s${listed ? " (Spotify lists it later: still one row)" : ""}`, async () => {
			const h = await onboarded({ tracks: 60 });
			const u = h.fake.user();
			u.listPrivatePlays = listed;
			expect((await h.hub.play(h.stationIds[0]!)).ok).toBe(true);
			const spotify = streamed(h);
			u.devices.find((d) => d.id === u.player.deviceId)!.privateSession = true;
			await h.listen(5 * MINUTE_MS);
			const x = await nextSong(h);
			const began = h.clock.t;
			await h.listen(90_000);
			// 90 s heard: remembered as the running private song, no play yet.
			expect(rowsOf(h, x)).toEqual([]);
			await nextSong(h);
			const over = h.clock.t;
			await h.listen(10 * MINUTE_MS);
			const [row, ...more] = rowsOf(h, x);
			expect(more).toEqual([]);
			expect(row).toMatchObject({ ignored: 0 });
			if (!listed) expect(row!.origin).toBe("private");
			// Its end, although an own count: the time alone cannot tell the path.
			expect(row!.at - began).toBeGreaterThan(MINUTE_MS);
			expect(Math.abs(row!.at - over)).toBeLessThanOrEqual(10_000);
			const own = audit(h, spotify).cases.filter((c) => c.trackId === x);
			expect(own.map((c) => c.family)).toEqual(["matched"]);
		});

	it("a private song left early is stamped at the look that saw it gone, before its projected end", async () => {
		const h = await onboarded({ tracks: 60 });
		const u = h.fake.user();
		expect((await h.hub.play(h.stationIds[0]!)).ok).toBe(true);
		const spotify = streamed(h);
		u.devices.find((d) => d.id === u.player.deviceId)!.privateSession = true;
		await h.listen(5 * MINUTE_MS);
		const x = await nextSong(h);
		const began = h.clock.t;
		await h.listen(60_000);
		h.fake.skip();
		const left = h.clock.t;
		await h.listen(10 * MINUTE_MS);
		const [row, ...more] = rowsOf(h, x);
		expect(more).toEqual([]);
		expect(row!.origin).toBe("private");
		expect(row!.at).toBeGreaterThanOrEqual(left);
		expect(row!.at).toBeLessThan(began + h.fake.tracks.get(x)!.durationMs);
		expect(audit(h, spotify).cases.find((c) => c.trackId === x)!.family).toBe("matched");
	});

	it("the own player writes at the observation that reaches 30 s", async () => {
		const h = await onboarded({ tracks: 60 });
		const p = native(h);
		p.at(0);
		p.look(20_000, 20_000);
		expect(rowsOf(h, p.track)).toEqual([]);
		p.look(15_000, 35_000);
		const at = h.clock.t;
		p.look(60_000, 95_000);
		expect(rowsOf(h, p.track)).toEqual([{ at, ignored: 0, origin: "native" }]);
		const duration = h.fake.tracks.get(p.track)!.durationMs;
		const end = at - 35_000 + duration;
		const { summary } = audit(h, [
			{
				ts: new Date(end).toISOString(),
				ms_played: duration,
				spotify_track_uri: `spotify:track:${p.track}`,
			},
		]);
		expect(summary.app.origin.recorded.byOrigin.native.stampVsSpotifyEnd.duringPlay).toBe(1);
	});

	it("the own player seen only at the start and the end stamps the end: „native“ all the same", async () => {
		const h = await onboarded({ tracks: 60 });
		const p = native(h);
		const duration = h.fake.tracks.get(p.track)!.durationMs;
		p.at(0);
		p.look(duration, duration);
		const { summary } = audit(h, [
			{
				ts: new Date(h.clock.t).toISOString(),
				ms_played: duration,
				spotify_track_uri: `spotify:track:${p.track}`,
			},
		]);
		expect(summary.app.origin.recorded.byOrigin.native).toMatchObject({
			rows: 1,
			stampVsSpotifyEnd: { atEnd: 1, duringPlay: 0 },
		});
		expect(summary.app.origin.estimated.rows).toBe(0);
	});

	it("the own player in guest time: „native“, marked ignored", async () => {
		const h = await onboarded({ tracks: 60 });
		const p = native(h);
		await h.hub.setGuest(true, 6);
		p.at(0);
		p.look(31_000, 31_000);
		expect(rowsOf(h, p.track)).toEqual([{ at: h.clock.t, ignored: 1, origin: "native" }]);
	});

	for (const listed of [false, true])
		it(`a replaced song: ${listed ? "„recent“ when Spotify lists it" : "„settled“ after the grace, stamped when it was replaced"}`, async () => {
			const h = await onboarded({ tracks: 300 });
			const sid = h.stationIds[0]!;
			h.fake.user().listReplaced = listed;
			expect((await h.hub.play(sid, null, { newQueue: true })).ok).toBe(true);
			await h.listen(10 * MINUTE_MS);
			const x = await nextSong(h);
			await h.listen(60_000);
			const replaced = h.clock.t;
			expect((await h.hub.play(sid, null, { newQueue: true })).ok).toBe(true);
			if (!listed) {
				await h.listen(2 * MINUTE_MS);
				expect(rowsOf(h, x)).toEqual([]);
			}
			await h.listen(10 * 60 * MINUTE_MS);
			const rows = rowsOf(h, x);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ ignored: 0, origin: listed ? "recent" : "settled" });
			expect(Math.abs(rows[0]!.at - replaced)).toBeLessThanOrEqual(10_000);
		});
});

describe("export v3", () => {
	it("gives the origin as one word and the length only from metadata of this very song", async () => {
		const h = await onboarded({ tracks: 40 });
		const id = "T000000000000000000001";
		const put = (at: number, meta: unknown, origin: string | null = null) =>
			h.sql.run(
				`INSERT INTO plays (played_at, track_id, ignored, meta, origin) VALUES (?, ?, 0, ?, ?)`,
				at,
				id,
				typeof meta === "string" ? meta : JSON.stringify(meta),
				origin,
			);
		h.sql.run(`DELETE FROM plays`);
		const packed = (songId: unknown, ms: unknown) => [songId, "Name", [], "Album", null, ms];
		put(1, packed(id, 200_000), "private");
		put(2, packed("T000000000000000000002", 200_000));
		put(3, packed(id, 200_000.5));
		put(4, packed(id, "200000"));
		put(5, packed(id, 0));
		put(6, packed(id, -5));
		put(7, { 0: id, 5: 200_000 });
		put(8, "no json");
		put(9, `["${id}","",[],"",null,99999999999999999999]`);
		put(10, "null");
		const out = h.hub.historyExport();
		expect(out.schema).toBe("ts-plays-export/3");
		expect(out.rows[0]).toEqual([1, id, null, null, 0, 200_000, "private"]);
		expect(out.rows.slice(1).map((r) => [r[0], r[5], r[6]])).toEqual(
			[2, 3, 4, 5, 6, 7, 8, 9, 10].map((at) => [at, null, null]),
		);
		expect(JSON.stringify(out)).not.toMatch(/Name|Album/);
	});

	it("the additive column keeps every older row as unknown and an older writer still works", async () => {
		const h = await onboarded({ tracks: 60 });
		await h.hub.play(h.stationIds[0]!);
		await h.listen(10 * MINUTE_MS);
		const columns = `played_at, track_id, context_uri, station_id, ignored, meta, lane`;
		const before = h.sql.all(`SELECT ${columns} FROM plays`);
		expect(before.length).toBeGreaterThan(0);
		h.sql.run(`ALTER TABLE plays DROP COLUMN origin`);
		h.sql.run(`UPDATE kv SET v = '8' WHERE k = 'schema_version'`);
		migrate(h.sql);
		migrate(h.sql);
		expect(h.sql.all(`SELECT ${columns} FROM plays`)).toEqual(before);
		// The insert of 1.4.2, after a rollback to it.
		h.sql.run(
			`INSERT OR IGNORE INTO plays (played_at, track_id, context_uri, station_id, ignored, meta, lane) VALUES (?, ?, NULL, NULL, 0, NULL, NULL)`,
			1,
			"T000000000000000000001",
		);
		expect(h.hub.historyExport().rows.every((r) => r[6] === null)).toBe(true);
	});
});

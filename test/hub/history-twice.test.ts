/**
 * One listening, one row (1.4.4): the station's own player counts a song at
 * 30 s heard, and Spotify lists the same song again at its end. Before 1.4.4
 * a guest's song, a long song (its end beyond the 10-minute slack) and a
 * listing that left Spotify's list and came back each stored a second row;
 * an answer that named the same listing twice counted it twice. Real repeats
 * stay two rows. Synthetic songs only.
 */
import { describe, expect, it } from "vitest";
import { MINUTE_MS } from "../../src/core/types";
import { RequestBudget } from "../../src/worker/spotify/client";
import { onboarded } from "./harness";

type H = Awaited<ReturnType<typeof onboarded>>;

const rowsOf = (h: H, id: string) =>
	h.sql.all<{ at: number; ignored: number }>(
		`SELECT played_at AS at, ignored FROM plays WHERE track_id = ? ORDER BY played_at`,
		id,
	);
const plays = (h: H, id: string) =>
	h.sql.first<{ plays: number }>(`SELECT plays FROM memory WHERE id = ?`, id)?.plays ?? 0;
const look = (h: H) => h.hub.sync(new RequestBudget(25), { force: true });
/** Spotify lists `trackId` as played at `playedAt`, without context (API starts). */
const listed = (h: H, trackId: string, playedAt: number) => {
	const u = h.fake.user();
	u.recent.unshift({ trackId, playedAt, contextUri: null });
	u.recent.sort((a, b) => b.playedAt - a.playedAt);
};

/** The station's own player reports progress (no Spotify transport). */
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
	const step = (ms: number, progress: number) => {
		h.clock.t += ms;
		at(progress);
	};
	return { track, at, step };
}

/** Hear `track` 31 s on the own player; Spotify lists it at its end. Returns that end. */
async function heardThenListed(h: H, durationMs: number, guest = false) {
	const p = native(h);
	if (guest) await h.hub.setGuest(true, 6);
	const start = h.clock.t;
	p.at(0);
	p.step(31_000, 31_000);
	expect(rowsOf(h, p.track)).toHaveLength(1);
	h.clock.t = start + durationMs;
	listed(h, p.track, h.clock.t);
	await look(h);
	await h.listen(15 * MINUTE_MS);
	await look(h);
	return { track: p.track, end: start + durationMs };
}

describe("own player, then Spotify's list: one row", () => {
	it("a 3-minute song stays one row and one count", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const { track } = await heardThenListed(h, 180_000);
		expect(rowsOf(h, track)).toHaveLength(1);
		expect(plays(h, track)).toBe(1);
	});

	it("a guest's song: one row, marked, nothing counted (was two)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const { track } = await heardThenListed(h, 180_000, true);
		const rows = rowsOf(h, track);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.ignored).toBe(1);
		expect(plays(h, track)).toBe(0);
	});

	it("an 11-minute song, listed 10.5 minutes after the count: one row (was two)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const { track } = await heardThenListed(h, 660_000);
		expect(rowsOf(h, track)).toHaveLength(1);
		expect(plays(h, track)).toBe(1);
	});

	it("a listing that leaves Spotify's list and comes back: one row (was two)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const { track, end } = await heardThenListed(h, 180_000);
		const u = h.fake.user();
		const kept = u.recent.filter((r) => r.trackId === track);
		u.recent = u.recent.filter((r) => r.trackId !== track);
		await look(h);
		await h.listen(2 * MINUTE_MS);
		u.recent.push(...kept);
		u.recent.sort((a, b) => b.playedAt - a.playedAt);
		expect(kept.map((r) => r.playedAt)).toContain(end);
		await look(h);
		await h.listen(2 * MINUTE_MS);
		expect(rowsOf(h, track)).toHaveLength(1);
		expect(plays(h, track)).toBe(1);
	});

	it("the same song heard again later is a second row", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const { track, end } = await heardThenListed(h, 180_000);
		listed(h, track, end + 4 * MINUTE_MS);
		await look(h);
		await h.listen(2 * MINUTE_MS);
		expect(rowsOf(h, track).map((r) => r.at)).toHaveLength(2);
		expect(plays(h, track)).toBe(2);
	});
});

describe("one answer naming the same listing twice", () => {
	it("stores and counts it once; two listings a second apart stay two", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const tracks = [...h.fake.tracks.keys()];
		const twice = tracks[50]!;
		const repeat = tracks[51]!;
		h.clock.t += 30 * MINUTE_MS;
		const at = h.clock.t - 5 * MINUTE_MS;
		listed(h, twice, at);
		listed(h, twice, at);
		listed(h, repeat, at - 4 * MINUTE_MS);
		listed(h, repeat, at - 4 * MINUTE_MS + 1_000);
		await look(h);
		await h.listen(2 * MINUTE_MS);
		expect(rowsOf(h, twice)).toHaveLength(1);
		expect(plays(h, twice)).toBe(1);
		expect(rowsOf(h, repeat)).toHaveLength(2);
	});
});

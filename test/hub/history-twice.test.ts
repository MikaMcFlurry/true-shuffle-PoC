/**
 * The station's own player counts a song at 30 s heard, and Spotify lists it
 * again at its end (1.4.4 review). Every attempt to keep a second row out on
 * writing swallowed a real repeat, counted a play twice or misplaced a guest
 * mark that 1.4.3 handled otherwise, so the write paths stay exactly 1.4.3's.
 * These cases pin that: real repeats stay two rows, and the known limits
 * expect 1.4.3's rows; each withdrawn attempt fails here. Synthetic songs only.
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
	const at = (progressMs: number | null, isPlaying = true) =>
		h.hub.acceptSessionObservation(id, {
			sessionId: session.sessionId,
			entryId: session.entryIds[0]!,
			playbackEpoch: session.playbackEpoch,
			sequence: ++sequence,
			progressMs,
			isPlaying,
		});
	const step = (ms: number, progress: number | null, isPlaying = true) => {
		h.clock.t += ms;
		at(progress, isPlaying);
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

	it("a guest's song: two rows, both marked, nothing counted, as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const { track } = await heardThenListed(h, 180_000, true);
		const rows = rowsOf(h, track);
		expect(rows.map((r) => r.ignored)).toEqual([1, 1]);
		expect(plays(h, track)).toBe(0);
	});

	it("an 11-minute song, listed 10.5 minutes after the count: two rows, as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const { track } = await heardThenListed(h, 660_000);
		expect(rowsOf(h, track)).toHaveLength(2);
		expect(plays(h, track)).toBe(2);
	});

	it("a listing that leaves Spotify's list and comes back: two rows, as in 1.4.3 (known limit)", async () => {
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
		expect(rowsOf(h, track)).toHaveLength(2);
		expect(plays(h, track)).toBe(2);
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
	it("one row, counted twice, as in 1.4.3 (known limit); two listings a second apart stay two", async () => {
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
		expect(plays(h, twice)).toBe(2);
		expect(rowsOf(h, repeat)).toHaveLength(2);
	});
});

describe("second review (1.4.4): no real play swallowed, no guest mark misplaced", () => {
	for (const guest of [false, true])
		it(`a 40-second song listed twice after one count: ${guest ? "three rows, all marked (guest: plus the own player's row)" : "one row"}, as in 1.4.3${guest ? "" : " (known limit)"}`, async () => {
			const h = await onboarded({ tracks: 60, durationMs: 40_000 });
			const { track, end } = await heardThenListed(h, 40_000, guest);
			listed(h, track, end + 40_000);
			await look(h);
			await h.listen(15 * MINUTE_MS);
			await look(h);
			const rows = rowsOf(h, track);
			expect(rows).toHaveLength(guest ? 3 : 1);
			expect(rows.every((r) => r.ignored === (guest ? 1 : 0))).toBe(true);
			expect(plays(h, track)).toBe(guest ? 0 : 1);
		});

	it("an 11-minute song whose first listing is missing: a listing 40 s past its end is a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 700_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	for (const guest of [false, true])
		it(`paused before 30 s heard, then heard on: two rows, as in 1.4.3 (known limit)${guest ? " (guest)" : ""}`, async () => {
			const h = await onboarded({ tracks: 60, durationMs: 180_000 });
			const p = native(h);
			if (guest) await h.hub.setGuest(true, 6);
			p.at(0);
			p.step(10_000, 10_000);
			p.step(1_000, 10_000, false);
			p.step(179_000, 10_000, false);
			p.step(1_000, 10_000);
			p.step(21_000, 31_000);
			expect(rowsOf(h, p.track)).toHaveLength(1);
			// Spotify lists it at its end, 149 s of song later.
			h.clock.t += 149_000;
			listed(h, p.track, h.clock.t);
			await look(h);
			await h.listen(15 * MINUTE_MS);
			await look(h);
			const rows = rowsOf(h, p.track);
			expect(rows).toHaveLength(2);
			expect(rows.every((r) => r.ignored === (guest ? 1 : 0))).toBe(true);
			expect(plays(h, p.track)).toBe(guest ? 0 : 2);
		});

	it("paused 15 minutes after the count, then heard to the end: two rows, as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const p = native(h);
		p.at(0);
		p.step(31_000, 31_000);
		p.step(9_000, 40_000);
		for (let i = 0; i < 15; i++) p.step(MINUTE_MS, 40_000, false);
		p.step(1_000, 40_000);
		p.step(140_000, 180_000);
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	it("after a guest time, the listener's next song is not marked the guest's", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const tracks = [...h.fake.tracks.keys()];
		const p = native(h);
		const b = tracks.find((t) => t !== p.track)!;
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 165_000;
		await h.hub.setGuest(false);
		listed(h, p.track, start + 180_000);
		listed(h, b, start + 360_000);
		h.clock.t = start + 13 * 60 * MINUTE_MS;
		await look(h);
		await h.listen(2 * MINUTE_MS);
		// The guest's song: the own player's row and Spotify's, as in 1.4.3.
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 1]);
		expect(rowsOf(h, b).map((r) => r.ignored)).toEqual([0]);
		expect(plays(h, b)).toBe(1);
	});
});

describe("third review (1.4.4): pauses inside the slack, full lists, one match", () => {
	for (const pause of [20_000, 21_000, 25_000, 30_000, 31_000])
		it(`an 11-minute song paused ${pause / 1000} s after the count, heard to the end: two rows, as in 1.4.3 (known limit)`, async () => {
			const h = await onboarded({ tracks: 60, durationMs: 660_000 });
			const p = native(h);
			p.at(0);
			p.step(31_000, 31_000);
			p.step(9_000, 40_000);
			for (let t = 0; t < pause; t += 5_000) p.step(Math.min(5_000, pause - t), 40_000, false);
			p.step(1_000, 40_000);
			for (let q = 40_000; q < 660_000; ) {
				const d = Math.min(30_000, 660_000 - q);
				q += d;
				p.step(d, q);
			}
			listed(h, p.track, h.clock.t);
			await look(h);
			await h.listen(15 * MINUTE_MS);
			expect(rowsOf(h, p.track)).toHaveLength(2);
			expect(plays(h, p.track)).toBe(2);
		});

	type Rec = { recordSeenPlay(e: object): unknown };
	const metaOf = (h: H, id: string) =>
		JSON.parse(
			h.sql.first<{ meta: string }>(`SELECT meta FROM plays WHERE track_id = ?`, id)!.meta,
		);

	it("two plays stamped in the same millisecond: a pause moves only the own player's window", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const hub = h.hub as unknown as Rec;
		const p = native(h);
		const x = [...h.fake.tracks.keys()].find((t) => t !== p.track)!;
		p.at(0);
		h.clock.t += 31_000;
		const t = h.clock.t;
		hub.recordSeenPlay({
			id: x,
			at: t,
			start: t - 180_000,
			end: t,
			contextUri: null,
			track: [x, "Synthetisch", [], "Album", null, 180_000],
			origin: "private",
			open: false,
		});
		p.at(31_000);
		expect(rowsOf(h, p.track).map((r) => r.at)).toEqual([t]);
		for (let i = 0; i < 15; i++) p.step(MINUTE_MS, 31_000, false);
		// A second play of the private song, listed at its end later on.
		listed(h, x, t + 211_000);
		await look(h);
		await h.listen(2 * MINUTE_MS);
		expect(rowsOf(h, x)).toHaveLength(2);
		expect(plays(h, x)).toBe(2);
		expect(metaOf(h, x)[0]).toBe(x);
	});

	it("a guest time with nothing played, then another: the listener's next song stays marked the guest's, as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const tracks = [...h.fake.tracks.keys()];
		await h.hub.setGuest(true, 6);
		h.clock.t += MINUTE_MS;
		await h.hub.setGuest(false);
		h.clock.t += 2 * MINUTE_MS;
		const p = native(h);
		const b = tracks.find((t) => t !== p.track)!;
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 165_000;
		await h.hub.setGuest(false);
		listed(h, p.track, start + 180_000);
		listed(h, b, start + 360_000);
		h.clock.t = start + 13 * 60 * MINUTE_MS;
		await look(h);
		await h.listen(2 * MINUTE_MS);
		// The guest's song: the own player's row and Spotify's, as in 1.4.3.
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 1]);
		expect(rowsOf(h, b).map((r) => r.ignored)).toEqual([1]);
		expect(plays(h, b)).toBe(0);
	});

	it("the same, but Spotify names the guest's song twice in one answer: the listener's next song counts, as in 1.4.3", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const tracks = [...h.fake.tracks.keys()];
		await h.hub.setGuest(true, 6);
		h.clock.t += MINUTE_MS;
		await h.hub.setGuest(false);
		h.clock.t += 2 * MINUTE_MS;
		const p = native(h);
		const b = tracks.find((t) => t !== p.track)!;
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 165_000;
		await h.hub.setGuest(false);
		listed(h, p.track, start + 180_000);
		listed(h, p.track, start + 180_000);
		listed(h, b, start + 360_000);
		h.clock.t = start + 13 * 60 * MINUTE_MS;
		await look(h);
		await h.listen(2 * MINUTE_MS);
		// The guest's song: the own player's row and Spotify's, as in 1.4.3.
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 1]);
		expect(rowsOf(h, b).map((r) => r.ignored)).toEqual([0]);
		expect(plays(h, b)).toBe(1);
	});
});

describe("fourth review (1.4.4): a skip ahead shrinks the window again", () => {
	it("an 11-minute song paused 26 s, then skipped 30 s ahead, first listing missing: a listing 40 s past its end is a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		for (let t = 0; t < 26_000; t += 5_000) p.step(Math.min(5_000, 26_000 - t), 31_000, false);
		p.step(1_000, 62_000);
		for (let q = 62_000; q < 660_000; ) {
			const d = Math.min(30_000, 660_000 - q);
			q += d;
			p.step(d, q);
		}
		expect(h.clock.t).toBe(start + 656_000);
		h.clock.t = start + 696_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	/** Play again after a pause: a new epoch of the same entry. */
	const replay = (h: H) => {
		const id = h.stationIds[0]!;
		const session = h.hub.nativeSession(id);
		let sequence = 0;
		return (progressMs: number | null, isPlaying = true) =>
			h.hub.acceptSessionObservation(id, {
				sessionId: session.sessionId,
				entryId: session.entryIds[0]!,
				playbackEpoch: session.playbackEpoch,
				sequence: ++sequence,
				progressMs,
				isPlaying,
			});
	};

	it("paused late, played again and skipped ahead (new epoch), first listing missing: a listing 40 s past its end is a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		for (let q = 31_000; q < 611_000; ) {
			const d = Math.min(30_000, 611_000 - q);
			q += d;
			p.step(d, q);
		}
		for (let t = 0; t < 26_000; t += 5_000) p.step(Math.min(5_000, 26_000 - t), 611_000, false);
		expect(h.clock.t).toBe(start + 637_000);
		h.clock.t = start + 638_000;
		replay(h)(642_000);
		h.clock.t = start + 696_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	it("paused 5 minutes in sight, then played again in place (new epoch): two rows, as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		p.at(0);
		p.step(31_000, 31_000);
		p.step(9_000, 40_000);
		for (let t = 0; t < 5 * MINUTE_MS; t += 5_000) p.step(5_000, 40_000, false);
		const again = replay(h);
		again(40_000);
		for (let q = 40_000; q < 660_000; ) {
			const d = Math.min(30_000, 660_000 - q);
			q += d;
			h.clock.t += d;
			again(q);
		}
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	it("paused, then started over from the top (new epoch) and heard through: a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		p.at(0);
		p.step(31_000, 31_000);
		p.step(9_000, 40_000);
		p.step(1_000, 40_000, false);
		h.clock.t += MINUTE_MS;
		const again = replay(h);
		again(0);
		for (let q = 0; q < 660_000; ) {
			const d = Math.min(30_000, 660_000 - q);
			q += d;
			h.clock.t += d;
			again(q);
		}
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
	});

	/** Count at 31 s, pause at 40 s heard; the first listing will be missing. */
	const countedThenPaused = async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		p.step(9_000, 40_000);
		p.step(1_000, 40_000, false);
		return { h, p, start };
	};
	/** Report `again` every 30 s up to the end, from progress `from`. */
	const playOn = (h: H, again: ReturnType<typeof replay>, from: number) => {
		for (let q = from; q < 660_000; ) {
			const d = Math.min(30_000, 660_000 - q);
			q += d;
			h.clock.t += d;
			again(q);
		}
	};
	const expectTwo = async (h: H, track: string) => {
		listed(h, track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, track)).toHaveLength(2);
		expect(plays(h, track)).toBe(2);
	};

	it("started over paused at 0, played a minute later: a second play", async () => {
		const { h, p, start } = await countedThenPaused();
		h.clock.t = start + 101_000;
		replay(h)(0, false);
		h.clock.t = start + 161_000;
		const again = replay(h);
		again(0);
		playOn(h, again, 0);
		expect(h.clock.t).toBe(start + 821_000);
		await expectTwo(h, p.track);
	});

	it("started over, first report 40 s in (looks like resuming in place): a second play", async () => {
		const { h, p, start } = await countedThenPaused();
		h.clock.t = start + 141_000;
		const again = replay(h);
		again(40_000);
		playOn(h, again, 40_000);
		expect(h.clock.t).toBe(start + 761_000);
		await expectTwo(h, p.track);
	});

	it("started over from 0, paused 10 s on the way, heard through: a second play", async () => {
		const { h, p, start } = await countedThenPaused();
		h.clock.t = start + 101_000;
		const again = replay(h);
		again(0);
		h.clock.t += 30_000;
		again(30_000);
		for (let t = 0; t < 10_000; t += 1_000) {
			h.clock.t += 1_000;
			again(30_000, false);
		}
		playOn(h, again, 30_000);
		await expectTwo(h, p.track);
	});

	it("played again a little earlier, then skipped ahead: the window still shrinks (a second play)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		for (let q = 31_000; q < 611_000; ) {
			const d = Math.min(30_000, 611_000 - q);
			q += d;
			p.step(d, q);
		}
		p.step(1_000, 611_000, false);
		for (let t = 0; t < 25_000; t += 5_000) p.step(5_000, 611_000, false);
		expect(h.clock.t).toBe(start + 637_000);
		h.clock.t = start + 638_000;
		const again = replay(h);
		again(608_000);
		h.clock.t = start + 639_000;
		again(643_000);
		h.clock.t = start + 696_000;
		await expectTwo(h, p.track);
	});

	for (const fresh of [false, true])
		it(`started over behind a report without progress${fresh ? " (new epoch)" : ""}: a second play`, async () => {
			const { h, p, start } = await countedThenPaused();
			h.clock.t = start + 101_000;
			const again = fresh ? replay(h) : p.at;
			again(null);
			h.clock.t = start + 102_000;
			again(1_000);
			playOn(h, again, 1_000);
			expect(h.clock.t).toBe(start + 761_000);
			await expectTwo(h, p.track);
		});

	it("two skips of 5 s each after Play again: they add up (a second play)", async () => {
		const { h, p, start } = await countedThenPaused();
		h.clock.t = start + 41_000;
		const again = replay(h);
		again(46_000);
		h.clock.t = start + 42_000;
		again(52_000);
		playOn(h, again, 52_000);
		expect(h.clock.t).toBe(start + 650_000);
		h.clock.t = start + 680_000;
		await expectTwo(h, p.track);
	});

	it("paused late, started over from 0, left after 40 s: a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		for (let q = 31_000; q < 611_000; ) {
			const d = Math.min(30_000, 611_000 - q);
			q += d;
			p.step(d, q);
		}
		p.step(1_000, 611_000, false);
		for (let t = 0; t < 25_000; t += 5_000) p.step(5_000, 611_000, false);
		h.clock.t = start + 638_000;
		const again = replay(h);
		again(0);
		h.clock.t = start + 668_000;
		again(30_000);
		h.clock.t = start + 678_000;
		await expectTwo(h, p.track);
	});

	it("started over behind a report without progress, first known position 40 s: a second play", async () => {
		const { h, p, start } = await countedThenPaused();
		h.clock.t = start + 101_000;
		p.at(null);
		h.clock.t = start + 141_000;
		p.at(40_000);
		playOn(h, p.at, 40_000);
		expect(h.clock.t).toBe(start + 761_000);
		await expectTwo(h, p.track);
	});

	it("paused 15 minutes with reports every 30 s, then heard to the end: two rows (long song), as in 1.4.3 (known limit)", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 660_000 });
		const p = native(h);
		p.at(0);
		p.step(31_000, 31_000);
		p.step(9_000, 40_000);
		for (let t = 0; t < 15 * MINUTE_MS; t += 30_000) p.step(30_000, 40_000, false);
		const again = replay(h);
		h.clock.t += 1_000;
		again(40_000);
		playOn(h, again, 40_000);
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});
});

describe("fifth review (1.4.4): the own player's window is exactly 1.4.3's", () => {
	it("a 60-s song started over before the count, first listing missing: the repeat is a second play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 60_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(0);
		p.step(25_000, 25_000);
		p.step(1_000, 0);
		p.step(30_000, 30_000);
		p.step(30_000, 60_000);
		expect(rowsOf(h, p.track)).toHaveLength(1);
		h.clock.t = start + 146_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(2);
		expect(plays(h, p.track)).toBe(2);
	});

	it("started near the end, paused 90 s just before it, then finished: one row", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const p = native(h);
		const start = h.clock.t;
		p.at(145_000);
		p.step(31_000, 176_000);
		expect(rowsOf(h, p.track)).toHaveLength(1);
		for (let t = 0; t < 90_000; t += 30_000) p.step(30_000, 176_000, false);
		p.step(4_000, 180_000);
		expect(h.clock.t).toBe(start + 125_000);
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track)).toHaveLength(1);
		expect(plays(h, p.track)).toBe(1);
	});

	it("a guest's song never listed, then the listener plays it after the guest time: one guest row and one own play", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const p = native(h);
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1]);
		h.clock.t = start + 181_000;
		await h.hub.setGuest(false);
		h.clock.t = start + 191_000;
		h.fake.playSong(h.fake.user().id, p.track);
		await look(h);
		await h.listen(4 * MINUTE_MS);
		await look(h);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 0]);
		expect(plays(h, p.track)).toBe(1);
	});

	it("a guest's song whose listing is missing, heard again by the guest unseen within 10 min: two rows, as in 1.4.3", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const p = native(h);
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 400_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 1]);
		expect(plays(h, p.track)).toBe(0);
	});

	it("after a guest's song never listed, the listener's own counted play of it, listed: one own row, counted once", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const p = native(h);
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 181_000;
		await h.hub.setGuest(false);
		// A new session of the own player: entry 1 for a moment, then back to entry 0.
		const sid = h.stationIds[0]!;
		const session = h.hub.nativeSession(sid);
		let sequence = 0;
		const report = (entry: number, progressMs: number) =>
			h.hub.acceptSessionObservation(sid, {
				sessionId: session.sessionId,
				entryId: session.entryIds[entry]!,
				playbackEpoch: session.playbackEpoch,
				sequence: ++sequence,
				progressMs,
				isPlaying: true,
			});
		h.clock.t = start + 185_000;
		report(1, 0);
		h.clock.t = start + 191_000;
		report(0, 0);
		// A look sees the listener's song on (Spotify lists it below, by hand).
		h.fake.playSong(h.fake.user().id, p.track);
		await look(h);
		h.fake.user().player.isPlaying = false;
		h.clock.t = start + 222_000;
		report(0, 31_000);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 0]);
		h.clock.t = start + 371_000;
		listed(h, p.track, h.clock.t);
		await look(h);
		await h.listen(15 * MINUTE_MS);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 0]);
		expect(plays(h, p.track)).toBe(1);
	});

	it("two guest plays never listed, then the listener's play and its real repeat: two own rows, counted twice", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 90_000 });
		const sid = h.stationIds[0]!;
		const start = h.clock.t;
		/** A new session of the own player. */
		const session = () => {
			const s = h.hub.nativeSession(sid);
			let sequence = 0;
			return (entry: number, progressMs: number) =>
				h.hub.acceptSessionObservation(sid, {
					sessionId: s.sessionId,
					entryId: s.entryIds[entry]!,
					playbackEpoch: s.playbackEpoch,
					sequence: ++sequence,
					progressMs,
					isPlaying: true,
				});
		};
		const to = (ms: number) => {
			const d = start + ms - h.clock.t;
			h.clock.t += d;
			h.fake.advance(d);
		};
		await h.hub.setGuest(true, 6);
		const a = session();
		const track = h.hub.sessionView(sid)!.queue[0]!.track.id;
		a(0, 0);
		to(31_000);
		a(0, 31_000);
		const b = session();
		to(95_000);
		b(1, 0);
		to(100_000);
		b(0, 0);
		to(131_000);
		b(0, 31_000);
		to(191_000);
		await h.hub.setGuest(false);
		const c = session();
		to(196_000);
		c(1, 0);
		to(201_000);
		c(0, 0);
		h.fake.playSong(h.fake.user().id, track);
		await look(h);
		to(232_000);
		c(0, 31_000);
		await look(h);
		to(260_000);
		await h.hub.setGuest(true, 6);
		to(291_000);
		await look(h);
		to(301_000);
		await h.hub.setGuest(false);
		to(311_000);
		h.fake.playSong(h.fake.user().id, track);
		await look(h);
		to(346_000);
		await look(h);
		to(401_000);
		await look(h);
		h.fake.user().player.isPlaying = false;
		await h.listen(15 * MINUTE_MS);
		const rows = rowsOf(h, track);
		expect(rows.filter((r) => r.ignored === 0)).toHaveLength(2);
		expect(plays(h, track)).toBe(2);
	});
});

describe("eighth review (1.4.4): the write paths are 1.4.3's", () => {
	/** Reports of the own player for entry `e` of one session. */
	const own = (h: H) => {
		const sid = h.stationIds[0]!;
		const s = h.hub.nativeSession(sid);
		let sequence = 0;
		const report = (e: number, progressMs: number) =>
			h.hub.acceptSessionObservation(sid, {
				sessionId: s.sessionId,
				entryId: s.entryIds[e]!,
				playbackEpoch: s.playbackEpoch,
				sequence: ++sequence,
				progressMs,
				isPlaying: true,
			});
		return { report, track: h.hub.sessionView(sid)!.queue[0]!.track.id };
	};

	for (const late of [false, true])
		it(`a 40-s song heard twice, Spotify lists ${late ? "the second play first, the first late" : "both in order"}: two rows, counted twice`, async () => {
			const h = await onboarded({ tracks: 60, durationMs: 40_000 });
			const start = h.clock.t;
			const { report, track } = own(h);
			const at = (ms: number, e: number, progress: number) => {
				h.clock.t = start + ms;
				report(e, progress);
			};
			at(0, 0, 0);
			at(31_000, 0, 31_000);
			at(40_000, 0, 40_000);
			at(41_000, 1, 0);
			at(45_000, 0, 0);
			at(76_000, 0, 31_000);
			at(85_000, 0, 40_000);
			if (!late) listed(h, track, start + 40_000);
			listed(h, track, start + 85_000);
			await look(h);
			await h.listen(3 * MINUTE_MS);
			if (late) listed(h, track, start + 40_000);
			await look(h);
			await h.listen(2 * MINUTE_MS);
			expect(plays(h, track)).toBe(2);
			expect(rowsOf(h, track).filter((r) => r.ignored === 0)).toHaveLength(2);
		});

	it("a guest time with nothing played, then a guest's song listed at its end: not credited to the listener", async () => {
		const h = await onboarded({ tracks: 60, durationMs: 180_000 });
		const tracks = [...h.fake.tracks.keys()];
		await h.hub.setGuest(true, 6);
		h.clock.t += MINUTE_MS;
		await h.hub.setGuest(false);
		h.clock.t += 2 * MINUTE_MS;
		const p = native(h);
		const other = tracks.find((t) => t !== p.track)!;
		await h.hub.setGuest(true, 6);
		const start = h.clock.t;
		p.at(0);
		p.step(31_000, 31_000);
		h.clock.t = start + 165_000;
		p.at(165_000);
		await h.hub.setGuest(false);
		h.clock.t = start + 180_000;
		p.at(180_000);
		listed(h, p.track, h.clock.t);
		h.clock.t = start + 191_000;
		h.fake.playSong(h.fake.user().id, other);
		await look(h);
		h.fake.user().player.isPlaying = false;
		await h.listen(2 * MINUTE_MS);
		expect(rowsOf(h, p.track).map((r) => r.ignored)).toEqual([1, 1]);
		expect(plays(h, p.track)).toBe(0);
	});
});

/**
 * The local Verlauf reconciliation (src/core/history-audit.ts) on synthetic
 * data only: invented 22-character ids, no real songs, no real history.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	type AppPlay,
	auditHistory,
	parseTs,
	type SpotifyEntry,
} from "../../src/core/history-audit";

const id = (n: number) => `T${String(n).padStart(21, "0")}`;
const uri = (n: number) => `spotify:track:${id(n)}`;
const T0 = Date.parse("2026-11-01T10:00:00Z");
const MIN = 60_000;
const sp = (
	n: number,
	endMs: number,
	ms = 200_000,
	extra: Partial<SpotifyEntry> = {},
): SpotifyEntry => ({
	ts: new Date(endMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
	ms_played: ms,
	spotify_track_uri: uri(n),
	reason_start: "trackdone",
	reason_end: "trackdone",
	...extra,
});
const app = (n: number, at: number, extra: Partial<AppPlay> = {}): AppPlay => ({
	at,
	trackId: id(n),
	context: "spotify:playlist:P000000000000000000001",
	station: 1,
	ignored: 0,
	...extra,
});

describe("history audit (synthetic)", () => {
	it("one listed play per Spotify play: all matched, nothing doubled", () => {
		const spotify = [sp(1, T0), sp(2, T0 + 4 * MIN), sp(3, T0 + 8 * MIN)];
		const rows = [app(1, T0), app(2, T0 + 4 * MIN), app(3, T0 + 8 * MIN)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(3);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(0);
		expect(summary.spotify.withoutAppRow).toBe(0);
	});

	it("an own count plus Spotify's later listing of the same play: one duplicate, with its gap", () => {
		// true-shuffle counted a replaced song at its stop (T0+100 s), Spotify listed it at T0.
		const spotify = [sp(1, T0)];
		const rows = [app(1, T0), app(1, T0 + 100_000, { context: null })];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
		expect(summary.app.duplicateGaps.le3m).toBe(1);
		expect(summary.app.duplicateWithoutContext).toBe(1);
		expect(summary.app.nearPairs.lt2m).toBe(1);
	});

	it("two real plays of the same song in a row stay two (no false duplicate)", () => {
		const spotify = [sp(1, T0), sp(1, T0 + 4 * MIN)];
		const rows = [app(1, T0), app(1, T0 + 4 * MIN)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(0);
	});

	it("a row after one play and before the next: never two clean pairs", () => {
		// Spotify: plays of 60 s ending at 0:00 and 2:00; app rows at 0:00 and 0:50. The
		// second began at 1:00: the second row can only be a late stamp of the first.
		const spotify = [sp(1, T0, 60_000), sp(1, T0 + 2 * MIN, 60_000)];
		const rows = [app(1, T0), app(1, T0 + 50_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
		expect(summary.app.families.ambiguous).toBe(0);
		expect(summary.spotify.withoutAppRow).toBe(1);
	});

	it("a skip and a counted play near each other: each row gets its own, no false duplicate", () => {
		// Spotify: a 5 s skip at 0:00, a counted play at 2:30; app rows at 0:00 and 3:20.
		const spotify = [sp(1, T0, 5_000), sp(1, T0 + 150_000)];
		const rows = [app(1, T0), app(1, T0 + 200_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(0);
		expect(summary.app.families.app_counts_spotify_skip).toBe(1);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.spotify.withoutAppRow).toBe(0);
	});

	it("one row between a skip and a counted play takes the counted one", () => {
		const spotify = [sp(1, T0, 5_000), sp(1, T0 + 60_000)];
		const rows = [app(1, T0 + 50_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.spotify.withoutAppRow).toBe(0);
	});

	it("a skip before two counted plays, rows at both counted plays: two exact pairs", () => {
		const spotify = [sp(1, T0, 5_000), sp(1, T0 + 60_000), sp(1, T0 + 120_000)];
		const rows = [app(1, T0 + 60_000), app(1, T0 + 120_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.app.families.app_counts_spotify_skip).toBe(0);
		expect(summary.spotify.withoutAppRow).toBe(0);
	});

	it("an exact stamp is not shifted along a chain to get more pairs: skip 0 s, counted 50 s and 220 s, rows 0 s and 100 s", () => {
		const spotify = [sp(1, T0, 5_000), sp(1, T0 + 50_000, 45_000), sp(1, T0 + 220_000, 170_000)];
		const rows = [app(1, T0), app(1, T0 + 100_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.app_counts_spotify_skip).toBe(1);
		expect(summary.app.families.ambiguous).toBe(1); // 50 s late or 120 s early
		expect(summary.app.families.matched).toBe(0);
		expect(summary.spotify.onlyAmbiguousAppRow).toBe(2);
	});

	it("a song on repeat (plays every minute) stays fast", () => {
		const n = 5_000;
		const spotify = Array.from({ length: n }, (_, i) => sp(1, T0 + i * MIN, 59_000));
		const rows = Array.from({ length: n }, (_, i) => app(1, T0 + i * MIN + 1_000));
		const started = performance.now();
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(n);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("one play, two rows: the row closest in time is the match, the other the doubled count", () => {
		const spotify = [sp(1, T0 + 100_000)];
		const rows = [app(1, T0), app(1, T0 + 100_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
		expect(summary.app.duplicateGaps.le3m).toBe(1);
	});

	it("a row pushed out by a closer one is looked at again (plays 60/130 s, rows 0/60/130 s)", () => {
		const spotify = [sp(1, T0 + 60_000), sp(1, T0 + 130_000)];
		const rows = [app(1, T0), app(1, T0 + 60_000), app(1, T0 + 130_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
		expect(summary.app.duplicateGaps.lt10s).toBe(0);
	});

	it("unknown reason values are counted as „other“, coverage only to the month", () => {
		const { summary } = auditHistory(
			[app(1, T0)],
			[sp(1, T0, 200_000, { reason_end: "x-private-value" })],
		);
		expect(summary.spotify.reasonEnd).toEqual({ other: 1 });
		expect(JSON.stringify(summary)).not.toContain("x-private-value");
		expect(summary.spotify.firstMonth).toBe("2026-11");
		expect(summary.app.lastMonth).toBe("2026-11");
	});

	it("stays fast and linear on a long history of one song", () => {
		const n = 20_000;
		const spotify = Array.from({ length: n }, (_, i) => sp(1, T0 + i * 4 * MIN));
		const rows = Array.from({ length: n }, (_, i) => app(1, T0 + i * 4 * MIN + 1_000));
		const started = performance.now();
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(n);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("Spotify under 30 s, guest rows and rows outside the files' range are told apart", () => {
		const spotify = [
			sp(1, T0, 12_000, { reason_end: "fwdbtn", skipped: true }),
			sp(2, T0 + 10 * MIN),
		];
		const rows = [
			app(1, T0 + 5_000),
			app(2, T0 + 10 * MIN, { ignored: 1 }),
			app(3, T0 - 2 * 24 * 60 * MIN),
			app(4, T0 + 5 * MIN),
		];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.app_counts_spotify_skip).toBe(1);
		expect(summary.app.families.guest_row).toBe(1);
		expect(summary.app.families.outside_spotify_coverage).toBe(1);
		expect(summary.app.families.app_only).toBe(1);
		expect(summary.spotify.underThreshold).toBe(1);
		expect(summary.spotify.reasonEnd).toMatchObject({ fwdbtn: 1, trackdone: 1 });
	});

	it("the same Spotify entry in two files counts once; podcasts and odd stamps are counted, never matched", () => {
		const e = sp(1, T0);
		const spotify: SpotifyEntry[] = [
			e,
			{ ...e },
			{ ts: "2026-11-01T11:00:00Z", ms_played: 600_000, spotify_track_uri: null },
			{ ts: "2026-11-01 11:00:00", ms_played: 60_000, spotify_track_uri: uri(9) },
			{ ts: "not a date", ms_played: 60_000, spotify_track_uri: uri(8) },
		];
		const { summary } = auditHistory([app(1, T0)], spotify);
		expect(summary.spotify.entries).toBe(4); // the identical first two are folded
		expect(summary.spotify.nonTrack).toBe(1);
		expect(summary.spotify.tsWithoutUtc).toBe(2);
		expect(summary.spotify.unparsableTs).toBe(1);
		expect(summary.app.families.matched).toBe(1);
	});

	it("is deterministic: shuffled input gives the same summary", () => {
		const spotify = [sp(1, T0), sp(2, T0 + 4 * MIN), sp(1, T0 + 20 * MIN)];
		const rows = [app(1, T0), app(1, T0 + 30_000), app(2, T0 + 4 * MIN), app(1, T0 + 20 * MIN)];
		const a = auditHistory(rows, spotify).summary;
		const b = auditHistory([...rows].reverse(), [...spotify].reverse()).summary;
		expect(b).toEqual(a);
	});

	it("the summary carries no song ids; cases do only when asked for", () => {
		const spotify = [sp(1, T0)];
		const rows = [app(1, T0), app(1, T0 + 20_000)];
		const plain = auditHistory(rows, spotify);
		expect(JSON.stringify(plain.summary)).not.toContain(id(1));
		expect(plain.cases).toEqual([]);
		const local = auditHistory(rows, spotify, {}, true);
		expect(local.cases.map((c) => c.family)).toEqual(["matched", "duplicate_of_one_spotify_play"]);
	});
});

describe("history audit: stamp paths (own count at ≥ 30 s vs Spotify end stamp)", () => {
	// Path 2 (own count in a private session) stamps the moment 30 s were heard,
	// not the end: for a 5-min song Spotify's end lies ~4.5 min later.
	const DUR = 5 * MIN;
	it("an own-count row of a long song still pairs with its Spotify play when the length is known", () => {
		const spotify = [sp(1, T0 + DUR - 30_000, DUR)];
		const rows = [app(1, T0, { durationMs: DUR })];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.families.app_only).toBe(0);
		expect(summary.spotify.withoutAppRow).toBe(0);
		expect(summary.app.stampVsSpotifyEnd.duringPlay).toBe(1);
	});

	it("listed row at the end + own-count row early in the same play = one duplicate, by path", () => {
		const end = T0 + DUR - 30_000;
		const spotify = [sp(1, end, DUR)];
		const rows = [app(1, end, { durationMs: DUR }), app(1, T0, { durationMs: DUR })];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
		expect(summary.app.stampVsSpotifyEnd.atEnd).toBe(1);
		expect(summary.app.duplicateByStamp.duringPlay).toBe(1);
	});

	it("without a known length (export v1) a play too short by ms_played leaves the early row app_only", () => {
		const end = T0 + DUR - 30_000;
		const { summary } = auditHistory([app(1, T0)], [sp(2, T0 - MIN, DUR), sp(1, end, MIN)]);
		expect(summary.app.families.app_only).toBe(1);
		expect(summary.app.stampVsSpotifyEnd.unknownDuration).toBe(0);
	});

	it("a real repeat (two Spotify plays) is two matches, not a duplicate", () => {
		const e1 = T0 + DUR - 30_000;
		const e2 = e1 + DUR;
		const spotify = [sp(1, e1, DUR), sp(1, e2, DUR)];
		const rows = [app(1, T0, { durationMs: DUR }), app(1, e1 + 30_000, { durationMs: DUR })];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(0);
	});

	it("a play Spotify has but true-shuffle does not is counted as missing", () => {
		const { summary } = auditHistory([], [sp(1, T0, DUR)]);
		expect(summary.spotify.withoutAppRow).toBe(1);
	});
});

describe("history audit r2: which row belongs to which play", () => {
	const S = 1000;
	const DUR = 300 * S;
	const row = (sec: number, extra: Partial<AppPlay> = {}) =>
		app(1, T0 + sec * S, { durationMs: DUR, ...extra });
	const play = (sec: number, ms = DUR) => sp(1, T0 + sec * S, ms);

	it("exact end first: row 300, plays ending 150 and 300", () => {
		const { summary, cases } = auditHistory([row(300)], [play(150, 150 * S), play(300)], {}, true);
		expect(cases.map((c) => [c.family, c.gapMs])).toEqual([["matched", 0]]);
		expect(summary.app.stampVsSpotifyEnd.atEnd).toBe(1);
		expect(summary.spotify.withoutAppRow).toBe(1);
	});

	it("one play counted twice and the next one missing: rows 30 and 300, plays 300 and 600", () => {
		const { summary, cases } = auditHistory([row(30), row(300)], [play(300), play(600)], {}, true);
		expect(cases.map((c) => [c.family, c.gapMs])).toEqual([
			["duplicate_of_one_spotify_play", -270 * S],
			["matched", 0],
		]);
		expect(summary.spotify.withoutAppRow).toBe(1);
	});

	it("a row before the song can have begun is not „during the play“: row 0, play ending 440", () => {
		const { summary } = auditHistory([row(0)], [play(440)]);
		expect(summary.app.stampVsSpotifyEnd.duringPlay).toBe(0);
		expect(summary.app.families.matched).toBe(0);
		expect(summary.app.families.app_only).toBe(1);
		expect(summary.spotify.withoutAppRow).toBe(1);
	});

	it("the stamp 400 ms from the end is the match, the early one the surplus: rows 30 and 300.4, play 300", () => {
		const { cases } = auditHistory([row(30), row(300.4)], [play(300)], {}, true);
		expect(cases.map((c) => [c.family, c.gapMs])).toEqual([
			["duplicate_of_one_spotify_play", -270 * S],
			["matched", 400],
		]);
	});

	it("„during the play“ runs from 30 s into what was heard to the end", () => {
		const family = (sec: number) =>
			auditHistory([row(sec)], [play(300)], {}, true).cases[0]!.family;
		expect(family(30)).toBe("matched");
		expect(family(29.999)).toBe("app_only");
		expect(family(289)).toBe("matched");
	});

	it("after the end only the unplayed rest of the song explains a stamp", () => {
		const family = (sec: number, ms: number) =>
			auditHistory([row(sec)], [play(300, ms)], {}, true).cases[0]!.family;
		expect(family(350, 100 * S)).toBe("matched"); // left early, seen by a late look
		expect(family(350, DUR)).toBe("app_only"); // it had played to its end
	});

	it("with the length unknown ms_played says how long the play ran", () => {
		const { summary } = auditHistory([app(1, T0)], [sp(1, T0 + 270 * S, DUR)]);
		expect(summary.app.families.matched).toBe(1);
		expect(summary.app.stampVsSpotifyEnd.unknownDuration).toBe(1);
		const short = auditHistory([app(1, T0)], [sp(2, T0), sp(1, T0 + 270 * S, 60 * S)]).summary;
		expect(short.app.families.app_only).toBe(1);
	});

	it("two plays the row fits, one without a row: ambiguous, and the play is not called missing", () => {
		// Left after 100 s and begun again; one row at 130 s: a late look at the
		// first, or an early own count of the second.
		const spotify = [play(100, 100 * S), play(400)];
		const alone = auditHistory([row(130)], spotify).summary;
		expect(alone.app.families.ambiguous).toBe(1);
		expect(alone.spotify.withoutAppRow).toBe(0);
		expect(alone.spotify.onlyAmbiguousAppRow).toBe(2);
		// Both plays held by rows at their ends: the third row is surplus either way.
		const full = auditHistory([row(100), row(130), row(400)], spotify).summary;
		expect(full.app.families).toMatchObject({
			matched: 2,
			duplicate_of_one_spotify_play: 1,
			ambiguous: 0,
		});
	});

	it("gap buckets of surplus rows: 10, 60 and 180 s are the limits, beyond is gt3m", () => {
		const bucket = (sec: number) => {
			const gaps = auditHistory([row(300 - sec), row(300)], [play(300)]).summary.app.duplicateGaps;
			return Object.entries(gaps).filter(([, n]) => n > 0);
		};
		expect(bucket(9.999)).toEqual([["lt10s", 1]]);
		expect(bucket(10)).toEqual([["lt1m", 1]]);
		expect(bucket(59.999)).toEqual([["lt1m", 1]]);
		expect(bucket(60)).toEqual([["le3m", 1]]);
		expect(bucket(180)).toEqual([["le3m", 1]]);
		expect(bucket(180.001)).toEqual([["gt3m", 1]]);
		expect(bucket(270)).toEqual([["gt3m", 1]]);
	});
});

describe("history audit r3: path, time heard and other songs decide together", () => {
	const S = 1000;
	const DUR = 300 * S;
	const row = (sec: number, extra: Partial<AppPlay> = {}) =>
		app(1, T0 + sec * S, { durationMs: DUR, ...extra });
	const play = (sec: number, ms = DUR, n = 1) => sp(n, T0 + sec * S, ms);
	const only = (r: AppPlay, spotify: SpotifyEntry[]) => {
		const { summary, cases } = auditHistory([r], spotify, {}, true);
		return { family: cases[0]!.family, stamps: summary.app.stampVsSpotifyEnd, summary };
	};

	it("review case a: a stamp at 30 s is no play of 30 s that ended at 270 s, whatever the path", () => {
		for (const origin of ["recent", "native", "private", "settled", null] as const)
			for (const durationMs of [DUR, null]) {
				const { family, summary } = only(row(30, { origin, durationMs }), [
					play(0, DUR, 2),
					play(270, 30 * S),
				]);
				expect(family).toBe("app_only");
				expect(summary.spotify.withoutAppRow).toBe(2);
			}
	});

	it("before the end fits only what was heard after it: ms_played − 30 s", () => {
		const native = (sec: number) => only(row(sec, { origin: "native" }), [play(300, 100 * S)]);
		expect(native(230)).toMatchObject({ family: "matched", stamps: { duringPlay: 1 } });
		expect(native(229.999).family).toBe("app_only");
	});

	it("a listed row belongs to an end or to nothing: 10 s either way, never inside or late", () => {
		const recent = (sec: number, ms = DUR) =>
			only(row(sec, { origin: "recent" }), [play(300, ms)]).family;
		expect(recent(300)).toBe("matched");
		expect(recent(290)).toBe("matched");
		expect(recent(310)).toBe("matched");
		expect(recent(289.999)).toBe("app_only");
		expect(recent(150)).toBe("app_only");
		expect(recent(310.001, 100 * S)).toBe("app_only");
		// The same late stamp of an own count: a look that came late.
		expect(only(row(311, { origin: "private" }), [play(300, 100 * S)]).family).toBe("matched");
	});

	it("another song that ended in between: the row is not inside this play", () => {
		const r = row(100, { origin: "native" });
		expect(only(r, [play(300)]).family).toBe("matched");
		// Song 2 ended at 200 s, a podcast at 200 s: this play began after it.
		expect(only(r, [play(200, 60 * S, 2), play(300)]).family).toBe("app_only");
		const podcast = { ...play(200, 60 * S), spotify_track_uri: null };
		expect(only(r, [podcast, play(300)]).family).toBe("app_only");
		// Ended by the time of the stamp, after this play, or never played: no matter.
		expect(only(r, [play(100, 60 * S, 2), play(300)]).family).toBe("matched");
		expect(only(r, [play(300, 60 * S, 2), play(300)]).family).toBe("matched");
		expect(only(r, [play(200, 0, 2), play(300)]).family).toBe("matched");
		// Seen through entries of this very song and several others.
		expect(
			only(r, [play(150, 40 * S, 3), play(160, 9 * S, 2), play(170, 9 * S), play(300)]).family,
		).toBe("app_only");
	});

	it("review case b: exact at a 5 s play, 5 s from a counted one without a row: undecided", () => {
		const { family, summary } = only(row(305), [play(300), play(305, 5 * S)]);
		expect(family).toBe("ambiguous");
		// The single case names the closest candidate, here the exact short play.
		const { cases } = auditHistory([row(305)], [play(300), play(305, 5 * S)], {}, true);
		expect(cases[0]).toMatchObject({ gapMs: 0 });
		expect(summary.spotify.withoutAppRow).toBe(0);
		expect(summary.spotify.onlyAmbiguousAppRow).toBe(1);
	});

	it("the counted one has its own row: the exact skip stays a skip, in any order", () => {
		const spotify = [play(300), play(305, 5 * S)];
		for (const rows of [
			[row(300), row(305)],
			[row(305), row(300)],
		]) {
			const { app: a } = auditHistory(rows, spotify).summary;
			expect(a.families).toMatchObject({ matched: 1, app_counts_spotify_skip: 1, ambiguous: 0 });
		}
	});

	it("no better stamp for the skip: the counted play wins, for the row says 30 s were heard", () => {
		// Exact at the counted one; both only tolerated; both exact.
		expect(only(row(300), [play(300), play(305, 5 * S)]).family).toBe("matched");
		expect(only(row(303), [play(300), play(305, 5 * S)]).family).toBe("matched");
		expect(only(row(301), [play(300), play(301, 1 * S)]).family).toBe("matched");
	});
});

describe("history audit r2: long and dense series of one song", () => {
	const timed = <T>(fn: () => T): T => {
		const started = performance.now();
		const out = fn();
		expect(performance.now() - started).toBeLessThan(10_000);
		return out;
	};
	const N = 8_000;
	const plays = (n: number) => Array.from({ length: n }, (_, i) => sp(1, T0 + i * MIN, 59_000));

	it("8,000 plays a minute apart, a row each and one more: one surplus row, no stack overflow", () => {
		const rows = Array.from({ length: N }, (_, i) => app(1, T0 + i * MIN, { durationMs: MIN }));
		rows.push(app(1, T0 + 100 * MIN + 1, { durationMs: MIN }));
		const { summary } = timed(() => auditHistory(rows, plays(N)));
		expect(summary.app.families).toMatchObject({ matched: N, duplicate_of_one_spotify_play: 1 });
		expect(summary.spotify.withoutAppRow).toBe(0);
	});

	it("the same with unknown lengths (the shifting chain of the old matching)", () => {
		const rows = Array.from({ length: N }, (_, i) => app(1, T0 + i * MIN));
		rows.unshift(app(1, T0 - 1));
		const { summary } = timed(() => auditHistory(rows, plays(N)));
		expect(summary.app.families.matched).toBe(N);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(1);
	});

	it("every tenth row missing, every seventh doubled at 40 s: exact counts", () => {
		const rows: AppPlay[] = [];
		let missing = 0;
		let doubled = 0;
		for (let i = 0; i < N; i++) {
			if (i % 10 === 0) {
				missing++;
				continue;
			}
			rows.push(app(1, T0 + i * MIN, { durationMs: MIN }));
			if (i % 7 === 0) {
				doubled++;
				rows.push(app(1, T0 + i * MIN - 20_000, { durationMs: MIN }));
			}
		}
		const { summary } = timed(() => auditHistory(rows, plays(N)));
		expect(summary.app.families).toMatchObject({
			matched: N - missing,
			duplicate_of_one_spotify_play: doubled,
			ambiguous: 0,
		});
		expect(summary.spotify.withoutAppRow).toBe(missing);
	});

	it("one entry claiming a month of listening does not make every row look at every play", () => {
		const n = 20_000;
		const spotify = [sp(1, T0 - MIN, 30 * 24 * 60 * MIN)];
		for (let i = 0; i < n; i++) spotify.push(sp(1, T0 + i * MIN, 59_000));
		// 25 s before each end: never settled by the pairing at the ends.
		const rows = Array.from({ length: n }, (_, i) => app(1, T0 + i * MIN - 25_000));
		const started = performance.now();
		const { summary } = auditHistory(rows, spotify);
		const took = performance.now() - started;
		expect(Object.values(summary.app.families).reduce((a, b) => a + b, 0)).toBe(n);
		expect(took).toBeLessThan(5_000);
	});

	it("8,000 plays and rows one second apart stay fast and add up", () => {
		const spotify = Array.from({ length: N }, (_, i) => sp(1, T0 + i * 1000, 31_000));
		const rows = Array.from({ length: N + 50 }, (_, i) =>
			app(1, T0 + i * 1000 + 300, { durationMs: 300_000 }),
		);
		const { summary } = timed(() => auditHistory(rows, spotify));
		expect(summary.app.families.matched).toBe(N);
		const sum = Object.values(summary.app.families).reduce((a, b) => a + b, 0);
		expect(sum).toBe(N + 50);
	});
});

describe("history audit r2: one moment, one entry; one order", () => {
	it("the same moment written with two offsets is one entry (1970 included)", () => {
		const at = (ts: string): SpotifyEntry => ({ ts, ms_played: 60_000, spotify_track_uri: uri(1) });
		const { summary } = auditHistory(
			[app(1, 0)],
			[at("1970-01-01T00:00:00Z"), at("1970-01-01T01:00:00+01:00")],
		);
		expect(summary.spotify.entries).toBe(1);
		expect(summary.spotify.counted).toBe(1);
		expect(summary.spotify.withoutAppRow).toBe(0);
		expect(summary.app.families.matched).toBe(1);
	});

	it("rows equal in time and song but not in the rest: same result in any order, and counted", () => {
		const a = app(1, T0, { context: null, durationMs: null });
		const b = app(1, T0, { durationMs: 200_000 });
		const one = auditHistory([a, b, app(1, T0 + 1)], [sp(1, T0)], {}, true);
		const two = auditHistory([app(1, T0 + 1), b, a], [sp(1, T0)], {}, true);
		expect(two).toEqual(one);
		expect(one.summary.app.conflictingRows).toBe(1);
		expect(one.summary.app.identicalRows).toBe(0);
	});

	it("entries equal in time, song and length with other flags: same result in any order", () => {
		const a = sp(1, T0, 200_000, { reason_end: "fwdbtn", offline: true });
		const b = sp(1, T0, 200_000, { reason_end: "trackdone", incognito_mode: true });
		const c = { ...a, ts: a.ts.replace("Z", "+00:00") };
		const one = auditHistory([], [a, b, c]).summary;
		expect(auditHistory([], [c, b, a]).summary).toEqual(one);
		expect(auditHistory([], [b, a, c]).summary).toEqual(one);
		expect(one.spotify.entries).toBe(1);
	});
});

describe("history audit r2: any input adds up", () => {
	it("every row is in one family, every counted play in one place, whatever the order", () => {
		const sec = fc.integer({ min: 0, max: 1_500 });
		const rowArb = fc.record({
			at: sec.map((s) => T0 + s * 1000),
			trackId: fc.constantFrom(id(1), id(2)),
			context: fc.constantFrom(null, "c"),
			station: fc.constantFrom(null, 1),
			ignored: fc.constantFrom(0 as const, 0 as const, 1 as const),
			durationMs: fc.constantFrom(null, 60_000, 300_000),
			origin: fc.constantFrom(null, "recent" as const, "private" as const, "native" as const),
		});
		const playArb = fc
			.record({ n: fc.constantFrom(1, 2), s: sec, ms: fc.integer({ min: 0, max: 300 }) })
			.map(({ n, s, ms }) => sp(n, T0 + s * 1000, ms * 1000));
		fc.assert(
			fc.property(
				fc.array(rowArb, { maxLength: 25 }),
				fc.array(playArb, { maxLength: 25 }),
				(rows, plays) => {
					const { summary, cases } = auditHistory(rows, plays, {}, true);
					const f = summary.app.families;
					expect(Object.values(f).reduce((a, b) => a + b, 0)).toBe(rows.length);
					expect(cases).toHaveLength(rows.length);
					const { withoutAppRow, onlyAmbiguousAppRow, counted } = summary.spotify;
					expect(f.matched + withoutAppRow + onlyAmbiguousAppRow).toBe(counted);
					const { recorded, estimated } = summary.app.origin;
					expect(recorded.rows + estimated.rows).toBe(rows.length);
					expect(auditHistory([...rows].reverse(), [...plays].reverse(), {}, true)).toEqual({
						summary,
						cases,
					});
				},
			),
			{ numRuns: 500 },
		);
	});
});

describe("history audit r3: what counts as a time", () => {
	it("only an ISO time; without its offset it is a time, but never matched", () => {
		const at = Date.parse("2026-11-01T10:05:00Z");
		expect(parseTs("2026-11-01T10:05:00Z")).toEqual({ time: at, utc: true });
		expect(parseTs("2026-11-01T11:05:00+01:00")).toEqual({ time: at, utc: true });
		expect(parseTs("2026-11-01 10:05:00")).toMatchObject({ utc: false });
		expect(parseTs("2026-11-01 10:05:00").time).not.toBeNull();
		for (const bad of [
			"BROKEN",
			"BROKEN 1",
			"",
			"2026-02-30T10:00:00Z",
			"2026-13-01T10:00:00Z",
			"1",
		])
			expect(parseTs(bad)).toEqual({ time: null, utc: false });
	});
});

describe("history audit r2: recorded and estimated origin stay apart", () => {
	const DUR = 5 * MIN;
	const end = T0 + DUR;
	const spotify = [sp(1, end, DUR), sp(2, end + DUR, DUR), sp(3, end + 2 * DUR, DUR)];

	it("rows without a stored path are estimated from the times only", () => {
		const rows = [
			app(1, end, { durationMs: DUR }),
			app(1, T0 + 30_000, { durationMs: DUR }),
			app(9, end, { durationMs: DUR }),
		];
		const { origin } = auditHistory(rows, spotify).summary.app;
		expect(origin.recorded.rows).toBe(0);
		expect(origin.recorded.duplicateBeside).toEqual({ unrecorded: 1 });
		expect(origin.estimated).toEqual({
			rows: 3,
			byHint: { undecidable_at_end: 1, own_count_likely: 1, unclear: 0, no_reference: 1 },
		});
	});

	it("a stored path is reported as it is, also against what the time suggests", () => {
		// The own player can write exactly at the end, a listing can be a guest's.
		const rows = [
			app(1, end, { durationMs: DUR, origin: "native" }),
			app(1, T0 + 40_000, { durationMs: DUR, origin: "private" }),
			app(2, end + DUR, { durationMs: DUR, origin: "recent", ignored: 1 }),
			app(3, end + 2 * DUR, { durationMs: DUR }),
		];
		const { summary, cases } = auditHistory(rows, spotify, {}, true);
		const { recorded, estimated } = summary.app.origin;
		expect(recorded.rows).toBe(3);
		expect(recorded.byOrigin.native).toMatchObject({ rows: 1, stampVsSpotifyEnd: { atEnd: 1 } });
		expect(recorded.byOrigin.private.families.duplicate_of_one_spotify_play).toBe(1);
		expect(recorded.byOrigin.recent).toMatchObject({ rows: 1, guestRows: 1 });
		expect(recorded.byOrigin.settled.rows).toBe(0);
		expect(recorded.duplicateBeside).toEqual({ private_beside_native: 1 });
		expect(estimated.rows).toBe(1);
		expect(cases.map((c) => c.origin)).toEqual(["recent", "private", "native", null]);
	});
});

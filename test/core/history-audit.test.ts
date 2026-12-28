/**
 * The local Verlauf reconciliation (src/core/history-audit.ts) on synthetic
 * data only: invented 22-character ids, no real songs, no real history.
 */
import { describe, expect, it } from "vitest";
import { type AppPlay, auditHistory, type SpotifyEntry } from "../../src/core/history-audit";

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

	it("two real plays close together get one row each, not one duplicate (one-to-one in time order)", () => {
		// Spotify: plays ending at 0:00 and 2:00; app rows at 0:00 and 0:50.
		const spotify = [sp(1, T0, 60_000), sp(1, T0 + 2 * MIN, 60_000)];
		const rows = [app(1, T0), app(1, T0 + 50_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.app.families.duplicate_of_one_spotify_play).toBe(0);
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

	it("pairs shift along a chain when needed: skip 0 s, counted 50 s and 220 s, rows 0 s and 100 s", () => {
		const spotify = [sp(1, T0, 5_000), sp(1, T0 + 50_000), sp(1, T0 + 220_000)];
		const rows = [app(1, T0), app(1, T0 + 100_000)];
		const { summary } = auditHistory(rows, spotify);
		expect(summary.app.families.matched).toBe(2);
		expect(summary.spotify.withoutAppRow).toBe(0);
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

	it("without a known length nothing changes (export v1): the early row stays app_only", () => {
		const end = T0 + DUR - 30_000;
		const { summary } = auditHistory([app(1, T0)], [sp(2, T0 - MIN, DUR), sp(1, end, DUR)]);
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

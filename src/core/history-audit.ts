/**
 * Local, read-only reconciliation of true-shuffle's own plays against the
 * listener's Spotify extended streaming history (Streaming_History_Audio_*.json).
 *
 * Purpose: find out WHY the Verlauf shows some plays more than once where
 * Spotify shows them once — without ever sending Spotify content anywhere.
 * This module is pure and deterministic: no network, no storage, no clock.
 * It is run on the listener's own machine (scripts/history-audit.ts), and its
 * summary holds only anonymous counts, known category names and month-level
 * coverage: no track ids, no names, no device/IP/user fields (the CLI parses
 * the files but passes only the fields below on; nothing else is used or output).
 * A per-case list is produced only on explicit request and stays local.
 *
 * It never changes, deletes or "fixes" any stored play.
 */

/**
 * Which write path stored a `plays` row (column `origin`, rows from 1.4.3 on).
 * It names the path only; whether the play was a guest's is `ignored`, which
 * the listing and the native path can both set.
 * - recent: booked from Spotify's recently-played list, stamped by Spotify.
 * - private: a private session, counted by the looks and written once a look
 *   shows another song (or the song begun again): min(its projected end, that look).
 * - native: true-shuffle's own player, written at the observation that reaches 30 s.
 * - settled: a song replaced or left early that Spotify did not list within the grace.
 */
export const PLAY_ORIGINS = ["recent", "private", "native", "settled"] as const;
export type PlayOrigin = (typeof PLAY_ORIGINS)[number];

/** One row of true-shuffle's `plays` table, as GET /api/history/export gives it. */
export interface AppPlay {
	/** ms since epoch (UTC) — Spotify's played_at for listed plays, true-shuffle's own stamp otherwise. */
	at: number;
	trackId: string;
	context: string | null;
	station: number | null;
	/** 1 = counted as a guest's play (not the listener's). */
	ignored: 0 | 1;
	/** The song's length (export v2 on); bounds which Spotify plays the row can belong to. */
	durationMs?: number | null;
	/** The write path as stored (export v3); null or absent = not recorded. */
	origin?: PlayOrigin | null;
}

/** One entry of Spotify's extended streaming history; only these fields are ever read. */
export interface SpotifyEntry {
	/** ISO 8601, UTC ("Z"): when the stream ENDED. */
	ts: string;
	ms_played: number;
	spotify_track_uri?: string | null;
	reason_start?: string | null;
	reason_end?: string | null;
	skipped?: boolean | null;
	shuffle?: boolean | null;
	offline?: boolean | null;
	incognito_mode?: boolean | null;
}

export interface AuditOptions {
	/** Spotify counts a stream from 30 s; true-shuffle does too (PLAY_THRESHOLD_MS). */
	thresholdMs?: number;
	/** A stamp this close to Spotify's end is exact: the download gives whole seconds only. */
	exactMs?: number;
	/** An app stamp this close to Spotify's end stamp sits "at the end". */
	endToleranceMs?: number;
	/** How far after Spotify's end an own count may still belong to that play. */
	matchWindowMs?: number;
	/** Two app rows of the same song closer than this are counted as a near pair. */
	nearMs?: number;
}

/** What the times say about an app row. An indication, never a proven cause. */
export type Family =
	/** the row is paired 1:1 with a Spotify play of the song it fits in time. */
	| "matched"
	/**
	 * surplus: every Spotify play the row fits is already held by another row.
	 * A suspected duplicate; the times do not say why it was written.
	 */
	| "duplicate_of_one_spotify_play"
	/**
	 * the row fits several Spotify plays and at least one of them has no row: a
	 * duplicate plus a missing play, or a play of its own. Also a row stamped at
	 * the end of a skip that fits a counted play without a row less closely.
	 * Left undecided.
	 */
	| "ambiguous"
	/** no Spotify play of the song fits the row (a pause can cause this, too). */
	| "app_only"
	/** the only Spotify entries the row fits are under 30 s (Spotify: a skip). */
	| "app_counts_spotify_skip"
	/** a row marked as a guest's play (never paired). */
	| "guest_row"
	/** no play fits and the row lies outside the time range the Spotify files cover. */
	| "outside_spotify_coverage";

/** Where an app stamp sits relative to the Spotify end stamp it is compared with. */
export type StampBucket =
	/** within ±10 s of Spotify's end. Every write path can stamp there. */
	| "atEnd"
	/** own counts only: more than 10 s before the end, 30 s or more into what Spotify says was heard. */
	| "duringPlay"
	/** own counts only: more than 10 s after the end, no more than the unplayed rest of the song. */
	| "afterEnd"
	/** like duringPlay, but the song's length is unknown (export v1). */
	| "unknownDuration";

/** What the time alone suggests about a row whose write path was not recorded. */
export type OriginHint =
	/** at Spotify's end: a listing or an own count, the time cannot tell. */
	| "undecidable_at_end"
	/** inside the play: suggests an own count, since Spotify stamps the end. */
	| "own_count_likely"
	/** after the end, length unknown, or several plays fit. */
	| "unclear"
	/** no Spotify play to compare with (or a guest row). */
	| "no_reference";

export interface OriginStats {
	rows: number;
	guestRows: number;
	families: Record<Family, number>;
	/** Rows compared with one Spotify play (matched, skip or surplus) by where they are stamped. */
	stampVsSpotifyEnd: Record<StampBucket, number>;
}

export interface AuditSummary {
	schema: "ts-history-audit/3";
	/** What these numbers cannot say; fixed sentences. */
	limits: readonly string[];
	options: Required<AuditOptions>;
	app: {
		rows: number;
		/** Rows equal in every field to another one. */
		identicalRows: number;
		/** Rows sharing time and song with another one but not the rest (impossible in one export). */
		conflictingRows: number;
		firstMonth: string | null;
		lastMonth: string | null;
		/** Pairs of rows of the same song closer than `nearMs`, by gap bucket. */
		nearPairs: Record<"lt30s" | "lt2m" | "lt10m", number>;
		families: Record<Family, number>;
		/** Surplus rows by their gap to the nearest Spotify end stamp they fit. */
		duplicateGaps: Record<"lt10s" | "lt1m" | "le3m" | "gt3m", number>;
		/** Surplus rows by whether a context (deck/playlist) was recorded. */
		duplicateWithContext: number;
		duplicateWithoutContext: number;
		/** Paired rows (matched or skip) by where their stamp sits relative to Spotify's end. */
		stampVsSpotifyEnd: Record<StampBucket, number>;
		/** Surplus rows by where their stamp sits relative to the nearest Spotify play they fit. */
		duplicateByStamp: Record<StampBucket, number>;
		/** Rows carrying a song length (export v2 on). */
		rowsWithDuration: number;
		origin: {
			/** „Herkunft belegt“: the write path was stored with the row (export v3). */
			recorded: {
				rows: number;
				byOrigin: Record<PlayOrigin, OriginStats>;
				/**
				 * Surplus rows by "own path beside the path of the row holding the
				 * play": which paths wrote both rows, not why. "unrecorded" = one of
				 * the two has no stored path.
				 */
				duplicateBeside: Record<string, number>;
			};
			/** „Herkunft geschätzt“: no write path stored; only a hint from the times. */
			estimated: { rows: number; byHint: Record<OriginHint, number> };
		};
	};
	spotify: {
		/** Entries after folding the same play listed in two files. */
		entries: number;
		tracks: number;
		/** Non-track entries (podcasts, audiobooks, unknown): never matched. */
		nonTrack: number;
		counted: number;
		underThreshold: number;
		firstMonth: string | null;
		lastMonth: string | null;
		/** Entries whose ts has no explicit offset (would need a time-zone guess): counted, not matched. */
		tsWithoutUtc: number;
		unparsableTs: number;
		offline: number;
		incognito: number;
		reasonEnd: Record<string, number>;
		reasonStart: Record<string, number>;
		/** Counted Spotify plays no app row fits (true-shuffle not yet connected, a guest row, a gap). */
		withoutAppRow: number;
		/** Counted Spotify plays without a row of their own that only an ambiguous row fits. */
		onlyAmbiguousAppRow: number;
	};
}

export interface AuditCase {
	family: Family;
	/** The stored write path, null when it was not recorded. */
	origin: PlayOrigin | null;
	trackId: string;
	appAt: string;
	/** The nearest Spotify play the row fits; for an ambiguous row the closest of several, a short play included. */
	spotifyEnd: string | null;
	gapMs: number | null;
}

const LIMITS = [
	"Zuordnung nur über Song und Zeit. „matched“ und „duplicate_of_one_spotify_play“ sind Indizien, keine belegte Ursache.",
	"„ambiguous“: Dublette plus fehlende Wiedergabe oder eigene Wiedergabe, die Zeiten entscheiden es nicht.",
	"„recorded“: Schreibweg beim Speichern festgehalten. „estimated“: nur aus dem Zeitabstand geschätzt.",
	"Pausen innerhalb eines Songs stehen nicht im Spotify-Download und können Zeilen als „app_only“ erscheinen lassen.",
	"Spotify-Zeiten ohne Zeitzone („tsWithoutUtc“) werden gezählt, aber nie zugeordnet; Zeilen dazu können als „app_only“ erscheinen.",
] as const;

const DEFAULTS: Required<AuditOptions> = {
	thresholdMs: 30_000,
	exactMs: 1_000,
	endToleranceMs: 10_000,
	matchWindowMs: 3 * 60_000,
	nearMs: 10 * 60_000,
};

/**
 * One Spotify time: its moment (null = no time at all) and whether it names
 * its offset. Only the ISO form counts; Date.parse alone reads far too much
 * ("BROKEN 1" is a date to it, and February 30 is March 2).
 */
export function parseTs(ts: string): { time: number | null; utc: boolean } {
	const m = /^(\d{4})-(\d\d)-(\d\d)[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/.exec(ts);
	const time = m ? Date.parse(ts) : Number.NaN;
	const day = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
	if (!m || !Number.isFinite(time) || day?.getUTCDate() !== Number(m[3]))
		return { time: null, utc: false };
	return { time, utc: m[4] !== undefined };
}

/** The song id of a Spotify track URI; null for anything else. */
export function trackId(uri: string | null | undefined): string | null {
	const m = uri ? /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri) : null;
	return m ? m[1]! : null;
}

function iso(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

/** Coverage is shared only to the month: enough to see gaps, no exact listening times. */
function month(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString().slice(0, 7);
}

/** Spotify's documented reason values; anything else is counted as "other", never echoed. */
const REASONS = new Set([
	"appload",
	"backbtn",
	"clickrow",
	"clickside",
	"endplay",
	"fwdbtn",
	"logout",
	"playbtn",
	"popup",
	"remote",
	"trackdone",
	"trackerror",
	"unexpected-exit",
	"unexpected-exit-while-paused",
	"unknown",
]);
const reasonKey = (r: string | null | undefined) =>
	r === null || r === undefined || r === "" ? "none" : REASONS.has(r) ? r : "other";

function bump<K extends string>(rec: Record<K, number>, key: K): void {
	rec[key] = (rec[key] ?? 0) + 1;
}

/** Order by code units, field by field: the same on every machine (no locale). */
function compareKeys(
	a: readonly (string | number | null)[],
	b: readonly (string | number | null)[],
): number {
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		if (x === y) continue;
		if (x === null) return -1;
		if (y === null) return 1;
		return x < y ? -1 : 1;
	}
	return 0;
}

const families = (): Record<Family, number> => ({
	matched: 0,
	duplicate_of_one_spotify_play: 0,
	ambiguous: 0,
	app_only: 0,
	app_counts_spotify_skip: 0,
	guest_row: 0,
	outside_spotify_coverage: 0,
});
const stamps = (): Record<StampBucket, number> => ({
	atEnd: 0,
	duringPlay: 0,
	afterEnd: 0,
	unknownDuration: 0,
});

/**
 * Pair times of two sorted lists closest first, each used once, no pair
 * farther apart than `max`. The closest open pair is always adjacent in the
 * merged order, so a heap over neighbours suffices: O(n log n), no recursion.
 */
function closestPairs(
	left: readonly number[],
	right: readonly number[],
	max: number,
): [number, number][] {
	type Node = { t: number; side: 0 | 1; i: number };
	const nodes: Node[] = [
		...left.map((t, i): Node => ({ t, side: 0, i })),
		...right.map((t, i): Node => ({ t, side: 1, i })),
	].sort((a, b) => a.t - b.t || a.side - b.side || a.i - b.i);
	const n = nodes.length;
	const prev = nodes.map((_, k) => k - 1);
	const next = nodes.map((_, k) => k + 1);
	const used = new Array<boolean>(n).fill(false);
	type Edge = { gap: number; a: number; b: number };
	const less = (x: Edge, y: Edge) =>
		x.gap !== y.gap ? x.gap < y.gap : x.a !== y.a ? x.a < y.a : x.b < y.b;
	const heap: Edge[] = [];
	const push = (a: number, b: number) => {
		if (a < 0 || b >= n || nodes[a]!.side === nodes[b]!.side) return;
		const e: Edge = { gap: nodes[b]!.t - nodes[a]!.t, a, b };
		if (e.gap > max) return;
		let k = heap.push(e) - 1;
		while (k > 0) {
			const up = (k - 1) >> 1;
			if (!less(e, heap[up]!)) break;
			heap[k] = heap[up]!;
			k = up;
		}
		heap[k] = e;
	};
	const pop = (): Edge => {
		const top = heap[0]!;
		const e = heap.pop()!;
		if (heap.length === 0) return top;
		let k = 0;
		for (;;) {
			let c = 2 * k + 1;
			if (c >= heap.length) break;
			if (c + 1 < heap.length && less(heap[c + 1]!, heap[c]!)) c++;
			if (!less(heap[c]!, e)) break;
			heap[k] = heap[c]!;
			k = c;
		}
		heap[k] = e;
		return top;
	};
	for (let k = 0; k + 1 < n; k++) push(k, k + 1);
	const out: [number, number][] = [];
	while (heap.length > 0) {
		const { a, b } = pop();
		if (used[a] || used[b]) continue;
		used[a] = true;
		used[b] = true;
		out.push(nodes[a]!.side === 0 ? [nodes[a]!.i, nodes[b]!.i] : [nodes[b]!.i, nodes[a]!.i]);
		// Neighbours when queued, and both unused: still neighbours. Close the gap.
		const l = prev[a]!;
		const r = next[b]!;
		if (l >= 0) next[l] = r;
		if (r < n) prev[r] = l;
		push(l, r);
	}
	return out;
}

/**
 * Compare. Deterministic: the same inputs give the same summary, whatever
 * order the files or rows come in.
 *
 * Cost: sorting and the pairing at the ends are O(n log n). Rows left after
 * that are held against the plays of their song near them in time: rows ×
 * plays in that window. One account plays one song at a time, so that is a
 * handful; many overlapping plays of one song in the files make it grow, in
 * the worst case to rows × plays of the song.
 */
export function auditHistory(
	appRows: readonly AppPlay[],
	spotifyEntries: readonly SpotifyEntry[],
	options: AuditOptions = {},
	withCases = false,
): { summary: AuditSummary; cases: AuditCase[] } {
	const o = { ...DEFAULTS, ...options };
	const cases: AuditCase[] = [];

	// --- Spotify side: parse, fold the same play listed twice (two files, or
	// the same moment written with another offset).
	const reasonEnd: Record<string, number> = {};
	const reasonStart: Record<string, number> = {};
	let nonTrack = 0;
	let tsWithoutUtc = 0;
	let unparsable = 0;
	let offline = 0;
	let incognito = 0;
	/** `other`: when another song (or podcast) last ended before this one did. */
	type Sp = { end: number; ms: number; other: number };
	const sp: Sp[] = [];
	const spByTrack = new Map<string, Sp[]>();
	const ordered = spotifyEntries
		.map((e) => {
			const ts = String(e.ts);
			const { time, utc } = parseTs(ts);
			// A time without its offset would need a guess of the zone: counted, never matched.
			const end = utc ? time : null;
			const ms = Math.max(0, Number(e.ms_played) || 0);
			// The moment itself, not its spelling, says whether two entries are one play.
			const play = [end, end === null ? ts : "", e.spotify_track_uri ?? "", ms];
			const rest = [
				e.reason_start ?? "",
				e.reason_end ?? "",
				Number(!!e.skipped),
				Number(!!e.shuffle),
				Number(!!e.offline),
				Number(!!e.incognito_mode),
			];
			return { e, time, end, ms, play, key: [...play, ...rest] };
		})
		.sort((a, b) => compareKeys(a.key, b.key));
	let entries = 0;
	// What was last heard to its end, and the last thing before that was not the
	// same; entries ending in one moment are not "before" each other.
	type Last = { what: string; end: number };
	let last: Last | null = null;
	let lastOther: Last | null = null;
	let moment: Last[] = [];
	const heard = (what: string, end: number, ms: number): number => {
		if (moment.length > 0 && moment[0]!.end !== end) {
			for (const x of moment) {
				if (last && last.what !== x.what) lastOther = last;
				last = x;
			}
			moment = [];
		}
		// Not played at all: nothing came between.
		if (ms > 0) moment.push({ what, end });
		const before: Last | null = last?.what === what ? lastOther : last;
		return before?.end ?? Number.NEGATIVE_INFINITY;
	};
	for (const [i, { e, time, end, ms, play }] of ordered.entries()) {
		if (i > 0 && compareKeys(ordered[i - 1]!.play, play) === 0) continue;
		entries++;
		bump(reasonEnd, reasonKey(e.reason_end));
		bump(reasonStart, reasonKey(e.reason_start));
		if (e.offline) offline++;
		if (e.incognito_mode) incognito++;
		if (time === null) unparsable++;
		if (end === null) {
			if (!/(Z|[+-]\d\d:?\d\d)$/.test(String(e.ts))) tsWithoutUtc++;
			continue;
		}
		const id = trackId(e.spotify_track_uri);
		const other = heard(id ?? "", end, ms);
		if (!id) {
			nonTrack++;
			continue;
		}
		const s: Sp = { end, ms, other };
		sp.push(s);
		const list = spByTrack.get(id);
		if (list) list.push(s);
		else spByTrack.set(id, [s]);
	}
	// `ordered` runs by end first, so `sp` and each song's list do, too.
	const spFirst = sp[0]?.end ?? null;
	const spLast = sp[sp.length - 1]?.end ?? null;

	// --- App side: a full order over all fields, equal rows, near pairs.
	const length = (r: AppPlay) =>
		typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0
			? r.durationMs
			: null;
	const originOf = (r: AppPlay): PlayOrigin | null => r.origin ?? null;
	const keyed = appRows
		.map((r) => ({
			r,
			key: [r.at, r.trackId, r.station, r.context, r.ignored, length(r), originOf(r)],
		}))
		.sort((a, b) => compareKeys(a.key, b.key));
	const rows = keyed.map((x) => x.r);
	let identical = 0;
	let conflicting = 0;
	const nearPairs = { lt30s: 0, lt2m: 0, lt10m: 0 };
	const lastByTrack = new Map<string, number>();
	for (const [i, { r, key }] of keyed.entries()) {
		const before = keyed[i - 1];
		if (before && before.r.at === r.at && before.r.trackId === r.trackId) {
			if (compareKeys(before.key, key) === 0) identical++;
			else conflicting++;
		}
		const last = lastByTrack.get(r.trackId);
		if (last !== undefined) {
			const gap = r.at - last;
			if (gap < 30_000) nearPairs.lt30s++;
			else if (gap < 2 * 60_000) nearPairs.lt2m++;
			else if (gap < o.nearMs) nearPairs.lt10m++;
		}
		lastByTrack.set(r.trackId, r.at);
	}

	const total = families();
	const duplicateGaps = { lt10s: 0, lt1m: 0, le3m: 0, gt3m: 0 };
	const stampVsSpotifyEnd = stamps();
	const duplicateByStamp = stamps();
	let dupCtx = 0;
	let dupNoCtx = 0;
	let recorded = 0;
	const byOrigin = Object.fromEntries(
		PLAY_ORIGINS.map((k): [PlayOrigin, OriginStats] => [
			k,
			{ rows: 0, guestRows: 0, families: families(), stampVsSpotifyEnd: stamps() },
		]),
	) as Record<PlayOrigin, OriginStats>;
	const duplicateBeside: Record<string, number> = {};
	const byHint: Record<OriginHint, number> = {
		undecidable_at_end: 0,
		own_count_likely: 0,
		unclear: 0,
		no_reference: 0,
	};

	/** The latest a stamp can lie before the end: 30 s were heard by then (a skip: all of it). */
	const reach = (p: Sp) => (p.ms >= o.thresholdMs ? p.ms - o.thresholdMs : p.ms);
	/**
	 * Can this row be this Spotify play, and where in it is it stamped? Judged by
	 * the write path, by how long Spotify heard the song and by its length:
	 * - A listing carries Spotify's own end: at the end or not at all.
	 * - An own count says "30 s were heard by then". Before the end, what was
	 *   heard after it is therefore at most ms_played − 30 s, and no other song
	 *   ended in between (this play would have begun after that). The length says
	 *   nothing here: a song left after 30 s was not running 4 minutes earlier.
	 * - After the end, only a look that came late to a song left early explains
	 *   it: no later than its unplayed rest would have run.
	 * A row without a stored path (null) may be either and is judged as an own count.
	 */
	const fitOf = (r: AppPlay, p: Sp): StampBucket | null => {
		const before = p.end - r.at;
		if (Math.abs(before) <= o.endToleranceMs) return "atEnd";
		if (originOf(r) === "recent") return null;
		const d = length(r);
		if (before < 0) {
			const late = -before;
			return late <= o.matchWindowMs && (d === null || late <= d - p.ms) ? "afterEnd" : null;
		}
		if (before > reach(p) || p.other > r.at) return null;
		return d === null ? "unknownDuration" : "duringPlay";
	};
	const note = (family: Family, r: AppPlay, s: Sp | null) => {
		total[family]++;
		const at = s && family !== "ambiguous" ? fitOf(r, s) : null;
		const origin = originOf(r);
		if (origin) {
			recorded++;
			const stats = byOrigin[origin];
			stats.rows++;
			if (r.ignored === 1) stats.guestRows++;
			stats.families[family]++;
			if (at) stats.stampVsSpotifyEnd[at]++;
		} else
			byHint[
				at === "atEnd"
					? "undecidable_at_end"
					: at === "duringPlay"
						? "own_count_likely"
						: at || family === "ambiguous"
							? "unclear"
							: "no_reference"
			]++;
		if (at)
			bump(family === "duplicate_of_one_spotify_play" ? duplicateByStamp : stampVsSpotifyEnd, at);
		if (withCases)
			cases.push({
				family,
				origin,
				trackId: r.trackId,
				appAt: iso(r.at)!,
				spotifyEnd: s ? iso(s.end) : null,
				gapMs: s ? r.at - s.end : null,
			});
	};

	const rowsByTrack = new Map<string, AppPlay[]>();
	for (const r of rows) {
		if (r.ignored === 1) {
			note("guest_row", r, null);
			continue;
		}
		const list = rowsByTrack.get(r.trackId);
		if (list) list.push(r);
		else rowsByTrack.set(r.trackId, [r]);
	}

	/** The row holding each Spotify play. */
	const holder = new Map<Sp, AppPlay>();
	/** Plays an undecided row fits. */
	const maybe = new Set<Sp>();
	for (const [track, list] of [...rowsByTrack.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
		const plays = spByTrack.get(track) ?? [];
		const isCounted = (p: Sp) => p.ms >= o.thresholdMs;
		// 1. A stamp at a play's end belongs to that play, the closest first:
		//    exact stamps before tolerated ones, so a play 5 s away never beats
		//    the one ending in that very second. Equally close, plays Spotify
		//    counts come before its skips: every row says 30 s were heard.
		const taken = new Map<AppPlay, Sp>();
		for (const [counted, within] of [
			[true, o.exactMs],
			[false, o.exactMs],
			[true, o.endToleranceMs],
			[false, o.endToleranceMs],
		] as const) {
			const open = list.filter((r) => !taken.has(r));
			const ends = plays.filter((p) => isCounted(p) === counted && !holder.has(p));
			if (open.length === 0 || ends.length === 0) continue;
			for (const [i, k] of closestPairs(
				open.map((r) => r.at),
				ends.map((p) => p.end),
				within,
			)) {
				taken.set(open[i]!, ends[k]!);
				holder.set(ends[k]!, open[i]!);
			}
		}
		// 2. Every other row: the plays it fits, taken or not. Never a largest
		//    possible matching: that would turn "one play counted twice, the next
		//    one missing" into two clean pairs.
		//    `begun[k]`: the earliest stamp play k or any later one can explain.
		const begun = plays.map((p) => p.end - reach(p));
		for (let k = begun.length - 2; k >= 0; k--) begun[k] = Math.min(begun[k]!, begun[k + 1]!);
		const firstAt = (t: number) => {
			let a = 0;
			let b = plays.length;
			while (a < b) {
				const m = (a + b) >> 1;
				if (plays[m]!.end < t) a = m + 1;
				else b = m;
			}
			return a;
		};
		type Candidates = { counted: Sp[]; near: Sp | null; skip: Sp | null };
		const candidates = (r: AppPlay): Candidates => {
			const c: Candidates = { counted: [], near: null, skip: null };
			const from = firstAt(r.at - Math.max(o.matchWindowMs, o.endToleranceMs));
			for (let k = from; k < plays.length && begun[k]! <= r.at + o.endToleranceMs; k++) {
				const p = plays[k]!;
				if (fitOf(r, p) === null) continue;
				const closer = (q: Sp | null) => !q || Math.abs(p.end - r.at) < Math.abs(q.end - r.at);
				if (isCounted(p)) {
					c.counted.push(p);
					if (closer(c.near)) c.near = p;
				} else if (closer(c.skip)) c.skip = p;
			}
			return c;
		};
		// 3. A row that fits exactly one open play takes it; of several such rows
		//    the one stamped closest to its end.
		for (const r of list) {
			if (taken.has(r)) continue;
			const { counted } = candidates(r);
			const only = counted[0];
			if (counted.length !== 1 || !only) continue;
			const other = holder.get(only);
			// Held since step 1 (at its end) or by a closer row of this step.
			if (other && Math.abs(only.end - other.at) <= Math.abs(only.end - r.at)) continue;
			if (other) taken.delete(other);
			taken.set(r, only);
			holder.set(only, r);
		}
		// 4. What is left is surplus, undecided, or has no play at all.
		for (const r of list) {
			const own = taken.get(r);
			if (own && isCounted(own)) {
				note("matched", r, own);
				continue;
			}
			const { counted, near, skip } = candidates(r);
			if (!near) {
				if (skip) note("app_counts_spotify_skip", r, own ?? skip);
				else if (
					spFirst === null ||
					spLast === null ||
					r.at + o.matchWindowMs + Math.max(0, (length(r) ?? 0) - o.thresholdMs) < spFirst ||
					r.at > spLast + o.matchWindowMs
				)
					note("outside_spotify_coverage", r, null);
				else note("app_only", r, null);
				continue;
			}
			// At a skip's end, yet a counted play without a row fits, too: the better
			// stamp speaks for the skip, the 30 s for the other. Not decided here.
			const open = counted.filter((p) => !holder.has(p));
			if (open.length > 0) {
				// The single case names the closest candidate, a skip included.
				const closest = skip && Math.abs(skip.end - r.at) < Math.abs(near.end - r.at) ? skip : near;
				note("ambiguous", r, closest);
				for (const p of open) maybe.add(p);
				continue;
			}
			if (own) {
				note("app_counts_spotify_skip", r, own);
				continue;
			}
			note("duplicate_of_one_spotify_play", r, near);
			const beside = originOf(holder.get(near)!);
			const origin = originOf(r);
			bump(duplicateBeside, origin && beside ? `${origin}_beside_${beside}` : "unrecorded");
			const gap = Math.abs(r.at - near.end);
			if (gap < 10_000) duplicateGaps.lt10s++;
			else if (gap < 60_000) duplicateGaps.lt1m++;
			else if (gap <= 3 * 60_000) duplicateGaps.le3m++;
			else duplicateGaps.gt3m++;
			if (r.context) dupCtx++;
			else dupNoCtx++;
		}
	}
	const counted = sp.filter((s) => s.ms >= o.thresholdMs);
	let withoutAppRow = 0;
	let onlyAmbiguous = 0;
	for (const s of counted) {
		if (holder.has(s)) continue;
		if (maybe.has(s)) onlyAmbiguous++;
		else withoutAppRow++;
	}
	const sorted = (rec: Record<string, number>) =>
		Object.fromEntries(Object.entries(rec).sort((a, b) => (a[0] < b[0] ? -1 : 1)));

	return {
		summary: {
			schema: "ts-history-audit/3",
			limits: LIMITS,
			options: o,
			app: {
				rows: rows.length,
				identicalRows: identical,
				conflictingRows: conflicting,
				firstMonth: month(rows[0]?.at ?? null),
				lastMonth: month(rows[rows.length - 1]?.at ?? null),
				nearPairs,
				families: total,
				duplicateGaps,
				duplicateWithContext: dupCtx,
				duplicateWithoutContext: dupNoCtx,
				stampVsSpotifyEnd,
				duplicateByStamp,
				rowsWithDuration: rows.filter((r) => length(r) !== null).length,
				origin: {
					recorded: { rows: recorded, byOrigin, duplicateBeside: sorted(duplicateBeside) },
					estimated: { rows: rows.length - recorded, byHint },
				},
			},
			spotify: {
				entries,
				tracks: sp.length,
				nonTrack,
				counted: counted.length,
				underThreshold: sp.length - counted.length,
				firstMonth: month(spFirst),
				lastMonth: month(spLast),
				tsWithoutUtc,
				unparsableTs: unparsable,
				offline,
				incognito,
				reasonEnd: sorted(reasonEnd),
				reasonStart: sorted(reasonStart),
				withoutAppRow,
				onlyAmbiguousAppRow: onlyAmbiguous,
			},
		},
		cases,
	};
}

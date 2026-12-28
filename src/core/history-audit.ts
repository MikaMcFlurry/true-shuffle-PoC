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

/** One row of true-shuffle's `plays` table, as GET /api/history/export gives it. */
export interface AppPlay {
	/** ms since epoch (UTC) — Spotify's played_at for listed plays, true-shuffle's own stamp otherwise. */
	at: number;
	trackId: string;
	context: string | null;
	station: number | null;
	/** 1 = counted as a guest's play (not the listener's). */
	ignored: 0 | 1;
	/**
	 * The song's length (export v2). Rows true-shuffle counted itself in a
	 * private session are stamped when 30 s had been heard (or at a later look),
	 * not at the end: Spotify's end stamp then lies up to the length later. With
	 * the length known, such a row may pair that far ahead; without it the window
	 * stays symmetric (export v1 behaviour).
	 */
	durationMs?: number | null;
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
	/** How far an app stamp may be from Spotify's end stamp and still be the same play. */
	matchWindowMs?: number;
	/** Two app rows of the same song closer than this are one suspected duplicate pair. */
	nearMs?: number;
}

export type Family =
	/** app row and Spotify entry agree (1:1, same song, end stamps close). */
	| "matched"
	/** several app rows match ONE Spotify entry: the duplicate the listener sees. */
	| "duplicate_of_one_spotify_play"
	/** an app row with no Spotify entry nearby at all (outside coverage excluded). */
	| "app_only"
	/** an app row whose nearest Spotify entry for the song is under 30 s (Spotify: a skip). */
	| "app_counts_spotify_skip"
	/** an app row marked as a guest's play. */
	| "guest_row"
	/** an app row outside the time range the Spotify files cover. */
	| "outside_spotify_coverage";

/** Where an app stamp sits relative to the Spotify end stamp it pairs with. */
export type StampBucket =
	/** within ±10 s of Spotify's end: a listed row (path 1) or an own count at the very end. */
	| "atEnd"
	/** 10 s or more before the end, within the song's length: only an own count (path 2) stamps there. */
	| "duringPlay"
	/** more than 10 s after the end. */
	| "afterEnd"
	/** more than 10 s before the end, with the length unknown (export v1). */
	| "unknownDuration";

export interface AuditSummary {
	schema: "ts-history-audit/2";
	options: Required<AuditOptions>;
	app: {
		rows: number;
		identicalRows: number;
		firstMonth: string | null;
		lastMonth: string | null;
		/** Pairs of rows of the same song closer than `nearMs`, by gap bucket. */
		nearPairs: Record<"lt30s" | "lt2m" | "lt10m", number>;
		/** Rows by how they were stamped relative to Spotify (only rows inside coverage). */
		families: Record<Family, number>;
		/** For duplicate rows: their gap to the Spotify end stamp they double, by bucket (window 3 min). */
		duplicateGaps: Record<"lt10s" | "lt1m" | "le3m", number>;
		/** Duplicate rows by whether a context (deck/playlist) was recorded. */
		duplicateWithContext: number;
		duplicateWithoutContext: number;
		/** Paired rows (matched or skip) by where their stamp sits relative to Spotify's end. */
		stampVsSpotifyEnd: Record<StampBucket, number>;
		/** Duplicate rows by where their stamp sits relative to the Spotify end stamp they double. */
		duplicateByStamp: Record<StampBucket, number>;
		/** Rows carrying a song length (export v2); without it own-count rows of long songs look app_only. */
		rowsWithDuration: number;
	};
	spotify: {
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
		/** Counted Spotify plays with no app row (e.g. true-shuffle not yet connected, guest, a gap). */
		withoutAppRow: number;
	};
}

export interface AuditCase {
	family: Family;
	trackId: string;
	appAt: string;
	spotifyEnd: string | null;
	gapMs: number | null;
}

const DEFAULTS: Required<AuditOptions> = {
	thresholdMs: 30_000,
	matchWindowMs: 3 * 60_000,
	nearMs: 10 * 60_000,
};

function trackId(uri: string | null | undefined): string | null {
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

/**
 * Compare. Deterministic: the same inputs give the same summary, whatever
 * order the files or rows come in.
 */
export function auditHistory(
	appRows: readonly AppPlay[],
	spotifyEntries: readonly SpotifyEntry[],
	options: AuditOptions = {},
	withCases = false,
): { summary: AuditSummary; cases: AuditCase[] } {
	const o = { ...DEFAULTS, ...options };
	const cases: AuditCase[] = [];

	// --- Spotify side: parse, de-duplicate identical entries (the same play in two files).
	const reasonEnd: Record<string, number> = {};
	const reasonStart: Record<string, number> = {};
	let nonTrack = 0;
	let tsWithoutUtc = 0;
	let unparsable = 0;
	let offline = 0;
	let incognito = 0;
	const seenSpotify = new Set<string>();
	type Sp = { id: string; end: number; ms: number };
	const sp: Sp[] = [];
	// Deterministic whatever the file order: entries sorted by all their used
	// fields first, so of two entries sharing time, song and length the same one wins.
	const ordered = [...spotifyEntries]
		.map((e) => ({
			e,
			k: JSON.stringify([
				e.ts,
				e.spotify_track_uri ?? "",
				e.ms_played,
				e.reason_start ?? "",
				e.reason_end ?? "",
				!!e.skipped,
				!!e.shuffle,
				!!e.offline,
				!!e.incognito_mode,
			]),
		}))
		.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
		.map((x) => x.e);
	for (const e of ordered) {
		const key = `${e.ts}|${e.spotify_track_uri ?? ""}|${e.ms_played}`;
		if (seenSpotify.has(key)) continue;
		seenSpotify.add(key);
		bump(reasonEnd, reasonKey(e.reason_end));
		bump(reasonStart, reasonKey(e.reason_start));
		if (e.offline) offline++;
		if (e.incognito_mode) incognito++;
		// A time without its offset would need a guess of the zone: counted, never matched.
		if (typeof e.ts !== "string" || !/(Z|[+-]\d\d:?\d\d)$/.test(e.ts)) {
			tsWithoutUtc++;
			if (!Number.isFinite(Date.parse(String(e.ts)))) unparsable++;
			continue;
		}
		const end = Date.parse(e.ts);
		if (!Number.isFinite(end)) {
			unparsable++;
			continue;
		}
		const id = trackId(e.spotify_track_uri);
		if (!id) {
			nonTrack++;
			continue;
		}
		sp.push({ id, end, ms: Math.max(0, Number(e.ms_played) || 0) });
	}
	sp.sort((a, b) => a.end - b.end || a.id.localeCompare(b.id) || a.ms - b.ms);
	const spByTrack = new Map<string, Sp[]>();
	for (const s of sp) {
		const list = spByTrack.get(s.id);
		if (list) list.push(s);
		else spByTrack.set(s.id, [s]);
	}
	const spFirst = sp.length ? sp[0]!.end : null;
	const spLast = sp.length ? sp[sp.length - 1]!.end : null;

	// --- App side: sort deterministically, count identical rows, near pairs.
	const rows = [...appRows].sort(
		(a, b) =>
			a.at - b.at || a.trackId.localeCompare(b.trackId) || (a.station ?? -1) - (b.station ?? -1),
	);
	let identical = 0;
	const nearPairs = { lt30s: 0, lt2m: 0, lt10m: 0 };
	const lastByTrack = new Map<string, number>();
	for (let i = 0; i < rows.length; i++) {
		const r = rows[i]!;
		const prev = rows[i - 1];
		if (prev && prev.at === r.at && prev.trackId === r.trackId) identical++;
		const last = lastByTrack.get(r.trackId);
		if (last !== undefined) {
			const gap = r.at - last;
			if (gap < 30_000) nearPairs.lt30s++;
			else if (gap < 2 * 60_000) nearPairs.lt2m++;
			else if (gap < o.nearMs) nearPairs.lt10m++;
		}
		lastByTrack.set(r.trackId, r.at);
	}

	// --- One-to-one, in time order, per song: each Spotify play takes at most
	// one app row; within the window the earliest open play is taken (optimal
	// for this kind of interval matching, linear per song). An app row left over
	// while a play of the same song lies within the window is a duplicate of it.
	const families: Record<Family, number> = {
		matched: 0,
		duplicate_of_one_spotify_play: 0,
		app_only: 0,
		app_counts_spotify_skip: 0,
		guest_row: 0,
		outside_spotify_coverage: 0,
	};
	const duplicateGaps = { lt10s: 0, lt1m: 0, le3m: 0 };
	const emptyStamps = (): Record<StampBucket, number> => ({
		atEnd: 0,
		duringPlay: 0,
		afterEnd: 0,
		unknownDuration: 0,
	});
	const stampVsSpotifyEnd = emptyStamps();
	const duplicateByStamp = emptyStamps();
	const AT_END_MS = 10_000;
	const length = (r: AppPlay) =>
		typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0
			? r.durationMs
			: null;
	// How far ahead of an app stamp Spotify's end may lie beyond the window:
	// an own count is stamped from 30 s on, so at most the rest of the song.
	const forward = (r: AppPlay) => {
		const d = length(r);
		return d === null ? 0 : Math.max(0, d - o.thresholdMs);
	};
	// Closeness of a stamp to a Spotify end: to the end itself, or (length
	// known) to anywhere in the stretch an own count could have stamped.
	const distance = (r: AppPlay, end: number) => {
		const gap = end - r.at; // > 0: the stamp is before the end
		// Equal stretches: the stamp nearer the end itself wins (a listed row
		// over an own count of the same play); the fraction stays below 1 ms.
		const tie = Math.min(Math.abs(gap), 3_600_000) / 4_000_000;
		if (gap < 0) return -gap + tie;
		return Math.max(0, gap - forward(r)) + tie;
	};
	const stampBucket = (r: AppPlay, end: number): StampBucket => {
		const gap = end - r.at;
		if (Math.abs(gap) <= AT_END_MS) return "atEnd";
		if (gap < 0) return "afterEnd";
		const d = length(r);
		if (d === null) return "unknownDuration";
		return "duringPlay";
	};
	let dupCtx = 0;
	let dupNoCtx = 0;
	const claimed = new Set<Sp>();
	const note = (family: Family, r: AppPlay, s: Sp | null) => {
		families[family]++;
		if (withCases)
			cases.push({
				family,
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
		if (
			spFirst === null ||
			spLast === null ||
			r.at + o.matchWindowMs + forward(r) < spFirst ||
			r.at > spLast + o.matchWindowMs
		) {
			note("outside_spotify_coverage", r, null);
			continue;
		}
		const list = rowsByTrack.get(r.trackId);
		if (list) list.push(r);
		else rowsByTrack.set(r.trackId, [r]);
	}
	for (const [track, list] of [...rowsByTrack.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
		const plays = spByTrack.get(track) ?? [];
		const W = o.matchWindowMs;
		const ahead = (r: AppPlay) => W + forward(r);
		const inWindow = (r: AppPlay, p: Sp) => p.end >= r.at - W && p.end <= r.at + ahead(r);
		const dist = (r: AppPlay, p: Sp) => distance(r, p.end);
		// Each row may pair with any play of the song within the window. The
		// pairing is a maximum matching (augmenting paths), first over counted
		// plays only (≥ 30 s), then over all: as many counted pairs as possible,
		// and then as many pairs as possible (matched plays stay matched).
		const lo: number[] = [];
		const hi: number[] = [];
		// First play ending at or after t (plays are sorted by end).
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
		for (const r of list) {
			lo.push(firstAt(r.at - W));
			hi.push(Math.max(firstAt(r.at - W), firstAt(r.at + ahead(r) + 1)));
		}
		const matchP = new Array<number>(plays.length).fill(-1);
		const matchR = new Array<number>(list.length).fill(-1);
		const seen = new Array<number>(plays.length).fill(-1);
		let stamp = 0;
		const augment = (i: number, countedOnly: boolean): boolean => {
			const usable = (k: number) =>
				seen[k] !== stamp && !(countedOnly && plays[k]!.ms < o.thresholdMs);
			// A free play first (no shifting needed), then a path through taken ones.
			for (let k = lo[i]!; k < hi[i]!; k++)
				if (matchP[k] === -1 && usable(k)) {
					seen[k] = stamp;
					matchP[k] = i;
					matchR[i] = k;
					return true;
				}
			for (let k = lo[i]!; k < hi[i]!; k++) {
				if (!usable(k)) continue;
				seen[k] = stamp;
				if (augment(matchP[k]!, countedOnly)) {
					matchP[k] = i;
					matchR[i] = k;
					return true;
				}
			}
			return false;
		};
		for (const countedOnly of [true, false])
			for (let i = 0; i < list.length; i++)
				if (matchR[i] === -1) {
					stamp++;
					augment(i, countedOnly);
				}
		const pair = new Map<AppPlay, Sp>();
		list.forEach((r, i) => {
			if (matchR[i]! >= 0) {
				pair.set(r, plays[matchR[i]!]!);
				claimed.add(plays[matchR[i]!]!);
			}
		});
		// 3. Smallest gaps: paired rows and their plays in the same time order
		//    (uncrossed pairs stay inside the equal windows).
		const rowsPaired = list.filter((r) => pair.has(r));
		const playsPaired = rowsPaired.map((r) => pair.get(r)!).sort((x, y) => x.end - y.end);
		if (rowsPaired.every((r, i) => inWindow(r, playsPaired[i]!)))
			for (const [i, r] of rowsPaired.entries()) pair.set(r, playsPaired[i]!);
		// 4. Same pairs, but a closer unpaired row takes over a play from a farther
		//    paired one (the farther one is then the doubled count, with its gap).
		const owner = new Map<Sp, AppPlay>();
		for (const [r, p] of pair) owner.set(p, r);
		// A row pushed out is looked at again (it may be closer to another play).
		const index = new Map<AppPlay, number>();
		for (const [i, r] of list.entries()) index.set(r, i);
		const queue = list.filter((r) => !pair.has(r));
		for (let guard = 0; queue.length > 0 && guard < 4 * list.length + 4; guard++) {
			const r = queue.shift()!;
			const i = index.get(r)!;
			let best: Sp | null = null;
			for (let k = lo[i]!; k < hi[i]!; k++) {
				const p = plays[k]!;
				const other = owner.get(p);
				if (!other || dist(other, p) <= dist(r, p)) continue;
				if (!best || dist(r, p) < dist(r, best)) best = p;
			}
			if (best) {
				const other = owner.get(best)!;
				pair.delete(other);
				pair.set(r, best);
				owner.set(best, r);
				queue.push(other);
			}
		}
		for (const r of list) {
			const take = pair.get(r) ?? null;
			let near: Sp | null = null;
			if (!take)
				for (const p of plays)
					if (inWindow(r, p) && (!near || dist(r, p) < dist(r, near))) near = p;
			if (take) {
				bump(stampVsSpotifyEnd, stampBucket(r, take.end));
				note(take.ms < o.thresholdMs ? "app_counts_spotify_skip" : "matched", r, take);
				continue;
			}
			if (!near) {
				note("app_only", r, null);
				continue;
			}
			if (near.ms < o.thresholdMs) {
				note("app_counts_spotify_skip", r, near);
				continue;
			}
			note("duplicate_of_one_spotify_play", r, near);
			bump(duplicateByStamp, stampBucket(r, near.end));
			const gap = Math.abs(r.at - near.end);
			if (gap < 10_000) duplicateGaps.lt10s++;
			else if (gap < 60_000) duplicateGaps.lt1m++;
			else duplicateGaps.le3m++;
			if (r.context) dupCtx++;
			else dupNoCtx++;
		}
	}
	const counted = sp.filter((s) => s.ms >= o.thresholdMs);
	let withoutAppRow = 0;
	for (const s of counted) if (!claimed.has(s)) withoutAppRow++;

	return {
		summary: {
			schema: "ts-history-audit/2",
			options: o,
			app: {
				rows: rows.length,
				identicalRows: identical,
				firstMonth: month(rows[0]?.at ?? null),
				lastMonth: month(rows[rows.length - 1]?.at ?? null),
				nearPairs,
				families,
				duplicateGaps,
				duplicateWithContext: dupCtx,
				duplicateWithoutContext: dupNoCtx,
				stampVsSpotifyEnd,
				duplicateByStamp,
				rowsWithDuration: rows.filter((r) => length(r) !== null).length,
			},
			spotify: {
				entries: seenSpotify.size,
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
				reasonEnd: Object.fromEntries(Object.entries(reasonEnd).sort()),
				reasonStart: Object.fromEntries(Object.entries(reasonStart).sort()),
				withoutAppRow,
			},
		},
		cases,
	};
}

/**
 * Local, read-only reconciliation of true-shuffle's own plays against the
 * listener's Spotify extended streaming history (Streaming_History_Audio_*.json).
 *
 * Purpose: find out WHY the Verlauf shows some plays more than once where
 * Spotify shows them once — without ever sending Spotify content anywhere.
 * This module is pure and deterministic: no network, no storage, no clock.
 * It is run on the listener's own machine (scripts/history-audit.ts), and its
 * summary holds only anonymous counts and error families: no track ids, no
 * names, no device/IP/user fields (those fields are never read at all).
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

export interface AuditSummary {
	schema: "ts-history-audit/1";
	options: Required<AuditOptions>;
	app: {
		rows: number;
		identicalRows: number;
		firstAt: string | null;
		lastAt: string | null;
		/** Pairs of rows of the same song closer than `nearMs`, by gap bucket. */
		nearPairs: Record<"lt30s" | "lt2m" | "lt10m", number>;
		/** Rows by how they were stamped relative to Spotify (only rows inside coverage). */
		families: Record<Family, number>;
		/** For duplicate rows: their gap to the matched Spotify end stamp, by bucket. */
		duplicateGaps: Record<"lt10s" | "lt1m" | "lt10m" | "ge10m", number>;
		/** Duplicate rows by whether a context (deck/playlist) was recorded. */
		duplicateWithContext: number;
		duplicateWithoutContext: number;
	};
	spotify: {
		entries: number;
		tracks: number;
		/** Non-track entries (podcasts, audiobooks, unknown): never matched. */
		nonTrack: number;
		counted: number;
		underThreshold: number;
		firstAt: string | null;
		lastAt: string | null;
		/** Entries whose ts has no explicit UTC marker (would need a time-zone guess). */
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
	for (const e of spotifyEntries) {
		const key = `${e.ts}|${e.spotify_track_uri ?? ""}|${e.ms_played}`;
		if (seenSpotify.has(key)) continue;
		seenSpotify.add(key);
		bump(reasonEnd, String(e.reason_end ?? "none"));
		bump(reasonStart, String(e.reason_start ?? "none"));
		if (e.offline) offline++;
		if (e.incognito_mode) incognito++;
		if (typeof e.ts !== "string" || !/Z$|[+-]\d\d:?\d\d$/.test(e.ts)) tsWithoutUtc++;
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
		(a, b) => a.at - b.at || a.trackId.localeCompare(b.trackId) || (a.station ?? -1) - (b.station ?? -1),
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

	// --- Match each app row to the nearest Spotify entry of the same song.
	const families: Record<Family, number> = {
		matched: 0,
		duplicate_of_one_spotify_play: 0,
		app_only: 0,
		app_counts_spotify_skip: 0,
		guest_row: 0,
		outside_spotify_coverage: 0,
	};
	const duplicateGaps = { lt10s: 0, lt1m: 0, lt10m: 0, ge10m: 0 };
	let dupCtx = 0;
	let dupNoCtx = 0;
	const claimed = new Map<Sp, AppPlay>();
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
	for (const r of rows) {
		if (r.ignored === 1) {
			note("guest_row", r, null);
			continue;
		}
		if (spFirst === null || spLast === null || r.at < spFirst - o.matchWindowMs || r.at > spLast + o.matchWindowMs) {
			note("outside_spotify_coverage", r, null);
			continue;
		}
		let best: Sp | null = null;
		for (const s of spByTrack.get(r.trackId) ?? []) {
			if (Math.abs(r.at - s.end) > o.matchWindowMs) continue;
			if (!best || Math.abs(r.at - s.end) < Math.abs(r.at - best.end)) best = s;
		}
		if (!best) {
			note("app_only", r, null);
			continue;
		}
		if (best.ms < o.thresholdMs) {
			note("app_counts_spotify_skip", r, best);
			continue;
		}
		if (claimed.has(best)) {
			note("duplicate_of_one_spotify_play", r, best);
			const gap = Math.abs(r.at - best.end);
			if (gap < 10_000) duplicateGaps.lt10s++;
			else if (gap < 60_000) duplicateGaps.lt1m++;
			else if (gap < 10 * 60_000) duplicateGaps.lt10m++;
			else duplicateGaps.ge10m++;
			if (r.context) dupCtx++;
			else dupNoCtx++;
			continue;
		}
		claimed.set(best, r);
		note("matched", r, best);
	}
	const counted = sp.filter((s) => s.ms >= o.thresholdMs);
	let withoutAppRow = 0;
	for (const s of counted) if (!claimed.has(s)) withoutAppRow++;

	return {
		summary: {
			schema: "ts-history-audit/1",
			options: o,
			app: {
				rows: rows.length,
				identicalRows: identical,
				firstAt: iso(rows[0]?.at ?? null),
				lastAt: iso(rows[rows.length - 1]?.at ?? null),
				nearPairs,
				families,
				duplicateGaps,
				duplicateWithContext: dupCtx,
				duplicateWithoutContext: dupNoCtx,
			},
			spotify: {
				entries: seenSpotify.size,
				tracks: sp.length,
				nonTrack,
				counted: counted.length,
				underThreshold: sp.length - counted.length,
				firstAt: iso(spFirst),
				lastAt: iso(spLast),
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

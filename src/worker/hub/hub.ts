/**
 * HubCore — everything true-shuffle knows and does for one listener.
 *
 * Runs inside that listener's Durable Object (single-threaded, so the
 * background sync and a tap in the app never race), and in tests on
 * node:sqlite with the Spotify fake and a fake clock.
 *
 * The reliability model, in one paragraph: a station's order lives in a
 * private Spotify playlist that Spotify plays by itself on any device.
 * true-shuffle never has to be "in the loop" while music plays. It only
 * (a) reads what was heard from Spotify's recently-played list into a
 * global per-song memory, (b) reads the player position to tell early skips
 * from plays, and (c) rewrites a station's playlist from that memory when
 * nobody is listening to it. If anything is missed, memory still holds —
 * which is why progress cannot be lost.
 */

import {
	applyPlays,
	CONTINUE_AHEAD,
	consumedCount,
	continueLayout,
	type Deck,
	DIRECT_MS,
	heldForPlayer,
	inRanges,
	markBooked,
	newDeck,
	observePlayer,
	type PlayerObservation,
	position,
	type RecentPlay,
	remainingAhead,
	SKIP_GRACE_MS,
	settleSkips,
	takeBackQueued,
	toRanges,
} from "../../core/deck";
import { fromRow, type HistoryRow } from "../../core/history";
import type { PlayOrigin } from "../../core/history-audit";
import {
	applyOverrides,
	artistKeys,
	cleanSelection,
	defaultSelection,
	type ImportSelection,
	type InspectGroup,
	type InspectQuery,
	type InspectSort,
	type InspectStatus,
	inspectImport,
	matcher,
	partialTracks,
	type SelectionCounts,
	SelectionError,
	type SelectionResult,
	sameSelection,
	selectImport,
} from "../../core/import-selection";
import {
	countsAsPlay,
	isEarlySkip,
	isListenRow,
	isListenTrack,
	LISTEN_FLAG,
	LISTEN_PAGE,
	type ListenRow,
	type ListenTrack,
} from "../../core/listens";
import {
	coolingDown,
	heardInRound,
	type ImportedStats,
	isBlocked,
	mergeMemory,
	RECENT_GUARD_MS,
} from "../../core/memory";
import { type ListenEvent, localTimes, periodProfile } from "../../core/period-profile";
import { type DiscoveryEntry, type PoolEntry, planQueue } from "../../core/planner";
import type { Rng } from "../../core/random";
import {
	DAY_MS,
	DEFAULT_RULES,
	emptyMemory,
	HOUR_MS,
	MINUTE_MS,
	normaliseRules,
	type PlannedSlot,
	type SkipPolicy,
	type SlotKind,
	type StationRules,
	type TrackId,
	type TrackMemory,
} from "../../core/types";
import type {
	AppState,
	ContinueAfterView,
	DeviceView,
	HistoryCursor,
	HistoryEntry,
	HistoryPage,
	HistoryRateAnswer,
	HistoryRatingLookup,
	HistoryRatingReceipt,
	HistorySearchAnswer,
	HistorySelectionView,
	ImportedProfile,
	JobView,
	LikesSyncState,
	LikesView,
	ListeningProfile,
	NowPlaying,
	ObservedPlayer,
	ObservedSkip,
	ObservedTarget,
	PlayErrorCode,
	PlaylistCount,
	PlaylistCountsView,
	PlaylistView,
	PlayResult,
	RemoteAction,
	SelectionPreview,
	SongFacts,
	StationDetail,
	StationKind,
	StationSource,
	StationSummary,
	TrackView,
	Warning,
} from "../../shared/api";
import { disabledMessage, type Feature, type Switches } from "../../shared/compliance";
import { PICK_ANOTHER, PLAYLIST_REFUSED, PLAYLISTS_EMPTY } from "../../shared/source-notes";
import { type Keys, randomToken } from "../lib/crypto";
import type { SqlDb } from "../lib/sql";
import {
	type Fetcher,
	publicCooldown,
	RequestBudget,
	type RequestDeadline,
	SPOTIFY_CONFIG_MESSAGE,
	SPOTIFY_COOLDOWN_SCOPES,
	SpotifyClient,
	type SpotifyCooldown,
	type SpotifyCooldownScope,
	type SpotifyEndpoints,
	SpotifyError,
	type SpotifyRequestMetric,
	type SpotifyTokens,
	type TokenStore,
	validArtistAlbumsProbe,
} from "../spotify/client";
import type { SpPlaybackState, SpTrack } from "../spotify/types";
import { type AiRunner, type DiscoveryState, discoverStep } from "./discovery";
import {
	estimateGenres,
	GENRE_EVERY_MS,
	type GenreAnswer,
	type GenreEstimate,
	type GenreRequest,
} from "./genres";
import {
	artistLine,
	PAGE_SIZE,
	type PackedTrack,
	packTrack,
	pickImage,
	sourceKey,
	toPoolEntry,
} from "./library";
import {
	foregroundObservationDeadline,
	MAX_RECENT_INTERVAL_MS,
	observationDeadline,
	pausedObservationPace,
} from "./observation-policy";
import { migrate } from "./schema";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Songs written into a station's playlist: ~17 hours of music. */
export const DECK_SIZE = 300;
/** Append more songs when fewer than this are left ahead while playing. */
export const EXTEND_BELOW = 25;
/** A deck is rewritten only after nobody listened to it for this long. */
export const IDLE_BEFORE_REBUILD_MS = 10 * MINUTE_MS;
/** A song left behind, waiting for its play to show up before it counts as skipped. */
/** The player is in this station's playlist; `index` in the current version, if there. */
interface InStation {
	st: number;
	uri: string;
	inDeck: boolean;
	index: number | null;
}

/** An early skip booked in memory. */
interface Booking {
	st: number;
	id: TrackId;
	/** When it was seen left: the skip's time in memory, and its ban's. */
	at: number;
	/** The look before, when it was still ahead or playing. */
	from?: number;
	seen: boolean;
}

/** An inferred skip booked with a condition: taken back once that play shows up. */
interface QueuedSkip {
	st: number;
	id: TrackId;
	/** When it was booked as left: the skip's own time in memory. */
	at: number;
	unless: { id: TrackId; from: number; to: number };
}

interface PendingSkip {
	id: TrackId;
	st: number;
	at: number;
	/** When it was first seen playing. */
	since?: number;
	/** Seen playing before it was left (not only inferred between two looks). */
	seen?: boolean;
	/** Not skipped if this play shows up (see `DeckItem.unless`). */
	unless?: { id: TrackId; from: number; to: number };
}

/**
 * Stations per account. Measured with a Durable Object evicted between
 * requests: 33 stations and 25 000 remembered songs cost ≈ 260 000 rows read
 * per listener-day, so five such accounts stay near a quarter of the free plan.
 */
export const MAX_STATIONS = 30;

// playlists.readable: legacy 0 was an ownership guess, not a refusal.
// Keep the existing integer column and remember actual item responses.
const UNKNOWN = 0;
const READABLE = 1;
const DENIED = -1;

/** How far back a play may arrive late in recently-played and still count. */
const LATE_PLAY_WINDOW_MS = 24 * HOUR_MS;
/** Single plays are kept this long (memory keeps the totals for good). */
/** The lanes a play may be stamped with (see `laneOf`). */
/** How long a lane note waits for its play: pauses may stretch a play over hours. */
const LANE_NOTE_MS = 2 * DAY_MS;
const LANES: ReadonlySet<SlotKind> = new Set<SlotKind>(["fresh", "favorite", "discovery", "probe"]);
/** Slack between Spotify's stamp and our clock when a listing says a song is over. */
const LISTED_SLACK_MS = 15_000;

/**
 * How long a player that last played a station may still hold (a loaded
 * order of) its playlist — a car stop, a phone that went quiet, a night.
 * Within it, a rewrite continues the deck instead of replanning, the held
 * station is watched every minute, and its earlier songs are remembered.
 */
const HOLD_WATCH_MS = 36 * HOUR_MS;
const CONTINUE_WITHIN_MS = HOLD_WATCH_MS;
/** P1: how long after the last activity a turned-down song further on keeps the 20 s player look. */
const HELD_ANYWHERE_QUICK_MS = 30 * MINUTE_MS;

/** A player snapshot older than this cannot vouch that nobody is listening. */
const PLAYER_FRESH_MS = 5 * MINUTE_MS;
/** A look older than this (or failed since) says nothing about what plays now (NP06). */
const OBSERVED_FRESH_MS = 3 * MINUTE_MS;
/**
 * A start or skip Spotify never confirmed stops holding the saved place after
 * this long: an unanswered command must not freeze the queue until the next
 * start, which then replays from wherever it froze.
 */
const PENDING_EXPIRE_MS = 5 * MINUTE_MS;
/**
 * How long after a play counted from the looks Spotify's listing of the same
 * song is still that play, not a second one.
 */
const SAME_PLAY_SLACK_MS = 10 * MINUTE_MS;
/**
 * After the end a play still on was expected to reach (1.4.4), how long a
 * listing of the song is still that play: a second play of it is heard 30 s
 * or more before Spotify lists it, so it is listed later than this.
 */
const END_SLACK_MS = 20_000;
/** Plays remembered against Spotify's later listing (seen_plays): the listener's… */
const SEEN_KEEP = 200;
/** …and, kept apart so neither pushes out the other, a guest's. */
const SEEN_KEEP_GUEST = 100;
/** How old a look may be to say which song was playing as guest mode went off. */
/** How long one look at a guest device keeps its guest time open (looks come every ≤ 10 min). */
const GUEST_DEVICE_HOLD_MS = 15 * MINUTE_MS;
const GUEST_TAIL_FRESH_MS = 2_000;
/** How long after a guest time its last play is followed. */
const GUEST_FOLLOW_MS = 2 * DAY_MS;
/**
 * After a guest time, listings wait for the first look that shows a song
 * (it tells which play was on the player across the end) — at most this long.
 */
const GUEST_DECIDE_MS = 12 * HOUR_MS;
/** Listings held meanwhile: enough for 12 hours of one-minute songs. */
const GUEST_HELD_MAX = 1000;
/** A remote key answers at most this many commands in ten minutes. */
const REMOTE_LIMIT = 20;
const REMOTE_WINDOW_MS = 10 * MINUTE_MS;
/** Refresh decks that were written longer ago than this (memory drifted). */
export const DECK_MAX_AGE_MS = 20 * HOUR_MS;
/** External requests per invocation (Workers free plan allows 50). */
export const BUDGET_PER_INVOCATION = 40;
/** Discoveries heard once may come back after this long ("probation"). */
export const DISCOVERY_SECOND_CHANCE_MS = 7 * DAY_MS;
/** Guest mode switches itself off after this long unless extended. */
export const GUEST_DEFAULT_HOURS = 6;

export const DECK_NAME_PREFIX = "true-shuffle · ";
/** How the playlists were named before the owner's spelling (until 2026-09-27). */
const LEGACY_DECK_NAME_PREFIX = "True Shuffle · ";
const DECK_DESCRIPTION = (name: string) =>
	`Dein true-shuffle-Sender „${name}“. Einfach abspielen — Shuffle bleibt aus. true-shuffle befüllt diese Playlist automatisch neu.`;
const DISCOVERIES_NAME = `${DECK_NAME_PREFIX}Entdeckungen`;
/** P4 (E3): the Kassette and the private Spotify playlist of every thumb up. */
export const LIKES_NAME = "TrueShuffle Likes";
/** S1: at most this many plays go to the search at once (newest first). */
const HISTORY_SEARCH_MAX_PLAYS = 20_000;

interface PlayRow {
	played_at: number;
	track_id: string;
	meta: string | null;
	station_id: number | null;
	ignored: number;
	lane: string | null;
}
const LIKES_SOURCE = "likes";
const LIKES_DESCRIPTION =
	"Jeder Song, dem du in true-shuffle einen Daumen hoch gegeben hast, einmal. true-shuffle hält sie aktuell.";
/** P5: an armed „Nach diesem Song fortsetzen“ gives up after this (a song on repeat, a long mix). */
const CONTINUE_AFTER_MAX_MS = 45 * MINUTE_MS;
/** A song stopped at most this far after its start once it must be over stands still: cancelled at once. */
const CONTINUE_AFTER_AT_START_MS = 2_000;
/** The Likes playlist is made again at most this often, and never this soon after it was made. */
const LIKES_REMAKE_GAP_MS = 24 * HOUR_MS;
const LIKES_FRESH_MS = 10 * MINUTE_MS;

/**
 * The app's own login refused (invalid_client): how long nothing automatic
 * renews it, growing per failure. An hour at most — Spotify lists only the
 * last 50 plays, so a repaired app must come back by itself in time.
 */
const AUTH_CONFIG_WAITS_MS = [2 * MINUTE_MS, 10 * MINUTE_MS, 30 * MINUTE_MS, HOUR_MS] as const;
interface AuthConfigWait {
	failures: number;
	until: number;
}

/** What Jetzt's keys send: a confirmed hold is said on Jetzt; a tap on the key tries once (1.4.2). */
const PLAYER_COMMAND_HOLDS = [
	"PUT /me/player/play",
	"PUT /me/player/pause",
	"POST /me/player/next",
	"PUT /me/player/shuffle",
	"PUT /me/player/repeat",
] as const;

/** Spotify refused a Likes write before doing anything: no need to ask what arrived. */
const LIKES_WRITE_REFUSED: ReadonlySet<string> = new Set([
	"auth",
	"auth_config",
	"rate",
	"quota",
	"forbidden",
	"not_found",
	"bad_request",
	"budget",
]);

/** The Likes sync's place, kept after every write (kv 'likes_sync_progress'). */
interface LikesSyncProgress {
	rev: number;
	pid: string;
	/** Confirmed by Spotify: the playlist holds the first `offset` Likes. */
	offset: number;
	/** A write sent without an answer yet: the Likes [from, to). */
	sent?: { from: number; to: number };
	/** Times written again from the top after such a write, for these Likes. */
	restarts?: number;
	/**
	 * Fingerprint of the confirmed first `offset` Likes (1.4.2): when the Likes
	 * change only after them (a new like at the end), the playlist still holds
	 * exactly that start and the write can go on from there.
	 */
	prefix?: string;
	/** Spotify's snapshot after the last confirmed write (1.4.2): changed there = from the top. */
	snapshot?: string;
}

/** FNV-1a over the first `n` uris: a cheap fingerprint, no content leaves the hub. */
function likesPrefix(uris: readonly string[], n: number): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < n; i++) {
		const u = uris[i]!;
		for (let k = 0; k < u.length; k++) h = Math.imul(h ^ u.charCodeAt(k), 0x01000193);
		h = Math.imul(h ^ 0x2c, 0x01000193);
	}
	return `${n}:${(h >>> 0).toString(16)}`;
}

/** After this many starts from the top for the same Likes, the sync stops and says so. */
const LIKES_AMBIGUOUS_RESTARTS = 3;

interface ContinueAfter {
	stationId: number;
	sessionId: string;
	trackId: TrackId;
	deviceId: string | null;
	armedAt: number;
	/** A look saw the song left: the alarm resumes. */
	due?: boolean;
	/** The last look at the song itself (whether it ran to its end). */
	seen?: { playing: boolean; progressMs: number; durationMs: number; at: number };
}

/** Playlist writes per step of the Likes sync (each takes one of the invocation's requests). */
const LIKES_SYNC_WRITES_PER_STEP = 8;
/** A change waits this long, so a few thumbs in a row become one write to Spotify. */
const LIKES_SYNC_DELAY_MS = 20_000;

/** Every song with a thumb up here, in the order they got it (kv 'likes'). */
interface LikesList {
	v: 1;
	/** Bumped on every change, so a sync under way notices one (absent before it had any). */
	rev?: number;
	items: { id: TrackId; at: number; meta?: PackedTrack }[];
}
const DISCOVERIES_DESCRIPTION =
	"Neuentdeckungen, die dir in true-shuffle gefallen haben. Wird automatisch ergänzt.";

export interface HubEnv {
	compliance?: Switches;
	endpoints: SpotifyEndpoints;
	lastfmBase: string;
	lastfmKey: string | null;
	deezerBase: string;
	anthropicKey: string | null;
	anthropicModel: string;
}

/** Whether a statement comes from a hub (tests tell their own writes apart by it). */
export const hubSql = { depth: 0 };

export interface HubDeps {
	sql: SqlDb;
	fetch: Fetcher;
	now: () => number;
	rng: Rng;
	keys: Keys;
	env: HubEnv;
	alarms: { set(at: number): Promise<void>; get(): Promise<number | null> };
	ai: AiRunner | null;
	wipe?: () => Promise<void>;
	sharedSpotify?: {
		getOperationSnapshot?(
			operation: string,
		): Promise<{ revision: number; cooldown: SpotifyCooldown | null }>;
		setOperationCooldown?(cooldown: SpotifyCooldown): Promise<number>;
		finishOperation?(operation: string, revision: number): Promise<void>;
		recordRequest?(metric: SpotifyRequestMetric): Promise<void>;
		getCooldown(scope?: SpotifyCooldownScope): Promise<SpotifyCooldown | null>;
		getSnapshot(
			scope?: SpotifyCooldownScope,
		): Promise<{ revision: number; cooldown: SpotifyCooldown | null }>;
		setCooldown(value: SpotifyCooldown): Promise<number>;
		quarantineLegacyGlobal?(
			expected: SpotifyCooldown,
			revision: number,
		): Promise<{ quarantined: boolean; globalRevision: number; catalogRevision: number }>;
		beginRecheck(scope?: SpotifyCooldownScope): Promise<boolean>;
		finishRecheck(success: boolean, scope?: SpotifyCooldownScope): Promise<void>;
	};
}

export interface SpotifyAvailabilityExperiment {
	testedAt: number;
	cached?: boolean;
	outcomes: Record<
		"devices" | "player" | "history",
		{
			state: "available" | "held" | "failed" | "not_tested";
			status?: number;
			kind?: string;
			reason?: string;
			retryAfter?: string | null;
		}
	>;
	controls: "untested";
	catalog: "held" | "untested";
	stopped: boolean;
	devices?: DeviceView[];
}

interface StationRow {
	id: number;
	name: string;
	kind: StationKind;
	sources: string;
	rules: string;
	sort: number;
	round_no: number;
	round_started_at: number;
	fresh_remaining: number | null;
	pool_size: number | null;
	playlist_id: string | null;
	deck: string | null;
	deck_dirty: number;
	stats: string | null;
	created_at: number;
	last_played_at: number | null;
}

interface MemoryRow {
	id: string;
	last_played_at: number | null;
	plays: number;
	early_skips: number;
	last_skipped_at: number | null;
	consumed_at: number | null;
	thumb: number;
	/** Answer to a retest: 1 "Gern wieder", -1 "Eher nicht" (schema v7). */
	verdict?: number | null;
	verdict_at?: number | null;
}

/**
 * Everything one rating changed in stored data (see `applyThumb`): enough to
 * put back exactly that, and to see what changed again since.
 */
interface ThumbEffects {
	trackId: TrackId;
	value: -1 | 0 | 1;
	prev: -1 | 0 | 1;
	at: number;
	/** The song had no memory row: the rating made it. */
	created: boolean;
	/** Its memory row right after, the rating aside. */
	rowAfter: string;
	/** Every discovery row of the song it rewrote, before and after. */
	discoveries: {
		station: number;
		before: { status: string; updated_at: number };
		after: { status: string; updated_at: number };
		/** The whole row right after: anything changed since (even in the same millisecond) shows. */
		row: string;
	}[];
	/** Station bans it lifted ("Favorit"). */
	bans: { station: number; at: number }[];
	/** Decks whose former-version watch list it extended ("Nie wieder"), at their version then. */
	formerOff: { station: number; writtenAt: number; plan: string }[];
	/** Stations it asked to plan anew. */
	dirtied: number[];
	/** It put the song on the way into the Spotify discoveries playlist (a job none was waiting before). */
	keepJob: boolean;
	/** That job's own stamps: a job replaced or touched since is not this one any more. */
	keepJobAt?: { created: number; updated: number };
}

/** A rating from the Verlauf with what it changed (see HistoryRatingReceipt). */
interface RatingReceipt extends Omit<HistoryRatingReceipt, "lasting"> {
	effects: ThumbEffects;
	/** A song already handed to the Spotify discoveries playlist when it was taken back. */
	keptOut?: boolean;
}

/**
 * Every rating write counts up `seq`; `touched` holds the latest one of the
 * 500 songs rated last, `floor` the newest number that fell out of it (an
 * upper bound for every song not listed).
 */
interface RatingClock {
	seq: number;
	floor: number;
	touched: Record<string, number>;
}

const RATING_TOUCHED_MAX = 500;
const RATING_RECEIPTS_MAX = 100;

interface JobRow {
	key: string;
	kind: string;
	state: string;
	priority: number;
	run_after: number;
	attempts: number;
	error: string | null;
}

/**
 * A private session as looks saw it: from the look before the first that
 * showed it, to the first that no longer did — or, never seen to end, six
 * hours after it was last seen playing (Spotify ends it by then itself).
 */
interface PrivatePeriod {
	from: number;
	to: number | null;
	seen?: number;
}

function privateEnd(p: PrivatePeriod, now: number): number {
	return p.to ?? Math.min(now, (p.seen ?? p.from) + 6 * HOUR_MS);
}

/** The song playing in a private session, and how long looks saw it play. */
interface PrivateSong {
	id: TrackId;
	start: number;
	end: number;
	/** Played between looks: never more than the time that passed. */
	listened: number;
	/** Its position at the latest look, and when that was. */
	progress: number;
	at: number;
	contextUri: string | null;
	track: PackedTrack;
}

/** A play true-shuffle saw end in a private session (Spotify may never list it). */
interface SeenPlay {
	id: TrackId;
	at: number;
	start: number;
	/** Listings from then on are this play (default: a minute before its start). */
	after?: number;
	end: number;
	contextUri: string | null;
	track: PackedTrack;
	/** The path that counted it, stored with the row. */
	origin: Exclude<PlayOrigin, "recent">;
	/**
	 * Still on the player when counted, its rest unplayed (default: by its
	 * duration). Only such a play may be listed minutes later — after a pause.
	 */
	open?: boolean;
	/**
	 * When an open play would end if it keeps playing (1.4.4): a long song
	 * counted 30 s in is listed by Spotify at its end, maybe more than the
	 * slack after the count. Widens the same-context window (`until`) to that
	 * end and END_SLACK_MS more, never far enough to take in a second play.
	 */
	expectedEnd?: number;
	/** A guest's play (1.4.4): stored marked, nothing learned from it — but its listing is it too. */
	ignored?: boolean;
}

/**
 * A play counted from the looks; Spotify's listing of it is not a second play.
 * Up to `to` any listing of the song is it (the original window). Up to
 * `until` only a listing in the same context, before any other song was heard
 * and before Spotify listed it at all: a pause can delay the end of a play
 * that was still on, never that of one that was over. Entries written before
 * `until` existed have the original window only.
 */
interface SeenEntry {
	id: TrackId;
	from: number;
	to: number;
	at?: number;
	ctx?: string | null;
	until?: number;
	listed?: boolean;
	/** The very listing that was this play (1.4.4): the same listing read again is still it. */
	listedAt?: number;
	/** A guest's play (1.4.4): its listing is no play of the listener's either. */
	ignored?: boolean;
}

/** A song seen starting on a station, with its lane (see `noteLane`). */
interface LaneNote {
	station: number;
	id: TrackId;
	/** The deck's one reason for the song; null once a deck gave it another (or several). */
	kind: SlotKind | null;
	seenAt: number;
}

interface PlayerSnapshot {
	obs: PlayerObservation | null;
	track: PackedTrack | null;
	device: {
		id: string | null;
		name: string;
		restricted: boolean;
		/** P8: absent in snapshots stored before 1.3.0. */
		volume?: number | null;
		supportsVolume?: boolean;
	} | null;
	repeat?: SpPlaybackState["repeat_state"];
	at: number;
}

/**
 * A "next" sent for one observed play (NP06), held until a look shows that
 * play over: accepted, unclear or lost, it is never sent again for the same
 * play — from "Weiter", "Nie wieder", a reload or another tab alike. A clear
 * refusal by Spotify frees it (nothing happened). A look showing no player,
 * or the play on another device, does not show it over: back on that device,
 * it holds again. One per device (stored as a list): the play on another
 * device is its own target, and its "next" leaves this one in place.
 */
interface ObservedNextSent {
	account: string;
	trackId: TrackId;
	deviceId: string | null;
	playId: string;
	at: number;
}

/**
 * The play the player shows, as looks saw it: how much of it they saw play —
 * how far it moved between looks, never more than the time between.
 */
interface HeardSong {
	id: TrackId;
	/** When it began: the first look that saw it, less its position. */
	start: number;
	listened: number;
	/** Its position at the latest look, and when that was. */
	progress: number;
	at: number;
	playing: boolean;
	durationMs: number;
	contextUri?: string | null;
	/** What to write if it counts from a note, whatever the player shows by then. */
	track?: PackedTrack | null;
	/** Over, seen playing, and the next song began right at its end. */
	ranOut?: true;
}

/**
 * The one play on the player when the guest time ended (running or paused):
 * the guest's, unless looks saw the owner play 30 s or more of it after.
 */
interface GuestLast {
	id: TrackId;
	start: number;
	/** Listened (HeardSong) that may still have been the guest's. */
	guest: number;
	/** Listened since: the owner's. */
	owner: number;
	/** The first look that no longer showed it (null: still on the player). */
	over: number | null;
	/** Its listing came: a later one is another play. */
	listed?: true;
	/** Looks saw it on the player across the end: no other play can be the guest's. */
	only?: true;
	/**
	 * Not seen across the end: plays may lie unseen between it and the first
	 * one seen after the end (`next`, begun at `gapTo`) — the guest's.
	 */
	gapTo?: number;
	next?: TrackId;
	/**
	 * `next` itself may be the guest's play, paused across the end and played
	 * on: when it began, what the look that first saw it showed (the guest's),
	 * what later looks saw play (the owner's), and when it was over.
	 */
	nextStart?: number;
	nextGuest?: number;
	nextOwner?: number;
	nextOver?: number | null;
	/** The play across the end is known among them (listed): the rest are the owner's. */
	gapTaken?: true;
}

interface GuestPeriod {
	/**
	 * The song seen playing when guest mode went off by hand (null: nothing
	 * played). Its play, ending later, is still the guest's.
	 */
	tail?: TrackId | null;
	/** The play across its end, once a look after it saw the player (null: none). */
	last?: GuestLast | null;
	/**
	 * No look showed a song after the end before the listings stopped waiting:
	 * the first one listed after the end has been taken as the guest's.
	 */
	firstTaken?: true;
	/**
	 * Opened because a guest device (`guest_devices`) was seen playing: held
	 * open while looks keep seeing it, ended when they see another device or
	 * nothing playing. A period opened by hand has none.
	 */
	device?: string;
	from: number;
	to: number;
}

/** A Spotify device whose music never counts, as if guest mode were on. */
export interface GuestDevice {
	id: string;
	name: string;
}

/**
 * A song a start from the app replaced, which looks saw play 30 s or more:
 * counted from Spotify's listing, or from this note if none comes within
 * the grace. One per play.
 */
interface ShownPending {
	id: TrackId;
	/** Left for a start from the app, for another context in Spotify, or by a skip. */
	by?: "app" | "start" | "leave";
	/** The last look that saw it unfinished (left after that). */
	seen?: number;
	/** When the play began, and when the start replaced it. */
	start: number;
	at: number;
	durationMs: number;
	contextUri: string | null;
	track: PackedTrack;
	until: number;
}

/** The personal remote key: its id, and its recent commands for the rate limit. */
interface RemoteKey {
	kid: string;
	createdAt: number;
	usedAt: number | null;
	uses: number[];
}

interface SyncState {
	recentCursor: number;
	lastRecentAt: number;
	lastPlayerAt: number;
	lastActivityAt: number;
	idleSince: number | null;
	shuffleFixAt: number;
	lastPlaylistsAt: number;
	lastLikedAt: number;
	/** The last look at the newest Spotify hearts (while music plays). */
	lastLikedPeekAt?: number;
}

type StepResult = { done: true } | { done: false; state: unknown; delayMs?: number };

/** Which Spotify Connect device Home Assistant names: its id, or its name. */
export type HaDeviceSelector = { id: string } | { name: string };

/**
 * Home Assistant's whole call, lock wait and Spotify included, ends well inside
 * its `rest_command` timeout of 30 s (docs/HOME_ASSISTANT.md).
 */
export const HA_RESUME_BUDGET_MS = 20_000;

/**
 * The play command goes out only with at least this much of the call left
 * (a quarter of a shorter budget): less, and the answer is 503 `busy`,
 * nothing sent.
 */
export const HA_START_MARGIN_MS = 5_000;

export type HaResumeCode =
	| "account"
	| "busy"
	| "not_connected"
	| "no_cassette"
	| "finished"
	| "device_not_found"
	| "device_ambiguous"
	| "device_restricted"
	| "unconfirmed"
	| PlayErrorCode;

export type HaResumeResult =
	| {
			ok: true;
			cassette: { id: number; name: string };
			position: {
				/** The app's counter plus one: the song of this pass that plays now. */
				song: number | null;
				of: number | null;
				heard: number | null;
				round: number;
				progressMs: number | null;
			};
			track: { id: string; title: string | null; artists: string[] };
			device: { id: string; name: string };
	  }
	| { ok: false; code: HaResumeCode; devices?: string[] };

/**
 * A device by id (exact), or by name: exact, then exact ignoring case, then
 * the one name containing the text (ignoring case). Two or more such names
 * are ambiguous; nothing is guessed.
 */
export function matchHaDevice(
	devices: readonly DeviceView[],
	selector: HaDeviceSelector,
): { kind: "one"; device: DeviceView } | { kind: "none" } | { kind: "ambiguous"; names: string[] } {
	if ("id" in selector) {
		const d = devices.find((x) => x.id === selector.id);
		return d ? { kind: "one", device: d } : { kind: "none" };
	}
	const want = selector.name.trim();
	const lower = want.toLocaleLowerCase("de");
	const tiers = [
		devices.filter((d) => d.name === want),
		devices.filter((d) => d.name.trim().toLocaleLowerCase("de") === lower),
		devices.filter((d) => d.name.toLocaleLowerCase("de").includes(lower)),
	];
	for (const hits of tiers) {
		if (hits.length === 1) return { kind: "one", device: hits[0]! };
		if (hits.length > 1) return { kind: "ambiguous", names: hits.map((d) => d.name) };
	}
	return { kind: "none" };
}

export class HubError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

// ---------------------------------------------------------------------------

/** Bounds of one imported history: a heavy listener's decade fits well within. */
const LISTEN_MAX_SONGS = 100_000;
const LISTEN_MAX_ROWS = 300_000;
const LISTEN_MAX_PARTS = 400;

/** Imported plays held compact in memory (see `listenData`). */
interface ListenColumns {
	tracks: ListenTrack[];
	rows: number;
	at: Uint32Array;
	track: Uint32Array;
	ms: Uint32Array;
	/** Flags and platform, two bytes a play. */
	meta: Uint8Array;
}

/** The current imported plays (kv 'listens', see `importListens`). */
interface ListenMeta {
	gen: number;
	at: number;
	/**
	 * The upload of song totals these plays belong to (see importHistory);
	 * absent or null in plays stored by an app from before that did not name it.
	 */
	importId?: string | null;
	from: number | null;
	to: number | null;
	rows: number;
	plays: number;
	tracks: number;
}

/** An upload of imported plays under way (kv 'listens_upload'). */
interface ListenUpload {
	/** Every block of an upload carries this id; a block of another upload is refused. */
	id: string;
	/** The upload of song totals it belongs to, as its first block named it. */
	importId?: string | null;
	gen: number;
	parts: number;
	tracks: number;
	next: number;
	/** Songs received so far; plays come only once all of them are in. */
	songs: number;
	rows: number;
	/** The latest play so far (seconds): plays come oldest first. */
	lastSec: number;
}

/** The listener's selection of the import in force (kv 'history_selection'). */
interface AppliedSelection extends ImportSelection {
	revision: number;
	appliedAt: number | null;
}

/**
 * What the selection in force changes in the song totals (kv
 * 'history_effective'): computed for one revision of the selection over one
 * stored import (`dataset`), kept in hist_effective under `gen`.
 */
interface EffectiveMeta {
	gen: number;
	revision: number;
	dataset: string;
	at: number;
	counts: SelectionCounts | null;
	/** Why it could not be computed: then the import counts for nothing. */
	error?: string;
}

/** An upload of song totals under way (kv 'hist_upload', see importHistory). */
interface HistUpload {
	id: string;
	parts: number;
	next: number;
}

/** A count of songs across the listener's own playlists (kv 'playlist_counts'). */
interface PlaylistCountsMeta {
	state: "running" | "done";
	startedAt: number;
	finishedAt: number | null;
	listAt: number | null;
	/** Own playlists to read, decided once the list was fresh; null until then. */
	targets: string[] | null;
	failed: { id: string; name: string; reason: string }[];
	unclear: { id: string; name: string }[];
	trueShuffle: number;
	foreign: number;
	/**
	 * The playlist list this count used was not read in full for it (the walk
	 * failed or was given up): own playlists may be missing, so no count is
	 * complete. Absent in counts from before this was kept.
	 */
	listIncomplete?: boolean;
	/** The list was to be read again for this count (it was older than ten minutes). */
	needList?: boolean;
}

interface PlaylistCountsState {
	phase?: "wait" | "read";
	i?: number;
	offset?: number;
}

/**
 * One occurrence of a song in a saved queue: what an answer given on Home is
 * about (CTO playback boundary, 2026-10-15). See `thumb` and `skipOccurrence`.
 */
export interface Occurrence {
	sessionId: string;
	entryId: string;
}

/** A note of spareRunningPlay: the song, when, and the saved queue entry then playing it. */
interface SpareNote {
	id: TrackId;
	at: number;
	sessionId?: string;
	entryId?: string;
}

export interface SavedSession {
	sessionId: string;
	stationId: number;
	orderRevision: number;
	entryIds: string[];
	currentIndex: number;
	progressMs: number | null;
	observedAt: number | null;
	playbackEpoch: number;
	contextUri: string;
	status: "active" | "paused" | "disconnected" | "external" | "ambiguous" | "saved";
	sequence?: number;
	controller?: "native" | "spotify";
	pending: {
		operationId: string;
		kind: "resume" | "publish" | "next";
		deviceId?: string | null;
		phase?: "prepared" | "submitted";
		startedAt?: number;
	} | null;
}

export class HubCore {
	private readonly db: SqlDb;

	private sourceCache = new Map<string, PackedTrack[]>();
	private histCache: Map<TrackId, ImportedStats> | null = null;
	private rawHistCache: Map<TrackId, ImportedStats> | null = null;
	/** What the selection in force makes of the import, by revision and data (see selectionView). */
	private countsCache: { key: string; counts: SelectionCounts | null } | null = null;
	private playlistCountCache: { map: Map<TrackId, number>; complete: boolean } | null = null;
	private likedCache: Set<TrackId> | null = null;
	private indexCache: Map<TrackId, PackedTrack> | null = null;

	constructor(private readonly d: HubDeps) {
		const raw = d.sql;
		const cache = this.cache;
		// A transaction within one runs as part of it: the outer one decides.
		let depth = 0;
		const transaction = <R>(fn: () => R): R => {
			if (depth > 0) return fn();
			depth++;
			try {
				return raw.transaction(fn);
			} catch (err) {
				// Rolled back: what this instance remembers may not be stored.
				cache.kv.clear();
				cache.stations = null;
				throw err;
			} finally {
				depth--;
			}
		};
		// Every write to the stations table drops the cached list of stations.
		const own = <R>(fn: () => R): R => {
			hubSql.depth++;
			try {
				return fn();
			} finally {
				hubSql.depth--;
			}
		};
		this.db = {
			all: (q, ...p) => own(() => raw.all(q, ...p)),
			first: (q, ...p) => own(() => raw.first(q, ...p)),
			run: (q, ...p) => {
				if (/\bstations\b/i.test(q)) cache.stations = null;
				own(() => raw.run(q, ...p));
			},
			transaction: (fn) => own(() => transaction(fn)),
		};
		migrate(this.db);
	}

	/**
	 * The stations, read once until one of them changes (handed out as copies:
	 * callers may edit). Shared with the write path above, which clears it.
	 */
	private readonly cache: { stations: StationRow[] | null; kv: Map<string, string | null> } = {
		stations: null,
		kv: new Map(),
	};
	/** When this instance last looked at the player (also when nothing changed). */
	private lastLookAt = 0;
	/** Reject observations that began before a transport command changed the player. */
	private transportRevision = 0;
	/** Stations whose playlist a „Neu mischen“ is writing right now. */
	private readonly rebuilding = new Set<number>();

	private now(): number {
		return this.d.now();
	}

	/**
	 * Forget what this instance remembers of its storage. Only for a writer
	 * outside the object (tests that plant legacy rows); in production the
	 * object is the only writer of its SQLite.
	 */
	forgetStorageCaches(): void {
		this.cache.kv.clear();
		this.cache.stations = null;
	}

	// =======================================================================
	// Key/value and small helpers
	// =======================================================================

	/**
	 * The object is the only writer of its kv table, so a value read once stays
	 * true until this instance writes it (P1: a poll read ~50 keys, each a
	 * billed row). Every caller gets its own parsed copy.
	 */
	private kvGet<T>(k: string): T | null {
		let text = this.cache.kv.get(k);
		if (text === undefined) {
			text = this.db.first<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, k)?.v ?? null;
			this.cache.kv.set(k, text);
		}
		if (text === null) return null;
		try {
			return JSON.parse(text) as T;
		} catch {
			return null;
		}
	}

	/** Read sparse flags together on a cold start. In particular a successful
	 * refresh should not make a separate lookup for an absent app error. */
	private primeKv(...keys: string[]): void {
		const missing = keys.filter((k) => !this.cache.kv.has(k));
		if (!missing.length) return;
		const rows = this.db.all<{ k: string; v: string }>(
			`SELECT k, v FROM kv WHERE k IN (${missing.map(() => "?").join(",")})`,
			...missing,
		);
		for (const key of missing) this.cache.kv.set(key, null);
		for (const { k, v } of rows) this.cache.kv.set(k, v);
	}

	private kvSet(k: string, v: unknown): void {
		const text = JSON.stringify(v);
		this.db.run(
			`INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
			k,
			text,
		);
		this.cache.kv.set(k, text);
	}

	private kvDel(k: string): void {
		this.db.run(`DELETE FROM kv WHERE k = ?`, k);
		this.cache.kv.set(k, null);
	}

	private log(level: "info" | "warn" | "error", kind: string, message: string): void {
		this.db.run(
			`INSERT INTO events (at, level, kind, message) VALUES (?, ?, ?, ?)`,
			this.now(),
			level,
			kind,
			message.slice(0, 500),
		);
		this.db.run(`DELETE FROM events WHERE id <= (SELECT MAX(id) - 300 FROM events)`);
		// Also to the Worker's logs (dashboard → Observability).
		console.log(JSON.stringify({ level, kind, message: message.slice(0, 500) }));
	}

	private syncState(): SyncState {
		const s: SyncState = {
			recentCursor: 0,
			lastRecentAt: 0,
			lastPlayerAt: 0,
			lastActivityAt: 0,
			idleSince: null,
			shuffleFixAt: 0,
			lastPlaylistsAt: 0,
			lastLikedAt: 0,
			...(this.kvGet<Partial<SyncState>>("sync") ?? {}),
		};
		s.lastPlayerAt = this.kvGet<number>("player_checked_at") ?? s.lastPlayerAt;
		s.lastRecentAt = this.kvGet<number>("history_checked_at") ?? s.lastRecentAt;
		return s;
	}

	/**
	 * Every row written counts against the account's daily writes: clocks that
	 * moved by less than a minute change no decision and are not stored.
	 */
	private setSyncState(s: SyncState): void {
		const cur = this.kvGet<SyncState>("sync");
		// Only ever moves on: a look that began earlier must not undo it.
		s.lastLikedAt = Math.max(s.lastLikedAt, cur?.lastLikedAt ?? 0);
		const clocks: (keyof SyncState)[] = ["lastActivityAt", "lastRecentAt"];
		const same =
			cur &&
			(Object.keys(s) as (keyof SyncState)[]).every((k) =>
				k === "lastPlayerAt"
					? true
					: clocks.includes(k)
						? Math.abs((s[k] ?? 0) - (cur[k] ?? 0)) < MINUTE_MS
						: s[k] === (cur[k] ?? null),
			);
		if (!same) this.kvSet("sync", s);
	}

	// =======================================================================
	// Connection
	// =======================================================================

	private tokenStore(): TokenStore {
		return {
			get: async () => {
				const box = this.kvGet<string>("tokens");
				if (!box) return null;
				const t = JSON.parse(await this.d.keys.decrypt(box)) as SpotifyTokens;
				if (t.dated) return t;
				// Written by a version that notes no sign-in day (1.4.2, also after a
				// rollback): look once whether the listener signed in there.
				this.adoptLaterSignIn();
				return { ...t, dated: true };
			},
			set: async (t) => {
				this.kvSet("tokens", await this.d.keys.encrypt(JSON.stringify(t)));
				if (this.kvGet("auth_config") === null) return;
				this.kvDel("auth_config");
				// What only waited for the app's login goes on now.
				this.db.run(
					`UPDATE jobs SET run_after = MIN(run_after, ?), error = NULL WHERE error = ?`,
					this.now(),
					SPOTIFY_CONFIG_MESSAGE,
				);
			},
			refreshHold: () => this.authConfigHold(),
			refreshFailed: (kind) => {
				if (kind === "auth") {
					this.kvDel("tokens");
					this.markAuthLost();
					return;
				}
				// A listener trying in between neither shortens nor lengthens the wait.
				if (this.authConfigHold() !== null) return;
				const failures = (this.kvGet<AuthConfigWait>("auth_config")?.failures ?? 0) + 1;
				const wait = AUTH_CONFIG_WAITS_MS[Math.min(failures, AUTH_CONFIG_WAITS_MS.length) - 1]!;
				this.kvSet("auth_config", { failures, until: this.now() + wait });
			},
		};
	}

	private signInChecked = false;
	/**
	 * A sign-in the log knows and `authorized_at` does not: made while an older
	 * version ran. Only a logged sign-in counts, never the time that passed.
	 */
	private adoptLaterSignIn(): void {
		if (this.signInChecked) return;
		this.signInChecked = true;
		const at = this.db.first<{ at: number }>(
			`SELECT at FROM events WHERE kind = 'connect' AND message LIKE 'Mit Spotify verbunden als %' ORDER BY id DESC LIMIT 1`,
		)?.at;
		if (at !== undefined && at > (this.kvGet<number>("authorized_at") ?? 0))
			this.kvSet("authorized_at", at);
	}

	/**
	 * Spotify refused the app's own login (invalid_client): until when nothing
	 * automatic renews it again. Stored, so a restart does not ask afresh.
	 */
	private authConfigHold(): number | null {
		const until = this.kvGet<AuthConfigWait>("auth_config")?.until ?? 0;
		return until > this.now() ? until : null;
	}

	private client(
		budget: RequestBudget,
		singleTransport = false,
		allowUnknownRetry = true,
		unknownRetryOperation?: string,
		/** False: that operation's 429 without a time is the caller's to wait out, no hold for others. */
		holdUnknown = true,
	): SpotifyClient {
		return new SpotifyClient({
			singleTransport,
			allowUnknownRetry,
			unknownRetryOperation,
			endpoints: this.d.env.endpoints,
			tokens: this.tokenStore(),
			budget,
			fetch: this.d.fetch,
			now: () => this.now(),
			policy: {
				getCooldown: () => null,
				setCooldown: () => {},
				getOperationSnapshot: (operation) => this.operationSnapshot(operation),
				setOperationCooldown: async (cooldown) => {
					if (
						!holdUnknown &&
						cooldown.until === null &&
						cooldown.operation === unknownRetryOperation
					)
						return;
					if (
						cooldown.operation === "GET /artists/:id/albums" &&
						validArtistAlbumsProbe(cooldown.probePath)
					)
						this.kvSet("spotify_artist_probe_source", cooldown.probePath);
					const revision = await this.d.sharedSpotify?.setOperationCooldown?.(cooldown);
					const states = this.operationStates();
					states[cooldown.operation!] = {
						revision: revision ?? (states[cooldown.operation!]?.revision ?? 0) + 1,
						cooldown,
					};
					this.kvSet("spotify_operation_cooldowns", states);
				},
				finishOperation: async (operation, revision) => {
					await this.d.sharedSpotify?.finishOperation?.(operation, revision);
					if (this.d.sharedSpotify?.getOperationSnapshot) {
						const snapshot = await this.operationSnapshot(operation);
						if (!snapshot.cooldown) this.resumeOperationJobs(operation);
					} else {
						const states = this.operationStates();
						if (states[operation]?.revision === revision) {
							states[operation] = { revision: revision + 1, cooldown: null };
							this.kvSet("spotify_operation_cooldowns", states);
							this.resumeOperationJobs(operation);
						}
					}
				},
				record: (metric) => this.recordSpotifyRequest(metric),
			},
		});
	}

	private activateOperationPolicy(): void {
		if (this.kvGet("spotify_operation_policy") === 2) return;
		const legacy: Record<string, unknown> = {};
		for (const key of [
			"spotify_cooldown",
			"backoff",
			...SPOTIFY_COOLDOWN_SCOPES.map((scope) => this.cooldownKey(scope)),
		]) {
			const value = this.kvGet(key);
			if (value !== null) legacy[key] = value;
			this.kvDel(key);
			this.kvDel(`${key}_revision`);
		}
		// Old guard errors have no confirmed provider response for this job's operation.
		// Admit those jobs once under the new policy; genuine provider failures keep their schedule.
		this.db.run(
			"UPDATE jobs SET run_after=MIN(run_after,?),error=NULL,updated_at=? WHERE error=?",
			this.now(),
			this.now(),
			"Spotify wartet auf die Freigabe weiterer Anfragen",
		);
		this.kvSet("spotify_operation_policy_backup", { at: this.now(), legacy });
		this.kvDel("spotify_availability_experiment");
		this.kvSet("spotify_operation_policy", 2);
	}
	private operationStates(): Record<
		string,
		{ revision: number; cooldown: SpotifyCooldown | null }
	> {
		this.activateOperationPolicy();
		return this.kvGet("spotify_operation_cooldowns") ?? {};
	}
	private resumeOperationJobs(operation: string): void {
		const paused = this.kvGet<Record<string, string>>("spotify_unknown_jobs") ?? {};
		let changed = false;
		for (const [key, blocked] of Object.entries(paused))
			if (blocked === operation) {
				this.db.run("UPDATE jobs SET run_after=? WHERE key=?", this.now(), key);
				delete paused[key];
				changed = true;
			}
		if (changed) this.kvSet("spotify_unknown_jobs", paused);
	}
	private async operationSnapshot(
		operation: string,
	): Promise<{ revision: number; cooldown: SpotifyCooldown | null }> {
		const states = this.operationStates();
		const shared = await this.d.sharedSpotify?.getOperationSnapshot?.(operation);
		if (shared) {
			const previous = states[operation];
			if (JSON.stringify(states[operation]) !== JSON.stringify(shared)) {
				states[operation] = shared;
				this.kvSet("spotify_operation_cooldowns", states);
				if (previous?.cooldown && !shared.cooldown && shared.revision > previous.revision)
					this.resumeOperationJobs(operation);
			}
			return shared;
		}
		return states[operation] ?? { revision: 0, cooldown: null };
	}

	private cooldownKey(scope?: SpotifyCooldownScope): string {
		return scope ? `spotify_${scope.replaceAll("-", "_")}_cooldown` : "spotify_cooldown";
	}

	private async reconcileSharedCooldown(_scope?: SpotifyCooldownScope): Promise<void> {
		this.activateOperationPolicy();
	}

	/** Explicit owner recheck for an unknown provider reset; known deadlines stay enforced. */
	async retryQuota(
		requestedScope?: Exclude<SpotifyCooldownScope, "legacy-catalog">,
	): Promise<void> {
		this.activateOperationPolicy();
		const family = requestedScope ?? "player";
		const path = {
			devices: "/me/player/devices",
			player: "/me/player",
			history: "/me/player/recently-played",
			"artist-albums": "/artists/:id/albums",
		}[family];
		let target = path;
		if (family === "artist-albums") {
			const saved = (await this.operationSnapshot(`GET ${path}`)).cooldown;
			const source = saved?.probePath ?? this.kvGet<string>("spotify_artist_probe_source");
			if (!validArtistAlbumsProbe(source))
				throw new HubError("quota", "Die Quelle der Künstleralben-Abfrage fehlt.", 409);
			target = source;
		}
		await this.client(new RequestBudget(2), true).request("GET", target, { query: { limit: 1 } });
	}

	private availabilityFlight: Promise<SpotifyAvailabilityExperiment> | null = null;
	testSpotifyAvailability(): Promise<SpotifyAvailabilityExperiment> {
		if (this.availabilityFlight) return this.availabilityFlight;
		const task = this.performAvailabilityTest();
		this.availabilityFlight = task;
		void task
			.finally(() => {
				this.availabilityFlight = null;
			})
			.catch(() => undefined);
		return task;
	}
	private async performAvailabilityTest(): Promise<SpotifyAvailabilityExperiment> {
		this.activateOperationPolicy();
		const previous = this.kvGet<SpotifyAvailabilityExperiment>("spotify_availability_experiment");
		if (previous && this.now() - previous.testedAt >= 0 && this.now() - previous.testedAt < 60000) {
			const cached = { ...previous, cached: true, outcomes: { ...previous.outcomes } };
			for (const family of ["devices", "player", "history"] as const) {
				const endpoint = {
					devices: "/me/player/devices",
					player: "/me/player",
					history: "/me/player/recently-played",
				}[family];
				const hold = (await this.operationSnapshot(`GET ${endpoint}`)).cooldown;
				if (hold?.until !== null && (hold?.until ?? 0) > this.now())
					cached.outcomes[family] = {
						state: "held",
						status: 429,
						kind: hold!.kind,
						reason: hold!.reason,
						retryAfter: hold!.retryAfter,
					};
			}
			return cached;
		}
		const result: SpotifyAvailabilityExperiment = {
			testedAt: this.now(),
			outcomes: {
				devices: { state: "not_tested" },
				player: { state: "not_tested" },
				history: { state: "not_tested" },
			},
			controls: "untested",
			catalog: "untested",
			stopped: false,
		};
		const client = this.client(new RequestBudget(4), true);
		for (const family of ["devices", "player", "history"] as const) {
			try {
				if (family === "devices") {
					const devices = await client.devices();
					result.devices = devices
						.filter((d) => d.id)
						.map((d) => ({
							id: d.id!,
							name: d.name,
							type: d.type,
							active: d.is_active,
							restricted: d.is_restricted,
						}));
				} else if (family === "player") await client.player();
				else await client.request("GET", "/me/player/recently-played", { query: { limit: 1 } });
				result.outcomes[family] = {
					state: "available",
					status:
						this.kvGet<{ latest: SpotifyRequestMetric }>("spotify_request_metrics")?.latest
							.status ?? 200,
				};
			} catch (e) {
				if (!(e instanceof SpotifyError)) throw e;
				result.outcomes[family] = {
					state: e.status === 429 ? "held" : "failed",
					status: e.status,
					kind: e.kind,
					reason: e.reason,
					retryAfter: e.retryAfter,
				};
				if ((e.kind !== "rate" && e.kind !== "quota") || e.operation === "POST /api/token") {
					result.stopped = true;
					break;
				}
			}
		}
		const { devices: _devices, ...saved } = result;
		this.kvSet("spotify_availability_experiment", saved);
		return result;
	}

	async spotifyDiagnostics(): Promise<unknown> {
		const states = this.operationStates();
		for (const operation of Object.keys(states)) await this.operationSnapshot(operation);
		const current = this.operationStates();
		return {
			policyVersion: 2,
			operationCooldowns: Object.values(current).flatMap((s) =>
				s.cooldown ? [publicCooldown(s.cooldown)] : [],
			),
			cooldown: null,
			artistAlbumsCooldown: null,
			devicesCooldown: null,
			playerCooldown: null,
			historyCooldown: null,
			catalogQuarantine: null,
			availability: this.kvGet("spotify_availability_experiment"),
			requests: this.kvGet("spotify_request_metrics"),
			recentRequests: this.kvGet("spotify_recent_requests"),
		};
	}

	/** Bounded, account-owned aggregates: no URLs, IDs, tokens or listener history. */
	private async recordSpotifyRequest(metric: SpotifyRequestMetric): Promise<void> {
		const hour = Math.floor(metric.at / HOUR_MS);
		const previous = this.kvGet<{
			hour: number;
			counts: Record<string, number>;
			latest: SpotifyRequestMetric;
		}>("spotify_request_metrics");
		const counts = previous?.hour === hour ? previous.counts : {};
		const key = `${metric.category}:${metric.endpoint}:${metric.status}:${metric.retryCategory}`;
		counts[key] = (counts[key] ?? 0) + 1;
		this.kvSet("spotify_request_metrics", { hour, counts, latest: metric });
		type Hour = {
			hour: number;
			counts: Record<string, number>;
			firstQuotaAt?: number;
			firstQuotaEndpoint?: string;
			firstQuotaReason?: string;
		};
		const recent = this.kvGet<{ startedAt: number; hours: Hour[] }>("spotify_recent_requests") ?? {
			startedAt: metric.at,
			hours: [],
		};
		recent.hours = recent.hours.filter((h) => h.hour >= hour - 23 && h.hour <= hour);
		let bucket = recent.hours.find((h) => h.hour === hour);
		if (!bucket) {
			bucket = { hour, counts: {} };
			recent.hours.push(bucket);
		}
		bucket.counts[key] = (bucket.counts[key] ?? 0) + 1;
		if (metric.retryCategory === "quota" && bucket.firstQuotaAt === undefined) {
			bucket.firstQuotaAt = metric.at;
			bucket.firstQuotaEndpoint = metric.endpoint;
			bucket.firstQuotaReason = metric.reason;
		}
		this.kvSet("spotify_recent_requests", recent);
		await this.d.sharedSpotify?.recordRequest?.(metric);
	}

	isConnected(): boolean {
		this.primeKv("tokens", "auth_lost", "auth_config");
		return this.kvGet<string>("tokens") !== null && this.kvGet("auth_lost") === null;
	}

	/** The listener's current sign-in generation; signing out anywhere ends all. */
	sessionEpoch(): number {
		let epoch = this.kvGet<number>("session_epoch");
		if (epoch === null) {
			// Random start: after an account is deleted and made again, cookies
			// revoked before must not match the new count.
			epoch = 1 + Math.floor(this.d.rng() * 2 ** 30);
			this.kvSet("session_epoch", epoch);
		}
		return epoch;
	}

	checkSession(epoch: number): void {
		if (epoch !== this.sessionEpoch())
			throw new HubError("auth", "Bitte mit Spotify anmelden.", 401);
	}

	/** Sign out: every session cookie issued so far stops working. */
	endSessions(): void {
		this.kvSet("session_epoch", this.sessionEpoch() + 1);
		// A key made with a session goes with it: signing out ends every way in.
		this.kvDel("remote_key");
		this.log("info", "connect", "Abgemeldet");
	}

	async connect(
		profile: { id: string; name: string; imageUrl: string | null },
		tokens: SpotifyTokens,
	): Promise<number> {
		await this.tokenStore().set({ ...tokens, dated: true });
		this.kvSet("profile", profile);
		this.kvSet("authorized_at", this.now());
		this.kvDel("auth_lost");
		this.kvDel("suspended");
		if (!this.kvGet("created_at")) {
			this.kvSet("created_at", this.now());
			// Start the recently-played cursor now: history from before the first
			// sign-in arrives through the optional import, not through a partial
			// 50-song window.
			const s = this.syncState();
			s.recentCursor = this.now() - HOUR_MS * 3;
			this.setSyncState(s);
			this.kvSet("live_since", s.recentCursor);
		}
		this.enqueue("playlists", "playlists", {}, 1);
		this.log("info", "connect", `Mit Spotify verbunden als ${profile.name}`);
		await this.scheduleSoon(1000);
		return this.sessionEpoch();
	}

	private markAuthLost(): void {
		if (this.kvGet("auth_lost") === null) {
			this.kvSet("auth_lost", this.now());
			this.log("warn", "auth", "Spotify-Anmeldung abgelaufen — bitte neu verbinden");
		}
	}

	// =======================================================================
	// Jobs
	// =======================================================================

	/** An import that is already waiting keeps its wait: asking again must not cut it short. */
	private enqueue(key: string, kind: string, state: unknown, priority = 5, delayMs = 0): void {
		const now = this.now();
		this.db.run(
			`INSERT INTO jobs (key, kind, state, priority, run_after, attempts, error, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, 0, NULL, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET
			   run_after = CASE WHEN jobs.kind = 'import' THEN jobs.run_after
			                    ELSE MIN(jobs.run_after, excluded.run_after) END,
			   priority = MIN(jobs.priority, excluded.priority),
			   updated_at = excluded.updated_at`,
			key,
			kind,
			JSON.stringify(state),
			priority,
			now + delayMs,
			now,
			now,
		);
	}

	private jobExists(key: string): boolean {
		return this.db.first(`SELECT key FROM jobs WHERE key = ?`, key) !== null;
	}

	private async runJobs(budget: RequestBudget): Promise<void> {
		const client = this.client(budget, false, false);
		for (let guard = 0; guard < 50; guard++) {
			await this.reconcileSharedCooldown();
			if (this.backoffUntil() > this.now()) return;
			if (budget.left < 6) return;
			const job = this.db.first<JobRow>(
				`SELECT * FROM jobs WHERE run_after <= ? ORDER BY priority ASC, run_after ASC LIMIT 1`,
				this.now(),
			);
			if (!job) return;
			// „Erneut abgleichen“ after an unknown wait: exactly one step may try the
			// held write once (bounded); every other job never probes on its own.
			const asked =
				job.key === "likes-sync"
					? this.kvGet<{ op: string; at: number }>("likes_sync_explicit")
					: null;
			// The listener's press counts for ten minutes; an older one never probes on its own.
			const explicit = asked && this.now() - asked.at <= 10 * MINUTE_MS ? asked : null;
			if (asked && !explicit) this.kvDel("likes_sync_explicit");
			let result: StepResult;
			try {
				result = await this.step(
					job,
					explicit ? this.client(budget, false, false, explicit.op) : client,
					budget,
				);
				if (explicit) this.kvDel("likes_sync_explicit");
			} catch (err) {
				// Used up only by a try of that operation (or a finished step); a step
				// cut short before it (budget, another failure) keeps the request.
				if (
					explicit &&
					!(err instanceof SpotifyError && err.kind === "budget") &&
					(!(err instanceof SpotifyError) || err.operation === explicit.op || !err.operation)
				)
					this.kvDel("likes_sync_explicit");
				if (err instanceof SpotifyError && err.kind === "budget") {
					return; // resume on the next invocation
				}
				this.handleJobError(job, err);
				continue;
			}
			if (result.done) {
				this.db.run(`DELETE FROM jobs WHERE key = ?`, job.key);
			} else {
				this.db.run(
					`UPDATE jobs SET state = ?, run_after = ?, attempts = 0, error = NULL, updated_at = ? WHERE key = ?`,
					JSON.stringify(result.state),
					this.now() + (result.delayMs ?? 0),
					this.now(),
					job.key,
				);
			}
		}
	}

	private handleJobError(job: JobRow, err: unknown): void {
		const msg = err instanceof Error ? err.message : String(err);
		if (err instanceof SpotifyError) {
			if (err.kind === "rate" || err.kind === "quota") {
				if (err.retryAfter === null && err.operation) {
					const paused = this.kvGet<Record<string, string>>("spotify_unknown_jobs") ?? {};
					paused[job.key] = err.operation;
					this.kvSet("spotify_unknown_jobs", paused);
				}
				this.db.run(
					"UPDATE jobs SET run_after=?,error=? WHERE key=?",
					err.retryAfter === null
						? Number.MAX_SAFE_INTEGER
						: this.now() + Math.max(1000, err.retryAfterMs),
					msg,
					job.key,
				);
				return;
			}
			if (err.kind === "auth" || err.kind === "auth_config") {
				if (err.kind === "auth") this.markAuthLost();
				this.db.run(
					`UPDATE jobs SET run_after = ?, error = ? WHERE key = ?`,
					this.authConfigHold() ?? this.now() + HOUR_MS,
					msg,
					job.key,
				);
				return;
			}
		}
		const attempts = job.attempts + 1;
		if (attempts >= 6) {
			this.log("error", "job", `${job.key} aufgegeben: ${msg}`);
			this.db.run(`DELETE FROM jobs WHERE key = ?`, job.key);
			if (job.kind === "import")
				this.dropStagedPages((JSON.parse(job.state) as ImportState).source);
			return;
		}
		const delay = Math.min(6 * HOUR_MS, 30_000 * 2 ** attempts);
		this.log("warn", "job", `${job.key} fehlgeschlagen (Versuch ${attempts}): ${msg}`);
		this.db.run(
			`UPDATE jobs SET attempts = ?, run_after = ?, error = ?, updated_at = ? WHERE key = ?`,
			attempts,
			this.now() + delay,
			msg,
			this.now(),
			job.key,
		);
	}

	private backoffUntil(): number {
		this.activateOperationPolicy();
		return 0;
	}
	private setBackoff(_ms: number, _kind: string): void {
		this.activateOperationPolicy();
	}

	private async step(
		job: JobRow,
		client: SpotifyClient,
		budget: RequestBudget,
	): Promise<StepResult> {
		const state = JSON.parse(job.state) as Record<string, unknown>;
		switch (job.kind) {
			case "playlists":
				return this.stepPlaylists(client, state as { offset?: number; seen?: string[] }, budget);
			case "playlist-counts":
				return this.stepPlaylistCounts(client, state as PlaylistCountsState, budget);
			case "import":
				return this.stepImport(client, state as unknown as ImportState, budget);
			case "deck":
				return this.stepDeck(client, budget, Number(state.stationId));
			case "extend":
				return this.stepExtend(client, Number(state.stationId), budget);
			case "keep":
				return this.stepKeep(client, String(state.trackId));
			case "likes-sync":
				return this.stepLikesSync(
					client,
					state as { rev?: number; offset?: number; remade?: boolean },
				);
			case "unfollow":
				await client.unfollowPlaylist(String(state.playlistId)).catch((e) => {
					if (!(e instanceof SpotifyError && e.kind === "not_found")) throw e;
				});
				return { done: true };
			case "rename": {
				const st = this.stationRow(Number(state.stationId));
				if (st?.playlist_id) {
					await client
						.updatePlaylistDetails(
							st.playlist_id,
							DECK_NAME_PREFIX + st.name,
							DECK_DESCRIPTION(st.name),
						)
						.catch((e) => {
							if (!(e instanceof SpotifyError && e.kind === "not_found")) throw e;
						});
				}
				return { done: true };
			}
			case "rename-discoveries": {
				const pid = this.kvGet<string>("discoveries_playlist");
				if (pid) {
					await client
						.updatePlaylistDetails(pid, DISCOVERIES_NAME, DISCOVERIES_DESCRIPTION)
						.catch((e) => {
							if (!(e instanceof SpotifyError && e.kind === "not_found")) throw e;
						});
				}
				return { done: true };
			}
			case "discover":
				return this.stepDiscover(
					client,
					budget,
					Number(state.stationId),
					state as unknown as DiscoveryState,
				);
			default:
				return { done: true };
		}
	}

	// =======================================================================
	// Library import
	// =======================================================================

	private async stepPlaylists(
		client: SpotifyClient,
		state: { offset?: number; seen?: string[] },
		budget: RequestBudget,
	): Promise<StepResult> {
		let offset = state.offset ?? 0;
		// Which playlists the walk has seen, across however many invocations it
		// takes: only what the complete list no longer contains may be forgotten.
		const seen = new Set(state.seen ?? []);
		const ours = new Set(
			this.stations()
				.map((s) => s.playlist_id)
				.filter(Boolean) as string[],
		);
		const discoveriesId = this.kvGet<string>("discoveries_playlist");
		if (discoveriesId) ours.add(discoveriesId);
		const profile = this.kvGet<{ id: string }>("profile");
		type Row = {
			id: string;
			name: string;
			owner_id: string | null;
			owner_name: string | null;
			image_url: string | null;
			total: number | null;
			snapshot_id: string | null;
			readable: number;
			ours: number;
			sort: number;
		};
		while (budget.left > 4) {
			const page = await client.myPlaylists(offset);
			if (!page) break;
			const ids = page.items.map((p) => p?.id).filter(Boolean) as string[];
			const known = new Map<string, Row>();
			if (ids.length > 0) {
				for (const r of this.db.all<Row>(
					`SELECT id, name, owner_id, owner_name, image_url, total, snapshot_id, readable, ours, sort
					 FROM playlists WHERE id IN (${ids.map(() => "?").join(",")})`,
					...ids,
				))
					known.set(r.id, r);
			}
			page.items.forEach((p, i) => {
				if (!p?.id) return;
				seen.add(p.id);
				const isOurs =
					ours.has(p.id) ||
					(p.owner?.id === profile?.id &&
						(p.name.startsWith(DECK_NAME_PREFIX) || p.name.startsWith(LEGACY_DECK_NAME_PREFIX)));
				const cur = known.get(p.id);
				const readable =
					p.owner?.id === profile?.id || p.collaborative === true
						? READABLE
						: (cur?.readable ?? UNKNOWN);
				const next: Row = {
					id: p.id,
					name: p.name,
					owner_id: p.owner?.id ?? null,
					owner_name: p.owner?.display_name ?? null,
					image_url: pickImage(p.images),
					total: p.items?.total ?? null,
					snapshot_id: p.snapshot_id ?? null,
					readable,
					ours: isOurs ? 1 : 0,
					sort: offset + i,
				};
				// Every written row counts against the day's budget: unchanged ones stay.
				if (cur && (Object.keys(next) as (keyof Row)[]).every((k) => cur[k] === next[k])) return;
				this.db.run(
					`INSERT INTO playlists (id, name, owner_id, owner_name, image_url, total, snapshot_id, readable, ours, sort, seen_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET name = excluded.name, owner_id = excluded.owner_id,
					   owner_name = excluded.owner_name, image_url = excluded.image_url, total = excluded.total,
					   snapshot_id = excluded.snapshot_id, readable = excluded.readable, ours = excluded.ours,
					   sort = excluded.sort, seen_at = excluded.seen_at`,
					next.id,
					next.name,
					next.owner_id,
					next.owner_name,
					next.image_url,
					next.total,
					next.snapshot_id,
					next.readable,
					next.ours,
					next.sort,
					this.now(),
				);
			});
			if (!page.next) {
				// Playlists the listener no longer follows disappear from the list —
				// except a station's sources: those stay, marked gone, so the station
				// can say what happened and play on with what is left.
				// A source counts as gone only after two complete walks without it:
				// one short list from Spotify must not take a station's music away.
				const used = this.usedSources();
				const missed = this.kvGet<Record<string, number>>("sources_missed") ?? {};
				const stillMissed: Record<string, number> = {};
				const denied: string[] = [];
				// Read in completely, and Spotify gave not one playable song for it.
				const empty: string[] = (this.kvGet<string[]>("sources_empty") ?? []).filter(
					(k) => k === "liked",
				);
				for (const r of this.db.all<{
					id: string;
					gone_at: number | null;
					readable: number;
					imported_count: number | null;
				}>(`SELECT id, gone_at, readable, imported_count FROM playlists`)) {
					if (r.imported_count === 0) empty.push(`pl:${r.id}`);
					if (seen.has(r.id)) {
						if (r.readable === DENIED) denied.push(r.id);
						if (r.gone_at !== null)
							this.db.run(`UPDATE playlists SET gone_at = NULL WHERE id = ?`, r.id);
						continue;
					}
					if (used.has(`pl:${r.id}`)) {
						const n = (missed[r.id] ?? 0) + 1;
						stillMissed[r.id] = n;
						if (n >= 2 && r.gone_at === null)
							this.db.run(`UPDATE playlists SET gone_at = ? WHERE id = ?`, this.now(), r.id);
					} else {
						this.db.run(`DELETE FROM playlists WHERE id = ?`, r.id);
					}
				}
				this.kvSet("sources_missed", stillMissed);
				if (JSON.stringify(this.kvGet("sources_denied") ?? []) !== JSON.stringify(denied))
					this.kvSet("sources_denied", denied);
				if (JSON.stringify(this.kvGet("sources_empty") ?? []) !== JSON.stringify(empty))
					this.kvSet("sources_empty", empty);
				// Stations whose sources changed this way must be rewritten (when idle).
				const goneNow = new Set(
					this.db
						.all<{ id: string }>(`SELECT id FROM playlists WHERE gone_at IS NOT NULL`)
						.map((r) => r.id),
				);
				const goneBefore = new Set(
					(this.kvGet<{ id: string }[]>("sources_gone") ?? []).map((r) => r.id),
				);
				const changed = [...goneNow, ...goneBefore].filter(
					(id) => goneNow.has(id) !== goneBefore.has(id),
				);
				if (changed.length > 0) {
					for (const st of this.stations()) {
						const hit =
							st.kind === "all" ||
							this.sourcesOf(st).some((x) => x.type === "playlist" && changed.includes(x.id));
						if (hit) this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, st.id);
					}
					this.poolVersion++;
				}
				// Read by every look at the app: kept ready instead of scanning the list.
				this.kvSet(
					"sources_gone",
					this.db.all<{ id: string; name: string }>(
						`SELECT id, name FROM playlists WHERE gone_at IS NOT NULL`,
					),
				);
				const s = this.syncState();
				s.lastPlaylistsAt = this.now();
				this.setSyncState(s);
				this.queueChangedSources();
				return { done: true };
			}
			offset += page.items.length || 50;
		}
		return { done: false, state: { offset, seen: [...seen] } };
	}

	/** Re-import any source playlist whose snapshot changed since its import. */
	private queueChangedSources(): void {
		const used = this.usedSources();
		for (const key of used) {
			if (key === "liked") continue;
			const id = key.slice(3);
			const row = this.db.first<{
				snapshot_id: string;
				imported_snapshot: string | null;
				readable: number;
			}>(`SELECT snapshot_id, imported_snapshot, readable FROM playlists WHERE id = ?`, id);
			if (row && row.readable !== DENIED && row.snapshot_id !== row.imported_snapshot) {
				this.enqueue(`import:${key}`, "import", { source: key, offset: 0 }, 2);
			}
		}
	}

	private usedSources(): Set<string> {
		const out = new Set<string>();
		for (const st of this.stations()) {
			for (const s of this.sourcesOf(st)) out.add(sourceKey(s));
		}
		return out;
	}

	private async stepImport(
		client: SpotifyClient,
		state: ImportState,
		budget: RequestBudget,
	): Promise<StepResult> {
		const source = state.source;
		// The pages read so far wait beside the stock and replace it only as a
		// whole: a refusal or an interruption on the way changes nothing. The
		// progress is `part`; a job from before (a bare offset) begins again.
		const part = state.part;
		let offset = part?.offset ?? 0;
		let skipped = part?.skipped ?? 0;
		let count = part?.count ?? 0;
		let snapshot = part?.snapshot ?? null;
		const startedAt = part?.startedAt ?? this.now();
		let total = part?.total ?? 0;
		let pages = part?.pages ?? 0;
		if (offset === 0) this.dropStagedPages(source);
		// Pages read after the saved progress are read again: the list may have
		// changed since, and a page it no longer has would stay among the others.
		else
			this.db.run(`DELETE FROM pages WHERE source = ? AND page >= ?`, stagedSource(source), pages);
		/**
		 * What was read is not one whole list: read it again from the top. The
		 * stock stays as it is. Two rounds with the very same answer are the
		 * answer (Spotify's total is simply off); a list that never holds still
		 * is given up, a playlist until its next look (12 hours). Likes have no
		 * version to wait for: with a stock to go on with they are not read
		 * again at once, and never sooner than after those 12 hours.
		 */
		const again = (complete: boolean): StepResult => {
			this.dropStagedPages(source);
			const rounds = (part?.rounds ?? 0) + 1;
			const stocked = source === "liked" && this.kvGet("liked_import") !== null;
			if (rounds > (stocked ? (complete ? 1 : 0) : IMPORT_ROUNDS)) {
				this.log(
					"warn",
					"import",
					`${sourceLabel(source, this)}: Liste änderte sich beim Lesen; der bisherige Stand bleibt`,
				);
				if (source === "liked") {
					const s = this.syncState();
					s.lastLikedAt = this.now() - LIKED_EVERY_MS + 12 * HOUR_MS;
					this.setSyncState(s);
				}
				return { done: true };
			}
			return {
				done: false,
				state: {
					source,
					offset: 0,
					part: {
						offset: 0,
						skipped: 0,
						count: 0,
						snapshot: null,
						startedAt: this.now(),
						total: 0,
						pages: 0,
						rounds,
						last: complete ? `${count + skipped}/${total}` : undefined,
					},
				},
				delayMs: rounds > 1 ? (rounds - 1) * MINUTE_MS : 0,
			};
		};
		// The job ends with the takeover, or neither happened: started again
		// after it, a job would replace the whole stock with its last pages.
		const takeOver = (): StepResult => {
			this.db.transaction(() => {
				this.finishImport(source, snapshot, count, skipped, startedAt);
				this.db.run(`DELETE FROM jobs WHERE key = ?`, `import:${source}`);
			});
			return { done: true };
		};
		const progress = (looks?: number): ImportState => ({
			source,
			offset: 0,
			part: {
				offset,
				skipped,
				count,
				snapshot,
				startedAt,
				total,
				pages,
				rounds: part?.rounds,
				last: part?.last,
				looks,
			},
		});
		// Everything is read; what is left is the last look at the list. Only that
		// is repeated when it fails, never the pages.
		if (part?.looks !== undefined) {
			if (!this.stagedComplete(source, pages, count)) return again(false);
			// The library was looked through meanwhile and already says so.
			const listed = source.startsWith("pl:")
				? this.db.first<{ snapshot_id: string | null }>(
						`SELECT snapshot_id FROM playlists WHERE id = ?`,
						source.slice(3),
					)
				: null;
			if (listed && listed.snapshot_id !== snapshot) return again(false);
			// No answer is no sign of a change, and nothing to be kept waiting for.
			const unchecked = (): StepResult => {
				this.log(
					"warn",
					"import",
					`${sourceLabel(source, this)}: ohne letzte Prüfung übernommen, Spotify antwortete nicht darauf`,
				);
				return takeOver();
			};
			// A 429 without a time counts for all imports that ask the same: one of
			// them asks, the others wait for that answer.
			const key = source === "liked" ? "import_look:liked" : "import_look:playlist";
			const limited = this.kvGet<{ looks: number; until: number }>(key);
			const shared = limited && limited.until > this.now() - HOUR_MS ? limited.looks : 0;
			if (limited && limited.until > this.now()) {
				if (shared < IMPORT_LOOKS)
					return {
						done: false,
						state: progress(part.looks),
						delayMs: limited.until - this.now(),
					};
				return unchecked();
			}
			try {
				const moved = await this.listMoved(budget, source, snapshot);
				if (limited) this.kvDel(key);
				if (moved) return again(false);
			} catch (err) {
				if (!(err instanceof SpotifyError) || ["budget", "auth", "auth_config"].includes(err.kind))
					throw err;
				const unknown = ["rate", "quota"].includes(err.kind) && err.retryAfter === null;
				const looks = Math.max(part.looks, unknown ? shared : 0) + 1;
				const wait = Math.max(30_000 * 2 ** looks, err.retryAfterMs);
				if (unknown)
					this.kvSet(key, {
						looks,
						until: this.now() + (looks < IMPORT_LOOKS ? wait : HOUR_MS),
					});
				if (looks < IMPORT_LOOKS && wait <= IMPORT_LOOK_WAIT_MS)
					return { done: false, state: progress(looks), delayMs: wait };
				return unchecked();
			}
			return takeOver();
		}
		if (offset === 0 && source.startsWith("pl:")) {
			const row = this.db.first<{ snapshot_id: string; readable: number }>(
				`SELECT snapshot_id, readable FROM playlists WHERE id = ?`,
				source.slice(3),
			);
			if (row?.readable === DENIED) return { done: true };
			snapshot = row?.snapshot_id ?? null;
		}
		while (budget.left > 4) {
			let items: (SpTrack | null)[] = [];
			let next: string | null = null;
			const before = total;
			if (source === "liked") {
				const page = await client.likedTracks(offset);
				if (!page) throw new SpotifyError("server", "Spotify hat keine Liste geliefert");
				items = (page.items ?? []).map((i) => i.track);
				next = page.next ?? null;
				total = page.total ?? 0;
			} else {
				let page: Awaited<ReturnType<SpotifyClient["playlistItems"]>>;
				try {
					page = await client.playlistItems(source.slice(3), offset);
				} catch (err) {
					if (
						err instanceof SpotifyError &&
						err.operation === "GET /playlists/:id/items" &&
						(err.status === 403 || err.status === 404)
					) {
						const id = source.slice(3);
						this.db.run(`UPDATE playlists SET readable = ? WHERE id = ?`, DENIED, id);
						const denied = this.kvGet<string[]>("sources_denied") ?? [];
						if (!denied.includes(id)) this.kvSet("sources_denied", [...denied, id]);
						// A refusal is not an empty playlist. Leave any previous import intact.
						this.dropStagedPages(source);
						this.log("warn", "import", PLAYLIST_REFUSED);
						return { done: true };
					}
					throw err;
				}
				if (!page) throw new SpotifyError("server", "Spotify hat keine Liste geliefert");
				items = (page.items ?? []).map((i) => (i.is_local ? null : i.item));
				next = page.next ?? null;
				total = page.total ?? 0;
			}
			// Longer or shorter than a page ago: its pages no longer fit together.
			if (offset > 0 && total !== before) return again(false);
			// Nothing on it, yet more to come: a hole, not the end of the list.
			if (next && items.length === 0) return again(false);
			const packed: PackedTrack[] = [];
			for (const t of items) {
				const p = t ? packTrack(t) : null;
				if (p) packed.push(p);
				else skipped++;
			}
			count += packed.length;
			this.db.run(
				`INSERT INTO pages (source, page, data) VALUES (?, ?, ?)
				 ON CONFLICT(source, page) DO UPDATE SET data = excluded.data`,
				stagedSource(source),
				pages,
				JSON.stringify(packed),
			);
			pages++;
			offset += items.length;
			if (!next) {
				const read = count + skipped;
				if (!this.stagedComplete(source, pages, count)) return again(false);
				if (read !== total && part?.last !== `${read}/${total}`) return again(true);
				// Interrupted on the way: same length alone does not make it one list.
				if ((part?.offset ?? 0) > 0) return { done: false, state: progress(0) };
				return takeOver();
			}
		}
		return { done: false, state: progress() };
	}

	/**
	 * The waiting pages of this source go, and those no import will ever take
	 * over: 1.4.2 (after a rollback) ends an import without knowing of them.
	 */
	private dropStagedPages(source: string): void {
		this.db.run(
			`DELETE FROM pages WHERE source >= 'stage:' AND source < 'stage;'
			   AND (source = ? OR 'import:' || substr(source, 7) NOT IN (SELECT key FROM jobs))`,
			stagedSource(source),
		);
	}

	/**
	 * Did the list change since its first page was read? One request: a playlist
	 * has a version; a new Like stands on the first page of the Likes (and with
	 * the length unchanged, there is no change without a new one). It may ask
	 * although an earlier 429 named no time, and leaves no such hold behind: the
	 * caller asks a few times only. A time Spotify names holds as always.
	 */
	private async listMoved(
		budget: RequestBudget,
		source: string,
		snapshot: string | null,
	): Promise<boolean> {
		const client = this.client(
			budget,
			false,
			false,
			source === "liked" ? "GET /me/tracks" : "GET /playlists/:id",
			false,
		);
		if (source === "liked") {
			const row = this.db.first<{ data: string }>(
				`SELECT data FROM pages WHERE source = ? AND page = 0`,
				stagedSource(source),
			);
			const then = (JSON.parse(row?.data ?? "[]") as PackedTrack[]).map((t) => t[0]);
			const now = ((await client.likedTracks(0))?.items ?? []).flatMap((i) => {
				const t = packTrack(i.track);
				return t ? [t[0]] : [];
			});
			return then.join() !== now.join();
		}
		const id = source.slice(3);
		const live = (await client.playlist(id))?.snapshot_id;
		if (!live || live === snapshot) return false;
		// The next round is measured against this version.
		this.db.run(`UPDATE playlists SET snapshot_id = ? WHERE id = ?`, live, id);
		return true;
	}

	/** Every page read waits there, with every song counted. */
	private stagedComplete(source: string, pages: number, count: number): boolean {
		const row = this.db.first<{ pages: number; last: number | null; songs: number | null }>(
			`SELECT COUNT(*) AS pages, MAX(page) AS last, SUM(json_array_length(data)) AS songs
			 FROM pages WHERE source = ?`,
			stagedSource(source),
		);
		return row?.pages === pages && row.last === pages - 1 && row.songs === count;
	}

	private finishImport(
		source: string,
		snapshot: string | null,
		count: number,
		skipped: number,
		startedAt?: number,
	): void {
		// The complete new stock takes the place of the old one, in one step.
		this.db.run(`DELETE FROM pages WHERE source = ?`, source);
		this.db.run(`UPDATE pages SET source = ? WHERE source = ?`, source, stagedSource(source));
		if (source === "liked") {
			this.kvSet("liked_import", { at: this.now(), count });
			const s = this.syncState();
			s.lastLikedAt = this.now();
			this.setSyncState(s);
			// The full list has the hearts seen before it started; one seen while it
			// ran may be on a page it had already read, so that one stays.
			const rest = this.likedRecent().filter((r) => r.at >= (startedAt ?? this.now()));
			if (rest.length > 0) this.kvSet("liked_recent", rest);
			else this.kvDel("liked_recent");
			this.likedCache = null;
		} else {
			this.db.run(
				`UPDATE playlists SET readable = 1, imported_snapshot = ?, imported_count = ?, skipped_count = ?, imported_at = ? WHERE id = ?`,
				snapshot,
				count,
				skipped,
				this.now(),
				source.slice(3),
			);
		}
		const empty = (this.kvGet<string[]>("sources_empty") ?? []).filter((k) => k !== source);
		if (count === 0) empty.push(source);
		if (JSON.stringify(this.kvGet("sources_empty") ?? []) !== JSON.stringify(empty))
			this.kvSet("sources_empty", empty);
		this.sourceCache.delete(source);
		this.indexCache = null;
		this.poolVersion++;
		// Stations fed by this source get a new deck as soon as nobody listens.
		for (const st of this.stations()) {
			if (this.sourcesOf(st).some((s) => sourceKey(s) === source)) {
				this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, st.id);
				// One that had no song to play waits hours for its next look: not now.
				if (!st.deck && count > 0)
					this.db.run(
						`UPDATE jobs SET run_after = MIN(run_after, ?) WHERE key = ?`,
						this.now(),
						`deck:${st.id}`,
					);
			}
		}
		this.log(
			"info",
			"import",
			`${sourceLabel(source, this)}: ${count} Songs übernommen, ${skipped} übersprungen`,
		);
	}

	private loadSource(key: string): PackedTrack[] {
		const cached = this.sourceCache.get(key);
		if (cached) return cached;
		if (key === LIKES_SOURCE) {
			const out = this.likesList().items.flatMap((x) => (x.meta ? [x.meta] : []));
			this.sourceCache.set(key, out);
			return out;
		}
		const rows = this.db.all<{ data: string }>(
			`SELECT data FROM pages WHERE source = ? ORDER BY page`,
			key,
		);
		const out: PackedTrack[] = [];
		for (const r of rows) for (const t of JSON.parse(r.data) as PackedTrack[]) out.push(t);
		this.sourceCache.set(key, out);
		return out;
	}

	/** A playlist absent from the library or refused by Spotify. */
	private sourceGone(key: string): boolean {
		if (key === "liked" || key === LIKES_SOURCE) return false;
		const row = this.db.first<{ gone_at: number | null; readable: number }>(
			`SELECT gone_at, readable FROM playlists WHERE id = ?`,
			key.slice(3),
		);
		return !row || row.gone_at !== null || row.readable === DENIED;
	}

	/** The sources a station can still draw from. */
	private liveSources(st: StationRow): StationSource[] {
		return this.sourcesOf(st).filter((s) => !this.sourceGone(sourceKey(s)));
	}

	private sourceImported(key: string): boolean {
		if (this.jobExists(`import:${key}`)) return false;
		if (key === "liked") return this.kvGet("liked_import") !== null;
		if (key === LIKES_SOURCE) return true;
		const row = this.db.first<{ imported_at: number | null }>(
			`SELECT imported_at FROM playlists WHERE id = ?`,
			key.slice(3),
		);
		return row?.imported_at != null;
	}

	private trackIndex(): Map<TrackId, PackedTrack> {
		if (this.indexCache) return this.indexCache;
		const idx = new Map<TrackId, PackedTrack>();
		// The sources in use, not a scan of every stored page.
		const sources = this.usedSources();
		if (this.kvGet("onboarded")) sources.add("liked");
		for (const key of sources) for (const t of this.loadSource(key)) idx.set(t[0], t);
		this.indexCache = idx;
		return idx;
	}

	/**
	 * Tracks by id without building the whole index: the given sources (read
	 * once per source and kept), then discoveries by id.
	 */
	private lookupTracks(
		ids: readonly TrackId[],
		sources: Iterable<string>,
	): Map<TrackId, PackedTrack> {
		const want = new Set(ids);
		const out = new Map<TrackId, PackedTrack>();
		if (this.indexCache) {
			for (const id of want) {
				const t = this.indexCache.get(id);
				if (t) out.set(id, t);
			}
		} else {
			for (const key of sources) {
				for (const t of this.loadSource(key)) if (want.has(t[0])) out.set(t[0], t);
				if (out.size === want.size) break;
			}
		}
		const missing = [...want].filter((id) => !out.has(id));
		for (let i = 0; i < missing.length; i += 100) {
			const chunk = missing.slice(i, i + 100);
			for (const d of this.db.all<{ id: string; meta: string }>(
				`SELECT id, meta FROM discoveries WHERE id IN (${chunk.map(() => "?").join(",")})`,
				...chunk,
			))
				out.set(d.id, JSON.parse(d.meta) as PackedTrack);
		}
		return out;
	}

	private isDiscovery(id: TrackId): boolean {
		return this.db.first(`SELECT 1 FROM discoveries WHERE id = ? LIMIT 1`, id) !== null;
	}

	// =======================================================================
	// Memory
	// =======================================================================

	private liveLookups = new Map<TrackId, MemoryRow | null>();

	/**
	 * Read the memory of just these songs (a station's pool), a hundred per
	 * query. A Durable Object forgets its caches minutes after going idle, so
	 * every rebuild reads again: reading only the pool instead of the whole
	 * memory table keeps a many-station account inside the daily row budget.
	 */
	private preloadMemory(ids: Iterable<TrackId>): void {
		const missing: TrackId[] = [];
		for (const id of ids) if (!this.liveLookups.has(id)) missing.push(id);
		for (let i = 0; i < missing.length; i += 100) {
			const chunk = missing.slice(i, i + 100);
			for (const id of chunk) this.liveLookups.set(id, null);
			const rows = this.db.all<MemoryRow>(
				`SELECT * FROM memory WHERE id IN (${chunk.map(() => "?").join(",")})`,
				...chunk,
			);
			for (const r of rows) this.liveLookups.set(r.id, r);
		}
	}

	private liveRow(id: TrackId): MemoryRow | null {
		if (this.liveLookups.has(id)) return this.liveLookups.get(id) ?? null;
		const r = this.db.first<MemoryRow>(`SELECT * FROM memory WHERE id = ?`, id);
		this.liveLookups.set(id, r);
		return r;
	}

	private hasLive(id: TrackId): boolean {
		return this.liveRow(id) !== null;
	}

	/** Change the live part of a song's memory (imported history stays separate). */
	private updateLive(id: TrackId, fn: (r: MemoryRow) => MemoryRow): void {
		const cur: MemoryRow = this.liveRow(id) ?? {
			id,
			last_played_at: null,
			plays: 0,
			early_skips: 0,
			last_skipped_at: null,
			consumed_at: null,
			thumb: 0,
			verdict: null,
			verdict_at: null,
		};
		const next = fn({ ...cur });
		this.db.run(
			`INSERT INTO memory (id, last_played_at, plays, early_skips, last_skipped_at, consumed_at, thumb, verdict, verdict_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET last_played_at = excluded.last_played_at, plays = excluded.plays,
			   early_skips = excluded.early_skips, last_skipped_at = excluded.last_skipped_at,
			   consumed_at = excluded.consumed_at, thumb = excluded.thumb,
			   verdict = excluded.verdict, verdict_at = excluded.verdict_at`,
			id,
			next.last_played_at,
			next.plays,
			next.early_skips,
			next.last_skipped_at,
			next.consumed_at ?? null,
			next.thumb,
			next.verdict ?? null,
			next.verdict_at ?? null,
		);
		this.liveLookups.set(id, next);
		if ((cur.thumb === 1) !== (next.thumb === 1)) this.noteLike(id, next.thumb === 1);
	}

	private livePlay(id: TrackId, at: number): void {
		this.updateLive(id, (r) => ({
			...r,
			plays: r.plays + 1,
			last_played_at: Math.max(r.last_played_at ?? 0, at),
		}));
	}

	private liveSkip(id: TrackId, at: number): void {
		this.updateLive(id, (r) => ({
			...r,
			early_skips: r.early_skips + 1,
			last_skipped_at: Math.max(r.last_skipped_at ?? 0, at),
		}));
	}

	/** The song totals of the stored import, as uploaded (see importHistory). */
	private rawHist(): Map<TrackId, ImportedStats> {
		if (!this.rawHistCache) {
			this.rawHistCache = new Map();
			for (const r of this.db.all<{ data: string }>(`SELECT data FROM hist_pages ORDER BY page`)) {
				for (const row of JSON.parse(r.data) as HistoryRow[]) {
					const [id, s] = fromRow(row);
					this.rawHistCache.set(id, s);
				}
			}
		}
		return this.rawHistCache;
	}

	/**
	 * The imported history that shapes the memory: the stored totals under the
	 * listener's selection (see core/import-selection). Switched off, nothing;
	 * without rules, the totals as they are; with rules, the totals with the
	 * songs the rules change counted again (kept in hist_effective). A selection
	 * that cannot be computed lets the import count for nothing, never for all.
	 */
	private hist(): Map<TrackId, ImportedStats> {
		if (this.histCache) return this.histCache;
		const sel = this.appliedSelection();
		if (!sel.enabled) this.histCache = new Map();
		else if (sel.rules.length === 0) this.histCache = this.rawHist();
		else {
			let eff = this.kvGet<EffectiveMeta>("history_effective");
			if (!eff || eff.revision !== sel.revision || eff.dataset !== this.datasetKey()) {
				// Not computed for this selection of these data yet (a new import came).
				eff = this.materializeSelection(sel);
			}
			if (!eff || eff.error) this.histCache = new Map();
			else this.histCache = applyOverrides(this.rawHist(), this.effectiveOverrides(eff.gen));
		}
		return this.histCache;
	}

	private liked(): Set<TrackId> {
		if (!this.likedCache)
			this.likedCache = new Set([
				...this.loadSource("liked").map((t) => t[0]),
				...this.likedRecent().map((r) => r.id),
			]);
		return this.likedCache;
	}

	/** Hearts seen since the last full import (older entries were bare ids). */
	private likedRecent(): { id: TrackId; at: number }[] {
		return (this.kvGet<(TrackId | { id: TrackId; at: number })[]>("liked_recent") ?? []).map((r) =>
			typeof r === "string" ? { id: r, at: 0 } : r,
		);
	}

	/**
	 * A heart set in Spotify — on the phone, in CarPlay or Android Auto, on a
	 * watch — makes a favourite within minutes: while music plays, the newest
	 * hearts are read every 10 minutes (one request).
	 */
	private async peekLiked(client: SpotifyClient, s: SyncState): Promise<void> {
		if (!this.kvGet("liked_import") || this.now() - (s.lastLikedPeekAt ?? 0) < 10 * MINUTE_MS)
			return;
		s.lastLikedPeekAt = this.now();
		const page = await client.likedTracks(0);
		const known = this.liked();
		// The same songs the full import takes: no local files, nothing greyed out.
		const fresh = (page?.items ?? []).filter(
			(i) => packTrack(i.track) !== null && !known.has(i.track.id!),
		);
		if (fresh.length === 0) return;
		const recent = this.likedRecent();
		this.kvSet(
			"liked_recent",
			[...recent, ...fresh.map((i) => ({ id: i.track.id!, at: this.now() }))].slice(-500),
		);
		this.likedCache = null;
		for (const i of fresh.slice(0, 5))
			this.log(
				"info",
				"liked",
				`Herz in Spotify: „${i.track.name}“ — ${(i.track.artists ?? []).map((a) => a.name).join(", ")} ist jetzt Favorit`,
			);
	}

	/** Effective memory of a song: live + imported history + Spotify heart. */
	memory(id: TrackId): TrackMemory {
		const r = this.liveRow(id);
		const live: TrackMemory = r
			? {
					id,
					lastPlayedAt: r.last_played_at,
					plays: r.plays,
					earlySkips: r.early_skips,
					lastSkippedAt: r.last_skipped_at,
					consumedAt: r.consumed_at ?? null,
					liked: false,
					thumb: (r.thumb as -1 | 0 | 1) ?? 0,
					verdict: r.verdict === 1 ? 1 : r.verdict === -1 ? -1 : 0,
					verdictAt: r.verdict_at ?? null,
				}
			: emptyMemory(id);
		const merged = mergeMemory(live, this.hist().get(id));
		merged.liked = this.liked().has(id);
		return merged;
	}

	// =======================================================================
	// Stations
	// =======================================================================

	private stations(): StationRow[] {
		if (!this.cache.stations)
			this.cache.stations = this.db.all<StationRow>(`SELECT * FROM stations ORDER BY sort, id`);
		return this.cache.stations.map((r) => ({ ...r }));
	}

	private stationRow(id: number): StationRow | null {
		const r = this.stations().find((x) => x.id === id);
		return r ?? null;
	}

	private sourcesOf(st: StationRow): StationSource[] {
		if (st.kind === "all") {
			const out = new Map<string, StationSource>();
			for (const other of this.stations()) {
				if (other.kind === "all") continue;
				for (const s of JSON.parse(other.sources) as StationSource[]) out.set(sourceKey(s), s);
			}
			out.set("liked", { type: "liked" });
			return [...out.values()];
		}
		return JSON.parse(st.sources) as StationSource[];
	}

	private rulesOf(st: StationRow): StationRules {
		return normaliseRules(JSON.parse(st.rules) as Partial<StationRules>);
	}

	private deckOf(st: StationRow): Deck | null {
		return st.deck ? (JSON.parse(st.deck) as Deck) : null;
	}

	private saveDeck(stationId: number, deck: Deck): void {
		const row = this.stationRow(stationId);
		if (row && this.deckOf(row)?.writtenAt !== deck.writtenAt)
			this.reconcileLaneNotes(stationId, deck);
		this.db.run(`UPDATE stations SET deck = ? WHERE id = ?`, JSON.stringify(deck), stationId);
	}

	private deckUri(st: StationRow): string | null {
		return st.playlist_id ? `spotify:playlist:${st.playlist_id}` : null;
	}

	private stationPool(st: StationRow): PoolEntry[] {
		const out: PoolEntry[] = [];
		const seen = new Set<TrackId>();
		for (const s of this.liveSources(st)) {
			for (const t of this.loadSource(sourceKey(s))) {
				if (seen.has(t[0])) continue;
				seen.add(t[0]);
				out.push(toPoolEntry(t));
			}
		}
		// Kept discoveries belong to the station they were found for.
		for (const d of this.db.all<{ id: string; meta: string }>(
			`SELECT id, meta FROM discoveries WHERE station_id = ? AND status = 'kept'`,
			st.id,
		)) {
			if (seen.has(d.id)) continue;
			seen.add(d.id);
			out.push(toPoolEntry(JSON.parse(d.meta) as PackedTrack));
		}
		return out;
	}

	private stationReady(st: StationRow): boolean {
		const sources = this.liveSources(st);
		if (sources.length === 0) return false;
		return sources.every((s) => this.sourceImported(sourceKey(s)));
	}

	private hasDeniedSource(st: StationRow): boolean {
		const denied = this.kvGet<string[]>("sources_denied");
		return (
			st.kind !== "all" &&
			!!denied?.length &&
			this.sourcesOf(st).some((s) => s.type === "playlist" && denied.includes(s.id))
		);
	}

	/** Spotify answered for every playlist of this cassette, and none has a playable song. */
	private onlyEmptySources(st: StationRow): boolean {
		const empty = this.kvGet<string[]>("sources_empty");
		if (st.kind === "all" || !empty?.length) return false;
		const own = this.sourcesOf(st).filter(
			(s) => s.type !== "playlist" || !this.kvGet<string[]>("sources_denied")?.includes(s.id),
		);
		return own.length > 0 && own.every((s) => empty.includes(sourceKey(s)));
	}

	private noSourceError(st: StationRow): HubError {
		return this.hasDeniedSource(st)
			? new HubError("not_readable", PLAYLIST_REFUSED)
			: new HubError(
					"gone",
					`Die Playlist dieses Senders gibt es in deinem Spotify nicht mehr. ${PICK_ANOTHER}`,
				);
	}

	/** No accessible source remains. */
	private stationOrphaned(st: StationRow): boolean {
		return this.sourcesOf(st).length > 0 && this.liveSources(st).length === 0;
	}

	private bans(stationId: number): Set<TrackId> {
		return new Set(
			this.db
				.all<{ track_id: string }>(`SELECT track_id FROM bans WHERE station_id = ?`, stationId)
				.map((r) => r.track_id),
		);
	}

	private discoveryEntries(st: StationRow): DiscoveryEntry[] {
		const cutoff = this.now() - DISCOVERY_SECOND_CHANCE_MS;
		return this.db
			.all<{ id: string; score: number; meta: string; status: string; updated_at: number }>(
				`SELECT id, score, meta, status, updated_at FROM discoveries
				 WHERE station_id = ? AND (status = 'candidate' OR (status = 'probation' AND updated_at <= ?))`,
				st.id,
				cutoff,
			)
			.filter((d) => this.memory(d.id).thumb !== -1)
			.map((d) => ({ ...toPoolEntry(JSON.parse(d.meta) as PackedTrack), score: d.score }));
	}

	createStation(input: {
		name: string;
		kind?: StationKind;
		sources: StationSource[];
		rules?: Partial<StationRules>;
	}): number {
		const name = input.name.trim().slice(0, 80) || "Sender";
		const kind = input.kind ?? "custom";
		if (kind !== "all" && this.stations().filter((st) => st.kind !== "all").length >= MAX_STATIONS)
			throw new HubError(
				"too_many",
				`Mehr als ${MAX_STATIONS} Sender gehen nicht — sonst reicht das kostenlose Tageskontingent nicht. Lösche einen, den du nicht mehr hörst.`,
			);
		const sort =
			(this.db.first<{ m: number | null }>(`SELECT MAX(sort) AS m FROM stations`)?.m ?? 0) + 1;
		this.db.run(
			`INSERT INTO stations (name, kind, sources, rules, sort, round_no, round_started_at, deck_dirty, created_at)
			 VALUES (?, ?, ?, ?, ?, 1, ?, 1, ?)`,
			name,
			kind,
			JSON.stringify(kind === "all" ? [] : input.sources),
			JSON.stringify(normaliseRules({ ...DEFAULT_RULES, ...(input.rules ?? {}) })),
			kind === "all" ? 0 : sort,
			// A new station's first round counts everything heard in the last year
			// as heard — "Alles" must not start by replaying yesterday's songs.
			this.now() - 365 * DAY_MS,
			this.now(),
		);
		const id = this.db.first<{ id: number }>(`SELECT last_insert_rowid() AS id`)!.id;
		for (const s of this.sourcesOf(this.stationRow(id)!)) {
			const key = sourceKey(s);
			if (!this.sourceImported(key))
				this.enqueue(`import:${key}`, "import", { source: key, offset: 0 }, 2);
		}
		this.enqueue(`deck:${id}`, "deck", { stationId: id }, 3);
		this.enqueue(`discover:${id}`, "discover", { stationId: id }, 7, 2 * MINUTE_MS);
		return id;
	}

	async onboard(playlistIds: string[]): Promise<void> {
		const existing = new Set(
			this.stations()
				.filter((s) => s.kind === "playlist")
				.flatMap((s) =>
					(JSON.parse(s.sources) as StationSource[]).map((x) =>
						x.type === "playlist" ? x.id : "",
					),
				),
		);
		const adding = new Set(playlistIds.filter((id) => !existing.has(id))).size;
		const have = this.stations().filter((st) => st.kind !== "all").length;
		if (have + adding > MAX_STATIONS)
			throw new HubError(
				"too_many",
				`Höchstens ${MAX_STATIONS} Sender — wähle ${have + adding - MAX_STATIONS} Playlist(s) weniger.`,
			);
		for (const id of playlistIds) {
			if (existing.has(id)) continue;
			const row = this.db.first<{ name: string; readable: number }>(
				`SELECT name, readable FROM playlists WHERE id = ?`,
				id,
			);
			if (!row) continue;
			if (row.readable === DENIED)
				throw new HubError("not_readable", `„${row.name}“: ${PLAYLIST_REFUSED}`);
			this.createStation({ name: row.name, kind: "playlist", sources: [{ type: "playlist", id }] });
		}
		if (!this.stations().some((s) => s.kind === "all")) {
			this.createStation({ name: "Alles", kind: "all", sources: [] });
		}
		this.enqueue("import:liked", "import", { source: "liked", offset: 0 }, 2);
		this.kvSet("onboarded", true);
		await this.scheduleSoon(500);
	}

	updateStation(
		id: number,
		patch: { name?: string; rules?: Partial<StationRules>; sources?: StationSource[] },
	): void {
		const st = this.stationRow(id);
		if (!st) throw new HubError("not_found", "Diesen Sender gibt es nicht.", 404);
		const newName = patch.name?.trim();
		if (newName && newName !== st.name) {
			this.db.run(`UPDATE stations SET name = ? WHERE id = ?`, newName.slice(0, 80), id);
			if (st.playlist_id) this.enqueue(`rename:${id}`, "rename", { stationId: id }, 6);
		}
		if (patch.rules) {
			const rules = normaliseRules({ ...this.rulesOf(st), ...patch.rules });
			this.db.run(
				`UPDATE stations SET rules = ?, deck_dirty = 1 WHERE id = ?`,
				JSON.stringify(rules),
				id,
			);
			this.enqueue(`deck:${id}`, "deck", { stationId: id }, 3);
		}
		if (patch.sources && st.kind !== "all") {
			if (patch.sources.length === 0)
				throw new HubError("no_sources", "Ein Sender braucht mindestens eine Quelle.");
			this.db.run(
				`UPDATE stations SET sources = ?, deck_dirty = 1 WHERE id = ?`,
				JSON.stringify(patch.sources),
				id,
			);
			this.poolVersion++;
			for (const s of patch.sources) {
				const key = sourceKey(s);
				if (!this.sourceImported(key))
					this.enqueue(`import:${key}`, "import", { source: key, offset: 0 }, 2);
			}
			this.enqueue(`deck:${id}`, "deck", { stationId: id }, 3);
		}
	}

	async deleteStation(id: number): Promise<void> {
		const st = this.stationRow(id);
		if (!st) return;
		this.db.run(`DELETE FROM stations WHERE id = ?`, id);
		this.heardOnStation.delete(id);
		this.db.run(`DELETE FROM bans WHERE station_id = ?`, id);
		this.db.run(`DELETE FROM discoveries WHERE station_id = ? AND status != 'kept'`, id);
		this.kvDel(`playlist_remade:${id}`);
		for (const k of [`deck:${id}`, `extend:${id}`, `discover:${id}`, `rename:${id}`]) {
			this.db.run(`DELETE FROM jobs WHERE key = ?`, k);
		}
		if (st.playlist_id)
			this.enqueue(`unfollow:${st.playlist_id}`, "unfollow", { playlistId: st.playlist_id }, 8);
		await this.scheduleSoon(1000);
	}

	// =======================================================================
	// Deck (the station's Spotify playlist)
	// =======================================================================

	private async ensurePlaylist(client: SpotifyClient, st: StationRow): Promise<string> {
		if (st.playlist_id) return st.playlist_id;
		const pl = await client.createPlaylist(DECK_NAME_PREFIX + st.name, DECK_DESCRIPTION(st.name));
		if (!pl?.id) throw new HubError("spotify", "Spotify hat keine Playlist angelegt");
		this.db.run(`UPDATE stations SET playlist_id = ? WHERE id = ?`, pl.id, st.id);
		this.db.run(
			`INSERT INTO playlists (id, name, owner_id, readable, ours, seen_at, snapshot_id) VALUES (?, ?, ?, 1, 1, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET ours = 1`,
			pl.id,
			pl.name,
			this.kvGet<{ id: string }>("profile")?.id ?? null,
			this.now(),
			pl.snapshot_id ?? "",
		);
		st.playlist_id = pl.id;
		return pl.id;
	}

	/**
	 * The listener deleted the cassette's playlist in Spotify — make a new one.
	 * The old id stays until the new one exists: a cassette without a playlist
	 * cannot be resumed, and the saved place would be out of reach.
	 */
	private async replacePlaylist(client: SpotifyClient, st: StationRow): Promise<string> {
		const id = await this.ensurePlaylist(client, { ...st, playlist_id: null });
		st.playlist_id = id;
		this.kvSet(`playlist_remade:${st.id}`, { id, at: this.now() });
		this.rebindSession(st);
		return id;
	}

	/**
	 * Is this playlist the replacement made a moment ago? Then „not found“ says
	 * nothing about it, and another new one would not help: it is used again.
	 */
	private justRemade(st: StationRow): boolean {
		const made = this.kvGet<{ id: string; at: number }>(`playlist_remade:${st.id}`);
		return made !== null && made.id === st.playlist_id && this.now() - made.at < HOUR_MS;
	}

	/** The saved place belongs to the cassette: it follows to the playlist Spotify has now. */
	private rebindSession(st: StationRow): void {
		const session = this.savedSession(st.id);
		const uri = this.deckUri(st);
		if (!session || !uri || session.contextUri === uri) return;
		session.contextUri = uri;
		this.saveSession(session);
	}

	/**
	 * Write a whole order into the cassette's playlist, made again if it is gone
	 * (404). A refused write (403) is no missing playlist: a new one would only
	 * be refused as well, and stay behind empty in the listener's library.
	 * `untouched`: Spotify refused before anything changed (or nothing was sent).
	 */
	private async writeOrder(
		client: SpotifyClient,
		st: StationRow,
		ids: readonly TrackId[],
		untouched: () => void = () => {},
	): Promise<void> {
		const uris = ids.map((id) => `spotify:track:${id}`);
		if (!st.playlist_id) await this.ensurePlaylist(client, st);
		try {
			await client.replaceItems(st.playlist_id!, uris.slice(0, 100));
		} catch (err) {
			const kind = err instanceof SpotifyError ? err.kind : null;
			if (kind !== "not_found" || this.justRemade(st)) {
				if (kind !== null && kind !== "network" && kind !== "server") untouched();
				throw err;
			}
			try {
				await this.replacePlaylist(client, st);
			} catch (gone) {
				untouched();
				throw gone;
			}
			await client.replaceItems(st.playlist_id!, uris.slice(0, 100));
		}
		for (let i = 100; i < uris.length; i += 100)
			await client.addItems(st.playlist_id!, uris.slice(i, i + 100));
	}

	/** A new order still on its way into the playlist, not a noted way back to the saved one. */
	private plannedIntent(stationId: number): DeckIntent | null {
		const intent = this.kvGet<DeckIntent>(`deck_intent:${stationId}`);
		return intent?.restore ? null : intent;
	}

	/** Spotify's playlist gets the order of the saved deck back; the place in it stays. */
	private async restoreOrder(client: SpotifyClient, st: StationRow, deck: Deck): Promise<void> {
		this.kvSet(`deck_intent:${st.id}`, restoreIntent(deck));
		await this.writeOrder(
			client,
			st,
			deck.items.map((it) => it.id),
		);
		this.rebindSession(st);
		this.kvDel(`deck_intent:${st.id}`);
		this.kvDel(`extend_intent:${st.id}`);
	}

	/**
	 * Plan a deck from memory and write it into the station's playlist.
	 *
	 * `start`: true-shuffle starts it at the top, so it plans afresh.
	 * `background`: nobody asked to start it. If a player may still hold the
	 * previous version (it was in use lately), the new one continues it — see
	 * `continueLayout`: whatever the player resumes, it meets nothing it just
	 * heard. `null`: the held version cannot be improved and stays as it is.
	 */
	private async rebuildDeck(
		client: SpotifyClient,
		st: StationRow,
		mode?: "start",
		avoid?: TrackId | null,
		replaced?: (old: Replaced) => void,
	): Promise<Deck>;
	private async rebuildDeck(
		client: SpotifyClient,
		st: StationRow,
		mode: "background",
	): Promise<Deck | null>;
	private async rebuildDeck(
		client: SpotifyClient,
		st: StationRow,
		mode: "start" | "background" = "start",
		avoid: TrackId | null = null,
		/** Gets the deck and session this order took the place of; the caller settles them. */
		replaced?: (old: Replaced) => void,
	): Promise<Deck | null> {
		if (this.stationOrphaned(st)) throw this.noSourceError(st);
		if (!this.stationReady(st))
			throw new HubError("not_ready", "Dieser Sender wird noch eingelesen.");
		const pool = this.stationPool(st);
		if (pool.length === 0)
			throw new HubError(
				"empty",
				this.onlyEmptySources(st)
					? `${PLAYLISTS_EMPTY} ${PICK_ANOTHER}`
					: "Dieser Sender hat keine abspielbaren Songs.",
			);
		let rules = this.rulesOf(st);
		const banned = this.bans(st.id);
		const discoveries = this.discoveryEntries(st);
		// Planning reads every candidate's memory: fetch them in one sweep.
		this.preloadMemory([...pool.map((e) => e.id), ...discoveries.map((d) => d.id)]);
		const prev = this.deckOf(st);
		if (mode === "background" && prev && this.savedSession(st.id)) return prev;
		// Continue, rather than replan, when a player may still hold this
		// playlist (paused in it, or gone quiet while in it) and resume it.
		const lastUse = this.kvGet<Record<string, number>>("deck_activity")?.[String(st.id)] ?? 0;
		const uri = this.deckUri(st);
		const snap = this.kvGet<PlayerSnapshot>("player");
		const heldByPlayer =
			!!uri &&
			(snap?.obs?.contextUri === uri || (!snap?.obs && this.kvGet<string>("last_context") === uri));
		const held = prev ? position(prev) : null;
		const continuing =
			mode === "background" &&
			!!prev &&
			held !== null &&
			heldByPlayer &&
			this.now() - lastUse < CONTINUE_WITHIN_MS;
		// The songs after the held position stay exactly where they are, so a
		// player resuming by position and one resuming its loaded order play the
		// same songs. The held song itself leaves this version.
		const suffix = continuing && prev && held !== null ? prev.items.slice(held + 1) : [];
		// New songs never come from what the held version holds for the player:
		// ahead of it, or reached (see `heldForPlayer`). Without a player, a skip
		// still waiting for its booking keeps the song out as well.
		// A fresh plan written in the background leaves out the song the player
		// was last seen on and those taken out before: it may still hold them.
		// Started from the app: the song the player shows, heard 30 s or more, is
		// heard — whether or when Spotify lists it.
		const exclude =
			continuing && prev
				? heldForPlayer(prev)
				: new Set([
						...(prev?.items ?? []).filter((it) => it.state === "passed").map((it) => it.id),
						...(mode === "background" && prev
							? [...(prev.leftOut ?? []), ...(prev.lastTrackId ? [prev.lastTrackId] : [])]
							: []),
						...(avoid ? [avoid] : []),
					]);
		const playable = (id: TrackId) => {
			const m = this.memory(id);
			return !isBlocked(m, banned) && !coolingDown(m, this.now());
		};
		const gaps = suffix.filter((it) => !playable(it.id)).length;
		const plan = () =>
			planQueue({
				now: this.now(),
				roundStartedAt: st.round_started_at,
				rules,
				pool,
				memory: (id) => this.memory(id),
				banned,
				discoveries,
				size: continuing
					? Math.max((held ?? 0) + 1, DECK_SIZE - suffix.length) + gaps + CONTINUE_AHEAD
					: DECK_SIZE,
				rng: this.d.rng,
				exclude,
				// Written while a player may resume it: nothing skipped lately.
				allowCooling: !continuing,
			});
		let result = plan();
		if (result.freshRemaining === 0 && result.poolSize > 0) {
			// Every song of the station was heard: the next round starts now.
			st.round_no += 1;
			st.round_started_at = this.now();
			this.db.run(
				`UPDATE stations SET round_no = ?, round_started_at = ? WHERE id = ?`,
				st.round_no,
				st.round_started_at,
				st.id,
			);
			this.log(
				"info",
				"round",
				`„${st.name}“: Runde ${st.round_no} beginnt — alle Songs wurden gehört`,
			);
			result = plan();
		}
		rules = this.rulesOf(st);
		let layout: PlannedSlot[];
		let keptFrom = 0;
		let keptTo = 0;
		if (continuing && prev && held !== null) {
			const cont = continueLayout({
				items: prev.items,
				held,
				fresh: result.slots,
				playable,
				blocked: (id) => isBlocked(this.memory(id), banned),
			});
			// Nothing better than what the player holds: leave it as it is.
			if (!cont) return null;
			layout = cont.layout;
			keptFrom = cont.keptFrom;
			keptTo = cont.keptTo;
		} else {
			if (result.slots.length === 0) {
				throw new HubError(
					"empty",
					"Alle Songs dieses Senders liefen in den letzten 24 Stunden. Morgen geht es weiter.",
				);
			}
			layout = result.slots;
		}
		const uris = layout.map((s) => `spotify:track:${s.trackId}`);
		// Never half a playlist: the whole write must fit this invocation.
		if (client.requestsLeft < Math.ceil(uris.length / 100) + 2)
			throw new SpotifyError("budget", "Anfragebudget reicht nicht für die ganze Playlist");
		const intentKey = `deck_intent:${st.id}`;
		const halfWritten = this.kvGet(intentKey) !== null;
		const savedIntent = this.plannedIntent(st.id);
		if (savedIntent) layout = savedIntent.layout;
		const intent = savedIntent ?? {
			layout,
			version: (prev?.version ?? 0) + 1,
			writtenAt: this.now(),
		};
		const intended = intent.layout.map((slot) => slot.trackId);
		// A saved place gives way only to an order Spotify has completely: until
		// then deck and session stay, and what is noted is the way back to them.
		const kept = mode === "start" && prev ? this.savedSession(st.id) : null;
		if (kept && prev) {
			// A refusal changed nothing, so nothing is to be put back — unless an
			// earlier attempt had left the playlist half-written.
			this.kvSet(intentKey, restoreIntent(prev));
			await this.writeOrder(client, st, intended, () => {
				if (!halfWritten) this.kvDel(intentKey);
			});
		} else {
			await this.ensurePlaylist(client, st);
			this.kvSet(intentKey, intent);
			const draft = newDeck(intent.layout, intent.version, intent.writtenAt);
			this.saveDeck(st.id, draft);
			st.deck = JSON.stringify(draft);
			if (mode === "start") {
				const publishing = this.createSession(st, draft);
				publishing.pending = { operationId: crypto.randomUUID(), kind: "publish" };
				this.saveSession(publishing);
			}
			await this.writeOrder(client, st, intended);
		}
		if (prev && !kept) this.carryPasses(st.id, prev);
		const deck = newDeck(layout, intent.version, intent.writtenAt);
		// Positions stay trustworthy only through a continuation of an order we
		// trusted. A fresh plan nobody started is not ours until true-shuffle
		// starts it: a player may still carry on with what it had loaded.
		deck.continued = continuing;
		deck.ours = continuing && prev?.ours === true;
		// The held place is the one just before the kept songs — also when too
		// few songs were left to keep them exactly where they were.
		deck.heldAt = continuing && held !== null ? keptFrom - 1 : null;
		deck.keptTo = continuing && held !== null ? keptTo : null;
		// A player that strayed may still be in that older order.
		if (continuing && prev?.strayedUntil !== undefined && prev.strayedUntil > this.now())
			deck.strayedUntil = prev.strayedUntil;
		if (continuing) {
			let heardUntil = 0;
			for (const s of layout.slice(0, keptFrom)) {
				const last = this.memory(s.trackId).lastPlayedAt;
				if (last !== null) heardUntil = Math.max(heardUntil, last + RECENT_GUARD_MS);
			}
			if (heardUntil > this.now()) deck.frontHeardUntil = heardUntil;
		}
		const inLayout = new Map(layout.map((s, i) => [s.trackId, i]));
		if (continuing && prev && held !== null) {
			// Where a player still in the previous version meets a song this one
			// dropped (heard since, turned down, banned): the place after the song
			// before it, as this version numbers it.
			const marks = new Set<number>();
			for (let u = held + 1; u < prev.items.length && marks.size < 50; u++) {
				if (playable(prev.items[u]!.id)) continue;
				let k = u - 1;
				while (k > held && !inLayout.has(prev.items[k]!.id)) k--;
				marks.add((k > held ? inLayout.get(prev.items[k]!.id)! : held) + 1);
			}
			// A player in a still older order meets something else also where the
			// previous version differed from its own predecessor: at its changed
			// places and after the songs it kept, wherever those songs sit now.
			// A place of the previous version as this one numbers it: where its
			// song sits among the kept ones, or — taken out — right after the last
			// song before it that is still kept.
			const here = (c: number) => {
				if (c <= held) return undefined;
				for (let u = c; u > held; u--) {
					const id = prev.items[u]?.id;
					const k = id === undefined ? undefined : inLayout.get(id);
					if (k !== undefined && k >= keptFrom) return u === c ? k : k + 1;
				}
				return keptFrom;
			};
			const prevEnds = [...(prev.endsAt ?? [])];
			if (prev.continued && prev.keptTo != null) prevEnds.push(prev.keptTo + 1);
			const ends = new Set<number>();
			for (const e of prevEnds) {
				const k = here(e);
				if (k !== undefined) ends.add(k);
			}
			for (const c of prev.changedAt ?? []) {
				const k = here(c);
				if (k !== undefined) marks.add(k);
			}
			for (const k of ends) marks.add(k);
			deck.changedAt = [...marks].slice(0, 50);
			deck.endsAt = [...ends].slice(0, 20);
			deck.leftOut = [...(prev.leftOut ?? []), prev.items[held]!.id].slice(-20);
			// Songs no player in an older order can still come to — only one in
			// this order reaches them. An older order goes on from where it was:
			// the previous version after the held place, and whatever it did not
			// count as new itself; songs that left the playlist lately too.
			// Where an older order is: the held place, or before it, where the
			// player last went on in order (a song from the queue, far down, is
			// no place in that order).
			const at = Math.max(0, Math.min(held, prev.orderAt ?? held));
			const older = new Set<TrackId>(prev.items.slice(at).map((it) => it.id));
			if (prev.continued)
				prev.items.forEach((it, i) => {
					if (!inRanges(prev.newAt, i)) older.add(it.id);
				});
			for (const [id, until] of prev.former ?? []) if (until > this.now()) older.add(id);
			for (const id of prev.leftOut ?? []) older.add(id);
			deck.newAt = toRanges(layout.map((sl) => !older.has(sl.trackId)));
			// Where the next song follows the same one in the previous version,
			// and there in every older one: steps across agree in every order.
			const prevAt = new Map(prev.items.map((it, j) => [it.id, j]));
			deck.sharedAt = toRanges(
				layout.map((sl, i) => {
					const j = prevAt.get(sl.trackId);
					return (
						j !== undefined &&
						i + 1 < layout.length &&
						prev.items[j + 1]?.id === layout[i + 1]!.trackId &&
						(!prev.continued || inRanges(prev.sharedAt, j))
					);
				}),
			);
		}
		// Songs a player may still have loaded from earlier versions: each one
		// for 36 h after it left the playlist, then forgotten.
		// Only what a player could have loaded counts: a version it was seen in
		// or true-shuffle started, or what a continuation kept of one; not a
		// background plan nobody played.
		if (prev) {
			const former = new Map<TrackId, number>();
			for (const [id, until] of prev.former ?? []) if (until > this.now()) former.set(id, until);
			const loadable =
				prev.lastIndex != null || prev.ours === true
					? 0
					: prev.continued && prev.heldAt != null
						? prev.heldAt + 1
						: prev.items.length;
			for (const it of prev.items.slice(loadable)) former.set(it.id, this.now() + HOLD_WATCH_MS);
			for (const id of inLayout.keys()) former.delete(id);
			deck.former = [...former].sort((a, b) => b[1] - a[1]).slice(0, 2000);
			// Turned down or banned, and still ahead of where the player was: it
			// may yet come up in that older order.
			const ahead = new Set(
				prev.items.slice(Math.max(loadable, (position(prev) ?? -1) + 1)).map((it) => it.id),
			);
			const still = new Set(deck.former.map(([id]) => id));
			deck.formerOff = [
				...new Set([
					...(prev.formerOff ?? []).filter((id) => still.has(id)),
					...deck.former
						.filter(([id]) => ahead.has(id) && isBlocked(this.memory(id), banned))
						.map(([id]) => id),
				]),
			];
		}
		// A new deck: a noted song with another reason in it keeps no lane.
		if (!kept) this.reconcileLaneNotes(st.id, deck);
		this.db.transaction(() => {
			const old = kept ? { row: this.stationRow(st.id), session: this.savedSession(st.id) } : null;
			this.db.run(
				`UPDATE stations SET deck = ?, deck_dirty = 0, fresh_remaining = ?, pool_size = ?, stats = ? WHERE id = ?`,
				JSON.stringify(deck),
				result.freshRemaining,
				result.poolSize,
				JSON.stringify({ counts: result.counts, overflow: result.overflow, at: this.now() }),
				st.id,
			);
			st.deck = JSON.stringify(deck);
			st.deck_dirty = 0;
			if (kept) {
				// Now the new order stands: its session takes the place of the old one.
				const session = this.createSession(st, deck);
				this.kvDel(`extend_intent:${st.id}`);
				// Its waiting skips go on with the same write: whatever becomes of
				// the start, and of this instance, they are booked once.
				const left = old?.row ? this.deckOf(old.row) : null;
				const carried = left ? this.carryPasses(st.id, left) : [];
				if (old?.row && old.session)
					replaced?.({ row: old.row, session: old.session, by: session.sessionId, carried });
			}
			this.kvDel(intentKey);
		});
		return deck;
	}

	private async stepDeck(
		client: SpotifyClient,
		budget: RequestBudget,
		stationId: number,
	): Promise<StepResult> {
		const st = this.stationRow(stationId);
		if (this.savedSession(stationId)) return { done: true };
		if (!st) return { done: true };
		if (!this.stationReady(st)) {
			// Waiting is only worth it while something is being read in; otherwise
			// the next import or source change queues the deck again.
			// The import wakes a station without a deck; until its next step there is
			// nothing to look for (ten minutes at most, should it end some other way).
			const next = this.liveSources(st).flatMap((s) => {
				const key = `import:${sourceKey(s)}`;
				const job = this.db.first<{ run_after: number }>(
					`SELECT run_after FROM jobs WHERE key = ?`,
					key,
				);
				return job ? [job.run_after - this.now()] : [];
			});
			if (next.length === 0) return { done: true };
			const delayMs = Math.min(10 * MINUTE_MS, Math.max(30_000, ...next));
			return { done: false, state: { stationId }, delayMs };
		}
		// Never rewrite a playlist on an old picture of the player: someone may be
		// listening to it right now. Look first; if Spotify cannot say, wait.
		if (st.deck && !this.playerFresh()) {
			await this.sync(budget);
			if (!this.playerFresh())
				return { done: false, state: { stationId }, delayMs: IDLE_BEFORE_REBUILD_MS };
		}
		if (this.isListeningTo(st)) {
			// Look again the moment the pause is long enough, not a step later.
			const active = this.kvGet<Record<string, number>>("deck_activity")?.[String(st.id)] ?? 0;
			const wait = Math.max(MINUTE_MS, active + IDLE_BEFORE_REBUILD_MS - this.now());
			return { done: false, state: { stationId }, delayMs: wait };
		}
		try {
			await this.freshenMemory(client);
			const deck = await this.rebuildDeck(client, this.stationRow(stationId) ?? st, "background");
			// A player holds a version nothing better can replace yet: songs cool
			// down by the hour, so look again then.
			if (!deck) return { done: false, state: { stationId }, delayMs: HOUR_MS };
		} catch (err) {
			if (err instanceof HubError && err.code === "empty") {
				this.log("info", "deck", err.message);
				return { done: false, state: { stationId }, delayMs: 6 * HOUR_MS };
			}
			throw err;
		}
		return { done: true };
	}

	/** Append more songs to a deck that is running out while it plays. */
	private async stepExtend(
		client: SpotifyClient,
		stationId: number,
		budget: RequestBudget = new RequestBudget(8),
	): Promise<StepResult> {
		// A maintenance alarm no longer guarantees a preceding player/history read.
		// Capture a real current occurrence before planning or trimming its prefix.
		if (!this.playerFresh(1000)) {
			await this.sync(budget, { playerOnly: true });
			if (!this.playerFresh(1000)) return { done: false, state: { stationId }, delayMs: MINUTE_MS };
		}
		try {
			await this.freshenMemory(client);
		} catch (err) {
			// A confirmed history-only wait leaves fresh player observations and
			// playlist writes available. Preserve the old best-known-memory refill.
			if (
				!(err instanceof SpotifyError) ||
				err.operation !== "GET /me/player/recently-played" ||
				err.status !== 429 ||
				!this.operationStates()[err.operation]?.cooldown
			)
				throw err;
			this.handleSyncError(err);
			this.kvSet("history_due", 1);
			if (this.kvGet("history_due_at") === null) this.kvSet("history_due_at", this.now());
		}
		const st = this.stationRow(stationId);
		const deck = st ? this.deckOf(st) : null;
		if (!st || !deck || !st.playlist_id) return { done: true };
		// „Neu mischen“ is writing this playlist: never two writers at once.
		if (this.rebuilding.has(stationId))
			return { done: false, state: { stationId }, delayMs: MINUTE_MS };
		const session = this.savedSession(stationId);
		const from = session?.currentIndex ?? position(deck) ?? 0;
		if (deck.items.length - from - 1 >= EXTEND_BELOW) return { done: true };
		const intentKey = `extend_intent:${stationId}`;
		let intent = this.kvGet<{ items: Deck["items"]; entryIds: string[]; trim: number }>(intentKey);
		if (!intent) {
			const held = new Set(deck.items.slice(session ? from : 0).map((it) => it.id));
			const pool = this.stationPool(st);
			const discoveries = this.discoveryEntries(st);
			this.preloadMemory([...pool.map((e) => e.id), ...discoveries.map((d) => d.id)]);
			const input = {
				now: this.now(),
				roundStartedAt: st.round_started_at,
				rules: this.rulesOf(st),
				pool,
				memory: (id: TrackId) => this.memory(id),
				banned: new Set([...this.bans(st.id), ...held]),
				discoveries,
				size: 100,
				rng: this.d.rng,
			};
			let res = planQueue(input);
			if (res.slots.length === 0 && session) {
				// Reserve the next round; history alone advances the completed round counter.
				res = planQueue({ ...input, roundStartedAt: this.now() + 1 });
			}
			if (!res.slots.length) return { done: true };
			const repeatsCompleted = res.slots.some((slot) =>
				deck.items.slice(0, from).some((it) => it.id === slot.trackId),
			);
			const trim = session && (deck.items.length > 800 || repeatsCompleted) ? from : 0;
			const items = [
				...deck.items.slice(trim),
				...res.slots.map((slot) => ({
					id: slot.trackId,
					kind: slot.kind,
					state: "pending" as const,
					at: null,
				})),
			];
			const entryIds = [
				...(session?.entryIds.slice(trim) ?? []),
				...res.slots.map(() => crypto.randomUUID()),
			];
			intent = { items, entryIds, trim };
			this.kvSet(intentKey, intent);
		}
		// Restart a complete replacement on retry. POST append alone cannot be retried safely.
		const uris = intent.items.map((it) => `spotify:track:${it.id}`);
		if (client.requestsLeft < Math.ceil(uris.length / 100) + (intent.trim > 0 ? 2 : 0))
			return { done: false, state: { stationId }, delayMs: MINUTE_MS };
		if (session && intent.trim > 0 && !session.pending) {
			session.currentIndex = 0;
			session.entryIds = intent.entryIds;
			session.pending = { operationId: crypto.randomUUID(), kind: "publish" };
			this.saveSession(session);
			deck.items = intent.items;
			deck.lastIndex = 0;
			deck.lastTrackId = deck.items[0]?.id ?? null;
			deck.version += 1;
			this.saveDeck(stationId, deck);
			this.kvSet(`deck_intent:${stationId}`, {
				layout: intent.items.map((it) => ({ trackId: it.id, kind: it.kind })),
				version: deck.version,
				writtenAt: deck.writtenAt,
			});
		}
		await client.replaceItems(st.playlist_id, uris.slice(0, 100));
		for (let i = 100; i < uris.length; i += 100)
			await client.addItems(st.playlist_id, uris.slice(i, i + 100));
		deck.items = intent.items;
		this.saveDeck(stationId, deck);
		if (session) {
			session.entryIds = intent.entryIds;
			if (intent.trim > 0) {
				const observed = toObservation(await client.player(), this.now());
				if (
					observed?.contextUri === session.contextUri &&
					observed.isPlaying &&
					observed.trackId === deck.items[0]?.id
				) {
					session.progressMs = observed.progressMs;
					session.observedAt = observed.at;
					await client.play({
						contextUri: session.contextUri,
						position: 0,
						progressMs: session.progressMs ?? 0,
					});
					session.pending = null;
					session.playbackEpoch += 1;
				}
				session.pending = null;
				this.kvDel(`deck_intent:${stationId}`);
			}
			session.orderRevision += 1;
			this.saveSession(session);
		}
		this.kvDel(intentKey);
		// The whole order was written: nothing half-written is left to put back.
		if (this.kvGet(`deck_intent:${stationId}`) !== null && !this.plannedIntent(stationId))
			this.kvDel(`deck_intent:${stationId}`);
		return { done: true };
	}

	private playerCheckedAt(): number | null {
		return (
			this.kvGet<number>("player_checked_at") ?? this.kvGet<PlayerSnapshot>("player")?.at ?? null
		);
	}

	private playerFresh(maxAge = PLAYER_FRESH_MS): boolean {
		const snap = this.kvGet<PlayerSnapshot>("player");
		const checkedAt = this.playerCheckedAt();
		return (
			!!snap &&
			checkedAt !== null &&
			!this.kvGet("player_stale") &&
			this.now() - checkedAt <= maxAge
		);
	}

	/** Only an actual failed GET advances this clock; a local 429 hold does not. */
	private noteReadFailure(endpoint: string, startedAt: number): void {
		const metric = this.kvGet<{ latest: SpotifyRequestMetric }>("spotify_request_metrics")?.latest;
		if (
			metric?.method === "GET" &&
			metric.endpoint === endpoint &&
			metric.at >= startedAt &&
			metric.retryCategory !== "blocked" &&
			(metric.status === 0 || metric.status >= 400)
		)
			this.kvSet(endpoint === "/me/player" ? "player_failed_at" : "history_failed_at", metric.at);
	}

	/** Scheduling reads a confirmed hold for this operation, or the app's refused login; it never creates one. */
	private automaticReadAt(operation: string, planned: number): number {
		const at = Math.max(planned, this.authConfigHold() ?? 0);
		const hold = this.operationStates()[operation]?.cooldown;
		return hold ? (hold.until === null ? Number.POSITIVE_INFINITY : Math.max(at, hold.until)) : at;
	}

	/** Is the listener in this station's playlist right now (or was, moments ago)? */
	private isListeningTo(st: StationRow): boolean {
		const snap = this.kvGet<PlayerSnapshot>("player");
		const uri = this.deckUri(st);
		if (!uri || !snap) return false;
		const activity = this.kvGet<Record<string, number>>("deck_activity")?.[String(st.id)] ?? 0;
		// Spotify briefly shows no player at all (a phone switching networks):
		// that is not "nobody listens" — the last thing playing was this.
		if (!snap.obs)
			return (
				this.kvGet<string>("last_context") === uri && this.now() - activity < IDLE_BEFORE_REBUILD_MS
			);
		if (snap.obs.contextUri !== uri) return false;
		if (snap.obs.isPlaying) return true;
		return this.now() - activity < IDLE_BEFORE_REBUILD_MS;
	}

	// =======================================================================
	// Sync — read Spotify, update memory and decks
	// =======================================================================

	async sync(
		budget: RequestBudget,
		opts: { force?: boolean; observationOnly?: boolean; playerOnly?: boolean } = {},
	): Promise<boolean> {
		if (!this.isConnected()) return false;
		if (opts.force !== true && this.authConfigHold() !== null) return false;
		await this.reconcileSharedCooldown();
		if (this.backoffUntil() > this.now()) return false;
		const client = this.client(budget, false, opts.force === true);
		const s = this.syncState();
		// Paused snapshots may not be rewritten. Preserve the actual previous look
		// across eviction for private/guest listening accounting as well as pacing.
		s.lastPlayerAt = this.playerCheckedAt() ?? s.lastPlayerAt;
		const observationAt = this.now();
		const transportRevision = this.transportRevision;
		const epochs = new Map(
			this.stations().map((st) => {
				const session = this.savedSession(st.id);
				return [st.id, session ? `${session.sessionId}:${session.playbackEpoch}` : null];
			}),
		);
		let state: SpPlaybackState | null;
		try {
			state = await client.player();
		} catch (err) {
			this.noteReadFailure("/me/player", observationAt);
			// Token/budget failures also need bounded local scheduling, but cannot
			// claim that a provider player request was sent or succeeded.
			this.kvSet("player_retry_at", this.now() + 15_000);
			this.handleSyncError(err);
			if (
				!opts.playerOnly &&
				err instanceof SpotifyError &&
				err.operation === "GET /me/player" &&
				err.status === 429
			) {
				const previouslyActive = s.idleSince === null && s.lastActivityAt > 0;
				if (opts.force || this.historyReadAt(previouslyActive) <= this.now()) {
					try {
						await this.readRecent(client, s);
						this.setSyncState(s);
					} catch (historyError) {
						this.handleSyncError(historyError);
					}
				}
			}
			return false;
		}
		if (transportRevision !== this.transportRevision) return false;
		this.kvSet("player_checked_at", this.now());
		if (this.kvGet("player_failed_at") !== null) this.kvDel("player_failed_at");
		if (this.kvGet("player_retry_at") !== null) this.kvDel("player_retry_at");
		const obs = toObservation(state, observationAt);
		this.notePrivate(
			state?.device ? state.device.is_private_session === true : null,
			s.lastPlayerAt,
			obs?.isPlaying === true,
		);
		const heardPrivately = this.notePrivateSong(
			obs,
			state?.item ? packTrack(state.item) : null,
			s.lastPlayerAt,
		);
		const shown = this.kvGet<PlayerSnapshot>("player");
		this.noteLane(obs, shown);
		const heard = this.noteHeardSong(
			obs,
			s.lastPlayerAt,
			state?.item ? packTrack(state.item) : null,
		);
		this.followGuestDevice(state?.device ?? null, obs);
		this.noteGuestLast(
			heard,
			!!obs?.trackId && !this.inPrivateNow(),
			s.lastPlayerAt,
			shown?.obs ?? null,
		);
		this.noteLeftEarly(heard, shown);
		s.lastPlayerAt = this.now();
		const snap: PlayerSnapshot = {
			obs,
			track: state?.item ? packTrack(state.item) : null,
			device: state?.device
				? {
						id: state.device.id,
						name: state.device.name,
						restricted: state.device.is_restricted,
						volume:
							typeof state.device.volume_percent === "number" ? state.device.volume_percent : null,
						supportsVolume: state.device.supports_volume !== false,
					}
				: null,
			repeat: state?.repeat_state,
			at: this.now(),
		};
		// A look showing the play a "next" was sent for over ends that hold; no
		// player, or the play on another device, says nothing about it.
		const held = this.observedNextHeld();
		if (held.length > 0) {
			const open = held.filter((sent) => !this.observedPlayOver(sent, snap));
			if (open.length === 0) this.kvDel("observed_next_sent");
			else if (open.length !== held.length) this.kvSet("observed_next_sent", open);
		}
		// The same picture as a few minutes ago (a paused player): not stored again.
		const before = this.kvGet<PlayerSnapshot>("player");
		const same =
			before &&
			this.now() - before.at < 3 * MINUTE_MS &&
			JSON.stringify({ ...before, at: 0, obs: before.obs ? { ...before.obs, at: 0 } : null }) ===
				JSON.stringify({ ...snap, at: 0, obs: snap.obs ? { ...snap.obs, at: 0 } : null });
		if (!same || this.kvGet("player_stale") || this.kvGet("player_observation_due"))
			this.kvSet("player", snap);
		this.noteContinueAfter(snap);
		this.lastLookAt = this.now();
		const observationDue = this.kvGet<number>("player_observation_due");
		if (observationDue !== null && observationAt >= observationDue - 1000)
			this.kvDel("player_observation_due");
		if (this.kvGet("player_stale")) this.kvDel("player_stale");
		if (obs?.contextUri && obs.contextUri !== this.kvGet<string>("last_context"))
			this.kvSet("last_context", obs.contextUri);
		const wasPlaying = s.idleSince === null && s.lastActivityAt > 0;
		if (obs?.isPlaying) {
			s.lastActivityAt = this.now();
			s.idleSince = null;
		} else if (s.idleSince === null) {
			s.idleSince = this.now();
		}

		// Read fresh history on a provider transition, backwards seek/repeat, stop,
		// or every 90 seconds of unchanged active playback. Player observations
		// and queue checkpoints still run independently at their existing cadence.
		const justStopped = !obs?.isPlaying && wasPlaying;
		const changedPlayback =
			!!obs &&
			(obs.trackId !== before?.obs?.trackId ||
				obs.contextUri !== before?.obs?.contextUri ||
				(obs.progressMs !== null &&
					before?.obs?.progressMs !== null &&
					before?.obs?.progressMs !== undefined &&
					obs.progressMs < before.obs.progressMs));
		const recentDue =
			opts.force ||
			!!this.kvGet("history_due") ||
			justStopped ||
			(!!obs?.isPlaying && (changedPlayback || this.now() - s.lastRecentAt >= 90_000)) ||
			this.now() - s.lastRecentAt >= MAX_RECENT_INTERVAL_MS;
		let plays: RecentPlay[] = [];
		if (recentDue && opts.playerOnly) {
			this.kvSet("history_due", 1);
			if (this.kvGet("history_due_at") === null) this.kvSet("history_due_at", this.now() + 1000);
		}
		if (
			recentDue &&
			!opts.playerOnly &&
			(opts.force ||
				this.automaticReadAt(
					"GET /me/player/recently-played",
					this.kvGet<number>("history_retry_at") ?? 0,
				) <= this.now())
		) {
			try {
				plays = await this.readRecent(client, s);
			} catch (err) {
				this.handleSyncError(err);
			}
		}
		if (obs?.isPlaying && !opts.playerOnly) {
			try {
				await this.peekLiked(client, s);
			} catch (err) {
				this.handleSyncError(err);
			}
		}
		if (transportRevision !== this.transportRevision) return false;

		if (heardPrivately) {
			const own = this.recordSeenPlay(heardPrivately);
			if (own) plays = [...plays, own];
		}
		const replaced = this.settleShownPending();
		if (replaced.length > 0) plays = [...plays, ...replaced];

		this.settleCarried(plays);

		// Walk every deck: confirm plays, read the position, book early skips.
		const activityBefore = this.kvGet<Record<string, number>>("deck_activity") ?? {};
		const activity = { ...activityBefore };
		// A play inside a station's playlist is activity there too — also when
		// the player itself cannot be seen (a phone playing offline).
		for (const p of plays) {
			const st = p.contextUri
				? this.stations().find((x) => this.deckUri(x) === p.contextUri)
				: null;
			if (st && p.playedAt > (activity[String(st.id)] ?? 0)) activity[String(st.id)] = p.playedAt;
		}
		let inStation: InStation | null = null;
		for (const st of this.stations()) {
			let deck = this.deckOf(st);
			const uri = this.deckUri(st);
			if (!deck || !uri) continue;
			const currentSession = this.savedSession(st.id);
			const epoch = currentSession
				? `${currentSession.sessionId}:${currentSession.playbackEpoch}`
				: null;
			if (epochs.get(st.id) === epoch) {
				this.checkpoint(st, deck, obs);
				if (plays.length > 0) this.advanceListed(st, deck, plays, obs);
			}
			let changed = false;
			if (plays.length > 0) {
				const r = applyPlays(deck, plays, uri);
				if (r.played.length > 0 || r.unskipped.length > 0 || r.waiting.length > 0) changed = true;
				for (const id of r.unskipped) this.undoBooking(st.id, deck, id);
				deck = r.deck;
			}
			if (obs && obs.contextUri === uri) {
				// Only actual playback counts as activity: a deck paused and left
				// alone must still be refreshed for the next start.
				if (obs.isPlaying) activity[String(st.id)] = this.now();
				const r = observePlayer(deck, obs, uri);
				// Stored only when more than the time of the look changed.
				if (!sameDeck(deck, r.deck)) changed = true;
				deck = r.deck;
				// Songs just taken as skipped whose song before is known to have run
				// to its end: the song after them came from the queue.
				if (deck.items.some((it) => it.unless && it.state === "passed" && it.at === obs.at))
					deck = takeBackQueued(deck, (id, from, to) => this.heardBetween(id, from, to)).deck;
				inStation = { st: st.id, uri, inDeck: r.index !== null, index: r.index };
				if (obs.isPlaying && this.now() - (st.last_played_at ?? 0) >= 5 * MINUTE_MS)
					this.db.run(`UPDATE stations SET last_played_at = ? WHERE id = ?`, this.now(), st.id);
				if (
					!opts.observationOnly &&
					r.orderBroken &&
					obs.shuffle &&
					this.now() - s.shuffleFixAt > 10 * MINUTE_MS
				) {
					s.shuffleFixAt = this.now();
					try {
						await client.setShuffle(false);
						this.log(
							"info",
							"shuffle",
							"Spotify-Shuffle war an — für diesen Sender wieder ausgeschaltet",
						);
					} catch {
						/* Free account or restricted device: the warning below says it. */
					}
				}
				if (
					obs.isPlaying &&
					(this.savedSession(st.id)
						? deck.items.length - this.savedSession(st.id)!.currentIndex - 1
						: remainingAhead(deck)) < EXTEND_BELOW &&
					deck.items.length > 0
				) {
					this.enqueue(`extend:${st.id}`, "extend", { stationId: st.id }, 1);
				}
			}
			const settled = settleSkips(deck, this.now());
			if (settled.skipped.length > 0) {
				changed = true;
				deck = settled.deck;
				const rules = this.rulesOf(st);
				// Booked at the look that saw the song left; a guest period anywhere
				// between the look before and that one keeps it the guest's skip.
				for (const id of settled.skipped) {
					const left = settled.left.get(id);
					const at = left?.at ?? deck.lastObservedAt ?? this.now();
					const booked = this.bookEarlySkip(st, id, rules, at, settled.seen.has(id), left?.from);
					if (!booked) continue;
					deck = markBooked(deck, id, at);
					if (left?.unless) this.noteQueuedSkip({ st: st.id, id, at, unless: left.unless });
				}
			}
			if (changed) this.saveDeck(st.id, deck);
			// Rewrite a deck once nobody has listened to it for a while.
			const consumed = consumedCount(deck) > 0;
			const stale = this.now() - deck.writtenAt > DECK_MAX_AGE_MS;
			if (
				!this.savedSession(st.id) &&
				(consumed || st.deck_dirty || stale) &&
				!this.jobExists(`deck:${st.id}`)
			) {
				const lastActive = activity[String(st.id)] ?? 0;
				const wait = Math.max(0, lastActive + IDLE_BEFORE_REBUILD_MS - this.now());
				this.enqueue(`deck:${st.id}`, "deck", { stationId: st.id }, 3, wait);
			}
		}
		this.watchCurrent(obs, inStation);
		if (!opts.observationOnly) await this.guardStation(client, obs, inStation);
		for (const st of this.stations()) {
			if (!st.deck && this.stationReady(st) && !this.jobExists(`deck:${st.id}`)) {
				this.enqueue(`deck:${st.id}`, "deck", { stationId: st.id }, 3);
			}
		}
		if (
			Object.entries(activity).some(
				([k, v]) => activityBefore[k] === undefined || v - activityBefore[k]! >= MINUTE_MS,
			)
		)
			this.kvSet("deck_activity", activity);

		// Housekeeping on a slow clock.
		if (this.now() - s.lastPlaylistsAt > 12 * HOUR_MS)
			this.enqueue("playlists", "playlists", {}, 4);
		if (this.kvGet("onboarded") && this.now() - s.lastLikedAt > LIKED_EVERY_MS) {
			this.enqueue("import:liked", "import", { source: "liked", offset: 0 }, 6);
		}
		this.setSyncState(s);
		return true;
	}

	private async readRecent(client: SpotifyClient, s: SyncState): Promise<RecentPlay[]> {
		const startedAt = this.now();
		let page: Awaited<ReturnType<SpotifyClient["recentlyPlayed"]>>;
		try {
			page = await client.recentlyPlayed();
		} catch (err) {
			this.noteReadFailure("/me/player/recently-played", startedAt);
			this.kvSet("history_retry_at", this.now() + 15_000);
			throw err;
		}
		if (this.kvGet("history_due")) this.kvDel("history_due");
		for (const key of ["history_due_at", "history_retry_at", "history_failed_at"])
			if (this.kvGet(key) !== null) this.kvDel(key);
		s.lastRecentAt = this.now();
		this.kvSet("history_checked_at", this.now());
		const plays = this.recordPlays(page?.items ?? [], s);
		this.takeBackQueuedSkips(plays);
		return plays;
	}

	/** Make memory current before planning: read recently-played unless just read. */
	private async freshenMemory(client: SpotifyClient, force = false): Promise<void> {
		const s = this.syncState();
		if (!force && this.now() - s.lastRecentAt < 60_000) return;
		const plays = await this.readRecent(client, s);
		this.setSyncState(s);
		if (plays.length === 0) return;
		this.settleCarried(plays);
		for (const st of this.stations()) {
			const deck = this.deckOf(st);
			const uri = this.deckUri(st);
			if (!deck || !uri) continue;
			const r = applyPlays(deck, plays, uri);
			if (r.played.length > 0 || r.unskipped.length > 0 || r.waiting.length > 0) {
				for (const id of r.unskipped) this.undoBooking(st.id, deck, id);
				this.saveDeck(st.id, r.deck);
			}
		}
	}

	/**
	 * A deck can be rewritten while some of its songs are still waiting for
	 * their play to show up (the skip grace). Those waits outlive the deck.
	 */
	private carryPasses(stationId: number, deck: Deck): PendingSkip[] {
		const waiting = deck.items
			.filter((it) => it.state === "passed")
			.map(
				(it): PendingSkip => ({
					id: it.id,
					st: stationId,
					at: it.at ?? this.now(),
					since: it.from,
					seen: it.seen === true,
					...(it.unless ? { unless: it.unless } : {}),
				}),
			);
		if (waiting.length > 0) {
			const list = this.kvGet<PendingSkip[]>("pending_skips") ?? [];
			this.kvSet("pending_skips", [...list, ...waiting].slice(-500));
		}
		return waiting;
	}

	/**
	 * The deck they were carried from is back: its waiting skips are its own
	 * again. One settled in the meantime is over there too, or it counted twice.
	 */
	private takeBackPasses(deck: Deck, carried: PendingSkip[]): Deck {
		if (carried.length === 0) return deck;
		const key = (e: PendingSkip) => `${e.st}/${e.id}/${e.at}`;
		const mine = new Map(carried.map((e) => [key(e), e]));
		const list = this.kvGet<PendingSkip[]>("pending_skips") ?? [];
		const open = new Set(list.map(key));
		this.kvSet(
			"pending_skips",
			list.filter((e) => !mine.has(key(e))),
		);
		const settled = new Map(
			carried.filter((e) => !open.has(key(e))).map((e) => [e.id, e.at] as const),
		);
		return {
			...deck,
			items: deck.items.map((it) =>
				it.state === "passed" && settled.has(it.id)
					? { ...it, state: "skipped" as const, booked: settled.get(it.id) }
					: it,
			),
		};
	}

	/**
	 * A song playing in a station's playlist that is not in the deck version we
	 * know (Spotify can carry on with an order it loaded before a rewrite) is
	 * watched on its own: when another song takes over in the same playlist, it
	 * was left — an early skip unless its play shows up within the grace.
	 */
	/**
	 * A song true-shuffle did not choose for this moment comes up in a station:
	 * turned down, or heard in the last 24 h and there only because a player
	 * holds an older version of the playlist or restarts a continued one from
	 * the top (its front keeps songs heard today when a small station has
	 * nothing else). Move on at once — and never count that as the listener's
	 * skip. A song turned down goes whenever it is seen; any other song only
	 * within its first 30 s (after that its play counts anyway). A song the
	 * listener picks inside the current version is left alone.
	 */
	/**
	 * The play of this song running now is the one an unattributed "Nie
	 * wieder" of it found running (see spareRunningPlay): it runs out. That is
	 * the saved queue's entry noted then, still current; or, without one, a play
	 * that began no later than the note. When that play's start is not known,
	 * it is not moved either ("bei nicht sicher zuordenbarer Wiedergabe kein
	 * automatisches Next"). A play begun after the note is a future one: the
	 * note has done its part and goes.
	 */
	private spared(trackId: TrackId): boolean {
		return this.spareNotes().some((n) => n.id === trackId);
	}

	private async guardStation(
		client: SpotifyClient,
		obs: PlayerObservation | null,
		at: InStation | null,
	): Promise<void> {
		// A guest's music is theirs: true-shuffle only listens, never steers.
		if (!obs?.isPlaying || !obs.trackId || !at || this.inGuest(this.now())) return;
		const last = this.kvGet<{ id: TrackId; at: number }>("guard_try");
		if (last && last.id === obs.trackId && this.now() - last.at < MINUTE_MS) return;
		const st = this.stationRow(at.st);
		const deck = st ? this.deckOf(st) : null;
		if (!st || !deck) return;
		const m = this.memory(obs.trackId);
		// Turned down — unless the rating came while this very play already ran
		// and was not given on it (see spareRunningPlay): that play runs out.
		const rejected = m.thumb === -1 && !this.spared(obs.trackId);
		if (this.savedSession(st.id) && !rejected) return;
		if (!rejected && obs.progressMs >= 30_000) return;
		const heardToday = m.lastPlayedAt !== null && this.now() - m.lastPlayedAt < RECENT_GUARD_MS;
		let to: number | null = null;
		let why: string;
		if (rejected) why = "abgelehnt";
		else if (heardToday && at.index === null && formerNow(deck, this.now()).has(obs.trackId))
			why = "heute schon gehört";
		else if (
			heardToday &&
			at.index !== null &&
			deck.continued === true &&
			deck.heldAt != null &&
			at.index < deck.heldAt
		) {
			const banned = this.bans(st.id);
			const from = at.index;
			to = deck.items.findIndex((it, i) => {
				if (i <= from || it.state !== "pending") return false;
				const mm = this.memory(it.id);
				return !isBlocked(mm, banned) && !coolingDown(mm, this.now());
			});
			if (to < 0) return;
			why = "heute schon gehört, von oben gestartet";
		} else return;
		this.kvSet("guard_try", { id: obs.trackId, at: this.now() });
		try {
			if (to === null) await client.next();
			else
				await client.play({
					contextUri: at.uri,
					position: to,
					deviceId: this.kvGet<PlayerSnapshot>("player")?.device?.id ?? undefined,
				});
		} catch {
			return; // a restricted device: nothing we can do from here
		}
		const label = this.describe(obs.trackId);
		this.kvSet("moved", { id: obs.trackId, at: this.now(), why, station: st.name, label });
		this.kvSet("player_stale", 1);
		this.log(
			"info",
			"guard",
			`„${st.name}“: ${this.describe(obs.trackId)} übersprungen (${why})${to === null ? "" : `, weiter bei Nr. ${to + 1}`}`,
		);
		// Our move, not the listener's: nothing is inferred from it.
		deck.lastTrackId = null;
		deck.lastPlaying = false;
		// Started at a place of this version: whatever order it had is gone.
		if (to !== null) {
			delete deck.strayedUntil;
			deck.inOrder = true;
		}
		this.saveDeck(st.id, deck);
		if (this.kvGet<{ id: TrackId }>("watch")?.id === obs.trackId) this.kvDel("watch");
	}

	private watchCurrent(obs: PlayerObservation | null, inStation: InStation | null): void {
		const watch = this.kvGet<{ id: TrackId; st: number; uri: string; since: number }>("watch");
		const cur = obs?.trackId ?? null;
		if (watch && cur && cur !== watch.id && obs?.contextUri === watch.uri && obs.isPlaying) {
			const list = this.kvGet<PendingSkip[]>("pending_skips") ?? [];
			list.push({ id: watch.id, st: watch.st, at: this.now(), since: watch.since, seen: true });
			this.kvSet("pending_skips", list.slice(-500));
		}
		if (inStation && cur && !inStation.inDeck && obs?.isPlaying) {
			if (watch?.id !== cur)
				this.kvSet("watch", { id: cur, st: inStation.st, uri: inStation.uri, since: this.now() });
		} else if (watch && (cur !== watch.id || obs?.contextUri !== watch.uri || !obs?.isPlaying)) {
			// Moved on, or paused: a paused song Spotify later replaces was not skipped.
			this.kvDel("watch");
		}
	}

	private settleCarried(plays: RecentPlay[]): void {
		const list = this.kvGet<PendingSkip[]>("pending_skips");
		if (!list || list.length === 0) return;
		const keep: typeof list = [];
		for (const e of list) {
			// A guest's play of the song later on takes nothing back from the
			// owner; the guest's play across the end of guest time does for a
			// skip seen during it — that was its own leaving.
			if (
				plays.some(
					(p) => p.trackId === e.id && (!p.ignored || (p.from !== undefined && e.at >= p.from)),
				)
			)
				continue; // it was a play after all
			// The song before it ran to its end: it never played.
			const u = e.unless;
			if (u && this.heardBetween(u.id, u.from, u.to)) continue;
			// …or its play was read in an earlier round than this one.
			const since = (e.since ?? e.at) - SKIP_GRACE_MS;
			const heard = this.db.first(
				`SELECT 1 FROM plays WHERE played_at >= ? AND track_id = ? AND ignored = 0 LIMIT 1`,
				since,
				e.id,
			);
			if (heard || this.guestLastRan(e.id, since, e.at)) continue;
			if (this.now() - e.at < SKIP_GRACE_MS) {
				keep.push(e);
				continue;
			}
			const st = this.stationRow(e.st);
			if (!st) continue;
			const booked = this.bookEarlySkip(st, e.id, this.rulesOf(st), e.at, e.seen === true, e.since);
			if (booked && e.unless)
				this.noteQueuedSkip({ st: st.id, id: e.id, at: e.at, unless: e.unless });
		}
		if (keep.length !== list.length) this.kvSet("pending_skips", keep);
	}

	/**
	 * A skip booked with a condition (`DeckItem.unless`) outlives its deck: the
	 * play that lifts it may reach recently-played late, also after a stop.
	 */
	private noteQueuedSkip(e: QueuedSkip): void {
		const list = this.kvGet<QueuedSkip[]>("queued_skips") ?? [];
		list.push(e);
		this.kvSet("queued_skips", list.slice(-500));
	}

	/** Plays just read that lift a booked skip's condition: that skip goes. */
	private takeBackQueuedSkips(plays: RecentPlay[]): void {
		if (plays.length === 0) return;
		const list = this.kvGet<QueuedSkip[]>("queued_skips");
		if (!list || list.length === 0) return;
		const keep: QueuedSkip[] = [];
		for (const e of list) {
			const u = e.unless;
			if (this.now() > u.to + LATE_PLAY_WINDOW_MS) continue;
			if (!plays.some((p) => p.trackId === u.id && p.playedAt >= u.from && p.playedAt <= u.to)) {
				keep.push(e);
				continue;
			}
			// Only that booking: a later skip of the song stays, and one never
			// booked (guest time) takes nothing else back.
			if (!this.undoBookingAt(e.st, e.id, e.at)) continue;
			this.log(
				"info",
				"skip",
				`Zurückgenommen: ${this.describe(e.id)} lief nicht, davor kam ein Song aus der Warteschlange`,
			);
		}
		if (keep.length !== list.length) this.kvSet("queued_skips", keep);
	}

	/** A play of the song stamped in that time, read now or before. */
	private heardBetween(id: TrackId, from: number, to: number): boolean {
		return (
			this.db.first(
				`SELECT 1 FROM plays WHERE played_at >= ? AND played_at <= ? AND track_id = ? LIMIT 1`,
				from,
				to,
				id,
			) !== null
		);
	}

	private handleSyncError(err: unknown): void {
		if (err instanceof SpotifyError) {
			if (err.kind === "budget") return;
			if (err.kind === "rate" || err.kind === "quota") {
				if (!err.scope) this.setBackoff(err.retryAfterMs, err.kind);
				return;
			}
			if (err.kind === "auth" || err.kind === "auth_config") {
				if (err.kind === "auth") this.markAuthLost();
				return;
			}
		}
		this.log(
			"warn",
			"sync",
			`Abgleich fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	private guestPeriods(): GuestPeriod[] {
		return this.kvGet<GuestPeriod[]>("guest") ?? [];
	}

	/** A guest time ended and no look has shown a song since: listings after it wait. */
	private guestUndecided(at: number): boolean {
		const p = this.guestPeriods().at(-1);
		return !!p && p.last === undefined && at > p.to && this.now() - p.to < GUEST_DECIDE_MS;
	}

	private inGuest(at: number): boolean {
		return this.guestPeriods().some((p) => at >= p.from && at < p.to);
	}

	/**
	 * Was this play the guest's? Spotify stamps a play when it ends: one that
	 * ended in guest time was (also the song already running when guest mode
	 * came on). The one play on the player when it ended, running or paused,
	 * is the guest's unless looks saw the owner play 30 s or more of it after
	 * (GuestLast). Not seen: a play that can have begun before the end — after
	 * the play before it ended, and no earlier than its length allows — or the
	 * song seen playing when guest mode went off by hand.
	 */
	private guestPlay(
		id: TrackId,
		at: number,
		durationMs: number,
		before: () => number,
	): { ignored: boolean; from?: number } {
		const periods = this.guestPeriods();
		let listed = false;
		let from: number | undefined;
		const hit = periods.some((p) => {
			if (at > p.from && at <= p.to) return true;
			if (at <= p.to) return false;
			// No look has shown a song since the end, and the listings waited as long
			// as they may: the first one listed after the end may have been paused
			// across it — the guest's.
			if (
				p.last === undefined &&
				!p.firstTaken &&
				at - p.to < GUEST_FOLLOW_MS &&
				// A later guest time began before this listing: it is that one's (1.4.4).
				!periods.some((q) => q.from >= p.to && q.from < at)
			) {
				p.firstTaken = true;
				listed = true;
				return true;
			}
			const g = p.last;
			if (g) {
				if (
					g.id === id &&
					!g.listed &&
					at >= g.start &&
					at <= this.guestLastEnd(p, g) + MINUTE_MS
				) {
					g.listed = true;
					listed = true;
					// Listed after the end: it was the play across it.
					if (g.gapTo !== undefined) g.gapTaken = true;
					if (g.owner >= 30_000) return false;
					from = g.start;
					return true;
				}
				// Plays no look saw, over before the first one seen after the end:
				// the first listed of them may have been the guest's, paused across
				// the end; the ones after it began after it, the owner's.
				if (g.gapTo !== undefined && !g.gapTaken && id !== g.next && at <= g.gapTo + 10_000) {
					g.gapTaken = true;
					listed = true;
					return true;
				}
				// None of them listed: the first one seen after the end may itself
				// have been the guest's, paused across the end and played on later —
				// the guest's, unless looks saw the owner hear 30 s or more of it.
				if (
					g.next === id &&
					g.nextStart !== undefined &&
					!g.gapTaken &&
					at >= g.nextStart &&
					at <= (g.nextOver ?? p.to + GUEST_FOLLOW_MS) + MINUTE_MS &&
					(g.nextOwner ?? 0) < 30_000
				) {
					g.gapTaken = true;
					listed = true;
					return true;
				}
				// Looks saw the owner hear 30 s or more of it: the owner's.
				if (
					g.next === id &&
					g.nextStart !== undefined &&
					at >= g.nextStart &&
					(g.nextOwner ?? 0) >= 30_000
				)
					return false;
				// Looks saw the one play across the end: every other one is the owner's.
				if (g.only) return false;
			}
			if (at - durationMs >= p.to) return false;
			if (p.tail !== undefined) return p.tail === id;
			return Math.max(at - durationMs, before()) < p.to;
		});
		if (listed) this.kvSet("guest", periods);
		return hit ? { ignored: true, ...(from !== undefined ? { from } : {}) } : { ignored: false };
	}

	/**
	 * The guest's play across the end, listed since then, was the one left at
	 * `leftAt`: it ran, the owner skipped nothing.
	 */
	private guestLastRan(id: TrackId, since: number, leftAt: number): boolean {
		return this.guestPeriods().some((p) => {
			const g = p.last;
			if (!g?.listed || g.id !== id || leftAt < g.start) return false;
			return (
				this.db.first(
					`SELECT 1 FROM plays WHERE track_id = ? AND ignored = 1 AND played_at >= ? AND played_at >= ? AND played_at <= ? LIMIT 1`,
					id,
					since,
					g.start,
					this.guestLastEnd(p, g) + MINUTE_MS,
				) !== null
			);
		});
	}

	/** The guest's last play while looks still follow it. */
	private guestLastOpen(): { id: TrackId; to: number } | null {
		const p = this.guestPeriods().at(-1);
		const now = this.now();
		if (!p?.last || p.last.over !== null || now < p.to || now - p.to > GUEST_FOLLOW_MS) return null;
		return { id: p.last.id, to: p.to };
	}

	/** The first play seen after the end, which may be the guest's, while looks still follow it. */
	private guestNextOpen(): { id: TrackId; to: number } | null {
		const p = this.guestPeriods().at(-1);
		const g = p?.last;
		const now = this.now();
		if (!p || !g?.next || g.nextOver !== null || now - p.to > GUEST_FOLLOW_MS) return null;
		return { id: g.next, to: p.to };
	}

	/** Until when a listing can be the guest's last play: over, or followed for two days. */
	private guestLastEnd(p: GuestPeriod, g: GuestLast): number {
		return g.over ?? p.to + GUEST_FOLLOW_MS;
	}

	/**
	 * At each look after a guest time: the one play on the player when it
	 * ended, followed until a look no longer shows it. Of what looks saw it
	 * play (HeardSong), the part after the end is the owner's; the part a look
	 * gap spans across the end counts as the guest's.
	 */
	private noteGuestLast(
		h: { before: HeardSong | null; over: HeardSong | null; cur: HeardSong | null },
		seen: boolean,
		lookBefore: number,
		prev: PlayerObservation | null,
	): void {
		const now = this.now();
		const periods = this.guestPeriods();
		const p = periods.at(-1);
		// No song to see says nothing: wait for a look that shows one.
		if (!p || now < p.to || now - p.to > GUEST_FOLLOW_MS || !seen) return;
		const { before, over, cur } = h;
		const samePlay = (a: HeardSong | null, b: { id: TrackId; start: number } | null) =>
			a !== null && b !== null && a.id === b.id && a.start === b.start;
		if (p.last === undefined) {
			let last: GuestLast | null = null;
			if (cur && before && before.at <= p.to && samePlay(cur, before)) {
				// The play seen before the end goes on: it is the only one across it.
				// Seen paused as it was at the look before (not stored again): it
				// moved only after that look.
				const stillPaused =
					prev !== null &&
					!prev.isPlaying &&
					!before.playing &&
					prev.trackId === before.id &&
					prev.progressMs === before.progress;
				const saw =
					stillPaused && lookBefore > before.at && lookBefore <= p.to ? lookBefore : before.at;
				const guest =
					before.listened + Math.min(cur.listened - before.listened, Math.max(0, p.to - saw));
				last = {
					id: cur.id,
					start: cur.start,
					guest,
					owner: cur.listened - guest,
					over: null,
					only: true,
				};
			} else if (cur && !samePlay(cur, before) && (cur.start < p.to || !cur.playing)) {
				// First seen after the end, but begun before it — or paused, so it may
				// have been: what looks see play on is the owner's.
				last = { id: cur.id, start: cur.start, guest: cur.listened, owner: 0, over: null };
				// Surely begun before: no further in than the time since the look
				// before allows (a seek would fake an early start).
				const sought = lookBefore <= 0 || cur.progress > now - lookBefore + 2_000;
				if (cur.start < p.to && !sought) last.only = true;
				// Not surely across the end: a play no look saw before it (an earlier
				// play of the same song, too) may have been — the first one listed.
				else last.gapTo = cur.start;
			} else if (over && before && before.at <= p.to) {
				// Seen before the end, over by now: only a run to its end tells how long after.
				const ranOut = over.listened > before.listened;
				const end = before.at + before.durationMs - before.progress;
				const owner = ranOut ? Math.max(0, end - Math.max(p.to, before.at)) : 0;
				last = { id: over.id, start: over.start, guest: over.listened - owner, owner, over: now };
				// Not run out: plays no look saw may lie between it and the first one
				// seen after the end, and one of them may have been paused across it.
				if (!ranOut && cur && cur.start > p.to) {
					last.gapTo = cur.start;
					last.next = cur.id;
					last.nextStart = cur.start;
					last.nextGuest = cur.listened;
					last.nextOwner = 0;
					last.nextOver = null;
				}
			}
			p.last = last;
			this.kvSet("guest", periods);
			return;
		}
		const g = p.last;
		if (g && g.next !== undefined && g.nextStart !== undefined && g.nextOver === null) {
			const n = { id: g.next, start: g.nextStart };
			if (samePlay(cur, n)) g.nextOwner = Math.max(0, cur!.listened - (g.nextGuest ?? 0));
			else {
				if (samePlay(over, n)) g.nextOwner = Math.max(0, over!.listened - (g.nextGuest ?? 0));
				g.nextOver = now;
			}
			this.kvSet("guest", periods);
		}
		if (!g || g.over !== null) return;
		if (samePlay(cur, g)) {
			const owner = Math.max(0, cur!.listened - g.guest);
			if (owner === g.owner) return;
			g.owner = owner;
		} else {
			if (samePlay(over, g)) g.owner = Math.max(0, over!.listened - g.guest);
			g.over = now;
		}
		this.kvSet("guest", periods);
	}

	/**
	 * At each look: the play the player shows and how much of it looks saw
	 * play; and the play just over — with the rest of it when it was seen
	 * playing and the next one began right at its end (it ran out).
	 */
	private noteHeardSong(
		obs: PlayerObservation | null,
		lookBefore: number,
		track: PackedTrack | null,
	): {
		before: HeardSong | null;
		over: HeardSong | null;
		cur: HeardSong | null;
	} {
		const before = this.kvGet<HeardSong>("heard_song");
		// A private session: its own record counts what plays (private_song).
		if (this.inPrivateNow()) {
			if (before) this.kvDel("heard_song");
			return { before: null, over: null, cur: null };
		}
		// No song to see says nothing about it: it may still play.
		if (!obs?.trackId || obs.durationMs <= 0) return { before, over: null, cur: before };
		const now = this.now();
		// The same song, not begun again: a pause the looks did not see, or one
		// played again from where it was, is one play to them — never split, so
		// what they saw of it is never lost or given to someone else.
		// Played again after its end: seen playing at the look before (no look
		// between that showed no player or it paused), it would have ended since,
		// and it is not as far in as the time since that end — another play.
		const again =
			before !== null &&
			obs.trackId === before.id &&
			before.playing &&
			obs.isPlaying &&
			lookBefore <= before.at &&
			now - (before.at + before.durationMs - before.progress) > obs.progressMs + 5_000;
		const same =
			before !== null &&
			obs.trackId === before.id &&
			!again &&
			!(obs.isPlaying && obs.progressMs + 5_000 < before.progress);
		let over: HeardSong | null = null;
		if (before && !same) {
			over = { ...before };
			const end = before.at + before.durationMs - before.progress;
			// The next one playing, or held at its very start.
			const next = obs.isPlaying || obs.progressMs <= DIRECT_MS;
			if (before.playing && next && Math.abs(obs.at - obs.progressMs - end) <= DIRECT_MS) {
				over.listened += Math.max(0, before.durationMs - before.progress);
				over.ranOut = true;
			}
		}
		const cur: HeardSong =
			before && same
				? {
						...before,
						listened:
							before.listened +
							Math.max(0, Math.min(obs.progressMs - before.progress, now - before.at)),
						progress: obs.progressMs,
						at: now,
						playing: obs.isPlaying,
					}
				: {
						id: obs.trackId,
						start: obs.at - obs.progressMs,
						listened: this.firstHeard(obs, lookBefore),
						progress: obs.progressMs,
						at: now,
						playing: obs.isPlaying,
						durationMs: obs.durationMs,
						contextUri: obs.contextUri,
						track,
					};
		// A paused song seen again as it was: nothing new to store.
		const unchanged =
			before !== null &&
			same &&
			!obs.isPlaying &&
			!before.playing &&
			obs.progressMs === before.progress;
		if (!unchanged) this.kvSet("heard_song", cur);
		return { before, over, cur: unchanged ? before : cur };
	}

	/**
	 * A song first seen: its position, but no more than the time since the
	 * look before; further in than that, it was sought there, and nothing
	 * counts. (A seek within that time cannot be told from listening.)
	 */
	private firstHeard(obs: PlayerObservation, lookBefore: number): number {
		const since = lookBefore > 0 ? obs.at - lookBefore : obs.progressMs;
		return obs.progressMs > since + 2_000 ? 0 : Math.max(0, Math.min(obs.progressMs, since));
	}

	/** Any guest time between `from` and `to`? */
	private inGuestDuring(from: number, to: number): boolean {
		return this.guestPeriods().some((p) => p.from <= to && p.to > from);
	}

	/**
	 * A private session in Spotify: its plays may never reach recently-played,
	 * so a song left then cannot be told from one heard. From the look before
	 * the first one that saw it to the first one that no longer does.
	 */
	private notePrivate(now: boolean | null, lookBefore: number, playing: boolean): void {
		// No player to see (Spotify answered 204): nothing changes.
		if (now === null) return;
		const list = this.kvGet<PrivatePeriod[]>("private") ?? [];
		const last = list[list.length - 1];
		// One not seen for six hours ended then, whatever comes next.
		if (last && last.to === null && privateEnd(last, this.now()) < this.now())
			last.to = privateEnd(last, this.now());
		const open = last !== undefined && last.to === null;
		if (now && open) {
			// Refreshed every few minutes: it only has to outlast six hours.
			if (!playing || this.now() - (last!.seen ?? last!.from) < 5 * MINUTE_MS) return;
			last!.seen = this.now();
		} else if (now && playing)
			list.push({ from: lookBefore > 0 ? lookBefore : this.now(), to: null, seen: this.now() });
		else if (now) return;
		else if (open) last!.to = this.now();
		else return;
		this.kvSet(
			"private",
			list.filter((p) => p.to === null || p.to > this.now() - 2 * DAY_MS).slice(-50),
		);
	}

	private inPrivateDuring(from: number, to: number): boolean {
		const list = this.kvGet<PrivatePeriod[]>("private");
		return (list ?? []).some((p) => p.from <= to && privateEnd(p, this.now()) > from);
	}

	private inPrivateNow(): boolean {
		const last = this.kvGet<PrivatePeriod[]>("private")?.at(-1);
		return last !== undefined && privateEnd(last, this.now()) >= this.now();
	}

	/** A private session on, or seen within the last week: the next may begin any time. */
	private privateLately(): boolean {
		const last = this.kvGet<PrivatePeriod[]>("private")?.at(-1);
		return last !== undefined && this.now() - privateEnd(last, this.now()) < 7 * DAY_MS;
	}

	/**
	 * A song played in a private session counts as heard exactly when looks
	 * saw it play 30 s or more: the time it moved on between them, not how far
	 * it got (a seek is not listening). Kept per song, so it counts once it is
	 * over — also when the session ended meanwhile.
	 */
	private notePrivateSong(
		obs: PlayerObservation | null,
		track: PackedTrack | null,
		lookBefore: number,
	): SeenPlay | null {
		const rec = this.kvGet<PrivateSong>("private_song");
		const cur = obs?.trackId ? obs : null;
		// The same song, not begun again.
		const same =
			rec !== null &&
			cur !== null &&
			cur.trackId === rec.id &&
			!(cur.isPlaying && cur.progressMs + 5_000 < rec.progress);
		let out: SeenPlay | null = null;
		// No player to see says nothing about the song: it may still play.
		if (rec && !same && cur !== null) {
			out = this.privatePlay(rec);
			this.kvDel("private_song");
		}
		if (cur?.trackId && track && cur.durationMs > 0 && this.inPrivateNow()) {
			const now = this.now();
			// Heard since the look before: no more than the time that passed.
			const since = same ? now - rec!.at : lookBefore > 0 ? now - lookBefore : cur.progressMs;
			const moved = same ? cur.progressMs - rec!.progress : cur.progressMs;
			// A new song further in than the time since the look before allows was
			// sought there: only what later looks see it play counts.
			const sought = !same && moved > since + 2_000;
			const start = same ? rec!.start : cur.at - cur.progressMs;
			// Where it ends if it plays on from now: later after every pause.
			const end = cur.at + cur.durationMs - cur.progressMs;
			this.kvSet("private_song", {
				id: cur.trackId,
				start,
				end,
				listened: (same ? rec!.listened : 0) + (sought ? 0 : Math.max(0, Math.min(moved, since))),
				progress: cur.progressMs,
				at: now,
				contextUri: cur.contextUri,
				track,
			} satisfies PrivateSong);
		}
		return out;
	}

	private privatePlay(rec: PrivateSong): SeenPlay | null {
		if (rec.listened < 30_000) return null;
		const at = Math.min(rec.end, this.now());
		if (this.inGuest(at) || this.inGuestDuring(rec.start, at)) return null;
		return {
			id: rec.id,
			at,
			start: rec.start,
			end: rec.end,
			contextUri: rec.contextUri,
			track: rec.track,
			origin: "private",
		};
	}

	/**
	 * Starting a station replaces what the player shows: a song heard 30 s or
	 * more is kept out of the new plan, else it may come right back. It counts
	 * as heard when Spotify lists it (in a private session: by the looks).
	 */
	private shownHeardSong(): TrackId | null {
		const rec = this.kvGet<PrivateSong>("private_song");
		if (rec && rec.listened >= 30_000) return rec.id;
		const snap = this.kvGet<PlayerSnapshot>("player");
		const o = snap?.obs;
		// The look play() just made (an unchanged picture is not stored again).
		const fresh = this.now() - Math.max(snap?.at ?? 0, this.lastLookAt) <= MINUTE_MS;
		if (o?.trackId && o.progressMs >= 30_000 && fresh) return o.trackId;
		// No player in sight (the device went to sleep): the song looks saw last,
		// 30 s or more, is the one the start replaces.
		const heard = this.kvGet<HeardSong>("heard_song");
		return !o?.trackId && heard && heard.listened >= 30_000 ? heard.id : null;
	}

	/**
	 * The start worked and replaced a song looks saw play 30 s or more: it
	 * counts when Spotify lists it, and if Spotify does not within the grace,
	 * from here. In a private session the looks count it.
	 */
	private noteShownPending(id: TrackId | null): void {
		const rec = this.kvGet<HeardSong>("heard_song");
		const snap = this.kvGet<PlayerSnapshot>("player");
		if (!id || rec?.id !== id || rec.listened < 30_000) return;
		const track = rec.track ?? (snap?.obs?.trackId === id ? snap.track : null);
		if (!track) return;
		if (this.kvGet<PrivateSong>("private_song")?.id === id) return;
		this.addNote({
			id,
			by: "app",
			start: rec.start,
			at: this.now(),
			durationMs: rec.durationMs,
			contextUri: rec.contextUri ?? snap?.obs?.contextUri ?? null,
			track,
			until: this.now() + SKIP_GRACE_MS,
		});
	}

	/**
	 * A play looks saw 30 s or more, left before its end — for another context
	 * (a start in Spotify itself: another album, another playlist), or another
	 * song: like a start from the app, it counts when Spotify lists it, and
	 * else from here.
	 */
	private noteLeftEarly(
		h: { over: HeardSong | null; cur: HeardSong | null },
		shown: PlayerSnapshot | null,
	): void {
		const { over, cur } = h;
		if (!over || !cur || over.ranOut || over.listened < 30_000) return;
		// The same song again: one play or two, the looks cannot tell.
		if (cur.id === over.id) return;
		// Its track as the look that first saw it read it (a look without a
		// player since then changes nothing).
		const track = over.track ?? (shown?.obs?.trackId === over.id ? shown.track : null);
		if (!track) return;
		const now = this.now();
		// Left after the last look that saw it, and — seen playing — no later
		// than its own end; the new song began no earlier than that.
		const latest = over.playing ? over.at + over.durationMs - over.progress : now;
		this.addNote({
			id: over.id,
			by: (cur.contextUri ?? null) === (over.contextUri ?? null) ? "leave" : "start",
			seen: over.at,
			start: over.start,
			at: Math.max(over.at, Math.min(now, cur.start, latest)),
			durationMs: over.durationMs,
			contextUri: over.contextUri ?? null,
			track,
			until: now + SKIP_GRACE_MS,
		});
	}

	/** One note per play. */
	private addNote(e: ShownPending): void {
		const notes = this.shownNotes();
		if (notes.some((x) => x.id === e.id && x.start === e.start)) return;
		notes.push(e);
		this.kvSet("shown_pending", notes.slice(-20));
	}

	private shownNotes(): ShownPending[] {
		const v = this.kvGet<ShownPending[] | ShownPending>("shown_pending");
		if (!v) return [];
		// Kept as one note before: its play began at most a day before.
		return Array.isArray(v)
			? v
			: [{ ...v, start: (v as Partial<ShownPending>).start ?? v.at - DAY_MS }];
	}

	/** Not listed within the grace: each replaced song counts from its note. */
	private settleShownPending(): RecentPlay[] {
		const notes = this.shownNotes();
		const now = this.now();
		if (!notes.some((e) => now >= e.until)) return [];
		const left = notes.filter((e) => now < e.until);
		if (left.length > 0) this.kvSet("shown_pending", left);
		else this.kvDel("shown_pending");
		// Spotify has listed replaced songs lately: one it did not list was not
		// heard 30 s by its count (a seek, say) — better missed than made up.
		const listed = this.kvGet<number>("replaced_listed");
		if (listed !== null && now - listed < 30 * DAY_MS) return [];
		const out: RecentPlay[] = [];
		for (const e of notes) {
			if (now < e.until || this.guestNote(e)) continue;
			// Left between the last look that saw it and the next look: a song
			// listed since then began after it ended, 30 s or more before its own
			// listing — the earliest one bounds when it was left.
			let at = e.at;
			if (e.seen !== undefined) {
				const next = this.db.first<{ at: number | null }>(
					`SELECT MIN(played_at) AS at FROM plays WHERE played_at > ? AND track_id != ?`,
					e.seen,
					e.id,
				)?.at;
				if (next != null) at = Math.max(e.seen, Math.min(at, next - 30_000));
			}
			// Whenever Spotify may list it later (paused for hours: its stamp may be
			// old), it is this play.
			const r = this.recordSeenPlay({
				id: e.id,
				at,
				start: e.start,
				// Heard 30 s or more: its listing is stamped no earlier than that
				// after it began (one before is the play before it).
				after: e.start + 20_000,
				end: Math.max(at, e.at),
				contextUri: e.contextUri,
				track: e.track,
				origin: "settled",
				// Replaced or left: over, no later end for a pause to delay.
				open: false,
			});
			if (!r) continue;
			out.push(r);
			this.log(
				"info",
				"replaced",
				`„${e.track[1]}“ zählt ohne Spotifys Meldung (${e.by === "leave" ? "weitergesprungen" : e.by === "start" ? "in Spotify ersetzt" : "ersetzt"})`,
			);
		}
		return out;
	}

	/** A replaced song the guest played: in guest time, or across its end unless the owner heard it. */
	private guestNote(e: ShownPending): boolean {
		if (this.inGuest(e.at)) return true;
		for (const p of this.guestPeriods()) {
			const g = p.last;
			if (g && g.id === e.id && g.start === e.start) return g.owner < 30_000;
			if (g && g.next === e.id && g.nextStart === e.start)
				return !g.gapTaken && (g.nextOwner ?? 0) < 30_000;
		}
		return this.inGuestDuring(e.start, e.at);
	}

	/**
	 * Count a play seen in a private session, unless Spotify listed it after
	 * all; and when it lists it later, do not count it again.
	 */
	private recordSeenPlay(e: SeenPlay): RecentPlay | null {
		// It was over by now (paused on the way, later than it would have been).
		// Before its start, a listing is the play before (RT24-02).
		const from = e.after ?? e.start - MINUTE_MS;
		const anchor = Math.max(e.end, this.now());
		const to = anchor + MINUTE_MS;
		// A play still on when counted may end minutes later after a pause, and
		// Spotify stamps it then: in its own context that listing is still this
		// play. A play that was over has no later end to wait for.
		const durationMs = e.track[5];
		const open = e.open ?? !(durationMs > 0 && e.start + durationMs - e.end <= 5_000);
		const until = open
			? Math.max(anchor + SAME_PLAY_SLACK_MS, (e.expectedEnd ?? anchor) + END_SLACK_MS)
			: to;
		const entry: SeenEntry = {
			id: e.id,
			from,
			to,
			at: e.at,
			ctx: e.contextUri,
			until,
			...(e.ignored ? { ignored: true } : {}),
		};
		const listed = this.db.all<{ played_at: number; context_uri: string | null }>(
			`SELECT played_at, context_uri FROM plays WHERE played_at >= ? AND played_at <= ? AND track_id = ?`,
			from,
			until,
			e.id,
		);
		if (listed.some((r) => this.isSeenListing(entry, e.id, r.played_at, r.context_uri)))
			return null;
		const st = e.contextUri
			? this.stations().find((x) => this.deckUri(x) === e.contextUri)
			: undefined;
		this.db.run(
			`INSERT OR IGNORE INTO plays (played_at, track_id, context_uri, station_id, ignored, meta, lane, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			e.at,
			e.id,
			e.contextUri,
			st?.id ?? null,
			e.ignored ? 1 : 0,
			JSON.stringify(e.track),
			!e.ignored && st && e.contextUri === this.deckUri(st)
				? this.laneFor(st.id, e.id, e.at)
				: null,
			e.origin,
		);
		const seen = (this.kvGet<SeenEntry[]>("seen_plays") ?? []).filter(
			(x) => Math.max(x.to, x.until ?? 0) > this.now() - LATE_PLAY_WINDOW_MS,
		);
		seen.push(entry);
		this.kvSet("seen_plays", keepSeen(seen));
		// A guest's play: stored marked, so its later listing is not a second row; nothing learned.
		if (e.ignored) return null;
		this.noteHeard(st?.id, e.id);
		const before = this.memory(e.id);
		this.livePlay(e.id, e.at);
		this.countRound(e.id, before, e.at);
		this.noteDiscoveryHeard(e.id);
		this.dirtyDecksHolding(e.id, st?.id ?? null);
		return { trackId: e.id, playedAt: e.at, contextUri: e.contextUri };
	}

	/**
	 * Whether Spotify's listing (played at `at` in `ctx`) is the play a seen
	 * entry counted. Track and time alone do not tell a delayed listing from a
	 * new play of the same song: past the original window only one listing, in
	 * the same context, with nothing else heard since, is that play.
	 */
	private isSeenListing(e: SeenEntry, id: TrackId, at: number, ctx: string | null): boolean {
		if (e.id !== id || at < e.from) return false;
		// Taken by one listing (1.4.4): that listing read again (it left Spotify's
		// list and came back) is still this play; any other is a play of its own.
		if (e.listedAt !== undefined) return e.listedAt === at;
		if (at <= e.to) return true;
		if (e.until === undefined || at > e.until || e.listed || e.ctx === undefined) return false;
		// Spotify lists some plays without their context (API starts among them):
		// a context-less listing may still be this play; another context never is.
		if (ctx !== null && e.ctx !== ctx) return false;
		return !this.db.first(
			`SELECT 1 FROM plays WHERE played_at > ? AND played_at < ? AND track_id != ? LIMIT 1`,
			e.at ?? e.to,
			at,
			id,
		);
	}

	/**
	 * Listings made after a guest time wait until a look shows which play was
	 * on the player across its end (at most GUEST_DECIDE_MS). They are kept
	 * here meanwhile — Spotify's list holds only the last 50 — and join the
	 * read that no longer has to wait. A station they played in counts as in
	 * use, so its deck is not rewritten under the listener meanwhile.
	 */
	private holdGuestListings(
		read: { track: SpTrack; played_at: string; context: { uri: string } | null }[],
		key: (at: number, id: string) => string,
		released: Set<string>,
	): { track: SpTrack; played_at: string; context: { uri: string } | null }[] {
		type Held = { p: PackedTrack; at: string; ctx: string | null };
		const held = this.kvGet<Held[]>("guest_waiting") ?? [];
		const waits = (at: string) => this.guestUndecided(Date.parse(at));
		const seen = new Set(held.map((h) => key(Date.parse(h.at), h.p[0])));
		const add: Held[] = [];
		const activity = this.kvGet<Record<string, number>>("deck_activity") ?? {};
		let active = false;
		for (const i of read) {
			const id = i.track?.id;
			const at = Date.parse(i.played_at);
			if (!id || !Number.isFinite(at) || !waits(i.played_at) || seen.has(key(at, id))) continue;
			seen.add(key(at, id));
			const p: PackedTrack = packTrack(i.track) ?? [
				id,
				i.track.name ?? "",
				(i.track.artists ?? []).map((a) => [a.id ?? `name:${a.name}`, a.name] as [string, string]),
				i.track.album?.name ?? "",
				null,
				i.track.duration_ms ?? 0,
			];
			add.push({ p, at: i.played_at, ctx: i.context?.uri ?? null });
			const st = i.context?.uri
				? this.stations().find((x) => this.deckUri(x) === i.context!.uri)
				: undefined;
			if (st && at > (activity[String(st.id)] ?? 0)) {
				activity[String(st.id)] = at;
				active = true;
			}
		}
		if (active) this.kvSet("deck_activity", activity);
		// A read that is all new held listings may have missed older ones: say so,
		// as for any read (released listings are left out of that check later).
		if (read.length >= 50 && add.length >= 50)
			this.log(
				"warn",
				"gap",
				"Mehr als 50 Songs seit dem letzten Abgleich — ältere konnten nicht gelesen werden",
			);
		const release = held.filter((h) => !waits(h.at));
		const stay = [...held.filter((h) => waits(h.at)), ...add].sort(
			(a, b) => Date.parse(a.at) - Date.parse(b.at),
		);
		if (add.length > 0 || release.length > 0) {
			// Twelve hours of one-minute songs fit; beyond that the oldest go, said so.
			if (stay.length > GUEST_HELD_MAX)
				this.log(
					"warn",
					"gap",
					`${stay.length - GUEST_HELD_MAX} Songs nach der Gast-Zeit konnten nicht aufgehoben werden`,
				);
			if (stay.length > 0) this.kvSet("guest_waiting", stay.slice(-GUEST_HELD_MAX));
			else this.kvDel("guest_waiting");
		}
		for (const h of release) released.add(key(Date.parse(h.at), h.p[0]));
		if (release.length === 0) return read;
		const inRead = new Set(
			read.filter((i) => i.track?.id).map((i) => key(Date.parse(i.played_at), i.track.id!)),
		);
		return [
			...read,
			...release
				.filter((h) => !inRead.has(key(Date.parse(h.at), h.p[0])))
				.map((h) => ({
					track: {
						id: h.p[0],
						name: h.p[1],
						type: "track",
						duration_ms: h.p[5],
						artists: h.p[2].map(([aid, name]) => ({ id: aid, name })),
						album: { name: h.p[3], images: h.p[4] ? [{ url: h.p[4] }] : [] },
					} as SpTrack,
					played_at: h.at,
					context: h.ctx ? { uri: h.ctx } : null,
				})),
		];
	}

	/** Book new entries of the recently-played list into memory. */
	private recordPlays(
		read: { track: SpTrack; played_at: string; context: { uri: string } | null }[],
		s: SyncState,
	): RecentPlay[] {
		const out: RecentPlay[] = [];
		const key = (at: number, id: string) => `${at}|${id}`;
		const released = new Set<string>();
		const items = this.holdGuestListings(read, key, released);
		// What the previous read already returned. A play older than the cursor
		// that was not in it arrived late (offline listening synced afterwards):
		// it still counts, once — the plays table has the final say.
		const known = new Set(this.kvGet<string[]>("recent_keys") ?? []);
		// Plays true-shuffle counted itself in a private session: listed late, not again.
		const seen = this.kvGet<SeenEntry[]>("seen_plays") ?? [];
		let seenListed = false;
		// Never reaching back before the first sign-in: that belongs to the import.
		const lateFrom = Math.max(
			s.recentCursor - LATE_PLAY_WINDOW_MS,
			this.kvGet<number>("live_since") ?? Number.NEGATIVE_INFINITY,
		);
		// Listed after a guest time, before any look showed which play was on the
		// player across its end: held (holdGuestListings), judged once it is known.
		const waits = (at: number) => this.guestUndecided(at);
		// One listing once (1.4.4): the same time and song twice in one answer is one play.
		const inRead = new Set<string>();
		const fresh = items
			.map((i) => ({ i, at: Date.parse(i.played_at) }))
			.filter((x) => {
				const id = x.i.track?.id;
				if (!Number.isFinite(x.at) || !id || waits(x.at)) return false;
				const k = key(x.at, id);
				if (inRead.has(k)) return false;
				inRead.add(k);
				if (x.at > s.recentCursor) return true;
				if (x.at <= lateFrom || known.has(key(x.at, id))) return false;
				return !this.db.first(`SELECT 1 FROM plays WHERE played_at = ? AND track_id = ?`, x.at, id);
			})
			.sort((a, b) => a.at - b.at);
		// When each play of this read ended: one account plays one song at a time.
		const times = items.map((i) => Date.parse(i.played_at)).filter((t) => Number.isFinite(t));
		const keys = items
			.filter((i) => i.track?.id && !waits(Date.parse(i.played_at)))
			.map((i) => key(Date.parse(i.played_at), i.track.id!))
			.slice(0, 60);
		if (keys.length !== known.size || keys.some((k) => !known.has(k)))
			this.kvSet("recent_keys", keys);
		// Spotify's own read was full of new plays: older ones may be past its 50.
		// (Released held listings are not part of that read.)
		const freshRead = fresh.filter((x) => !released.has(key(x.at, x.i.track.id!))).length;
		if (freshRead >= 50 && read.length >= 50) {
			this.log(
				"warn",
				"gap",
				"Mehr als 50 Songs seit dem letzten Abgleich — ältere konnten nicht gelesen werden",
			);
		}
		const deckByUri = new Map<string, StationRow>();
		for (const st of this.stations()) {
			const uri = this.deckUri(st);
			if (uri) deckByUri.set(uri, st);
		}
		// Spotify leaves the context out for some plays; a song that was waiting in
		// exactly one station's deck came from there.
		const deckHolding = (id: TrackId, at: number): StationRow | undefined => {
			let hit: StationRow | undefined;
			for (const st of deckByUri.values()) {
				const d = this.deckOf(st);
				if (!d || d.writtenAt > at || !d.items.some((it) => it.id === id)) continue;
				if (hit) return undefined;
				hit = st;
			}
			return hit;
		};
		const notes = this.shownNotes();
		const noted = notes.length;
		for (const { i, at } of fresh) {
			const id = i.track.id!;
			const ctx = i.context?.uri ?? null;
			// Spotify listed a song a start replaced: this is its play — heard 30 s
			// or more, so stamped no earlier than that after it began.
			const k = notes.findIndex(
				(e) => e.id === id && at >= e.start + 20_000 && at <= e.at + MINUTE_MS,
			);
			if (k >= 0) {
				const e = notes[k]!;
				notes.splice(k, 1);
				// A start's from the app (its time is known), stamped when it was
				// replaced, before its own end: Spotify lists replaced songs, and its
				// word decides from now on.
				if (
					(e.by ?? "app") === "app" &&
					at >= e.at - 10_000 &&
					at < e.start + e.durationMs - 10_000
				) {
					if (this.now() - (this.kvGet<number>("replaced_listed") ?? 0) >= 30 * DAY_MS)
						this.log(
							"info",
							"replaced",
							"Spotify meldet ersetzte Songs — sie zählen ab jetzt über Spotify",
						);
					this.kvSet("replaced_listed", this.now());
				}
			}
			// Counted already from the looks in a private session: it still tells
			// the decks it was heard, and memory nothing new.
			const prior = () => {
				let b = Number.NEGATIVE_INFINITY;
				for (const t of times) if (t < at && t > b) b = t;
				if (b === Number.NEGATIVE_INFINITY)
					b =
						this.db.first<{ at: number | null }>(
							`SELECT MAX(played_at) AS at FROM plays WHERE played_at < ?`,
							at,
						)?.at ?? Number.NEGATIVE_INFINITY;
				return b;
			};
			const counted = seen.find((e) => this.isSeenListing(e, id, at, ctx));
			if (counted) {
				// A guest's play, listed: it is the play guestPlay waits for across a
				// guest time's end, so a later one is not taken for it (1.4.4).
				if (counted.ignored && counted.listedAt === undefined)
					this.guestPlay(id, at, i.track.duration_ms ?? 0, prior);
				// Listed now: a further listing of the song is a play of its own.
				if (!counted.listed) {
					counted.listed = true;
					counted.listedAt = at;
					seenListed = true;
				}
				s.recentCursor = Math.max(s.recentCursor, at);
				out.push({
					trackId: id,
					playedAt: at,
					contextUri: ctx,
					...(counted.ignored ? { ignored: true } : {}),
				});
				continue;
			}
			const guest = this.guestPlay(id, at, i.track.duration_ms ?? 0, prior);
			const ignored = guest.ignored;
			const station = ctx ? deckByUri.get(ctx) : deckHolding(id, at);
			const packed = packTrack(i.track);
			this.db.run(
				`INSERT OR IGNORE INTO plays (played_at, track_id, context_uri, station_id, ignored, meta, lane, origin) VALUES (?, ?, ?, ?, ?, ?, ?, 'recent')`,
				at,
				id,
				ctx,
				station?.id ?? null,
				ignored ? 1 : 0,
				packed ? JSON.stringify(packed) : null,
				station && ctx === this.deckUri(station) ? this.laneFor(station.id, id, at) : null,
			);
			if (!ignored) this.noteHeard(station?.id, id);
			s.recentCursor = Math.max(s.recentCursor, at);
			out.push({
				trackId: id,
				playedAt: at,
				contextUri: ctx,
				...(ignored ? { ignored } : {}),
				...(guest.from !== undefined ? { from: guest.from } : {}),
			});
			if (ignored) continue;
			// The round is judged on memory as it was: a skip that already used the
			// song up (consume rule) stands in for this play — never counted twice.
			const before = this.memory(id);
			// Its play arrived after all: the skip booked for the time it played
			// was none — that one, not whichever came last.
			const wrong = this.bookings().find(
				(b) =>
					b.id === id &&
					at >= (b.from ?? b.at - 30 * MINUTE_MS) - MINUTE_MS &&
					at <= b.at + 5 * MINUTE_MS,
			);
			if (wrong) this.undoBookingAt(wrong.st, id, wrong.at);
			this.livePlay(id, at);
			this.countRound(id, before, at);
			this.noteDiscoveryHeard(id);
			// Heard somewhere else: every other deck still holding it is stale.
			this.dirtyDecksHolding(id, station?.id ?? null);
		}
		if (seenListed) this.kvSet("seen_plays", seen);
		if (notes.length < noted) {
			if (notes.length > 0) this.kvSet("shown_pending", notes);
			else this.kvDel("shown_pending");
		}
		return out;
	}

	/**
	 * Keep each station's "fresh remaining" counter honest and start rounds.
	 * `only`: a skip under that rule — it uses the song up only there.
	 */
	private countRound(id: TrackId, before: TrackMemory, at: number, only?: SkipPolicy): void {
		for (const st of this.stations()) {
			if (st.fresh_remaining === null) continue;
			const rules = this.rulesOf(st);
			if (only && rules.skipPolicy !== only) continue;
			if (heardInRound(before, st.round_started_at, rules.skipPolicy)) continue;
			if (!this.stationPoolHas(st, id)) continue;
			const left = st.fresh_remaining - 1;
			if (left <= 0) {
				// This play completed the round; everything after it belongs to the next.
				this.db.run(
					`UPDATE stations SET fresh_remaining = NULL, round_no = round_no + 1, round_started_at = ?, deck_dirty = 1 WHERE id = ?`,
					at + 1,
					st.id,
				);
				this.log(
					"info",
					"round",
					`„${st.name}“: Runde ${st.round_no} komplett — jeder Song lief einmal`,
				);
			} else {
				this.db.run(`UPDATE stations SET fresh_remaining = ? WHERE id = ?`, left, st.id);
			}
		}
	}

	private poolSets = new Map<number, { key: string; set: Set<TrackId> }>();
	/** Bumped whenever a station pool can change (import, kept discovery, sources). */
	private poolVersion = 0;

	private stationPoolHas(st: StationRow, id: TrackId): boolean {
		const key = `${this.poolVersion}:${st.sources}`;
		let entry = this.poolSets.get(st.id);
		if (!entry || entry.key !== key) {
			entry = { key, set: new Set(this.stationPool(st).map((e) => e.id)) };
			this.poolSets.set(st.id, entry);
		}
		return entry.set.has(id);
	}

	/**
	 * `seen`: the song was seen playing and then left. Only then may a skip ban
	 * it or use it up for the round; a skip inferred from positions between
	 * two looks is booked softly ("not now, and rarer") and nothing more.
	 */
	private bookEarlySkip(
		st: StationRow,
		id: TrackId,
		rules: StationRules,
		at: number,
		seen: boolean,
		from?: number,
	): boolean {
		if (this.inGuest(at) || (from !== undefined && this.inGuestDuring(from, at))) return false;
		if (this.inPrivateDuring(from ?? at, at)) return false;
		const before = this.memory(id);
		this.liveSkip(id, at);
		this.noteBooking({ st: st.id, id, at, ...(from !== undefined ? { from } : {}), seen });
		this.log(
			"info",
			"skip",
			`Früh übersprungen auf „${st.name}“${seen ? "" : " (erschlossen)"}: ${this.describe(id)}`,
		);
		this.dirtyDecksHolding(id, null);
		if (!seen) return true;
		if (rules.skipPolicy === "ban") {
			this.db.run(
				`INSERT OR IGNORE INTO bans (station_id, track_id, at) VALUES (?, ?, ?)`,
				st.id,
				id,
				at,
			);
		}
		if (rules.skipPolicy === "consume") {
			this.updateLive(id, (r) => ({ ...r, consumed_at: Math.max(r.consumed_at ?? 0, at) }));
			// A round this skip completes begins now: plays already counted since
			// the song was left belong to the round that just ended.
			this.countRound(id, before, this.now(), "consume");
		}
		// A discovery skipped early is not for this listener.
		this.db.run(
			`UPDATE discoveries SET status = 'rejected', updated_at = ? WHERE id = ? AND status IN ('candidate', 'probation')`,
			this.now(),
			id,
		);
		return true;
	}

	/** Decks that still plan to play `id` must be rewritten when idle. */
	private dirtyDecksHolding(id: TrackId, exceptStation: number | null): number[] {
		const marked: number[] = [];
		for (const other of this.stations()) {
			if (other.id === exceptStation || other.deck_dirty === 1) continue;
			const d = this.deckOf(other);
			if (d?.items.some((it) => it.id === id && it.state === "pending")) {
				this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, other.id);
				marked.push(other.id);
			}
		}
		return marked;
	}

	/**
	 * A song booked as skipped turned out to be heard: take the skip back
	 * entirely — once, however many paths notice it.
	 */
	/**
	 * Take back exactly the skip a deck booked for this song: all of it while
	 * it is the song's latest, only its count once a later skip followed, and
	 * nothing if it is no longer there (taken back already).
	 */
	private bookings(): Booking[] {
		return this.kvGet<Booking[]>("bookings") ?? [];
	}

	/** Every early skip booked, for a day: a late play takes back the one it proves wrong. */
	private noteBooking(b: Booking): void {
		const keep = this.bookings().filter(
			(x) => x.at > this.now() - LATE_PLAY_WINDOW_MS - 2 * HOUR_MS,
		);
		keep.push(b);
		this.kvSet("bookings", keep.slice(-500));
	}

	/**
	 * Take back exactly that booking: all of it while it is the song's latest
	 * skip, only its count and its ban once a later skip followed, nothing if
	 * it was taken back already.
	 */
	private undoBookingAt(stationId: number, id: TrackId, at: number): boolean {
		const list = this.bookings();
		const i = list.findIndex((b) => b.st === stationId && b.id === id && b.at === at);
		if (i < 0) return false;
		const b = list[i]!;
		list.splice(i, 1);
		this.kvSet("bookings", list);
		const row = this.liveRow(id);
		if (!row || row.last_skipped_at === null || row.last_skipped_at < at) return false;
		if (row.last_skipped_at === at) {
			if (b.seen) this.undoSkip(stationId, id);
			else
				this.updateLive(id, (r) => ({
					...r,
					early_skips: Math.max(0, r.early_skips - 1),
					last_skipped_at: null,
				}));
		} else {
			this.updateLive(id, (r) => ({ ...r, early_skips: Math.max(0, r.early_skips - 1) }));
			if (b.seen)
				this.db.run(
					`DELETE FROM bans WHERE station_id = ? AND track_id = ? AND at = ?`,
					stationId,
					id,
					at,
				);
		}
		return true;
	}

	/** A deck's own record of what it booked: take back exactly that. */
	private undoBooking(stationId: number, deck: Deck, id: TrackId): void {
		const at = deck.items.find((x) => x.id === id && x.state === "skipped")?.booked;
		if (at !== undefined) this.undoBookingAt(stationId, id, at);
	}

	private undoSkip(stationId: number | null, id: TrackId): void {
		const row = this.liveRow(id);
		if (!row || row.last_skipped_at === null) return;
		const at = row.last_skipped_at;
		this.updateLive(id, (r) => ({
			...r,
			early_skips: Math.max(0, r.early_skips - 1),
			// Its "not now" pause goes too; having just been heard keeps it away anyway.
			last_skipped_at: null,
			consumed_at: null,
		}));
		// A ban that false skip caused: in this station's deck no ban existed
		// before it; elsewhere, the one booked at that very moment.
		if (stationId !== null)
			this.db.run(`DELETE FROM bans WHERE station_id = ? AND track_id = ?`, stationId, id);
		else this.db.run(`DELETE FROM bans WHERE track_id = ? AND at = ?`, id, at);
		this.db.run(
			`UPDATE discoveries SET status = 'probation', updated_at = ? WHERE id = ? AND status = 'rejected'`,
			this.now(),
			id,
		);
	}

	private noteDiscoveryHeard(id: TrackId): void {
		const rows = this.db.all<{ station_id: number; status: string; heard: number }>(
			`SELECT station_id, status, heard FROM discoveries WHERE id = ?`,
			id,
		);
		for (const r of rows) {
			const heard = r.heard + 1;
			let status = r.status;
			if (status === "candidate") status = "probation";
			else if (status === "probation" && heard >= 2) status = "kept";
			this.db.run(
				`UPDATE discoveries SET heard = ?, status = ?, updated_at = ? WHERE station_id = ? AND id = ?`,
				heard,
				status,
				this.now(),
				r.station_id,
				id,
			);
			if (status === "kept" && r.status !== "kept") this.keepDiscovery(id);
		}
	}

	private keepDiscovery(id: TrackId): void {
		this.enqueue(`keep:${id}`, "keep", { trackId: id }, 6);
		this.poolVersion++;
		this.log("info", "discovery", `Neuentdeckung behalten: ${this.describe(id)}`);
	}

	private async stepKeep(client: SpotifyClient, trackId: TrackId): Promise<StepResult> {
		let pid = this.kvGet<string>("discoveries_playlist");
		if (!pid) {
			const pl = await client.createPlaylist(DISCOVERIES_NAME, DISCOVERIES_DESCRIPTION);
			if (!pl?.id) throw new Error("Spotify hat keine Playlist angelegt");
			pid = pl.id;
			this.kvSet("discoveries_playlist", pid);
		}
		try {
			await client.addItems(pid, [`spotify:track:${trackId}`]);
		} catch (err) {
			if (err instanceof SpotifyError && (err.kind === "not_found" || err.kind === "forbidden")) {
				this.kvDel("discoveries_playlist");
				return { done: false, state: { trackId } };
			}
			throw err;
		}
		return { done: true };
	}

	// =======================================================================
	// Volume of the active device (P8)
	// =======================================================================

	/**
	 * Louder or quieter on the device Spotify plays on, in steps of five. One
	 * request; the shown volume follows at once and the next look confirms it.
	 * A device Spotify does not let the app control says so in plain words.
	 */
	async changeVolume(input: { deviceId: unknown; step: unknown }): Promise<{
		deviceName: string;
		volume: number;
	}> {
		const { deviceId, step } = input;
		if (typeof deviceId !== "string" || !deviceId || (step !== 1 && step !== -1))
			throw new HubError("bad_request", "Ungültige Angabe", 400);
		const snap = this.kvGet<PlayerSnapshot>("player");
		const device = snap?.device;
		if (!snap || !device || device.id !== deviceId)
			throw new HubError(
				"stale_device",
				"Das Gerät hat sich geändert. Die Ansicht wird aktualisiert.",
				409,
			);
		if (device.restricted || device.supportsVolume === false)
			throw new HubError(
				"no_volume",
				`Die Lautstärke von „${device.name}“ lässt sich nicht aus true-shuffle regeln. Nutze das Gerät selbst.`,
				409,
			);
		const from = device.volume ?? 50;
		const volume = Math.max(0, Math.min(100, Math.round((from + 5 * step) / 5) * 5));
		const client = this.client(new RequestBudget(BUDGET_PER_INVOCATION));
		try {
			await client.setVolume(volume, deviceId);
		} catch (err) {
			if (err instanceof SpotifyError && (err.kind === "forbidden" || err.status === 403)) {
				this.kvSet("player", { ...snap, device: { ...device, supportsVolume: false } });
				throw new HubError(
					"no_volume",
					`Spotify lässt die Lautstärke von „${device.name}“ nicht aus der App regeln. Nutze das Gerät selbst.`,
					409,
				);
			}
			if (err instanceof SpotifyError && err.kind === "not_found")
				throw new HubError("stale_device", `„${device.name}“ ist nicht mehr erreichbar.`, 409);
			throw err;
		}
		this.kvSet("player", { ...snap, device: { ...device, volume } });
		return { deviceName: device.name, volume };
	}

	// =======================================================================
	// Play one Verlauf song in Spotify, on purpose (P3, step 2)
	// =======================================================================

	/**
	 * The listener confirmed playing this Verlauf song on the named device —
	 * it replaces what plays there (the app said so and named the device).
	 * Only a song in this listener's Verlauf, only on the device seen playing
	 * last, never automatically; the saved true-shuffle place stays as it is.
	 */
	async playFromHistory(input: {
		trackId: unknown;
		playedAt: unknown;
		deviceId: unknown;
	}): Promise<{ deviceName: string | null }> {
		const { trackId, playedAt, deviceId } = input;
		if (
			typeof trackId !== "string" ||
			!/^[A-Za-z0-9]{22}$/.test(trackId) ||
			typeof playedAt !== "number" ||
			!Number.isSafeInteger(playedAt) ||
			typeof deviceId !== "string" ||
			!deviceId
		)
			throw new HubError("bad_request", "Ungültige Angabe", 400);
		if (
			!this.db.first(`SELECT 1 FROM plays WHERE played_at = ? AND track_id = ?`, playedAt, trackId)
		)
			throw new HubError("not_in_history", "Diesen Song gibt es im Verlauf nicht.", 404);
		const device = this.kvGet<PlayerSnapshot>("player")?.device;
		if (!device || device.id !== deviceId)
			throw new HubError(
				"stale_device",
				"Das Gerät hat sich geändert. Bitte die Ansicht aktualisieren und neu bestätigen.",
				409,
			);
		if (device.restricted)
			throw new HubError(
				"restricted",
				`„${device.name}“ lässt sich nicht aus der App steuern.`,
				409,
			);
		const client = this.client(new RequestBudget(BUDGET_PER_INVOCATION));
		this.transportRevision += 1;
		await client.playUris([`spotify:track:${trackId}`], deviceId);
		this.kvSet("player_observation_due", this.now() + 2000);
		await this.scheduleSoon(2000);
		return { deviceName: device.name ?? null };
	}

	// =======================================================================
	// Continue after this song (P5)
	// =======================================================================

	/**
	 * „Nach diesem Song fortsetzen“: while a song outside true-shuffle plays,
	 * the listener asks to go on with true-shuffle once it is over. Nothing is
	 * sent to Spotify now (no queue entry: one could not be taken back), so the
	 * song is never cut and cancelling has no effect at all. The hub looks
	 * when the song should end; only a look that sees another song (or none)
	 * resumes the saved place. No timer decides (R5).
	 */
	async continueAfter(trackId: unknown): Promise<ContinueAfterView> {
		if (typeof trackId !== "string" || !/^[A-Za-z0-9]{22}$/.test(trackId))
			throw new HubError("bad_track", "Ungültige Song-ID");
		const snap = this.kvGet<PlayerSnapshot>("player");
		const obs = snap?.obs;
		if (!obs?.isPlaying || obs.trackId !== trackId)
			throw new HubError(
				"stale",
				"Dieser Song läuft nicht mehr. Die Ansicht wird aktualisiert.",
				409,
			);
		const stationId = this.kvGet<number>("active_session_station");
		const session = stationId == null ? null : this.savedSession(stationId);
		const st = stationId == null ? null : this.stationRow(stationId);
		if (!session || !st)
			throw new HubError("nothing", "Es gibt noch keine TrueShuffle-Stelle zum Fortsetzen.", 409);
		if (obs.contextUri && obs.contextUri === this.deckUri(st))
			throw new HubError("own", "Das ist schon deine TrueShuffle-Folge.", 409);
		const intent: ContinueAfter = {
			stationId: st.id,
			sessionId: session.sessionId,
			trackId,
			deviceId: snap?.device?.id ?? null,
			armedAt: this.now(),
			seen: {
				playing: obs.isPlaying,
				progressMs: obs.progressMs,
				durationMs: obs.durationMs,
				at: obs.at,
			},
		};
		this.kvSet("continue_after", intent);
		this.kvDel("continue_after_result");
		await this.scheduleNext(new RequestBudget(BUDGET_PER_INVOCATION));
		return this.continueAfterView()!;
	}

	/** Cancel before it happened: nothing was sent, so nothing needs undoing. */
	async cancelContinueAfter(): Promise<null> {
		this.kvDel("continue_after");
		await this.scheduleNext(new RequestBudget(BUDGET_PER_INVOCATION));
		return null;
	}

	continueAfterView(): ContinueAfterView | null {
		const c = this.kvGet<ContinueAfter>("continue_after");
		const result = this.kvGet<ContinueAfterView["result"]>("continue_after_result");
		if (!c) return result ? { trackId: null, armedAt: null, due: false, result } : null;
		return { trackId: c.trackId, armedAt: c.armedAt, due: c.due === true, result: null };
	}

	/** When to look: just after the song should end; until then nothing (paused: now and then). */
	private continueAfterLookAt(snap: PlayerSnapshot | null, base: number): number | null {
		const c = this.kvGet<ContinueAfter>("continue_after");
		if (!c) return null;
		if (c.due) return base + 1000;
		const obs = snap?.obs;
		if (obs?.trackId === c.trackId && obs.isPlaying && obs.durationMs > 0)
			return Math.max(base + 1000, obs.at + obs.durationMs - obs.progressMs + 1500);
		return base + (obs?.trackId === c.trackId ? 2 * MINUTE_MS : 15_000);
	}

	/**
	 * After every look: has the song been left? Then the alarm resumes (outside
	 * this look). Only one thing proves its end: Spotify shows the song itself
	 * stopped at its end. Everything else the listener could have done too,
	 * however close to the end: another song (picked, faded in or autoplayed),
	 * the song or another one paused at its start, no player. Those cancel and
	 * say so; nothing is started (red-team H2, B9341-02, PR39 re-review: never
	 * start music the listener stopped, never cut a song they chose).
	 */
	private noteContinueAfter(snap: PlayerSnapshot): void {
		const c = this.kvGet<ContinueAfter>("continue_after");
		if (!c) return;
		const obs = snap.obs;
		const st = this.stationRow(c.stationId);
		const settle = (result: NonNullable<ContinueAfterView["result"]>): void => {
			this.kvDel("continue_after");
			this.kvSet("continue_after_result", result);
		};
		if (c.due) {
			// Due, but not yet resumed: a newer look that contradicts the end
			// (another song, or anything playing) is the listener's and wins.
			// Only the same song still stopped at its end, or no answer at all,
			// leaves the resume standing (1.4.1 review R132B-DUE).
			const stillAtEnd =
				obs?.trackId === c.trackId &&
				!obs.isPlaying &&
				obs.durationMs > 0 &&
				obs.progressMs >= obs.durationMs;
			// Only a successful look calls this: no player is the listener's stop too.
			if (stillAtEnd) return;
			settle({
				ok: false,
				at: this.now(),
				message: obs?.isPlaying
					? `${obs.trackId === c.trackId ? "Der Song läuft wieder" : "Jetzt läuft ein anderer Song"}; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.`
					: "Die Wiedergabe steht; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.",
			});
			return;
		}
		if (!st || this.savedSession(c.stationId)?.sessionId !== c.sessionId) {
			settle({ ok: false, at: this.now(), message: "Die TrueShuffle-Stelle hat sich geändert." });
			return;
		}
		const seen = c.seen;
		if (this.now() - c.armedAt > CONTINUE_AFTER_MAX_MS) {
			settle({
				ok: false,
				at: this.now(),
				// Waited this long on a paused song: it stands, it did not run long.
				message:
					seen && !seen.playing
						? "Die Wiedergabe steht; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter."
						: "Der Song lief länger als erwartet; nichts fortgesetzt.",
			});
			return;
		}
		// Where the song would be had it played on since the last look.
		const over =
			!!seen?.playing &&
			seen.durationMs > 0 &&
			seen.progressMs + (this.now() - seen.at) >= seen.durationMs;
		if (obs?.trackId === c.trackId) {
			// Stopped at its very end (no autoplay): its end.
			if (!obs.isPlaying && obs.durationMs > 0 && obs.progressMs >= obs.durationMs) {
				this.kvSet("continue_after", { ...c, due: true });
				return;
			}
			// Once it must be over, the song stopped back at its start: it ended
			// on its own or the listener went back and paused; either way nothing
			// is started, and the listener is told now, not after the wait
			// (PR39 re-review F1).
			if (!obs.isPlaying && over && obs.progressMs <= CONTINUE_AFTER_AT_START_MS) {
				settle({
					ok: false,
					at: this.now(),
					message:
						"Die Wiedergabe steht; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.",
				});
				return;
			}
			// Paused anywhere else is or may be the listener's: keep waiting, a
			// later look may still see it play on to its end.
			this.kvSet("continue_after", {
				...c,
				seen: {
					playing: obs.isPlaying,
					progressMs: obs.progressMs,
					durationMs: obs.durationMs,
					at: obs.at,
				},
			});
			return;
		}
		// The listener went back to true-shuffle by hand: done, nothing to do.
		if (obs?.contextUri && obs.contextUri === this.deckUri(st)) {
			settle({ ok: true, at: this.now(), message: null });
			return;
		}
		// Another song, or none: whether this one ran out or the listener moved
		// on cannot be told from here. Nothing is started; the saved place waits.
		const ended = over;
		settle({
			ok: false,
			at: this.now(),
			message: obs?.trackId
				? `${ended ? "Der Song ist vorbei, jetzt läuft ein anderer" : "Jetzt läuft ein anderer Song"}; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.`
				: "Die Wiedergabe steht; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.",
		});
	}

	/** The observed change came: resume the saved place on the device that played. */
	private async runContinueAfter(): Promise<void> {
		const c = this.kvGet<ContinueAfter>("continue_after");
		if (!c?.due) return;
		this.kvDel("continue_after");
		const result = await this.play(c.stationId, c.deviceId, {
			sessionId: c.sessionId,
			afterSong: c.trackId,
		});
		this.kvSet("continue_after_result", {
			ok: result.ok,
			at: this.now(),
			message: result.ok ? null : (result.error?.message ?? "Fortsetzen hat nicht geklappt."),
		});
	}

	// =======================================================================
	// TrueShuffle Likes (P4)
	// =======================================================================

	/**
	 * Every song with a thumb up here, in the order they got it, each once.
	 * Built once from the stored ratings (a single scan, on the first need
	 * after the update), then kept by every rating write (updateLive).
	 */
	private likesList(): LikesList {
		const stored = this.kvGet<LikesList>("likes");
		if (stored) return stored;
		const ids = this.db
			.all<{ id: string }>(
				`SELECT id FROM memory WHERE thumb = 1 ORDER BY COALESCE(last_played_at, 0), id`,
			)
			.map((r) => r.id);
		const metas = ids.length ? this.lookupTracks(ids, this.usedSources()) : new Map();
		const list: LikesList = {
			v: 1,
			rev: 1,
			items: ids.map((id) => {
				const meta = metas.get(id);
				return meta ? { id, at: this.now(), meta } : { id, at: this.now() };
			}),
		};
		this.kvSet("likes", list);
		// Likes from before 1.3.0 get their Kassette and playlist too (red-team M2).
		if (list.items.length > 0) {
			this.ensureLikesStation();
			this.kvSet("likes_sync", { ...this.likesSync(), pending: true });
			this.enqueue("likes-sync", "likes-sync", {}, 6, LIKES_SYNC_DELAY_MS);
		}
		return list;
	}

	/** A thumb up given or taken back, by any path: the Likes follow at once, Spotify soon after. */
	private noteLike(id: TrackId, liked: boolean): void {
		const list = this.likesList();
		const at = list.items.findIndex((x) => x.id === id);
		if (liked === at >= 0) return;
		if (liked) {
			const meta = this.lookupTracks([id], this.usedSources()).get(id) ?? this.observedMeta(id);
			list.items.push(meta ? { id, at: this.now(), meta } : { id, at: this.now() });
		} else list.items.splice(at, 1);
		list.rev = (list.rev ?? 0) + 1;
		this.kvSet("likes", list);
		this.sourceCache.delete(LIKES_SOURCE);
		this.indexCache = null;
		this.poolVersion++;
		for (const st of this.stations())
			if (this.sourcesOf(st).some((x) => sourceKey(x) === LIKES_SOURCE))
				this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, st.id);
		this.ensureLikesStation();
		this.kvSet("likes_sync", { ...this.likesSync(), pending: true });
		this.enqueue("likes-sync", "likes-sync", {}, 6, LIKES_SYNC_DELAY_MS);
	}

	/** The song Spotify plays now, if it is this one (a like from Siri on a song outside the library). */
	private observedMeta(id: TrackId): PackedTrack | null {
		const snap = this.kvGet<PlayerSnapshot>("player");
		return snap?.obs?.trackId === id ? (snap.track ?? null) : null;
	}

	/** The Kassette „TrueShuffle Likes“, made once when the first like is there (the listener may delete it). */
	private ensureLikesStation(): void {
		if (this.kvGet("likes_station_made") !== null) return;
		if (this.likesList().items.length === 0) return;
		if (this.likesStation()) return;
		if (this.stations().filter((st) => st.kind !== "all").length >= MAX_STATIONS) return;
		const id = this.createStation({
			name: LIKES_NAME,
			kind: "custom",
			sources: [{ type: "likes" }],
		});
		// Every liked song comes in its first round, also the ones heard lately.
		this.db.run(`UPDATE stations SET round_started_at = ? WHERE id = ?`, this.now(), id);
		this.kvSet("likes_station_made", this.now());
	}

	/** The Kassette of the Likes itself (not "Alles", which takes every source in). */
	private likesStation(): StationRow | null {
		return (
			this.stations().find(
				(st) => st.kind !== "all" && this.sourcesOf(st).some((x) => x.type === "likes"),
			) ?? null
		);
	}

	private likesSync(): LikesSyncState {
		return (
			this.kvGet<LikesSyncState>("likes_sync") ?? {
				pending: false,
				syncedAt: null,
				count: null,
				error: null,
			}
		);
	}

	/** The listener asks to write the playlist again (after a shown failure). */
	async retryLikesSync(): Promise<LikesView> {
		// Sent again by hand: starts fresh from the top, both halves together.
		// The saved place and the job's own offset go at once; a job left
		// waiting with its old offset would otherwise append from there onto a
		// playlist that already holds more (PR39 re-review R132-LIKES-RETRY).
		// A replacing first write makes it exactly the Likes whatever it holds.
		// Exception: the last write was refused outright (a 429, an auth or quota
		// refusal), so what Spotify confirmed up to its offset is known and
		// stays; the retry goes on from there instead of shrinking the playlist
		// back to its first hundred (1.4.1 review R132B-LIKES-UNKNOWN-RETRY).
		const progress = this.kvGet<LikesSyncProgress>("likes_sync_progress");
		const refusedAt = progress && !progress.sent ? progress.offset : null;
		if (refusedAt === null) this.kvDel("likes_sync_progress");
		this.kvSet("likes_sync", { ...this.likesSync(), pending: true });
		// Never sooner than a wait Spotify asked for (a 429): the retry waits too.
		// Kept until it has passed: pressing again never shortens it (PR39 re-review F2).
		const waitUntil = this.kvGet<number | null>("likes_sync_wait_until") ?? 0;
		if (waitUntil <= this.now()) this.kvDel("likes_sync_wait_until");
		const delay = Math.max(0, waitUntil - this.now());
		// An unknown wait (a 429 without Retry-After) parked the job for good:
		// this press is the one explicit attempt the background never makes.
		const paused = this.kvGet<Record<string, string>>("spotify_unknown_jobs") ?? {};
		const heldOp = paused["likes-sync"];
		if (heldOp !== undefined) {
			delete paused["likes-sync"];
			this.kvSet("spotify_unknown_jobs", paused);
			// Exactly that operation, once (see SpotifyClient.unknownRetryOperation).
			this.kvSet("likes_sync_explicit", { op: heldOp, at: this.now() });
		} else {
			// A second press before the job ran keeps the first one's explicit
			// attempt, renewed, also after its ten minutes (1.4.2 review).
			const earlier = this.kvGet<{ op: string; at: number }>("likes_sync_explicit");
			if (earlier) this.kvSet("likes_sync_explicit", { op: earlier.op, at: this.now() });
		}
		this.enqueue("likes-sync", "likes-sync", {}, 2, delay);
		this.db.run(
			// A known wait is in `delay`; an unknown one must not keep its parked run_after.
			`UPDATE jobs SET state = ?, attempts = 0, run_after = ? WHERE key = 'likes-sync'`,
			// The step decides from the kept progress (and its fingerprint) where to go on,
			// after a look at the playlist itself (it may have been changed in Spotify).
			JSON.stringify({ verify: true }),
			this.now() + delay,
		);
		await this.scheduleSoon(0);
		return this.likesView();
	}

	/**
	 * Write the private playlist „TrueShuffle Likes“ to exactly the Likes, in
	 * their order: replace the first hundred, then add the rest, a few
	 * hundred per step (resumable: state.offset), so a big list finishes over
	 * several alarms instead of starting over. Idempotent; a change of the
	 * Likes meanwhile starts the write again from the top. One playlist: made
	 * again only when Spotify confirms the remembered one is gone, at most once
	 * per write (red-team B1), and every failure is shown.
	 */
	private async stepLikesSync(
		client: SpotifyClient,
		state: { rev?: number; offset?: number; remade?: boolean; verify?: boolean },
	): Promise<StepResult> {
		const list = this.likesList();
		const uris = list.items.map((x) => `spotify:track:${x.id}`);
		const rev = list.rev ?? 0;
		let offset = state.rev === rev ? (state.offset ?? 0) : 0;
		const remade = state.rev === rev && state.remade === true;
		const fail = (message: string) =>
			this.kvSet("likes_sync", {
				...this.likesSync(),
				pending: true,
				error: message.slice(0, 200),
				failedAt: this.now(),
			} satisfies LikesSyncState);
		try {
			let pid = this.kvGet<string>("likes_playlist");
			if (!pid) {
				const pl = await client.createPlaylist(LIKES_NAME, LIKES_DESCRIPTION);
				if (!pl?.id) throw new Error("Spotify hat keine Playlist angelegt");
				pid = pl.id;
				this.kvSet("likes_playlist", pid);
				this.kvSet("likes_playlist_made_at", this.now());
				offset = 0;
			}
			// What Spotify confirmed so far is kept after every write, not only at
			// the end of the step: a failure later in the step (or a step cut short)
			// never sends an acknowledged append again (B9341-01).
			const progress = this.kvGet<LikesSyncProgress>("likes_sync_progress");
			let restarts = progress?.rev === rev && progress.pid === pid ? (progress.restarts ?? 0) : 0;
			let snapshot = progress?.pid === pid ? progress.snapshot : undefined;
			const keep = (sent: LikesSyncProgress["sent"]) =>
				this.kvSet("likes_sync_progress", {
					rev,
					pid,
					offset,
					sent,
					restarts,
					prefix: likesPrefix(uris, offset),
					snapshot,
				} satisfies LikesSyncProgress);
			try {
				// A write whose answer never came: what arrived is unknown, and no
				// count proves the content (the listener may have changed the playlist
				// too). Start over from the top: replacing makes it exactly the Likes
				// whatever it holds now (PR36 review, B9341-01).
				// The Likes changed meanwhile, but only after what Spotify confirmed
				// (and that last write was refused, not lost): go on from there.
				if (
					progress &&
					progress.rev !== rev &&
					progress.pid === pid &&
					!progress.sent &&
					progress.prefix !== undefined &&
					progress.offset > 0 &&
					progress.offset <= uris.length &&
					likesPrefix(uris, progress.offset) === progress.prefix
				)
					offset = progress.offset;
				if (progress?.rev === rev && progress.pid === pid) {
					offset = progress.sent ? 0 : progress.offset;
					// Never without end: a write that keeps going unanswered would
					// otherwise rewrite the playlist again and again (PR36 re-review).
					if (progress.sent && ++restarts > LIKES_AMBIGUOUS_RESTARTS) {
						this.kvSet("likes_sync_progress", { ...progress, restarts });
						fail(
							"Spotify hat mehrmals nicht bestätigt, ob die Likes gespeichert wurden. Bitte später nochmal senden.",
						);
						return { done: true };
					}
				}
				// „Erneut abgleichen“ goes on from a kept place only if the playlist in
				// Spotify still holds exactly that many (changed there: from the top;
				// 1.4.2 re-review). One read, on the press only.
				if (state.verify && offset > 0) {
					const pl = await client.playlist(pid);
					if (
						pl?.items?.total !== offset ||
						// Without a snapshot (a place kept before 1.4.2) nothing proves the
						// content: from the top, as 1.4.1 did on the press.
						snapshot === undefined ||
						pl.snapshot_id !== snapshot
					)
						offset = 0;
				}
				// A replacing first write makes sense only if the appends after it can
				// go out: while Spotify holds appends back (a known wait, or an unknown
				// one this run may not try), replacing would shrink the playlist to its
				// first hundred and leave it there (1.4.2 review, R132B-LIKES-UNKNOWN-RETRY
				// with a Likes change meanwhile). Nothing is written then; it waits.
				if (offset === 0 && uris.length > 100) {
					const op = "POST /playlists/:id/items";
					const hold = (await this.operationSnapshot(op)).cooldown;
					// A known wait, or an unknown one this run may not try: nothing is written.
					const blocking =
						hold &&
						((hold.until !== null && hold.until > this.now()) ||
							(hold.until === null && client.unknownRetryFor !== op));
					// „Erneut abgleichen“ on an unknown wait: first one append, which Spotify
					// either refuses (nothing changed, the playlist keeps all it holds) or
					// accepts (the wait is over); only then the replacing write. Replacing
					// first could leave the playlist at a hundred (1.4.2 re-review).
					if (hold && !blocking && hold.until === null)
						await client.addItems(pid, uris.slice(100, 200));
					if (blocking)
						throw new SpotifyError(
							hold.kind,
							"Spotify hat diese Anfrage vorübergehend gesperrt",
							429,
							hold.until === null ? 0 : hold.until - this.now(),
							hold.reason,
							hold.retryAfter,
							hold.scope,
							hold.endpoint,
							op,
						);
				}
				// Already all there (cut short right after the last write): nothing to send.
				for (
					let n = 0;
					n < LIKES_SYNC_WRITES_PER_STEP && (offset === 0 || offset < uris.length);
					n++
				) {
					const to =
						offset === 0 ? Math.min(100, uris.length) : Math.min(offset + 100, uris.length);
					keep({ from: offset, to });
					try {
						const answer = (
							offset === 0
								? await client.replaceItems(pid, uris.slice(0, 100))
								: await client.addItems(pid, uris.slice(offset, to))
						) as { snapshot_id?: unknown } | null;
						snapshot = typeof answer?.snapshot_id === "string" ? answer.snapshot_id : undefined;
					} catch (err) {
						// Refused outright: nothing was written. Otherwise (no answer, a
						// server error) the next try asks Spotify what arrived.
						if (err instanceof SpotifyError && LIKES_WRITE_REFUSED.has(err.kind)) keep(undefined);
						throw err;
					}
					offset = to;
					keep(undefined);
					if (offset >= uris.length) break;
				}
			} catch (err) {
				if (err instanceof SpotifyError && err.kind === "not_found" && !remade) {
					// Gone for real, or only not visible yet? Ask before making another,
					// never right after making it, and at most once a day (red-team B1).
					const madeAt = this.kvGet<number>("likes_playlist_made_at") ?? 0;
					const remadeAt = this.kvGet<number>("likes_playlist_remade_at") ?? 0;
					if (this.now() - madeAt < LIKES_FRESH_MS || this.now() - remadeAt < LIKES_REMAKE_GAP_MS)
						throw err;
					const still = await client.playlist(pid).catch((e) => {
						if (e instanceof SpotifyError && e.kind === "not_found") return null;
						throw e;
					});
					if (still) throw err;
					this.kvDel("likes_playlist");
					this.kvDel("likes_sync_progress");
					this.kvSet("likes_playlist_remade_at", this.now());
					return { done: false, state: { rev, offset: 0, remade: true }, delayMs: 1000 };
				}
				if (err instanceof SpotifyError && err.kind === "forbidden") {
					fail("Spotify lässt true-shuffle die Playlist „TrueShuffle Likes“ nicht ändern.");
					return { done: true };
				}
				throw err;
			}
			if (offset < uris.length) {
				this.kvSet("likes_sync", { ...this.likesSync(), pending: true });
				return { done: false, state: { rev, offset, remade }, delayMs: 1000 };
			}
			this.kvDel("likes_sync_progress");
			this.kvSet("likes_sync", {
				pending: false,
				syncedAt: this.now(),
				count: uris.length,
				error: null,
			} satisfies LikesSyncState);
			return { done: true };
		} catch (err) {
			if (!(err instanceof SpotifyError && err.kind === "budget"))
				fail(err instanceof Error ? err.message : String(err));
			// A wait Spotify asked for holds for a retry by hand too.
			if (err instanceof SpotifyError && (err.kind === "rate" || err.kind === "quota"))
				this.kvSet(
					"likes_sync_wait_until",
					err.retryAfter === null ? null : this.now() + Math.max(1000, err.retryAfterMs),
				);
			throw err;
		}
	}

	/** What the app shows about the Likes (P4). */
	likesView(): LikesView {
		return {
			count: this.likesList().items.length,
			stationId: this.likesStation()?.id ?? null,
			playlistId: this.kvGet<string>("likes_playlist"),
			sync: this.likesSync(),
		};
	}

	// =======================================================================
	// Discovery
	// =======================================================================

	private async stepDiscover(
		client: SpotifyClient,
		budget: RequestBudget,
		stationId: number,
		state: DiscoveryState,
	): Promise<StepResult> {
		const st = this.stationRow(stationId);
		if (!st) return { done: true };
		const rules = this.rulesOf(st);
		const nextRun = { done: false as const, state: { stationId }, delayMs: 20 * HOUR_MS };
		if (!rules.discoveryEnabled || this.stationOrphaned(st)) return nextRun;
		if (!this.stationReady(st))
			return { done: false, state: { stationId }, delayMs: 5 * MINUTE_MS };
		const pending = this.db.first<{ n: number }>(
			`SELECT COUNT(*) AS n FROM discoveries WHERE station_id = ? AND status = 'candidate'`,
			stationId,
		)!.n;
		if (pending >= 150 && !state.phase) return nextRun;
		const pool = this.stationPool(st);
		const index = this.trackIndex();
		const known = (id: TrackId) =>
			index.has(id) || this.isDiscovery(id) || this.hasLive(id) || this.hist().has(id);
		const startedAt = state.startedAt ?? this.now();
		const result = await discoverStep(
			{
				client,
				budget,
				fetch: this.d.fetch,
				env: this.d.env,
				ai: this.d.ai,
				rng: this.d.rng,
				now: () => this.now(),
				seeds: () => this.seedArtists(pool),
				known,
				stationName: st.name,
				add: (t, source, score) => this.addDiscovery(stationId, t, source, score),
			},
			{ ...state, stationId, startedAt },
		);
		if (result.done) {
			this.indexCache = null;
			// Fresh finds belong in the station now, not at tomorrow's refresh; the
			// deck is only rewritten while nobody listens, as always.
			const found = this.db.first<{ n: number }>(
				`SELECT COUNT(*) AS n FROM discoveries WHERE station_id = ? AND created_at >= ?`,
				stationId,
				startedAt,
			)!.n;
			if (found > 0) this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, stationId);
			return nextRun;
		}
		return { done: false, state: result.state };
	}

	/** Artists the listener demonstrably likes in this station — discovery seeds. */
	private seedArtists(pool: PoolEntry[]): { id: string; name: string; weight: number }[] {
		const index = this.lookupTracks(
			pool.map((e) => e.id),
			this.usedSources(),
		);
		const byArtist = new Map<string, { id: string; name: string; weight: number }>();
		for (const e of pool) {
			const m = this.memory(e.id);
			if (m.thumb === -1) continue;
			const t = index.get(e.id);
			const a = t?.[2][0];
			if (!a || a[0].startsWith("name:")) continue;
			const w =
				(m.liked ? 2 : 0) +
				(m.thumb === 1 ? 3 : 0) +
				Math.min(5, m.plays) * 0.5 -
				m.earlySkips +
				0.1;
			const cur = byArtist.get(a[0]) ?? { id: a[0], name: a[1], weight: 0 };
			cur.weight += Math.max(0, w);
			byArtist.set(a[0], cur);
		}
		return [...byArtist.values()].sort((x, y) => y.weight - x.weight).slice(0, 60);
	}

	private addDiscovery(stationId: number, t: PackedTrack, source: string, score: number): boolean {
		const exists = this.db.first(`SELECT id FROM discoveries WHERE id = ?`, t[0]);
		if (exists) return false;
		this.db.run(
			`INSERT OR IGNORE INTO discoveries (station_id, id, source, score, status, meta, heard, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'candidate', ?, 0, ?, ?)`,
			stationId,
			t[0],
			source,
			Math.max(0.05, Math.min(1, score)),
			JSON.stringify(t),
			this.now(),
			this.now(),
		);
		return true;
	}

	// =======================================================================
	// Playback
	// =======================================================================

	private commandTail: Promise<unknown> = Promise.resolve();

	/** Serialize commands across awaited provider requests; a stale tab cannot replace a run. */
	play(
		stationId: number,
		deviceId?: string | null,
		opts: { newQueue?: boolean; sessionId?: string; afterSong?: TrackId } = {},
	): Promise<PlayResult> {
		const task = this.commandTail.then(() => this.resumeSession(stationId, deviceId, opts));
		this.commandTail = task.catch(() => undefined);
		return task;
	}

	/**
	 * Home Assistant (1.4.1): the last cassette played from true-shuffle, at
	 * its saved place, on one named Spotify Connect device. The cassette is
	 * `active_session_station` — set only by a true-shuffle start or a look
	 * that saw the player inside that cassette's own playlist, never by other
	 * Spotify playback. Runs in the same command line as „Fortsetzen“ in the
	 * app and then takes exactly its path (`resumeSession` with the saved
	 * occurrence's id); every check below runs first and writes nothing to the
	 * cassette when it fails.
	 */
	haResume(
		account: string,
		selector: HaDeviceSelector,
		budgetMs = HA_RESUME_BUDGET_MS,
	): Promise<HaResumeResult> {
		const deadline: RequestDeadline = {
			at: this.now() + budgetMs,
			now: () => this.now(),
			startMarginMs: Math.min(HA_START_MARGIN_MS, Math.floor(budgetMs / 4)),
			hit: false,
		};
		const task = this.commandTail.then(() => this.performHaResume(account, selector, deadline));
		this.commandTail = task.catch(() => undefined);
		return task;
	}

	private async performHaResume(
		account: string,
		selector: HaDeviceSelector,
		deadline: RequestDeadline,
	): Promise<HaResumeResult> {
		const refuse = (code: HaResumeCode, devices?: string[]): HaResumeResult => ({
			ok: false,
			code,
			...(devices ? { devices } : {}),
		});
		const late = () => deadline.now() >= deadline.at;
		// Past the call's end before anything was sent: stop, send nothing.
		if (late()) return refuse("busy");
		if (this.kvGet<{ id: string }>("profile")?.id !== account) return refuse("account");
		if (!this.isConnected() || this.kvGet("suspended")) return refuse("not_connected");
		const stationId = this.kvGet<number>("active_session_station");
		const session = stationId == null ? null : this.savedSession(stationId);
		const st = session ? this.stationRow(session.stationId) : null;
		const deck = st ? this.deckOf(st) : null;
		if (!session || !st || !deck) return refuse("no_cassette");
		const at = deck.items[session.currentIndex];
		if (!at || session.currentIndex >= session.entryIds.length) return refuse("finished");

		// The device: always from a fresh Spotify list. A cached list can hold a
		// partial hit („Küche Echo“) while the named device („Echo“) is online.
		let list: DeviceView[];
		try {
			list = await this.readDevices(this.client(new RequestBudget(3, deadline)));
		} catch (err) {
			if (deadline.hit || late()) return refuse("busy");
			throw err;
		}
		const match = matchHaDevice(list, selector);
		if (match.kind === "ambiguous") return refuse("device_ambiguous", match.names);
		if (match.kind === "none")
			return refuse(
				"device_not_found",
				list.map((d) => d.name),
			);
		if (match.device.restricted) return refuse("device_restricted");
		if (late()) return refuse("busy");

		const result = await this.resumeSession(session.stationId, match.device.id, {
			sessionId: session.sessionId,
			deadline,
		});
		if (!result.ok) {
			if (result.uncertain) return refuse("unconfirmed");
			// The deadline stopped it before the start went out.
			if (deadline.hit) return refuse("busy");
			return refuse(result.error?.code ?? "unknown");
		}

		// Spotify confirmed the start. The answer is built from what was known
		// before it; a failed read of the optional details never turns it into an error.
		const device = { id: match.device.id, name: result.deviceName ?? match.device.name };
		const positionOf = (row: StationRow, progressMs: number | null) => {
			const total = row.pool_size;
			const heard =
				total !== null && row.fresh_remaining !== null ? total - row.fresh_remaining : null;
			return {
				song: heard !== null && total !== null ? Math.min(heard + 1, total) : null,
				of: total,
				heard,
				round: row.round_no || 1,
				progressMs,
			};
		};
		try {
			const now = this.savedSession(session.stationId) ?? session;
			const row = this.stationRow(session.stationId) ?? st;
			const playing = (this.deckOf(row) ?? deck).items[now.currentIndex] ?? at;
			const track = this.lookupTracks([playing.id], this.usedSources()).get(playing.id) ?? null;
			return {
				ok: true,
				cassette: { id: row.id, name: row.name },
				position: positionOf(row, now.progressMs),
				track: track
					? { id: track[0], title: track[1], artists: track[2].map(([, name]) => name) }
					: { id: playing.id, title: null, artists: [] },
				device,
			};
		} catch {
			return {
				ok: true,
				cassette: { id: st.id, name: st.name },
				position: positionOf(st, session.progressMs),
				track: { id: at.id, title: null, artists: [] },
				device,
			};
		}
	}

	public savedSession(stationId?: number): SavedSession | null {
		const id = stationId ?? this.kvGet<number>("active_session_station");
		if (id == null) return null;
		const row = this.db.first<{ data: string }>(
			`SELECT data FROM playback_sessions WHERE station_id = ?`,
			id,
		);
		return row ? (JSON.parse(row.data) as SavedSession) : null;
	}

	private saveSession(session: SavedSession): void {
		this.db.run(
			`INSERT INTO playback_sessions (station_id, data) VALUES (?, ?) ON CONFLICT(station_id) DO UPDATE SET data = excluded.data WHERE playback_sessions.data <> excluded.data`,
			session.stationId,
			JSON.stringify(session),
		);
	}

	private createSession(st: StationRow, deck: Deck): SavedSession {
		const sessionId = crypto.randomUUID();
		const index = deck.lastTrackId ? deck.items.findIndex((it) => it.id === deck.lastTrackId) : -1;
		const snap = this.kvGet<PlayerSnapshot>("player");
		const trustworthy =
			index >= 0 &&
			snap?.obs?.contextUri === this.deckUri(st) &&
			snap.obs.trackId === deck.lastTrackId;
		const session: SavedSession = {
			sessionId,
			stationId: st.id,
			orderRevision: deck.version,
			entryIds: deck.items.map((_, i) => `${sessionId}:${i}`),
			currentIndex: Math.max(0, index),
			progressMs: trustworthy ? snap.obs!.progressMs : null,
			observedAt: trustworthy ? snap!.obs!.at : null,
			playbackEpoch: 0,
			contextUri: this.deckUri(st)!,
			status: "saved",
			pending: null,
		};
		this.saveSession(session);
		return session;
	}

	/** Deliberate local replacement; normal native resume never calls this planner. */
	public newNativeQueue(stationId: number): SavedSession {
		const st = this.stationRow(stationId);
		if (!st || !this.stationReady(st))
			throw new HubError("not_ready", "Diese Warteschlange wird noch vorbereitet.");
		// An explicit native start supersedes a waiting automatic continuation (as nativeSession).
		if (this.kvGet("continue_after") !== null) this.kvDel("continue_after");
		const pool = this.stationPool(st);
		const discoveries = this.discoveryEntries(st);
		this.preloadMemory([...pool.map((it) => it.id), ...discoveries.map((it) => it.id)]);
		const input = {
			now: this.now(),
			roundStartedAt: st.round_started_at,
			rules: this.rulesOf(st),
			pool,
			memory: (id: TrackId) => this.memory(id),
			banned: this.bans(stationId),
			discoveries,
			size: DECK_SIZE,
			rng: this.d.rng,
		};
		let result = planQueue(input);
		if (!result.slots.length && result.poolSize > 0)
			result = planQueue({ ...input, roundStartedAt: this.now() + 1 });
		if (!result.slots.length)
			throw new HubError("empty", "Diese Warteschlange hat keine abspielbaren Songs.");
		const deck = newDeck(result.slots, (this.deckOf(st)?.version ?? 0) + 1, this.now());
		return this.db.transaction(() => {
			this.saveDeck(stationId, deck);
			st.deck = JSON.stringify(deck);
			const session = this.createSession(st, deck);
			session.controller = "native";
			session.contextUri = this.deckUri(st) ?? `native:station:${stationId}`;
			this.saveSession(session);
			this.kvSet("active_session_station", stationId);
			this.kvDel(`native_tail:${stationId}`);
			this.kvDel(`extend_intent:${stationId}`);
			this.kvDel(`native_heard:${stationId}`);
			this.kvSet(`deck_intent:${stationId}`, {
				layout: result.slots,
				version: deck.version,
				writtenAt: deck.writtenAt,
			});
			this.db.run(
				`UPDATE stations SET deck_dirty = 0, fresh_remaining = ?, pool_size = ?, stats = ? WHERE id = ?`,
				result.freshRemaining,
				result.poolSize,
				JSON.stringify(result.counts),
				stationId,
			);
			return session;
		});
	}

	public nativeSession(stationId: number, advance = false): SavedSession {
		const st = this.stationRow(stationId);
		const deck = st ? this.deckOf(st) : null;
		if (!st || !deck?.items.length)
			throw new HubError("not_ready", "Diese Warteschlange wird noch vorbereitet.");
		// An explicit native start supersedes a waiting automatic continuation,
		// exactly like a Spotify start does (1.4.2 review: never switch back).
		if (this.kvGet("continue_after") !== null) this.kvDel("continue_after");
		const session = this.savedSession(stationId) ?? this.createSession(st, deck);
		if (advance && session.currentIndex + 1 < session.entryIds.length) {
			session.currentIndex += 1;
			session.progressMs = 0;
			session.observedAt = this.now();
		}
		session.controller = "native";
		session.pending = null;
		session.playbackEpoch += 1;
		session.sequence = -1;
		session.status = "saved";
		this.saveSession(session);
		this.kvSet("active_session_station", stationId);
		return session;
	}

	/** Reserve a local ordered tail. Transport retries receive exactly the same occurrence IDs. */
	public prepareNativeTail(
		stationId: number,
	): { orderRevision: number; entries: { entryId: string; mediaId: string }[] } | null {
		const session = this.savedSession(stationId);
		const st = this.stationRow(stationId);
		const deck = st ? this.deckOf(st) : null;
		if (session?.controller !== "native" || !st || !deck) return null;
		const key = `native_tail:${stationId}`;
		const pending = this.kvGet<{
			sessionId: string;
			orderRevision: number;
			entries: { entryId: string; mediaId: string }[];
		}>(key);
		if (pending?.sessionId === session.sessionId)
			return { orderRevision: pending.orderRevision, entries: pending.entries };
		if (deck.items.length - session.currentIndex - 1 >= EXTEND_BELOW) return null;
		const pool = this.stationPool(st);
		const discoveries = this.discoveryEntries(st);
		this.preloadMemory([...pool.map((it) => it.id), ...discoveries.map((it) => it.id)]);
		const prefix = deck.items.slice(0, session.currentIndex);
		const suffix = deck.items.slice(session.currentIndex);
		const blocked = new Set([...this.bans(st.id), ...suffix.map((it) => it.id)]);
		const input = {
			now: this.now(),
			roundStartedAt: st.round_started_at,
			rules: this.rulesOf(st),
			pool,
			memory: (id: TrackId) => this.memory(id),
			banned: new Set([...blocked, ...prefix.map((it) => it.id)]),
			discoveries,
			size: 100,
			rng: this.d.rng,
		};
		let result = planQueue(input);
		if (!result.slots.length)
			result = planQueue({ ...input, banned: blocked, roundStartedAt: this.now() + 1 });
		if (!result.slots.length) return null;
		const appended = result.slots.map((slot) => ({
			id: slot.trackId,
			kind: slot.kind,
			state: "pending" as const,
			at: null,
		}));
		const entries = appended.map((it) => ({
			entryId: crypto.randomUUID(),
			mediaId: it.id,
		}));
		const trim =
			deck.items.length > 800 || appended.some((it) => prefix.some((old) => old.id === it.id))
				? session.currentIndex
				: 0;
		this.db.transaction(() => {
			deck.items = [...deck.items.slice(trim), ...appended];
			deck.lastIndex = session.currentIndex - trim;
			deck.version += 1;
			session.entryIds = [...session.entryIds.slice(trim), ...entries.map((it) => it.entryId)];
			session.currentIndex -= trim;
			session.orderRevision += 1;
			this.saveDeck(stationId, deck);
			this.saveSession(session);
			this.kvSet(`deck_intent:${stationId}`, {
				layout: deck.items.map((it) => ({ trackId: it.id, kind: it.kind })),
				version: deck.version,
				writtenAt: deck.writtenAt,
			});
			this.kvSet(key, {
				sessionId: session.sessionId,
				orderRevision: session.orderRevision,
				entries,
			});
		});
		return { orderRevision: session.orderRevision, entries };
	}

	public acknowledgeNativeTail(stationId: number, revision: number): boolean {
		const key = `native_tail:${stationId}`;
		const intent = this.kvGet<{ sessionId: string; orderRevision: number }>(key);
		if (
			!intent ||
			intent.orderRevision !== revision ||
			this.savedSession(stationId)?.sessionId !== intent.sessionId
		)
			return false;
		this.kvDel(key);
		return true;
	}

	/** Compare-and-swap native command recovery; trusted events win over stale intents. */
	public commitNativeSession(
		snapshot: SavedSession,
		expectedEpoch: number,
		expectedSequence = -1,
	): boolean {
		const current = this.savedSession(snapshot.stationId);
		if (
			!current ||
			current.sessionId !== snapshot.sessionId ||
			current.playbackEpoch !== expectedEpoch ||
			(current.sequence ?? -1) !== expectedSequence
		)
			return false;
		this.saveSession({
			...snapshot,
			playbackEpoch: current.playbackEpoch,
			sequence: current.sequence,
			controller: "native",
		});
		return true;
	}

	public nativeObservationStatus(
		stationId: number,
		sessionId: string,
		playbackEpoch: number,
		status: "active" | "paused" | "disconnected" | "external" | "ambiguous",
		sequence?: number,
	): boolean {
		const session = this.savedSession(stationId);
		if (
			session?.controller !== "native" ||
			session.sessionId !== sessionId ||
			session.playbackEpoch !== playbackEpoch
		)
			return false;
		if (sequence != null && (!Number.isInteger(sequence) || sequence <= (session.sequence ?? -1)))
			return false;
		if (sequence != null) session.sequence = sequence;
		session.status = status;
		this.saveSession(session);
		return true;
	}

	private noteNativeSample(
		session: SavedSession,
		entryId: string,
		progress: number | null,
		playing: boolean,
	): void {
		const key = `native_heard:${session.stationId}`;
		type Sample = {
			entryId: string;
			epoch: number;
			at: number;
			progress: number | null;
			playing: boolean;
			listened: number;
			start: number;
			ignored: boolean;
			recorded: boolean;
			/** Once recorded (1.4.4): which play, its length, and how far its listing may come. */
			seenAt?: number;
			seenId?: TrackId;
			duration?: number;
			/** The player's last reported end, plus END_SLACK_MS. */
			until?: number;
			/** The window it never shrinks below: 10 min from the count, as ever. */
			base?: number;
			/** The play's window end as computed, before the 10-minute floor. */
			window?: number;
			/** The window end last written to the play's note (floor included). */
			written?: number;
		};
		const now = this.now();
		const prev = this.kvGet<Sample>(key);
		const sameEntry = prev?.entryId === entryId;
		const same = sameEntry && prev.epoch === session.playbackEpoch;
		const sample: Sample = sameEntry
			? { ...prev, epoch: session.playbackEpoch }
			: {
					entryId,
					epoch: session.playbackEpoch,
					at: now,
					progress,
					playing,
					listened: 0,
					start: now,
					ignored: this.inGuest(now),
					recorded: false,
				};
		if (same && prev.playing && progress != null && prev.progress != null) {
			const delta = progress - prev.progress;
			const elapsed = now - prev.at;
			// Provider movement corroborates heard time. A seek or wall time alone counts nothing.
			if (delta >= 0 && elapsed >= 0 && delta <= elapsed + 2000)
				sample.listened += Math.min(delta, elapsed);
		}
		sample.ignored ||=
			this.inGuest(now) ||
			this.guestPeriods().some((period) => period.from <= now && period.to > sample.at);
		sample.at = now;
		sample.progress = progress;
		sample.playing = playing;
		if (sample.listened >= 30_000 && !sample.recorded) {
			const st = this.stationRow(session.stationId);
			const deck = st ? this.deckOf(st) : null;
			const index = session.entryIds.indexOf(entryId);
			const id = index >= 0 ? deck?.items[index]?.id : null;
			const track = id ? this.lookupTracks([id], this.usedSources()).get(id) : null;
			if (id && track) {
				// Still playing: Spotify lists it at its end, which may be far off
				// for a long song (1.4.4). A guest's play is remembered alike, so
				// its listing is not stored a second time.
				// The player's own progress says whether it is still on: wall time
				// does not (a pause before 30 s heard is no end).
				const known = track[5] > 0 && progress != null;
				const left = known ? Math.max(0, track[5] - progress) : 0;
				this.recordSeenPlay({
					id,
					at: now,
					start: sample.start,
					end: now,
					after: sample.start,
					contextUri: session.contextUri,
					track,
					origin: "native",
					...(known ? { open: left > 5_000, expectedEnd: now + left } : {}),
					...(sample.ignored ? { ignored: true } : {}),
				});
				sample.recorded = true;
				if (known && left > 5_000) {
					sample.seenAt = now;
					sample.seenId = id;
					sample.duration = track[5];
					sample.until = now + left + END_SLACK_MS;
					sample.window = sample.until;
					sample.base = now + SAME_PLAY_SLACK_MS;
					sample.written = Math.max(sample.base, sample.window);
				}
			}
		}
		// Paused or slower after the count: its end, and Spotify's listing, come
		// later; skipped ahead, earlier. The play's window (1.4.4) follows the
		// reported end exactly while the reports run on unbroken: the previous
		// one had progress, this one is not behind it and either too far in to
		// be a fresh start since then or still paused where it was. Anything
		// else (a jump back, a report without progress, a position that could
		// be a new start) may begin a second hearing, which Spotify lists 30 s in
		// at the earliest, after the previous report: the window is cut to
		// 20 s after that report. Never below 10 min from the count (1.4.3).
		// Written only when it moves more than 5 s, which stays inside that
		// 10-second margin; a report without progress changes nothing.
		else if (
			sameEntry &&
			sample.recorded &&
			sample.seenAt !== undefined &&
			sample.seenId !== undefined &&
			sample.duration !== undefined &&
			sample.until !== undefined &&
			sample.window !== undefined &&
			sample.written !== undefined &&
			sample.base !== undefined &&
			progress != null
		) {
			const until = now + Math.max(0, sample.duration - progress) + END_SLACK_MS;
			const elapsed = now - prev.at;
			// Started anew since the previous report, a song is at most as far
			// in as the time since then; paused where it stood, it did not move.
			const still =
				!playing && prev.progress != null && Math.abs(progress - prev.progress) <= 2_000;
			const unbroken =
				prev.progress != null &&
				elapsed >= 0 &&
				progress >= prev.progress - 2_000 &&
				(progress > elapsed + 2_000 || still);
			sample.window = unbroken
				? sample.window + (until - sample.until)
				: Math.min(sample.window, prev.at + END_SLACK_MS);
			sample.until = until;
			const next = Math.max(sample.base, sample.window);
			if (Math.abs(next - sample.written) > 5_000) {
				sample.written = next;
				const seen = this.kvGet<SeenEntry[]>("seen_plays") ?? [];
				const mine = seen.find(
					(x) =>
						x.id === sample.seenId &&
						x.at === sample.seenAt &&
						x.listedAt === undefined &&
						x.until !== undefined,
				);
				if (mine && next !== mine.until) {
					mine.until = next;
					this.kvSet("seen_plays", seen);
				}
			}
		}
		this.kvSet(key, sample);
	}

	/** Native events are fenced by account, session, occurrence, epoch and sequence. */
	public acceptSessionObservation(
		stationId: number,
		obs: {
			sessionId: string;
			entryId: string;
			playbackEpoch: number;
			sequence: number;
			progressMs: number | null;
			isPlaying: boolean;
		},
	): boolean {
		const session = this.savedSession(stationId);
		if (
			!session ||
			session.sessionId !== obs.sessionId ||
			session.playbackEpoch !== obs.playbackEpoch ||
			obs.sequence <= (session.sequence ?? -1)
		)
			return false;
		const index = session.entryIds.indexOf(obs.entryId);
		if (
			index < 0 ||
			(obs.progressMs != null && (!Number.isFinite(obs.progressMs) || obs.progressMs < 0))
		)
			return false;
		this.noteNativeSample(session, obs.entryId, obs.progressMs, obs.isPlaying);
		if (index !== session.currentIndex || obs.progressMs != null)
			session.progressMs = obs.progressMs;
		session.currentIndex = index;
		session.sequence = obs.sequence;
		session.controller = "native";
		session.observedAt = this.now();
		session.status = obs.isPlaying ? "active" : "paused";
		this.saveSession(session);
		return true;
	}

	/**
	 * Songs heard on each station (non-guest plays), kept per Durable Object so
	 * a poll never scans the plays log: a station is read once, then every new
	 * counted play is added where it is recorded (`noteHeard`). A label only:
	 * the set matches the plays table as of the last wake, so plays pruned after
	 * half a year (or a write rolled back) drop out of it at the next wake.
	 */
	private heardOnStation = new Map<number, Set<TrackId>>();

	private stationHeard(stationId: number): Set<TrackId> {
		let ids = this.heardOnStation.get(stationId);
		if (!ids) {
			ids = new Set(
				this.db
					.all<{ track_id: string }>(
						`SELECT DISTINCT track_id FROM plays WHERE station_id = ? AND ignored = 0`,
						stationId,
					)
					.map((r) => r.track_id),
			);
			this.heardOnStation.set(stationId, ids);
		}
		return ids;
	}

	/** A counted play was recorded: keep `stationHeard` current without reading. */
	private noteHeard(stationId: number | null | undefined, id: TrackId): void {
		if (stationId != null) this.heardOnStation.get(stationId)?.add(id);
	}

	/**
	 * A song seen starting on a station (see `noteLane`): its lane, frozen at
	 * that look, waits for the play to be recorded.
	 */
	private laneNotes(): LaneNote[] {
		return this.kvGet<LaneNote[]>("lane_notes") ?? [];
	}

	/**
	 * Notes why a song is on its station when a look first sees it as a new
	 * song in the station's own playlist: the look before showed another song
	 * (or another context), and the deck in that playlist was written before
	 * that look, so this play began from this deck. The lane is the deck's one
	 * reason for the song (null when it holds the song for several).
	 *
	 * The lane is a fact about the deck, not about one play: every play of the
	 * song in that playlist from this deck has this reason. Which play a later
	 * listing is cannot be proven (an unseen skip, repeat, pause or seek can
	 * make any position fit), so no attempt is made — a new deck that gives
	 * the song another reason makes the note unsure instead (see
	 * `reconcileLaneNotes`).
	 */
	private noteLane(obs: PlayerObservation | null, shown: PlayerSnapshot | null): void {
		const now = this.now();
		let notes = this.laneNotes().filter((n) => now - n.seenAt < LANE_NOTE_MS);
		const before = JSON.stringify(notes);
		const isNew =
			obs?.trackId &&
			obs.contextUri &&
			shown &&
			!(shown.obs?.trackId === obs.trackId && shown.obs?.contextUri === obs.contextUri);
		const st = isNew ? this.stations().find((x) => this.deckUri(x) === obs.contextUri) : undefined;
		const deck = st ? this.deckOf(st) : null;
		if (st && deck && shown && obs?.trackId && deck.writtenAt <= shown.at) {
			const kinds = new Set(deck.items.filter((it) => it.id === obs.trackId).map((it) => it.kind));
			// One note per song and station: the newest look stands for it.
			notes = notes.filter((n) => !(n.station === st.id && n.id === obs.trackId));
			notes.push({
				station: st.id,
				id: obs.trackId,
				kind: kinds.size === 1 ? ([...kinds][0] ?? null) : null,
				seenAt: now,
			});
		}
		notes = notes.slice(-50);
		if (JSON.stringify(notes) !== before) this.kvSet("lane_notes", notes);
	}

	/**
	 * A new deck on a station: a noted song it holds for the same one reason
	 * keeps its lane (any play of it has that reason, from either deck); one
	 * it holds for another reason, for several or not at all can no longer
	 * tell which deck a play came from, and keeps no lane.
	 */
	private reconcileLaneNotes(stationId: number, deck: Deck): void {
		const notes = this.laneNotes();
		let changed = false;
		for (const n of notes) {
			if (n.station !== stationId || n.kind === null) continue;
			const kinds = new Set(deck.items.filter((it) => it.id === n.id).map((it) => it.kind));
			if (kinds.size === 1 && kinds.has(n.kind)) continue;
			n.kind = null;
			changed = true;
		}
		if (changed) this.kvSet("lane_notes", notes);
	}

	/**
	 * The lane for a play being recorded in a station's playlist: the note of
	 * this song on this station seen before the play's stamp and not too long
	 * ago, used once, when every deck since gave the song that same one
	 * reason. No note, no lane.
	 */
	private laneFor(stationId: number, id: TrackId, at: number): SlotKind | null {
		const notes = this.laneNotes();
		const i = notes.findIndex(
			(n) =>
				n.station === stationId && n.id === id && n.seenAt <= at && at - n.seenAt <= LANE_NOTE_MS,
		);
		if (i < 0) return null;
		const [note] = notes.splice(i, 1);
		this.kvSet("lane_notes", notes);
		if (!note?.kind) return null;
		// The deck now must still hold the song for that one reason.
		const row = this.stationRow(stationId);
		const deck = row ? this.deckOf(row) : null;
		const kinds = new Set(deck?.items.filter((it) => it.id === id).map((it) => it.kind) ?? []);
		return kinds.size === 1 && kinds.has(note.kind) ? note.kind : null;
	}

	/**
	 * Read-only labels for songs in a queue (see `SongFacts`). `plays` and
	 * `lastPlayedAt` come from `memory()`: the live memory table — which only
	 * guest-free counted plays (>= 30 s) ever reach — merged with imported
	 * history, cut off at `live_since` so nothing is counted twice.
	 * `inStation` comes from `stationHeard` (non-guest plays on this station).
	 */
	private songFacts(
		stationId: number,
		items: readonly { id: TrackId; kind: SlotKind }[],
	): (it: { id: TrackId; kind: SlotKind }) => SongFacts {
		this.preloadMemory(new Set(items.map((it) => it.id)));
		const heardHere = this.stationHeard(stationId);
		const pc = this.playlistCountOf();
		const counted = this.kvGet("playlist_counts") !== null;
		return (it) => {
			const m = this.memory(it.id);
			return {
				plays: m.plays,
				lastPlayedAt: m.lastPlayedAt,
				inStation: heardHere.has(it.id),
				// Per deck item: the same song could sit in a deck twice for different reasons.
				kind: it.kind ?? null,
				// Only once the own playlists were ever counted.
				...(counted ? { playlists: pc(it.id) } : {}),
			};
		};
	}

	public sessionView(stationId?: number, limit = 51) {
		const session = this.savedSession(stationId);
		const st = session ? this.stationRow(session.stationId) : null;
		const deck = st ? this.deckOf(st) : null;
		if (!session || !deck) return null;
		const upcoming = deck.items.slice(
			session.currentIndex,
			session.currentIndex + Math.min(1000, Math.max(1, limit)),
		);
		const tracks = this.lookupTracks(
			upcoming.map((it) => it.id),
			this.usedSources(),
		);
		const facts = this.songFacts(session.stationId, upcoming);
		// Every song's rating and its write number read together, once for the whole queue.
		const clock = this.ratingClock();
		const queue = upcoming.flatMap((it, n) => {
			const track = tracks.get(it.id);
			return track
				? [
						{
							entryId: session.entryIds[session.currentIndex + n]!,
							track: this.view(track, clock),
							facts: facts(it),
						},
					]
				: [];
		});
		return {
			sessionId: session.sessionId,
			stationId: session.stationId,
			entryId: session.entryIds[session.currentIndex]!,
			orderRevision: session.orderRevision,
			progressMs: session.progressMs,
			observedAt: session.observedAt,
			status: session.status,
			pending:
				session.pending !== null ||
				(session.controller !== "native" && !!this.plannedIntent(session.stationId)),
			queue,
		};
	}

	private checkpoint(st: StationRow, deck: Deck, obs: PlayerObservation | null): void {
		let session = this.savedSession(st.id);
		if (!session && (deck.lastTrackId || obs?.contextUri === this.deckUri(st)))
			session = this.createSession(st, deck);
		// An unconfirmed command expires instead of freezing the saved place. A
		// playlist write still being retried keeps its hold: until it lands,
		// positions in the player mean the order before it.
		if (
			session?.pending &&
			session.controller !== "native" &&
			this.now() - (session.pending.startedAt ?? 0) > PENDING_EXPIRE_MS &&
			(session.pending.kind !== "publish" ||
				(!this.kvGet(`deck_intent:${st.id}`) && !this.kvGet(`extend_intent:${st.id}`)))
		) {
			this.log(
				"info",
				"session",
				`„${st.name}“: unbestätigter Befehl (${session.pending.kind}) verworfen — die Stelle wird wieder mitgeschrieben`,
			);
			session.pending = null;
			this.saveSession(session);
		}
		if (
			session?.pending?.kind === "resume" &&
			session.controller !== "native" &&
			obs?.contextUri === session.contextUri &&
			obs.isPlaying &&
			obs.at >= (session.pending.startedAt ?? session.observedAt ?? 0)
		) {
			const matches = deck.items
				.map((it, i) => (it.id === obs.trackId ? i : -1))
				.filter((i) => i >= 0);
			const index =
				obs.contextOffset != null && matches.includes(obs.contextOffset)
					? obs.contextOffset
					: matches.length === 1
						? matches[0]!
						: -1;
			// A fresh own-context observation confirms the desired state. Unrelated
			// playback and ambiguous occurrences cannot acknowledge the operation.
			if (index >= 0 && (session.pending.phase === "prepared" || index === session.currentIndex))
				session.pending = null;
		}
		if (session?.pending?.kind === "next" && obs?.contextUri === session.contextUri) {
			const matches = deck.items
				.map((it, i) => (it.id === obs.trackId ? i : -1))
				.filter((i) => i >= 0);
			const index =
				obs.contextOffset != null && matches.includes(obs.contextOffset)
					? obs.contextOffset
					: matches.length === 1
						? matches[0]!
						: -1;
			if (index > session.currentIndex) {
				session.pending = null;
				session.currentIndex = index;
				session.progressMs = obs.progressMs;
				session.observedAt = obs.at;
				this.saveSession(session);
			}
		}
		if (
			!session ||
			(session.pending &&
				!(session.pending.kind === "resume" && session.pending.phase === "prepared")) ||
			session.controller === "native"
		)
			return;
		if (!obs) session.status = "disconnected";
		else if (obs.contextUri !== session.contextUri) session.status = "external";
		else if (session.observedAt == null || obs.at >= session.observedAt) {
			if (this.kvGet<number>("active_session_station") !== st.id)
				this.kvSet("active_session_station", st.id);
			const matches = deck.items
				.map((it, i) => (it.id === obs.trackId ? i : -1))
				.filter((i) => i >= 0);
			const offset = obs.contextOffset;
			if (matches.length > 1 && offset == null) {
				session.status = "ambiguous";
				this.saveSession(session);
				return;
			}
			const index =
				offset != null && matches.includes(offset)
					? offset
					: matches.length === 1
						? matches[0]!
						: matches.includes(session.currentIndex)
							? session.currentIndex
							: -1;
			if (index >= 0 && index < session.currentIndex) {
				// A player in this playlist at an earlier place: another device
				// resuming what it had loaded days ago, or a tap in Spotify itself.
				// The saved place is where true-shuffle's order got to, and it
				// never moves back — the station waits there until it is its turn.
				session.status = "external";
			} else if (index >= 0) {
				session.currentIndex = index;
				// Within the current song the latest observation wins, including a
				// backwards seek; across songs only forward (see above).
				session.progressMs =
					Number.isFinite(obs.progressMs) && obs.progressMs >= 0 ? obs.progressMs : null;
				session.observedAt = obs.at;
				session.status = obs.isPlaying ? "active" : "paused";
			} else session.status = "ambiguous";
		}
		this.saveSession(session);
	}

	/**
	 * Spotify listed the song at the saved place, in this playlist, stamped
	 * after the look that saved the place: that occurrence is over while no
	 * look saw the player — heard to its end or left after 30 s or more —
	 * and the place moves on to the next song, from its start (owner
	 * decision 2026-10-09: an occurrence Spotify lists as played is never
	 * started again; Spotify cannot tell a finished play from a late skip).
	 * The stamp must come more than the clock slack after that look, so a
	 * listing of an earlier play never moves it; another context moves
	 * nothing, and a look at this playlist right now decides by itself.
	 * Listings are taken in order, so unseen songs played one after another
	 * move it along.
	 */
	private advanceListed(
		st: StationRow,
		deck: Deck,
		plays: readonly RecentPlay[],
		obs: PlayerObservation | null,
	): void {
		const session = this.savedSession(st.id);
		if (!session || session.pending || session.controller === "native") return;
		if (obs?.contextUri === session.contextUri) return;
		let moved = false;
		for (const p of plays.slice().sort((a, b) => a.playedAt - b.playedAt)) {
			if (p.contextUri !== session.contextUri || session.observedAt == null) continue;
			const item = deck.items[session.currentIndex];
			if (!item || item.id !== p.trackId || session.currentIndex + 1 >= deck.items.length) continue;
			if (p.playedAt <= session.observedAt + LISTED_SLACK_MS) continue;
			session.currentIndex += 1;
			session.progressMs = 0;
			session.observedAt = p.playedAt;
			moved = true;
		}
		if (!moved) return;
		this.log(
			"info",
			"session",
			`„${st.name}“: Spotify meldet den Song als gespielt — es geht mit dem nächsten weiter`,
		);
		this.saveSession(session);
	}

	/**
	 * The start of a new order is settled: it plays (or may play), so nothing
	 * of the old one comes back.
	 */
	private leaveReplaced(old: Replaced): void {
		const now = this.stationRow(old.row.id);
		const deck = now ? this.deckOf(now) : null;
		if (deck) this.reconcileLaneNotes(old.row.id, deck);
	}

	/**
	 * Spotify clearly refused to start the new order: nothing of it was heard,
	 * so deck and saved place are the old ones again. Its playlist still holds
	 * the new order; the noted way back is taken by the next „fortsetzen“.
	 */
	private putBackReplaced(old: Replaced): void {
		const id = old.row.id;
		const st = this.stationRow(id);
		const prev = this.deckOf(old.row);
		// Something else took the place in the meantime: that stays.
		if (!st || !prev || this.savedSession(id)?.sessionId !== old.by) {
			this.leaveReplaced(old);
			return;
		}
		this.db.transaction(() => {
			const back = this.takeBackPasses(prev, old.carried);
			this.db.run(
				`UPDATE stations SET deck = ?, deck_dirty = MAX(deck_dirty, ?), fresh_remaining = ?, pool_size = ?, stats = ? WHERE id = ?`,
				JSON.stringify(back),
				old.row.deck_dirty,
				old.row.fresh_remaining,
				old.row.pool_size,
				old.row.stats,
				id,
			);
			this.saveSession({ ...old.session, pending: null });
			this.rebindSession(st);
			this.kvSet(`deck_intent:${id}`, restoreIntent(prev));
			this.kvDel(`extend_intent:${id}`);
			this.reconcileLaneNotes(id, prev);
		});
	}

	private async resumeSession(
		stationId: number,
		deviceId?: string | null,
		opts: {
			newQueue?: boolean;
			sessionId?: string;
			deadline?: RequestDeadline;
			/** Automatic „Nach diesem Song fortsetzen“: only while this song still stands at its end. */
			afterSong?: TrackId;
		} = {},
	): Promise<PlayResult> {
		const st = this.stationRow(stationId);
		if (!st) return fail("unknown", "Diese Warteschlange gibt es nicht.");
		// Any explicit start supersedes a waiting „Nach diesem Song fortsetzen“ (P5).
		if (this.kvGet("continue_after") !== null) this.kvDel("continue_after");
		let session = this.savedSession(stationId);
		if (opts.sessionId && session?.sessionId !== opts.sessionId)
			return fail("unknown", "Die Ansicht ist veraltet. Bitte aktualisieren.");
		const budget = new RequestBudget(BUDGET_PER_INVOCATION, opts.deadline ?? null);
		const client = this.client(budget);
		let transportAttempted = false;
		// The old order a „Neu mischen“ has just replaced, until its start is settled.
		const swap: { old: Replaced | null } = { old: null };
		try {
			this.transportRevision += 1;
			// The automatic continuation re-checks before anything is sent or written
			// (the deck playlist included): its own fresh look must still show the
			// song stopped at its end. Anything else is the listener's or unknown,
			// and nothing is started (1.4.1 review R132B-DUE).
			const afterSongRefusal = (looked: boolean): string | null => {
				if (!opts.afterSong) return null;
				const now = this.kvGet<PlayerSnapshot>("player")?.obs ?? null;
				const atEnd =
					looked &&
					now?.trackId === opts.afterSong &&
					!now.isPlaying &&
					now.durationMs > 0 &&
					now.progressMs >= now.durationMs;
				if (atEnd) return null;
				return !looked
					? "Spotify hat gerade nicht geantwortet; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter."
					: now?.isPlaying
						? `${now.trackId === opts.afterSong ? "Der Song läuft wieder" : "Jetzt läuft ein anderer Song"}; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.`
						: "Die Wiedergabe steht nicht mehr am Ende des Songs; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.";
			};
			if (opts.afterSong) {
				const looked = await this.sync(budget, {
					force: true,
					observationOnly: true,
					playerOnly: true,
				});
				const refusal = afterSongRefusal(looked);
				if (refusal) return fail("unknown", refusal);
			}
			// A noted way back is no plan of its own: „Neu mischen“ plans afresh.
			const intent = this.plannedIntent(stationId);
			const halfWritten = !intent && this.kvGet(`deck_intent:${stationId}`) !== null;
			if (intent && st.playlist_id) {
				await this.writeOrder(
					client,
					st,
					intent.layout.map((slot) => slot.trackId),
				);
				this.kvDel(`deck_intent:${stationId}`);
				this.kvDel(`extend_intent:${stationId}`);
			}
			// The saved order stands, only Spotify's playlist does not (a new one
			// broke off, or the playlist is missing): it gets that order back.
			const saved = this.deckOf(st);
			if (session && saved?.items.length && !opts.newQueue && (halfWritten || !st.playlist_id))
				await this.restoreOrder(client, st, saved);
			// Capture the checkpoint without running automatic playback repair
			// ahead of this explicit start/device-selection command.
			const observed = await this.sync(budget, {
				force: true,
				observationOnly: true,
				// Replanning still needs fresh history; a stable resume only needs
				// the actual unfinished occurrence and provider mode/device sample.
				playerOnly: !!session && !opts.newQueue && !!st.deck && !!st.playlist_id && !intent,
			});
			// The last look before anything is started must still show the song
			// stopped at its end; a song started in between wins (R132B-DUE).
			const lateRefusal = afterSongRefusal(observed);
			if (lateRefusal) return fail("unknown", lateRefusal);
			const fresh = this.stationRow(stationId)!;
			if (!session && this.stationOrphaned(fresh)) throw this.noSourceError(fresh);
			let deck = this.deckOf(fresh);
			let target: { id: string; name: string } | null = null;
			if (opts.newQueue && !intent && session && deck) {
				// Nowhere to play: said before anything is written for it.
				target = await this.pickDevice(client, deviceId ?? null, { observed });
				if (!target) return fail("no_device", NO_DEVICE_MESSAGE);
			}
			if (
				(opts.newQueue && !intent) ||
				(!session && fresh.deck_dirty === 1) ||
				!deck ||
				!fresh.playlist_id
			) {
				this.rebuilding.add(stationId);
				try {
					deck = await this.rebuildDeck(
						client,
						fresh,
						"start",
						opts.newQueue ? this.shownHeardSong() : null,
						(old) => {
							swap.old = old;
						},
					);
				} finally {
					// Until the new order's start is settled, nobody appends to it.
					if (!swap.old) this.rebuilding.delete(stationId);
				}
				session = this.savedSession(stationId);
			}
			if (!deck?.items.length) return fail("empty", "Diese Warteschlange hat keine Songs.");
			session = session ? this.savedSession(stationId) : null;
			session ??= this.createSession(fresh, deck);
			// Journal the candidate without replacing the visible saved station.
			// A definitive refusal must leave the previous station available.
			// Submitted ambiguous commands still become visible for reconciliation.
			session.pending = {
				operationId: session.pending?.operationId ?? crypto.randomUUID(),
				kind: "resume",
				deviceId,
				phase: "prepared",
				startedAt: this.now(),
			};
			this.saveSession(session);
			target ??= await this.pickDevice(client, deviceId ?? null, { observed });
			if (!target) {
				const current = this.savedSession(stationId);
				if (
					current?.sessionId === session.sessionId &&
					current.pending?.operationId === session.pending?.operationId
				) {
					current.pending = null;
					current.status = "disconnected";
					this.saveSession(current);
				}
				return fail("no_device", NO_DEVICE_MESSAGE);
			}
			const snapshot = this.kvGet<PlayerSnapshot>("player");
			if (
				observed &&
				!opts.newQueue &&
				session.controller !== "native" &&
				snapshot?.obs?.isPlaying &&
				!snapshot.obs.shuffle &&
				snapshot.repeat === "off" &&
				snapshot.obs.contextUri === session.contextUri &&
				snapshot.obs.trackId === deck.items[session.currentIndex]?.id &&
				target.id === snapshot.device?.id
			) {
				session.pending = null;
				session.controller = "spotify";
				session.playbackEpoch += 1;
				session.status = "active";
				this.saveSession(session);
				this.kvSet("active_session_station", stationId);
				await this.deferPlayerObservation();
				return { ok: true, deviceName: target.name, acceptedAt: this.now() };
			}
			const replacedSong = this.shownHeardSong();
			// Automatic continuation: Spotify calls since the last look (modes, a
			// device list, a rewritten playlist) take time in which the listener may
			// start a song; one more look right before the start (1.4.2 re-review).
			// Refused here, nothing was sent and the prepared start is released.
			let lookedAt = 0;
			const afterSongLastLook = async () => {
				if (!opts.afterSong) return;
				// The window starts before the look: waits inside it count too.
				lookedAt = this.now();
				const looked = await this.sync(budget, {
					force: true,
					observationOnly: true,
					playerOnly: true,
				});
				const refusal = afterSongRefusal(looked);
				if (refusal) throw new HubError("unknown", refusal);
			};
			// A 401 on the automatic start is not sent again after the login renewal
			// (time in which C may have started): nothing was played, nothing starts.
			const afterSongPlay = async (o: Parameters<SpotifyClient["play"]>[0]) => {
				if (!opts.afterSong) return client.play(o);
				try {
					// Sent only within a few seconds of that look (a slow call before it
					// would leave time for another song): later, nothing is sent.
					return await client.play({ ...o, noAuthRetry: true, notAfter: lookedAt + 5_000 });
				} catch (err) {
					if (err instanceof SpotifyError && err.reason === "too_late")
						throw new HubError(
							"unknown",
							"Spotify hat zu langsam geantwortet; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.",
						);
					if (err instanceof SpotifyError && err.reason === "not_retried")
						throw new HubError(
							"unknown",
							"Spotify hat die Anmeldung erneuert; true-shuffle startet nichts von selbst. Mit „TrueShuffle fortsetzen“ geht es an deiner Stelle weiter.",
						);
					throw err;
				}
			};
			const start = async (device: { id: string; name: string }) => {
				// Only a successful observation from this command can avoid mode writes.
				// Unknown modes and a different target retain the ordered-start sequence.
				const sameDevice = observed && snapshot?.device?.id === device.id;
				if (!sameDevice || !snapshot?.obs || snapshot.obs.shuffle)
					await client.setShuffle(false, device.id);
				if (!sameDevice || snapshot?.repeat !== "off") await client.setRepeat("off", device.id);
				await afterSongLastLook();
				// Home Assistant: too little of its call left → nothing is sent.
				budget.beforeStart();
				session!.pending = { ...session!.pending!, phase: "submitted" };
				this.saveSession(session!);
				transportAttempted = true;
				await afterSongPlay({
					contextUri: session!.contextUri,
					position: session!.currentIndex,
					progressMs: session!.progressMs ?? 0,
					deviceId: device.id,
				});
			};
			try {
				try {
					await start(target);
				} catch (err) {
					if (!(err instanceof SpotifyError && err.kind === "no_device")) throw err;
					this.kvDel("spotify_devices");
					if (deviceId) throw err;
					// One definitive device rejection permits one fresh discovery; never
					// retry the vanished device or silently redirect an explicit selection.
					const fallback = await this.pickDevice(client, null, { exclude: target.id });
					if (!fallback) throw err;
					target = fallback;
					await start(target);
				}
			} catch (err) {
				if (
					!(
						err instanceof SpotifyError &&
						err.kind === "not_found" &&
						err.operation === "PUT /me/player/play" &&
						!this.justRemade(fresh)
					)
				)
					throw err;
				// Until the new playlist exists the old id stays; then the place is
				// bound to the new one, and only its order is still to be written.
				await this.replacePlaylist(client, fresh);
				session.contextUri = this.deckUri(fresh)!;
				await this.restoreOrder(client, fresh, deck);
				await afterSongLastLook();
				budget.beforeStart();
				await afterSongPlay({
					contextUri: session.contextUri,
					position: session.currentIndex,
					progressMs: session.progressMs ?? 0,
					deviceId: target.id,
				});
			}
			if (swap.old) this.leaveReplaced(swap.old);
			swap.old = null;
			if (replacedSong && replacedSong !== deck.items[session.currentIndex]?.id)
				this.noteShownPending(replacedSong);
			session.pending = null;
			session.controller = "spotify";
			session.playbackEpoch += 1;
			session.status = "active";
			this.saveSession(session);
			this.kvSet("active_session_station", stationId);
			this.transportRevision += 1;
			deck.ours = true;
			deck.inOrder = true;
			deck.top = session.currentIndex === 0;
			this.saveDeck(stationId, deck);
			this.kvSet("player_stale", 1);
			this.db.run(`UPDATE stations SET last_played_at = ? WHERE id = ?`, this.now(), stationId);
			await this.deferPlayerObservation();
			return { ok: true, deviceName: target.name, acceptedAt: this.now() };
		} catch (err) {
			if (err instanceof SpotifyError && ["no_device", "restricted"].includes(err.kind))
				this.kvDel("spotify_devices");
			const current = this.savedSession(stationId);
			const result = this.playError(err, transportAttempted);
			// Rejected commands and preflight failures did not start playback. Keep
			// the checkpoint, but release the pending control so the listener can retry.
			// This includes a rejected 401 followed by a failed token refresh: the
			// refresh operation is distinct from an ambiguous player-write outcome.
			if (
				current?.pending?.kind === "resume" &&
				current.sessionId === session?.sessionId &&
				current.pending.operationId === session.pending?.operationId &&
				(current.pending.phase === "prepared" || !result.uncertain)
			) {
				current.pending = null;
				this.saveSession(current);
			}
			if (swap.old) {
				if (result.uncertain) this.leaveReplaced(swap.old);
				else this.putBackReplaced(swap.old);
			}
			if (result.uncertain) {
				this.kvSet("active_session_station", stationId);
				this.transportRevision += 1;
			}
			if (result.uncertain || this.savedSession(stationId)?.pending?.phase === "submitted") {
				this.kvSet("player_stale", 1);
				await this.deferPlayerObservation();
			}
			return result;
		} finally {
			this.rebuilding.delete(stationId);
		}
	}

	private playError(err: unknown, transportAttempted = false): PlayResult {
		// A confirmed wait is said with it, never as „gleich noch einmal“ (1.4.2 re-review).
		const waitSaid = (ms: number | null | undefined) =>
			ms && ms > 0
				? `Frühestens in ${Math.ceil(ms / 60_000)} Min. nimmt Spotify wieder an.`
				: "Wann Spotify wieder annimmt, hat es nicht gesagt; ein Tipp versucht es einmal.";
		if (
			transportAttempted &&
			!(err instanceof HubError) &&
			(!(err instanceof SpotifyError) ||
				((err.kind === "network" || err.kind === "server") &&
					(!err.operation || /^(PUT|POST) \/me\/player\/(play|pause|next)$/.test(err.operation))))
		)
			return {
				...fail(
					"unknown",
					"Spotify hat den Befehl noch nicht bestätigt. Der Zustand wird geprüft.",
				),
				uncertain: true,
			};
		if (err instanceof HubError) {
			const code: PlayErrorCode =
				err.code === "not_ready" || err.code === "empty" ? err.code : "unknown";
			return fail(code, err.message);
		}
		if (err instanceof SpotifyError) {
			switch (err.kind) {
				case "premium":
					return fail("premium", "Spotify erlaubt das Starten nur mit Premium.");
				case "no_device":
					return fail(
						"no_device",
						"Kein Spotify-Gerät aktiv. Öffne Spotify auf Handy, PC oder Box und tippe nochmal.",
					);
				case "restricted":
					return fail(
						"restricted",
						"Dieses Gerät nimmt keine Fernsteuerung an. Wähle ein anderes.",
					);
				case "rate":
					this.setBackoff(err.retryAfterMs, "rate");
					return fail("rate", `Spotify bremst gerade. ${waitSaid(err.retryAfterMs)}`);
				case "quota":
					if (!err.scope) this.setBackoff(err.retryAfterMs, "quota");
					return fail("quota", `Spotify-Kontingent aufgebraucht. ${waitSaid(err.retryAfterMs)}`);
				case "auth_config":
					return fail("unknown", SPOTIFY_CONFIG_MESSAGE);
				case "auth":
					this.markAuthLost();
					return fail("auth", "Spotify-Anmeldung abgelaufen — bitte neu verbinden.");
				case "budget":
					return fail("unknown", "Zu viel auf einmal — tippe gleich nochmal.");
				default:
					return fail("unknown", `Spotify meldet: ${err.message}`);
			}
		}
		this.log("error", "play", String(err));
		return fail("unknown", "Das hat nicht geklappt. Versuch es nochmal.");
	}

	private async pickDevice(
		client: SpotifyClient,
		wanted: string | null,
		opts: { observed?: boolean; exclude?: string } = {},
	): Promise<{ id: string; name: string } | null> {
		const snapshot = this.kvGet<PlayerSnapshot>("player");
		const known = snapshot?.device;
		const cached = this.kvGet<{ at: number; devices: DeviceView[] }>("spotify_devices");
		if (wanted)
			return {
				id: wanted,
				name:
					known?.id === wanted
						? known.name
						: (cached?.devices.find((d) => d.id === wanted)?.name ?? "Spotify"),
			};
		if (!opts.exclude && opts.observed && known?.id && !known.restricted)
			return { id: known.id, name: known.name };
		const usable = (devices: DeviceView[]) => {
			const candidates = devices.filter((d) => !d.restricted && d.id !== opts.exclude);
			return (
				candidates.find((d) => d.active) ??
				candidates.find((d) => d.type === "Smartphone") ??
				candidates[0] ??
				null
			);
		};
		if (!opts.exclude && cached && this.now() - cached.at < 60_000) {
			const pick = usable(cached.devices);
			if (pick) return pick;
		}
		try {
			return usable(await this.readDevices(client));
		} catch (e) {
			if (
				!(e instanceof SpotifyError) ||
				e.operation !== "GET /me/player/devices" ||
				e.status !== 429
			)
				throw e;
			if (
				snapshot &&
				this.now() - snapshot.at < 60_000 &&
				known?.id &&
				!known.restricted &&
				known.id !== opts.exclude
			)
				return { id: known.id, name: known.name };
			return null;
		}
	}

	async devices(): Promise<DeviceView[]> {
		const cached = this.kvGet<{ at: number; devices: DeviceView[] }>("spotify_devices");
		if (cached && this.now() - cached.at < (cached.devices.length ? 60_000 : 5000))
			return cached.devices;
		return this.readDevices(this.client(new RequestBudget(4)));
	}

	private async readDevices(client: SpotifyClient): Promise<DeviceView[]> {
		const list = await client.devices();
		const devices = list
			.filter((d) => d.id)
			.slice(0, 100)
			.map((d) => ({
				id: d.id!,
				name: d.name,
				type: d.type,
				active: d.is_active,
				restricted: d.is_restricted,
			}));
		this.kvSet("spotify_devices", { at: this.now(), devices });
		return devices;
	}

	private async deferPlayerObservation(): Promise<void> {
		this.kvSet("player_observation_due", this.now() + 1000);
		await this.scheduleSoon(1000);
	}

	playerAction(
		action: "pause" | "resume" | "next",
		expected: { sessionId?: string; entryId?: string } = {},
	): Promise<PlayResult> {
		const task = this.commandTail.then(() => this.performPlayerAction(action, expected));
		this.commandTail = task.catch(() => undefined);
		return task;
	}
	private async performPlayerAction(
		action: "pause" | "resume" | "next",
		expected: { sessionId?: string; entryId?: string },
	): Promise<PlayResult> {
		let current = this.savedSession();
		let nextObserved = false;
		// Unfenced remotes can request the next song immediately after a skip.
		// Reconcile the previous intent first; replaying an old entry stays rejected.
		if (action === "next" && current?.pending?.kind === "next" && !expected.entryId) {
			nextObserved = await this.sync(new RequestBudget(8), {
				force: true,
				observationOnly: true,
				playerOnly: true,
			});
			current = this.savedSession();
		}
		if (
			(expected.sessionId && current?.sessionId !== expected.sessionId) ||
			(expected.entryId && current?.entryIds[current.currentIndex] !== expected.entryId)
		)
			return fail("unknown", "Die Ansicht ist veraltet. Bitte aktualisieren.");
		if (action === "next" && current?.pending?.kind === "next")
			return fail(
				"unknown",
				"Spotify hat den letzten Sprung noch nicht bestätigt. Die Warteschlange bleibt gespeichert.",
			);
		const budget = new RequestBudget(6);
		const client = this.client(budget);
		let transportAttempted = false;
		try {
			if (action === "resume") {
				const session = this.savedSession();
				if (session) return this.resumeSession(session.stationId);
			}
			if (action === "pause") {
				this.transportRevision += 1;
				transportAttempted = true;
				await client.pause();
				this.transportRevision += 1;
				// Acknowledgement changes transport status, never observed position.
				// The durable alarm reads the stopped position after this response.
				const session = this.savedSession();
				if (
					session &&
					session.controller !== "native" &&
					this.kvGet<PlayerSnapshot>("player")?.obs?.contextUri === session.contextUri
				) {
					session.status = "paused";
					session.playbackEpoch += 1;
					this.saveSession(session);
				}
			} else if (action === "resume") {
				this.transportRevision += 1;
				transportAttempted = true;
				await client.resume();
				this.transportRevision += 1;
			} else {
				this.transportRevision += 1;
				const observed =
					nextObserved ||
					(await this.sync(new RequestBudget(8), {
						force: true,
						observationOnly: true,
						playerOnly: true,
					}));
				const session = this.savedSession();
				// The player can advance naturally after the UI was drawn. Check the
				// newly observed occurrence before journaling or sending a skip.
				if (
					(expected.sessionId && session?.sessionId !== expected.sessionId) ||
					(expected.entryId && session?.entryIds[session.currentIndex] !== expected.entryId)
				)
					return fail("unknown", "Die Ansicht ist veraltet. Bitte aktualisieren.");
				const obs = this.kvGet<PlayerSnapshot>("player")?.obs;
				const row = session ? this.stationRow(session.stationId) : null;
				const deck = row ? this.deckOf(row) : null;
				// The station's context alone is no proof (NP06): a song queued in
				// Spotify plays inside it too. Only the saved entry's song is its own.
				const own =
					observed &&
					session &&
					session.controller !== "native" &&
					obs?.contextUri === session.contextUri &&
					!!obs.trackId &&
					deck?.items[session.currentIndex]?.id === obs.trackId;
				if (expected.entryId && (!own || session.status === "ambiguous"))
					return fail("unknown", "Der angezeigte Song ist nicht bestätigt. Bitte aktualisieren.");
				if (own) {
					session.pending = {
						operationId: crypto.randomUUID(),
						kind: "next",
						phase: "submitted",
						startedAt: this.now(),
					};
					this.saveSession(session);
				}
				transportAttempted = true;
				await client.next();
				this.transportRevision += 1;
				if (own) {
					session.pending = { ...session.pending!, phase: "submitted" };
					session.playbackEpoch += 1;
					this.saveSession(session);
				}
			}
			// The next look at the interface must read the player, not the old snapshot.
			this.kvSet("player_stale", 1);
			await this.deferPlayerObservation();
			return { ok: true, acceptedAt: this.now() };
		} catch (err) {
			const result = this.playError(err, transportAttempted);
			const pending = this.savedSession();
			if (action === "next" && pending?.pending?.kind === "next" && !result.uncertain) {
				pending.pending = null;
				this.saveSession(pending);
			}
			if (result.uncertain) {
				this.transportRevision += 1;
				this.kvSet("player_stale", 1);
				await this.deferPlayerObservation();
			}
			return result;
		}
	}

	/**
	 * "Next" on a song Spotify plays outside true-shuffle's confirmed order
	 * (NP06), in the same command line as every other player command. A fresh
	 * look first: only while it still shows exactly the named play on the named
	 * device for this account is Spotify's device-bound "next" sent — once,
	 * never repeated; an unclear answer is said, and the next look tells. No
	 * true-shuffle journal, epoch or saved place is touched, no playlist written,
	 * no true-shuffle playback started; the existing reconciliation reads what
	 * follows. Spotify's "next" names no song: a player moved by someone else
	 * between that look and the request cannot be excluded.
	 */
	observedNext(target: ObservedTarget): Promise<PlayResult> {
		const task = this.commandTail.then(() => this.performObservedNext(target));
		this.commandTail = task.catch(() => undefined);
		return task;
	}

	private async performObservedNext(target: ObservedTarget): Promise<PlayResult> {
		const changed = (): PlayResult => ({
			...fail("unknown", "Der angezeigte Song läuft so nicht mehr. Es wurde nichts übersprungen."),
			observedChanged: true,
		});
		if (target.account !== this.kvGet<{ id: string }>("profile")?.id) return changed();
		let transportAttempted = false;
		let sent: ObservedNextSent | null = null;
		try {
			this.transportRevision += 1;
			const observed = await this.sync(new RequestBudget(8), {
				force: true,
				observationOnly: true,
				playerOnly: true,
			});
			if (!observed)
				return fail(
					"unknown",
					"Spotify ließ sich gerade nicht lesen. Es wurde nichts übersprungen.",
				);
			const snap = this.kvGet<PlayerSnapshot>("player");
			const seen = this.observedPlayer(snap).target;
			if (
				!seen ||
				seen.trackId !== target.trackId ||
				seen.deviceId !== target.deviceId ||
				seen.playId !== target.playId ||
				!/^\d{1,16}$/.test(target.observationId) ||
				Number(target.observationId) > (snap?.at ?? 0)
			)
				return changed();
			// Sent already for this very play and no look has shown it over: never again.
			if (this.observedNextSent(snap))
				return {
					...fail(
						"unknown",
						"Weiter ist für diesen Song schon an Spotify gesendet und noch nicht bestätigt. Es wird nicht wiederholt; die nächste Meldung von Spotify zeigt es.",
					),
					observedPending: true,
				};
			if (!target.deviceId)
				return fail(
					"restricted",
					"Spotify nennt kein Gerät für diesen Song. Es wurde nichts übersprungen.",
				);
			const client = this.client(new RequestBudget(6));
			// Held before Spotify is asked: an answer lost after it acted holds it too.
			// Another device's open "next" stays; one left for this device is over.
			sent = {
				account: target.account,
				trackId: target.trackId,
				deviceId: target.deviceId,
				playId: seen.playId,
				at: this.now(),
			};
			this.kvSet("observed_next_sent", [
				...this.observedNextHeld().filter((x) => x.deviceId !== target.deviceId),
				sent,
			]);
			transportAttempted = true;
			await client.next(target.deviceId);
			this.transportRevision += 1;
			this.kvSet("player_stale", 1);
			await this.deferPlayerObservation();
			// Spotify's acknowledgement only; a later look confirms the change.
			return { ok: true, acceptedAt: this.now() };
		} catch (err) {
			const result = this.playError(err, transportAttempted);
			if (result.uncertain) {
				this.transportRevision += 1;
				this.kvSet("player_stale", 1);
				await this.deferPlayerObservation();
			} else if (transportAttempted && sent) {
				// Refused: only this "next" is freed, another device's stays held.
				const mine = sent;
				const open = this.observedNextHeld().filter(
					(x) => !(x.deviceId === mine.deviceId && x.playId === mine.playId && x.at === mine.at),
				);
				if (open.length > 0) this.kvSet("observed_next_sent", open);
				else this.kvDel("observed_next_sent");
			}
			return result;
		}
	}

	/** The skip a "Nie wieder" on an observed play may cause (see `observedNext`). */
	private async skipObserved(
		t: ObservedTarget,
	): Promise<{ skipped: boolean; skipError?: string; observedSkip: ObservedSkip }> {
		const r = await this.observedNext(t);
		if (r.ok) return { skipped: true, observedSkip: "skipped" };
		if (r.observedPending) return { skipped: false, observedSkip: "pending" };
		if (r.observedChanged) return { skipped: false, observedSkip: "over" };
		return {
			skipped: false,
			skipError: r.error?.message ?? "Spotify hat abgelehnt.",
			observedSkip: r.uncertain ? "uncertain" : "failed",
		};
	}

	// =======================================================================
	// Listener input
	// =======================================================================

	/**
	 * `bound` (CTO playback boundary, 2026-10-15): an occurrence — "Nie wieder"
	 * skips exactly that one, if it is still the one playing (`skipOccurrence`).
	 * `null` or left out — an answer that names none (an HTTP call without
	 * `expected`, the rating sheet, an old direct call): it only rates and never
	 * skips, since a late one could reach a newer play ("kein automatisches Next
	 * aus alter Bewertung"). Not attributed to the play running now, a stored
	 * "Nie wieder" spares that play from the station guard too (`spareRunningPlay`);
	 * every play that begins after it is moved on as before. `playing` is no
	 * longer read (kept so old callers compile).
	 *
	 * An observed target (NP06): the song Spotify was seen playing, also outside
	 * every station and the library. The rating holds song-wide as any other; it
	 * is attributed to no true-shuffle play (spared like an answer naming none).
	 * "Nie wieder" then moves on exactly that observed play while a fresh look
	 * still shows it (`observedNext`); over by then, it says so ("over") and
	 * nothing is skipped. A target of another song or account stores nothing.
	 */
	async thumb(
		trackId: TrackId,
		value: -1 | 0 | 1,
		playing?: boolean,
		bound?: Occurrence | ObservedTarget | null,
	): Promise<{ skipped: boolean; skipError?: string; observedSkip?: ObservedSkip }> {
		let skipped = false;
		let skipError: string | undefined;
		let observedSkip: ObservedSkip | undefined;
		if (!/^[A-Za-z0-9]{22}$/.test(trackId)) throw new HubError("bad_track", "Ungültige Song-ID");
		const observed = bound && "kind" in bound && bound.kind === "observed" ? bound : null;
		const occurrence = observed ? null : (bound as Occurrence | null | undefined);
		if (observed && observed.trackId !== trackId)
			throw new HubError("bad_target", "Die Wiedergabe-Angabe passt nicht zu diesem Song.", 400);
		if (observed && observed.account !== this.kvGet<{ id: string }>("profile")?.id)
			throw new HubError("stale_target", "Die Ansicht ist veraltet. Bitte aktualisieren.", 409);
		// The rating and the note sparing a play it is not attributed to commit
		// together, before any wait: a failure stores neither (spareRunningPlay).
		this.ratingTransaction(() => {
			this.applyThumb(trackId, value);
			if (value === -1) this.spareRunningPlay(trackId, occurrence);
		});
		if (value === -1 && observed)
			({ skipped, skipError, observedSkip } = await this.skipObserved(observed));
		else if (value === -1)
			({ skipped, skipError } = await this.skipAnswered(trackId, playing, occurrence));
		this.log(
			"info",
			"thumb",
			`${value === 1 ? "Daumen hoch" : value === -1 ? "Daumen runter" : "Daumen zurückgesetzt"}: ${this.describe(trackId)}`,
		);
		await this.scheduleSoon(2000);
		const answer = skipError ? { skipped, skipError } : { skipped };
		return observedSkip ? { ...answer, observedSkip } : answer;
	}

	/**
	 * What a thumb changes in stored data, all at once, and what exactly it
	 * changed. Down: the song's discoveries are rejected, decks planning it are
	 * planned anew, decks whose older versions held it watch for it (the skip,
	 * if it plays, comes after, see `thumb`). Up: every station ban of it goes,
	 * its discoveries are kept (and it is put into the Spotify discoveries
	 * playlist). Every rating write counts in the rating clock, and makes any
	 * earlier rating of the song from the Verlauf one that can no longer be
	 * taken back.
	 */
	private applyThumb(trackId: TrackId, value: -1 | 0 | 1): ThumbEffects {
		return this.ratingTransaction(() => {
			const at = this.now();
			const before = this.liveRow(trackId);
			this.updateLive(trackId, (r) => ({ ...r, thumb: value }));
			const eff: ThumbEffects = {
				trackId,
				value,
				prev: (before?.thumb ?? 0) as -1 | 0 | 1,
				at,
				created: before === null,
				rowAfter: this.rowRest(this.liveRow(trackId)),
				discoveries: [],
				bans: [],
				formerOff: [],
				dirtied: [],
				keepJob: false,
			};
			const discoveries = () =>
				this.db.all<{ station_id: number; status: string; updated_at: number }>(
					`SELECT station_id, status, updated_at FROM discoveries WHERE id = ?`,
					trackId,
				);
			if (value === -1) {
				const rows = discoveries();
				this.db.run(
					`UPDATE discoveries SET status = 'rejected', updated_at = ? WHERE id = ?`,
					at,
					trackId,
				);
				eff.discoveries = rows.map((r) => ({
					station: r.station_id,
					before: { status: r.status, updated_at: r.updated_at },
					after: { status: "rejected", updated_at: at },
					row: this.discoveryRow(r.station_id, trackId),
				}));
				// Stations planning to play it leave it out next time.
				eff.dirtied = this.dirtyDecksHolding(trackId, null);
				// Stations whose older versions held it watch for it more closely.
				for (const st of this.stations()) {
					const d = this.deckOf(st);
					if (!d || d.formerOff?.includes(trackId) || !formerNow(d, at).has(trackId)) continue;
					d.formerOff = [...(d.formerOff ?? []), trackId];
					this.saveDeck(st.id, d);
					eff.formerOff.push({ station: st.id, writtenAt: d.writtenAt, plan: planKey(d) });
				}
			}
			if (value === 1) {
				// "Nie wieder auf diesem Sender" ends with a thumb up, on every station.
				eff.bans = this.db
					.all<{ station_id: number; at: number }>(
						`SELECT station_id, at FROM bans WHERE track_id = ?`,
						trackId,
					)
					.map((b) => ({ station: b.station_id, at: b.at }));
				this.db.run(`DELETE FROM bans WHERE track_id = ?`, trackId);
				const rows = discoveries();
				if (rows.some((r) => r.status !== "kept")) {
					this.db.run(
						`UPDATE discoveries SET status = 'kept', updated_at = ? WHERE id = ?`,
						at,
						trackId,
					);
					eff.discoveries = rows.map((r) => ({
						station: r.station_id,
						before: { status: r.status, updated_at: r.updated_at },
						after: { status: "kept", updated_at: at },
						row: this.discoveryRow(r.station_id, trackId),
					}));
					eff.keepJob = !this.jobExists(`keep:${trackId}`);
					this.keepDiscovery(trackId);
					if (eff.keepJob) {
						const job = this.db.first<{ created_at: number; updated_at: number }>(
							`SELECT created_at, updated_at FROM jobs WHERE key = ?`,
							`keep:${trackId}`,
						);
						if (job) eff.keepJobAt = { created: job.created_at, updated: job.updated_at };
					}
				}
			}
			this.ratingWritten(trackId);
			return eff;
		});
	}

	/** A discovery row as stored, whole. */
	private discoveryRow(stationId: number, id: TrackId): string {
		return JSON.stringify(
			this.db.first(`SELECT * FROM discoveries WHERE station_id = ? AND id = ?`, stationId, id),
		);
	}

	/** A memory row as stored, the rating aside: to see whether anything else changed since. */
	private rowRest(r: MemoryRow | null): string {
		if (!r) return "";
		const { thumb: _thumb, ...rest } = r;
		return JSON.stringify([
			rest.last_played_at,
			rest.plays,
			rest.early_skips,
			rest.last_skipped_at,
			rest.consumed_at ?? null,
			rest.verdict ?? null,
			rest.verdict_at ?? null,
		]);
	}

	// =======================================================================
	// Ratings from the Verlauf: receipts and taking back
	// =======================================================================

	/**
	 * A rating change and its bookkeeping: all of it stored, or — on any
	 * failure — none of it, and nothing read into memory during it survives:
	 * memory rows and stations are read again, pools counted again.
	 */
	private ratingTransaction<R>(fn: () => R): R {
		try {
			return this.db.transaction(fn);
		} catch (err) {
			this.liveLookups.clear();
			this.cache.stations = null;
			this.poolVersion++;
			throw err;
		}
	}

	private ratingClock(): RatingClock {
		return this.kvGet<RatingClock>("rating_clock") ?? { seq: 0, floor: 0, touched: {} };
	}

	/** The song's latest rating write number (an upper bound once it fell out of the clock). */
	private ratedSeq(id: TrackId, clock = this.ratingClock()): number {
		return clock.touched[id] ?? clock.floor;
	}

	/** A rating of the song was written (by any path): count it, and end earlier receipts' undo. */
	private ratingWritten(id: TrackId): number {
		const c = this.ratingClock();
		c.seq += 1;
		c.touched[id] = c.seq;
		const entries = Object.entries(c.touched);
		if (entries.length > RATING_TOUCHED_MAX) {
			entries.sort((a, b) => a[1] - b[1]);
			for (const [k, v] of entries.slice(0, entries.length - RATING_TOUCHED_MAX)) {
				c.floor = Math.max(c.floor, v);
				delete c.touched[k];
			}
		}
		this.kvSet("rating_clock", c);
		const receipts = this.ratingReceipts();
		let changed = false;
		for (const r of receipts)
			if (r.trackId === id && !r.superseded) {
				r.superseded = true;
				changed = true;
			}
		if (changed) this.kvSet("rating_receipts", receipts);
		return c.seq;
	}

	private ratingReceipts(): RatingReceipt[] {
		return this.kvGet<RatingReceipt[]>("rating_receipts") ?? [];
	}

	private saveReceipt(rc: RatingReceipt): void {
		const rest = this.ratingReceipts().filter((r) => r.id !== rc.id);
		this.kvSet("rating_receipts", [rc, ...rest].slice(0, RATING_RECEIPTS_MAX));
	}

	/** Rated since by any path — or its exact number no longer known (the clock forgot the song). */
	private outdated(rc: RatingReceipt): boolean {
		return rc.superseded || this.ratedSeq(rc.trackId) !== rc.seq;
	}

	private receiptView(rc: RatingReceipt): HistoryRatingReceipt {
		const { effects: _effects, keptOut: _keptOut, ...rest } = rc;
		const view = { ...rest, superseded: rc.undo ? rc.superseded : this.outdated(rc) };
		const lasting: string[] = [];
		if (rc.skip === "skipped")
			lasting.push(
				"Der Song wurde dabei übersprungen. Das bleibt so, auch wenn du die Bewertung zurücknimmst.",
			);
		if (rc.skip === "pending")
			lasting.push(
				"Ob der laufende Song dabei übersprungen wurde, ist unbekannt. Es wird nicht noch einmal versucht.",
			);
		return { ...view, lasting };
	}

	/**
	 * A rating from the Verlauf. `actionId` is the page's own id for this
	 * decision: sent again (its answer got lost), it is answered from the
	 * receipt and nothing is stored or skipped twice. `basis` is the song's
	 * rating write number the page knows: rated again since (another tab,
	 * Siri, the sheet), nothing is stored and the rating now is answered.
	 * The Verlauf rates only: "Nie wieder" never skips the song playing
	 * (CTO-04, 2026-10-15); the receipt says so ("none"). Receipts stored
	 * before still carry their skip outcome.
	 */
	async rateFromHistory(input: {
		actionId?: unknown;
		trackId?: unknown;
		value?: unknown;
		basis?: unknown;
	}): Promise<HistoryRateAnswer> {
		const { actionId, trackId, value, basis } = input;
		if (typeof actionId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(actionId))
			throw new HubError("bad_rating", "Ungültige Bewertung: Kennung fehlt.");
		if (typeof trackId !== "string" || !/^[A-Za-z0-9]{22}$/.test(trackId))
			throw new HubError("bad_track", "Ungültige Song-ID");
		if (value !== -1 && value !== 0 && value !== 1)
			throw new HubError("bad_rating", "Ungültige Bewertung.");
		if (typeof basis !== "number" || !Number.isInteger(basis) || basis < 0)
			throw new HubError("bad_rating", "Ungültige Bewertung: Stand fehlt.");
		const known = this.ratingReceipts().find((r) => r.id === actionId);
		if (known) {
			if (known.trackId !== trackId || known.value !== value)
				throw new HubError(
					"rating_reused",
					"Diese Bewertung wurde schon für etwas anderes verwendet. Bitte die Seite neu laden.",
					409,
				);
			return { kind: "done", receipt: this.receiptView(known) };
		}
		const clock = this.ratingClock();
		const seq = this.ratedSeq(trackId, clock);
		// Only on exactly the song's rating as the page read it: rated since, or
		// a number the song never had (another account's page, a reset, a
		// made-up one), nothing is stored.
		if (seq !== basis)
			return {
				kind: "changed",
				current: { value: (this.liveRow(trackId)?.thumb ?? 0) as -1 | 0 | 1, seq },
			};
		const rc = this.ratingTransaction((): RatingReceipt => {
			const effects = this.applyThumb(trackId, value);
			const receipt: RatingReceipt = {
				id: actionId,
				trackId,
				value,
				prev: effects.prev,
				at: effects.at,
				seq: this.ratedSeq(trackId),
				skip: "none",
				skipError: null,
				superseded: false,
				undo: null,
				effects,
			};
			this.saveReceipt(receipt);
			// Rates only (CTO-04): never attributed to a play, so a play of the song
			// already running is spared from the station guard as well — noted in
			// the same transaction as the rating and its receipt. A receipt sent
			// again (above) returns before this and notes nothing anew.
			if (value === -1) this.spareRunningPlay(trackId, null);
			return receipt;
		});
		this.log(
			"info",
			"thumb",
			`${value === 1 ? "Favorit" : value === -1 ? "Nie wieder" : "Bewertung entfernt"} (Verlauf): ${this.describe(trackId)}`,
		);
		await this.scheduleSoon(2000);
		const done = this.ratingReceipts().find((x) => x.id === actionId) ?? rc;
		return { kind: "done", receipt: this.receiptView(done) };
	}

	/**
	 * The receipt of a rating from the Verlauf (after a lost answer). Receipts
	 * are kept for the last ones only, so "none" alone proves nothing: it is
	 * "no" (not stored) only when the song's rating number shows no write since
	 * the `basis` the page sent with it; otherwise "unknown".
	 */
	historyRatingReceipt(actionId: string, trackId?: string, basis?: number): HistoryRatingLookup {
		const clock = this.ratingClock();
		const named = typeof trackId === "string" && /^[A-Za-z0-9]{22}$/.test(trackId);
		// What holds now for the song (a receipt only proves its own action).
		const current = named
			? {
					current: {
						value: (this.liveRow(trackId)?.thumb ?? 0) as -1 | 0 | 1,
						seq: this.ratedSeq(trackId, clock),
					},
				}
			: {};
		const rc = this.ratingReceipts().find((r) => r.id === actionId);
		if (rc) return { receipt: this.receiptView(rc), stored: "yes", ...current };
		// A rating stored on `basis` would have moved the song's number past it;
		// the number still at exactly `basis` proves nothing was stored. Any
		// other basis (passed, or never the song's) proves nothing.
		const proof = named && typeof basis === "number" && this.ratedSeq(trackId, clock) === basis;
		return { receipt: null, stored: proof ? "no" : "unknown", ...current };
	}

	/**
	 * Takes back a rating from the Verlauf: exactly what it changed and what
	 * has not changed again since. The rating before comes back (a memory row
	 * it made, still untouched, goes again); discoveries it rewrote get their
	 * state before while they still hold its state; station bans it lifted
	 * come back unless a newer one stands; decks whose watch list it extended
	 * lose that entry while they are still the same version; a song not yet
	 * handed to the Spotify discoveries playlist is not handed over. Stations
	 * it asked to plan anew are asked again (with the rating back) — a request
	 * to plan anew is never withdrawn, it may be someone else's too. A skip
	 * that happened stays, and so does a song already in the Spotify playlist.
	 * Rated again since (here, another tab, Siri), nothing changes: a conflict.
	 * Asked again, the same answer.
	 */
	async undoHistoryRating(actionId: string): Promise<{ receipt: HistoryRatingReceipt | null }> {
		const rc = this.ratingReceipts().find((r) => r.id === actionId);
		if (!rc) return { receipt: null };
		if (rc.undo) return { receipt: this.receiptView(rc) };
		const id = rc.trackId;
		const eff = rc.effects;
		this.ratingTransaction(() => {
			const notes: string[] = [];
			const at = this.now();
			if (this.outdated(rc)) {
				const rated = rc.superseded;
				rc.superseded = true;
				rc.undo = {
					at,
					outcome: "conflict",
					notes: [
						rated
							? "Der Song wurde inzwischen anders bewertet (hier, in einem anderen Tab oder per Kurzbefehl). Es wurde nichts zurückgenommen."
							: "Ob der Song inzwischen anders bewertet wurde, lässt sich nicht mehr genau sagen (seitdem wurden sehr viele Songs bewertet). Es wurde nichts zurückgenommen.",
					],
					value: (this.liveRow(id)?.thumb ?? 0) as -1 | 0 | 1,
					seq: this.ratedSeq(id),
				};
				this.saveReceipt(rc);
				return;
			}
			// The rating.
			const row = this.liveRow(id);
			if (eff.created && row && this.rowRest(row) === eff.rowAfter) {
				this.db.run(`DELETE FROM memory WHERE id = ?`, id);
				this.liveLookups.set(id, null);
				if (row.thumb === 1) this.noteLike(id, false);
			} else this.updateLive(id, (r) => ({ ...r, thumb: eff.prev }));
			// Discoveries: back where they were, unless they moved on since.
			for (const d of eff.discoveries) {
				const cur = this.discoveryRow(d.station, id);
				if (cur === "null") continue;
				if (cur === d.row)
					this.db.run(
						`UPDATE discoveries SET status = ?, updated_at = ? WHERE station_id = ? AND id = ?`,
						d.before.status,
						d.before.updated_at,
						d.station,
						id,
					);
				else
					notes.push(
						`Die Neuentdeckung auf der Kassette „${this.stationRow(d.station)?.name ?? d.station}“ hat sich inzwischen weiterentwickelt und bleibt so.`,
					);
			}
			// Station bans it lifted.
			for (const b of eff.bans) {
				if (!this.stationRow(b.station)) continue;
				const cur = this.db.first(
					`SELECT 1 FROM bans WHERE station_id = ? AND track_id = ?`,
					b.station,
					id,
				);
				if (!cur)
					this.db.run(
						`INSERT INTO bans (station_id, track_id, at) VALUES (?, ?, ?)`,
						b.station,
						id,
						b.at,
					);
			}
			// Watch lists of former deck versions.
			for (const f of eff.formerOff) {
				const st = this.stationRow(f.station);
				const d = st ? this.deckOf(st) : null;
				if (!st || !d) continue;
				if (planKey(d) === f.plan && d.formerOff?.includes(id)) {
					d.formerOff = d.formerOff.filter((x) => x !== id);
					this.saveDeck(st.id, d);
				} else if (planKey(d) !== f.plan)
					notes.push(
						`Die Kassette „${st.name}“ hat ihre Reihenfolge inzwischen neu geplant; sie plant mit der zurückgenommenen Bewertung erneut.`,
					);
			}
			// Plans: asked again, never withdrawn.
			for (const sid of eff.dirtied)
				if (this.stationRow(sid))
					this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, sid);
			for (const f of eff.formerOff)
				if (this.stationRow(f.station))
					this.db.run(`UPDATE stations SET deck_dirty = 1 WHERE id = ?`, f.station);
			// The Spotify discoveries playlist: a hand-over never tried is called
			// off; one tried already may have reached Spotify (an answer can get
			// lost), one done has — that stays, and is said.
			if (eff.keepJob) {
				const job = this.db.first<{ attempts: number; created_at: number; updated_at: number }>(
					`SELECT attempts, created_at, updated_at FROM jobs WHERE key = ?`,
					`keep:${id}`,
				);
				const own = !!job && job.created_at === eff.keepJobAt?.created;
				const untouched = own && job.attempts === 0 && job.updated_at === eff.keepJobAt?.updated;
				if (own) this.db.run(`DELETE FROM jobs WHERE key = ?`, `keep:${id}`);
				if (!untouched) {
					rc.keptOut = true;
					notes.push(
						own
							? "Der Song sollte schon in deine Spotify-Playlist mit den Neuentdeckungen; ob er dort angekommen ist, ist unklar. Er wird nicht noch einmal hinzugefügt, aber dort auch nicht entfernt."
							: job
								? "Der Song steht schon in deiner Spotify-Playlist mit den Neuentdeckungen und bleibt dort; die spätere Übernahme, die noch wartet, gehört nicht zu dieser Bewertung und bleibt."
								: "Der Song steht schon in deiner Spotify-Playlist mit den Neuentdeckungen und bleibt dort; true-shuffle entfernt dort nichts.",
					);
				}
			}
			// Pools are counted anew with the discoveries as they are now.
			if (eff.discoveries.length > 0) this.poolVersion++;
			const seq = this.ratingWritten(id);
			rc.superseded = true;
			rc.undo = {
				at,
				outcome: notes.length > 0 ? "partial" : "undone",
				notes,
				value: eff.prev,
				seq,
			};
			this.saveReceipt(rc);
		});
		const done = this.ratingReceipts().find((r) => r.id === actionId) ?? rc;
		if (done.undo && done.undo.outcome !== "conflict") {
			this.log("info", "thumb", `Bewertung zurückgenommen (Verlauf): ${this.describe(id)}`);
			await this.scheduleSoon(2000);
		}
		return { receipt: this.receiptView(done) };
	}

	/** The skip an answer may cause, by what it is bound to (see `thumb`). */
	private skipAnswered(
		trackId: TrackId,
		playing: boolean | undefined,
		bound: Occurrence | null | undefined,
	): Promise<{ skipped: boolean; skipError?: string }> {
		void playing;
		if (!bound) return Promise.resolve({ skipped: false });
		return this.skipOccurrence(trackId, bound);
	}

	/**
	 * A "Nie wieder" not attributed to the play running now (an earlier play's
	 * answer arriving late, or one naming no play) must not move a play of the
	 * song already running on — not at once and not at a later look of the
	 * station guard, also when the hub has not observed that play yet. Noted
	 * is when it was stored (`guard_spare`: song and time, kept with the other
	 * kv state, so it holds over a restart): the guard spares a play of the song
	 * that began no later than that (`spared`); a play that begins after it is
	 * moved on as before, and the note goes. Attributed — the answer named
	 * exactly the occurrence still current in the saved queue — nothing is
	 * noted: a skip of that play that failed stays the guard's to retry.
	 */
	private spareRunningPlay(trackId: TrackId, bound: Occurrence | null | undefined): void {
		const s = this.savedSession();
		const attributed =
			!!bound &&
			!!s &&
			s.sessionId === bound.sessionId &&
			s.entryIds[s.currentIndex] === bound.entryId;
		if (attributed) return;
		const now = this.now();
		// The saved queue's entry playing now, if it is this song: that occurrence is
		// spared while it stays current, even before the hub has observed it playing.
		const row = s ? this.stationRow(s.stationId) : null;
		const deck = row ? this.deckOf(row) : null;
		const entry =
			s && deck?.items[s.currentIndex]?.id === trackId
				? { sessionId: s.sessionId, entryId: s.entryIds[s.currentIndex]! }
				: {};
		const notes = this.spareNotes().filter((n) => n.id !== trackId);
		this.kvSet("guard_spare", [...notes, { id: trackId, at: now, ...entry }]);
	}

	/**
	 * The notes of `spareRunningPlay` whose play may still run — never dropped
	 * for age (a pause, a restart) or for other ratings: a note goes only once a
	 * play has begun after it and its queue entry is no longer current, which
	 * proves the play it protects is over. At most the ratings given during one
	 * play stay noted.
	 */
	private spareNotes(): SpareNote[] {
		const v = this.kvGet<unknown>("guard_spare");
		if (!Array.isArray(v)) return [];
		const notes = v.filter(
			(n): n is SpareNote => !!n && typeof n.id === "string" && typeof n.at === "number",
		);
		const s = this.savedSession();
		const heard = this.kvGet<HeardSong>("heard_song");
		const live = notes.filter(
			(n) =>
				(!!n.entryId &&
					!!s &&
					s.sessionId === n.sessionId &&
					s.entryIds[s.currentIndex] === n.entryId) ||
				!heard ||
				heard.start <= n.at,
		);
		if (live.length !== v.length) this.kvSet("guard_spare", live);
		return live;
	}

	/**
	 * Skips exactly the occurrence an answer was given on, and only while it is
	 * the one playing: the same saved session, its current entry, this song,
	 * not a Home Assistant player. The decisive check runs in the serialized
	 * command (`playerAction` with `expected`), after a fresh read of the player
	 * and after any command queued before it; a newer occurrence — even of the
	 * same song — is never skipped from here. Not playing any more: nothing to
	 * skip and nothing said. Refused or unclear at the moment of the skip: not
	 * skipped, and why. A player moved by someone else between that final check
	 * and Spotify's "next" cannot be excluded: Spotify's "next" names no entry.
	 */
	private async skipOccurrence(
		trackId: TrackId,
		o: Occurrence,
	): Promise<{ skipped: boolean; skipError?: string }> {
		const s = this.savedSession();
		if (!s || s.controller === "native" || s.sessionId !== o.sessionId) return { skipped: false };
		const st = this.stationRow(s.stationId);
		const deck = st ? this.deckOf(st) : null;
		const at = s.entryIds.indexOf(o.entryId);
		if (at < 0 || at !== s.currentIndex || deck?.items[at]?.id !== trackId)
			return { skipped: false };
		const r = await this.playerAction("next", o);
		if (r.ok) this.kvSet("guard_try", { id: trackId, at: this.now() });
		return r.ok
			? { skipped: true }
			: { skipped: false, skipError: r.error?.message ?? "Spotify hat abgelehnt." };
	}

	/**
	 * The listener's answer to a retest ("Nachprüfung", see core/memory
	 * skipsWeigh): "Gern wieder" (keep) ends what the early skips say; "Eher
	 * nicht" counts as one more skip and moves on to the next song (bound as
	 * in `thumb`).
	 */
	async retestVerdict(
		trackId: TrackId,
		keep: boolean,
		playing?: boolean,
		bound?: Occurrence | null,
	): Promise<{ skipped: boolean; skipError?: string }> {
		if (!/^[A-Za-z0-9]{22}$/.test(trackId)) throw new HubError("bad_track", "Ungültige Song-ID");
		const at = this.now();
		this.updateLive(trackId, (r) => ({ ...r, verdict: keep ? 1 : -1, verdict_at: at }));
		this.log(
			"info",
			"retest",
			`Nachprüfung: ${keep ? "gern wieder" : "eher nicht"}: ${this.describe(trackId)}`,
		);
		const result = keep ? { skipped: false } : await this.skipAnswered(trackId, playing, bound);
		await this.scheduleSoon(2000);
		return result;
	}

	// =======================================================================
	// Remote: Siri, CarPlay, a watch, a widget
	// =======================================================================

	/** The current remote key's id (the Worker signs it into the key). */
	remoteKey(): { kid: string; createdAt: number; usedAt: number | null } | null {
		const k = this.kvGet<RemoteKey>("remote_key");
		return k ? { kid: k.kid, createdAt: k.createdAt, usedAt: k.usedAt } : null;
	}

	/** A new key; the one before stops working. */
	newRemoteKey(): string {
		const kid = randomToken(12);
		const had = this.kvGet<RemoteKey>("remote_key") !== null;
		this.kvSet("remote_key", { kid, createdAt: this.now(), usedAt: null, uses: [] });
		this.log(
			"info",
			"remote",
			had
				? "Neuer Schlüssel für die Fernbedienung — der alte gilt nicht mehr"
				: "Schlüssel für die Fernbedienung erstellt",
		);
		return kid;
	}

	dropRemoteKey(): void {
		if (this.kvGet("remote_key") === null) return;
		this.kvDel("remote_key");
		this.log("info", "remote", "Schlüssel für die Fernbedienung gelöscht");
	}

	/**
	 * A command from a personal key. Answers with a sentence to show or speak;
	 * a failure is a HubError whose message says the same.
	 */
	async remote(kid: string, action: RemoteAction): Promise<string> {
		const k = this.kvGet<RemoteKey>("remote_key");
		if (!k || k.kid !== kid)
			throw new HubError(
				"auth",
				"Dieser Schlüssel gilt nicht mehr. Einen neuen gibt es in true-shuffle unter Menü, Fernbedienung.",
				401,
			);
		const now = this.now();
		const uses = k.uses.filter((t) => now - t < REMOTE_WINDOW_MS);
		if (uses.length >= REMOTE_LIMIT)
			throw new HubError(
				"rate",
				"Zu viele Befehle kurz hintereinander. Warte ein paar Minuten.",
				429,
			);
		this.kvSet("remote_key", { ...k, usedAt: now, uses: [...uses, now] });
		if (!this.isConnected())
			throw new HubError(
				"auth",
				"true-shuffle ist nicht mit Spotify verbunden. Melde dich in der App neu an.",
				409,
			);
		const failed = (r: PlayResult): HubError =>
			new HubError(
				r.error?.code ?? "unknown",
				r.error?.message ?? "Das hat nicht geklappt.",
				r.error?.code === "rate" || r.error?.code === "quota" ? 429 : 409,
			);
		if (action === "skip") {
			const r = await this.playerAction("next");
			if (!r.ok) throw failed(r);
			return "Nächster Song.";
		}
		let state: SpPlaybackState | null;
		try {
			state = await this.client(new RequestBudget(3)).player();
		} catch (err) {
			throw failed(this.playError(err));
		}
		const t = state?.item;
		if (!state || !t?.id || t.is_local || (t.type && t.type !== "track"))
			throw new HubError("nothing", "In Spotify läuft gerade kein Song.", 409);
		const song = `„${t.name}“ von ${(t.artists ?? []).map((a) => a.name).join(", ")}`;
		if (action === "like") {
			await this.thumb(t.id, 1);
			return `${song} ist jetzt Favorit.`;
		}
		// Bound to the saved queue's entry playing now, if that is this very song;
		// otherwise there is no play to attribute it to: rated, not skipped.
		const s = this.savedSession();
		const row = s ? this.stationRow(s.stationId) : null;
		const deck = row ? this.deckOf(row) : null;
		const bound: Occurrence | null =
			state.is_playing && s && s.controller !== "native" && deck?.items[s.currentIndex]?.id === t.id
				? { sessionId: s.sessionId, entryId: s.entryIds[s.currentIndex]! }
				: null;
		const r = await this.thumb(t.id, -1, state.is_playing, bound);
		if (!state.is_playing) return `${song} kommt nie wieder.`;
		if (!bound) return `${song} kommt nie wieder. Er läuft noch zu Ende.`;
		return r.skipped
			? `${song} kommt nie wieder. Nächster Song.`
			: `${song} kommt nie wieder. Weiterspringen ging nicht: ${r.skipError ?? "Spotify hat abgelehnt."}`;
	}

	private guestDevices(): GuestDevice[] {
		return this.kvGet<GuestDevice[]>("guest_devices") ?? [];
	}

	/** The listener's guest devices; at most 20, ids and names as Spotify gives them. */
	setGuestDevices(list: GuestDevice[]): GuestDevice[] {
		if (!Array.isArray(list) || list.length > 20)
			throw new HubError("bad_devices", "Ungültige Geräteliste");
		const seen = new Set<string>();
		const clean: GuestDevice[] = [];
		for (const d of list) {
			if (
				!d ||
				typeof d.id !== "string" ||
				typeof d.name !== "string" ||
				d.id.length < 1 ||
				d.id.length > 200 ||
				d.name.trim().length < 1 ||
				d.name.length > 200
			)
				throw new HubError("bad_devices", "Ungültige Geräteliste");
			if (seen.has(d.id)) continue;
			seen.add(d.id);
			clean.push({ id: d.id, name: d.name.trim() });
		}
		this.kvSet("guest_devices", clean);
		// A device taken off the list stops counting as guest right away.
		const now = this.now();
		const periods = this.guestPeriods();
		const open = periods.find((p) => now >= p.from && now < p.to);
		if (open?.device !== undefined && !clean.some((d) => d.id === open.device)) {
			this.endDevicePeriod(open, now);
			this.kvSet("guest", periods);
		}
		return clean;
	}

	/**
	 * Ends guest time a guest device held open, at a look that saw another
	 * device play or nothing play: what ends after now is the owner's. No tail
	 * and no play across the end, so the song seen now is not taken as the
	 * guest's last one.
	 */
	private endDevicePeriod(p: GuestPeriod, now: number): void {
		p.to = now;
		p.tail = null;
		p.last = null;
	}

	/**
	 * A guest device seen playing opens guest time from the start of its song,
	 * or holds it open; the next look that shows another device or nothing
	 * playing ends it, and the song then playing is not the guest's. Guest time
	 * switched on by hand is left alone. Only what looks see: a song that came
	 * and went on the device between two looks is not known to be its.
	 */
	private followGuestDevice(
		device: { id: string | null; name: string } | null,
		obs: PlayerObservation | null,
	): void {
		const list = this.guestDevices();
		const now = this.now();
		const periods = this.guestPeriods().filter((p) => p.to > now - 90 * DAY_MS);
		const open = periods.find((p) => now >= p.from && now < p.to);
		// By id only: two devices may share a name ("iPhone"), and only the
		// chosen one counts as a guest.
		const match =
			device?.id && obs?.isPlaying && obs.trackId
				? list.find((d) => d.id === device.id)
				: undefined;
		if (match) {
			const to = now + GUEST_DEVICE_HOLD_MS;
			if (open) {
				if (open.device === undefined) return;
				open.to = Math.max(open.to, to);
			} else {
				const prev = periods.at(-1)?.last;
				if (prev && prev.over === null) prev.over = now;
				const started = obs ? now - obs.progressMs - 1_000 : now;
				periods.push({ from: Math.min(now, started), to, device: match.id });
				this.log("info", "guest", `Gast-Modus an — „${match.name}“ spielt`);
			}
		} else if (open?.device !== undefined) {
			// Music plays on a device Spotify did not name (no id): not proof of a
			// switch. The guest time runs to its own end and is not held longer.
			if (obs?.isPlaying && obs.trackId && !device?.id) return;
			this.endDevicePeriod(open, now);
			this.log("info", "guest", "Gast-Modus aus — das Gast-Gerät spielt nicht mehr");
		} else return;
		this.kvSet("guest", periods.slice(-50));
	}

	async setGuest(on: boolean, hours = GUEST_DEFAULT_HOURS): Promise<void> {
		// Off by hand: the song playing right now is still the guest's. Know it
		// from a look just now, not from one minutes old.
		if (!on && this.inGuest(this.now()) && this.isConnected()) {
			const snap = this.kvGet<PlayerSnapshot>("player");
			if (!snap || this.now() - Math.max(snap.at, this.lastLookAt) > GUEST_TAIL_FRESH_MS) {
				try {
					await this.sync(new RequestBudget(8));
				} catch {
					// Without a look, the play's own times decide (guestPlay).
				}
			}
		}
		const now = this.now();
		let periods = this.guestPeriods().filter((p) => p.to > now - 90 * DAY_MS);
		const open = periods.find((p) => now >= p.from && now < p.to);
		if (on) {
			const to = now + Math.min(48, Math.max(1, hours)) * HOUR_MS;
			if (open) {
				open.to = to;
				// Switched on by hand: it now ends by hand or by time, not with the device.
				delete open.device;
			} else {
				// An earlier guest time's last play still followed: the new one takes over.
				const prev = periods.at(-1)?.last;
				if (prev && prev.over === null) prev.over = now;
				periods.push({ from: now, to });
			}
		} else if (open) {
			open.to = now;
			const snap = this.kvGet<PlayerSnapshot>("player");
			const o = snap?.obs;
			// A look that found the picture unchanged does not store it again.
			if (snap && now - Math.max(snap.at, this.lastLookAt) <= GUEST_TAIL_FRESH_MS) {
				if (!o?.isPlaying || !o.trackId) open.tail = null;
				else if (snap.at + (o.durationMs - o.progressMs) > now) open.tail = o.trackId;
				// Its song must have ended since: the play's own times decide.
			}
		}
		periods = periods.slice(-50);
		this.kvSet("guest", periods);
		this.log(
			"info",
			"guest",
			on ? "Gast-Modus an — nichts zählt ins Gedächtnis" : "Gast-Modus aus",
		);
		// Its end, or the end of the play across it, sets the next look.
		if (this.isConnected()) await this.scheduleNext(new RequestBudget(8));
	}

	/**
	 * Takes one block of an import's song totals. The blocks of one upload go
	 * to hist_stage and replace the stored totals only with the last block, in
	 * one transaction; every block after the first must belong to the upload
	 * under way (its id, its place), so a block of an upload the listener
	 * deleted or replaced since is refused instead of bringing data back.
	 */
	/**
	 * Begins an import on purpose: the answer names the import epoch, which the
	 * first block must carry. A deletion moves the epoch on, so a first block
	 * sent before it (late, from another tab) cannot bring the history back.
	 */
	startImport(): { start: number } {
		return { start: this.kvGet<number>("history_epoch") ?? 0 };
	}

	importHistory(
		rows: HistoryRow[],
		part: number,
		parts: number,
		uploadId?: unknown,
		start?: unknown,
		confirmTotalsOnly = false,
	): { stored: number; upload: string } {
		// Even a later block can replace the active dataset. Recheck before any staging write.
		if ((this.d.env.compliance?.profile_import_plays === false) !== (confirmTotalsOnly === true))
			throw new HubError(
				"confirm_totals_only",
				"Bitte den Import neu prüfen und bestätigen. Ein Import nur mit Song-Summen ersetzt den bisherigen Import. Frühere Einzelwiedergaben zählen dann nicht mehr und die Genreschätzung entfällt.",
				409,
			);
		if (
			!Array.isArray(rows) ||
			rows.length > 5000 ||
			!Number.isInteger(part) ||
			!Number.isInteger(parts) ||
			part < 0 ||
			part >= parts ||
			parts > 200
		)
			throw new HubError("bad_import", "Ungültiger Import-Block");
		// Rows come from the browser: only well-formed counts and times reach the memory.
		const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 1e6;
		const latest = this.now() + DAY_MS;
		for (const r of rows) {
			if (
				!Array.isArray(r) ||
				r.length < 4 ||
				r.length > 6 ||
				typeof r[0] !== "string" ||
				!/^[A-Za-z0-9]{22}$/.test(r[0]) ||
				!count(r[1]) ||
				!count(r[2]) ||
				r
					.slice(3, 5)
					.some((t) => !Number.isInteger(t) || (t as number) < 0 || (t as number) > latest) ||
				(r.length === 6 && (!count(r[5]) || (r[5] as number) > (r[1] as number)))
			) {
				throw new HubError("bad_import", "Ungültige Zeile im Import");
			}
		}
		let up = this.kvGet<HistUpload>("hist_upload");
		if (part === 0) {
			// Begun for the current epoch (see startImport). An app from before
			// names none: it is taken only as long as nothing was ever deleted.
			const epoch = this.kvGet<number>("history_epoch") ?? 0;
			if (start !== undefined ? start !== epoch : this.kvGet("history_deleted_at") !== null)
				throw new HubError(
					"import_superseded",
					"Dieser Import wurde begonnen, bevor der gespeicherte gelöscht wurde — bitte die Seite neu laden und noch einmal importieren.",
					409,
				);
			this.db.run(`DELETE FROM hist_stage`);
			up = { id: randomToken(12), parts, next: 0 };
		} else if (
			// Every later block names its upload: place and count alone are no
			// identity (a late block of a deleted or replaced upload can match them).
			!up ||
			uploadId !== up.id ||
			up.parts !== parts ||
			up.next !== part
		)
			throw new HubError(
				"import_superseded",
				"Dieser Import wurde abgelöst, gelöscht oder unterbrochen — bitte noch einmal von vorn.",
				409,
			);
		const base =
			(this.db.first<{ m: number | null }>(`SELECT MAX(page) AS m FROM hist_stage`)?.m ?? -1) + 1;
		for (let i = 0; i < rows.length; i += 500) {
			this.db.run(
				`INSERT INTO hist_stage (page, data) VALUES (?, ?)`,
				base + i / 500,
				JSON.stringify(rows.slice(i, i + 500)),
			);
		}
		up.next++;
		if (up.next < up.parts) {
			this.kvSet("hist_upload", up);
			return { stored: rows.length, upload: up.id };
		}
		const done = up;
		this.importTransaction(() => {
			// Single plays still on their way belong to the totals replaced now:
			// their remaining blocks are refused (another upload, see importListens).
			this.kvDel("listens_upload");
			this.db.run(`DELETE FROM hist_pages`);
			this.db.run(`INSERT INTO hist_pages (page, data) SELECT page, data FROM hist_stage`);
			this.db.run(`DELETE FROM hist_stage`);
			this.kvDel("hist_upload");
			this.rawHistCache = null;
			this.kvSet("history_import", { at: this.now(), tracks: this.rawHist().size, id: done.id });
			this.importChanged();
		});
		const total = this.rawHist().size;
		this.log("info", "history", `Hörverlauf übernommen: ${total} Songs mit Vorgeschichte`);
		return { stored: rows.length, upload: done.id };
	}

	// =======================================================================
	// The listener's selection of the import (see core/import-selection)
	// =======================================================================

	private appliedSelection(): AppliedSelection {
		return (
			this.kvGet<AppliedSelection>("history_selection") ?? {
				revision: 0,
				appliedAt: null,
				...defaultSelection(),
			}
		);
	}

	/**
	 * The stored single plays, if they belong to the stored song totals: named
	 * for them, or (stored by an app from before) uploaded after totals that
	 * were stored before uploads were named. Plays of an older import, left
	 * when a newer one came as totals only, belong to nothing current: no
	 * consumer reads them (they go with a deletion). Plays without any totals
	 * are an import of their own.
	 */
	private currentListens(): ListenMeta | null {
		const l = this.kvGet<ListenMeta>("listens");
		if (!l) return null;
		const h = this.kvGet<{ at: number; id?: string }>("history_import");
		if (!h) return l;
		if (l.importId) return l.importId === h.id ? l : null;
		return h.id === undefined && l.at >= h.at ? l : null;
	}

	/** The stored import: its totals and its single plays, each by the upload that brought it. */
	private datasetKey(): string {
		const h = this.kvGet<{ at: number; id?: string }>("history_import");
		const l = this.currentListens();
		return `${h ? (h.id ?? `at${h.at}`) : "-"}|${l ? `g${l.gen}` : "-"}`;
	}

	/** The artist key of each imported song, once per stored generation of plays. */
	private artistCache: { gen: number; keys: string[] } | null = null;
	private listenArtists(): string[] | undefined {
		const data = this.listenData();
		const meta = this.currentListens();
		if (!data || !meta) return undefined;
		if (this.artistCache?.gen !== meta.gen)
			this.artistCache = { gen: meta.gen, keys: artistKeys(data.tracks) };
		return this.artistCache.keys;
	}

	/** Songs decided as a whole: their single plays do not account for their totals. */
	private partialCache: { key: string; set: Set<number> } | null = null;
	private partialSongs(): Set<number> {
		const key = `${this.datasetKey()}:${this.kvGet<number>("live_since") ?? ""}`;
		if (this.partialCache?.key !== key)
			this.partialCache = {
				key,
				set: partialTracks(this.listenData(), this.rawHist(), this.kvGet<number>("live_since")),
			};
		return this.partialCache.set;
	}

	/** What a selection makes of the stored import (a pure computation, nothing written). */
	private computeSelection(sel: ImportSelection): SelectionResult {
		return selectImport({
			events: this.listenData(),
			artists: this.listenArtists(),
			partial: this.partialSongs(),
			aggregate: this.rawHist(),
			selection: sel,
			liveSince: this.kvGet<number>("live_since"),
		});
	}

	private effectiveOverrides(gen: number): Map<TrackId, ImportedStats | null> {
		const out = new Map<TrackId, ImportedStats | null>();
		for (const r of this.db.all<{ data: string }>(
			`SELECT data FROM hist_effective WHERE gen = ? ORDER BY page`,
			gen,
		))
			for (const row of JSON.parse(r.data) as (HistoryRow | [TrackId])[]) {
				if (row.length === 1) out.set(row[0], null);
				else {
					const [id, st] = fromRow(row as HistoryRow);
					out.set(id, st);
				}
			}
		return out;
	}

	/**
	 * Computes the selection over the stored import and keeps what it changes,
	 * as the next generation, switched over in one transaction. A failure is
	 * kept too, so the interface can say it — and the import counts for nothing
	 * meanwhile (see hist). Only for a selection with rules; others need nothing.
	 */
	private materializeSelection(sel: AppliedSelection, result?: SelectionResult): EffectiveMeta {
		const prev = this.kvGet<EffectiveMeta>("history_effective");
		const gen = (prev?.gen ?? 0) + 1;
		const dataset = this.datasetKey();
		let r: SelectionResult;
		try {
			r = result ?? this.computeSelection(sel);
		} catch (err) {
			const failed: EffectiveMeta = {
				gen,
				revision: sel.revision,
				dataset,
				at: this.now(),
				counts: null,
				error: err instanceof Error ? err.message : String(err),
			};
			this.db.transaction(() => {
				this.db.run(`DELETE FROM hist_effective`);
				this.kvSet("history_effective", failed);
			});
			this.log("error", "history", `Auswahl des Hörverlaufs nicht berechnet: ${failed.error}`);
			return failed;
		}
		const meta: EffectiveMeta = {
			gen,
			revision: sel.revision,
			dataset,
			at: this.now(),
			counts: r.counts,
		};
		const rows: (HistoryRow | [TrackId])[] = [...r.overrides].map(([id, st]) =>
			st === null
				? [id]
				: [
						id,
						st.plays,
						st.earlySkips,
						st.lastPlayedAt ?? 0,
						st.lastSkippedAt ?? 0,
						st.playedBeforeSkips ?? st.plays,
					],
		);
		this.db.transaction(() => {
			for (let i = 0; i < rows.length; i += 500)
				this.db.run(
					`INSERT INTO hist_effective (gen, page, data) VALUES (?, ?, ?)`,
					gen,
					i / 500,
					JSON.stringify(rows.slice(i, i + 500)),
				);
			this.kvSet("history_effective", meta);
			this.db.run(`DELETE FROM hist_effective WHERE gen <> ?`, gen);
		});
		return meta;
	}

	/**
	 * The stored import or the selection changed: every cache built from them
	 * goes, decks are written anew once nobody listens (a saved queue keeps its
	 * order), a selection with rules is computed again over the new data (unless
	 * `computed` already is), and a genre estimate made from (or on its way for)
	 * the old history is dropped.
	 */
	private importChanged(computed = false): void {
		this.importCommitted();
		this.histCache = null;
		this.partialCache = null;
		this.rawHistCache = null;
		this.countsCache = null;
		this.liveLookups.clear();
		this.db.run(`UPDATE stations SET deck_dirty = 1`);
		const sel = this.appliedSelection();
		if (sel.enabled && sel.rules.length > 0) {
			if (!computed) this.materializeSelection(sel);
		} else if (this.kvGet("history_effective") !== null) {
			this.db.run(`DELETE FROM hist_effective`);
			this.kvDel("history_effective");
		}
		this.kvDel("genre_estimate");
		const pending = this.kvGet<{ at: number; id: string }>("genre_attempt");
		if (pending && !pending.id.endsWith("-stale"))
			this.kvSet("genre_attempt", { ...pending, id: `${pending.id}-stale` });
	}

	/** What the selection in force makes of the import (null without an import). */
	private appliedCounts(): SelectionCounts | null {
		const sel = this.appliedSelection();
		const key = `${sel.revision}:${this.datasetKey()}`;
		if (this.countsCache?.key === key) return this.countsCache.counts;
		let counts: SelectionCounts | null = null;
		if (this.hasImport()) {
			const eff = this.kvGet<EffectiveMeta>("history_effective");
			if (
				sel.enabled &&
				sel.rules.length > 0 &&
				eff &&
				!eff.error &&
				eff.revision === sel.revision &&
				eff.dataset === this.datasetKey()
			)
				counts = eff.counts;
			else {
				try {
					counts = this.computeSelection(sel).counts;
				} catch {
					counts = null;
				}
			}
		}
		this.countsCache = { key, counts };
		return counts;
	}

	/**
	 * Counts up with every stored change of the import or of the selection in
	 * force (see HistorySelectionView.commit). Unlike the selection revision it
	 * also counts a new import, a deletion and a new summary — those change the
	 * import while the revision stays — so a page can tell which of two answers
	 * holds the later stored state, in whatever order they reach it.
	 */
	private importCommitted(): void {
		this.kvSet("history_commit", this.importCommit() + 1);
	}

	private importCommit(): number {
		return this.kvGet<number>("history_commit") ?? 0;
	}

	/**
	 * One stored change of the import or the selection together with its
	 * commit number: all of it is stored, or — on any failure — none of it, and
	 * nothing kept in memory from it survives either (what was cached during
	 * the change is read anew from what is stored).
	 */
	private importTransaction<R>(fn: () => R): R {
		try {
			return this.db.transaction(fn);
		} catch (err) {
			this.histCache = null;
			this.partialCache = null;
			this.rawHistCache = null;
			this.countsCache = null;
			this.listenCache = null;
			this.artistCache = null;
			this.liveLookups.clear();
			this.cache.stations = null;
			throw err;
		}
	}

	private hasImport(): boolean {
		return this.kvGet("history_import") !== null || this.kvGet("listens") !== null;
	}

	selectionView(): HistorySelectionView {
		const sel = this.appliedSelection();
		const ruled = sel.enabled && sel.rules.length > 0;
		// The history in force is computed when a selection with rules needs it.
		if (ruled) this.hist();
		const hist = this.kvGet<{ at: number; tracks: number }>("history_import");
		const listens = this.currentListens();
		const eff = this.kvGet<EffectiveMeta>("history_effective");
		const failed = ruled && !!eff?.error;
		const counts = failed ? null : this.appliedCounts();
		const summarySongs = counts?.summarySongs ?? 0;
		return {
			revision: sel.revision,
			commit: this.importCommit(),
			appliedAt: sel.appliedAt,
			selection: { enabled: sel.enabled, rules: sel.rules },
			counts,
			effective: {
				state: failed ? "failed" : "current",
				error: failed ? (eff?.error ?? null) : null,
				at: ruled ? (eff?.at ?? null) : sel.appliedAt,
			},
			dataset: {
				key: this.datasetKey(),
				hasImport: this.hasImport(),
				importedAt: hist?.at ?? listens?.at ?? null,
				songs: hist?.tracks ?? 0,
				rows: listens?.rows ?? 0,
				rowsFrom: listens?.from ?? null,
				rowsTo: listens?.to ?? null,
				summaryProfile: this.kvGet("history_profile") !== null,
				coverage: !this.hasImport()
					? "none"
					: !listens
						? "summary"
						: summarySongs + (counts?.partialSongs ?? 0) > 0
							? "mixed"
							: "events",
			},
			uploading: this.kvGet("hist_upload") !== null || this.kvGet("listens_upload") !== null,
			liveSince: this.kvGet<number>("live_since"),
		};
	}

	/**
	 * A look at the import under a draft selection: counts and one page of a
	 * search. Read-only — searching, sorting and drafting change nothing; only
	 * applySelection does.
	 */
	previewSelection(input: {
		enabled?: unknown;
		rules?: unknown;
		query?: unknown;
	}): SelectionPreview {
		let draft: ImportSelection;
		try {
			draft = cleanSelection({ enabled: input.enabled, rules: input.rules });
		} catch (err) {
			if (err instanceof SelectionError)
				throw new HubError("bad_selection", `Ungültige Auswahl: ${err.message}`);
			throw err;
		}
		const q = (input.query ?? {}) as Record<string, unknown>;
		const time = (v: unknown) =>
			typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 8.64e15 ? Math.floor(v) : null;
		const pick = <T extends string>(v: unknown, all: readonly T[], fallback: T): T =>
			all.includes(v as T) ? (v as T) : fallback;
		const query: InspectQuery = {
			q: typeof q.q === "string" ? q.q.slice(0, 100) : "",
			group: pick<InspectGroup>(q.group, ["track", "artist"], "track"),
			status: pick<InspectStatus>(
				q.status,
				["all", "included", "excluded", "partial", "neutral"],
				"all",
			),
			sort: pick<InspectSort>(q.sort, ["plays", "name", "recent"], "plays"),
			from: time(q.from),
			to: time(q.to),
			offset:
				typeof q.offset === "number" && Number.isInteger(q.offset) && q.offset >= 0
					? Math.min(q.offset, 1_000_000)
					: 0,
			limit:
				typeof q.limit === "number" && Number.isInteger(q.limit)
					? Math.min(100, Math.max(1, q.limit))
					: 50,
		};
		const has = this.hasImport();
		const index = has ? this.trackIndex() : new Map<TrackId, PackedTrack>();
		const counts = has ? this.computeSelection(draft).counts : null;
		const page = has
			? inspectImport({
					events: this.listenData(),
					artists: this.listenArtists(),
					partial: this.partialSongs(),
					aggregate: this.rawHist(),
					selection: draft,
					liveSince: this.kvGet<number>("live_since"),
					query,
					names: (id) => {
						const t = index.get(id);
						return t ? { name: t[1], artist: artistLine(t), album: t[3] } : null;
					},
				})
			: { total: 0, items: [], matchIds: [], matchArtists: [] };
		const pc = this.playlistCountOf();
		return {
			selection: draft,
			counts,
			applied: this.appliedCounts(),
			revision: this.appliedSelection().revision,
			dataset: this.datasetKey(),
			page: {
				...page,
				items: page.items.map((it) =>
					query.group === "track" && it.key ? { ...it, playlists: pc(it.key) } : it,
				),
			},
			query,
		};
	}

	/**
	 * Takes a selection over: the explicit step after a preview. It must be
	 * made on the revision in force (`baseRevision`): a tab that shows an older
	 * one is refused, so it cannot bring back what was left out since. The same
	 * selection again changes nothing. It is computed before anything is
	 * written; a failure leaves the selection before in force.
	 */
	applySelection(input: {
		baseRevision?: unknown;
		enabled?: unknown;
		rules?: unknown;
		/**
		 * The stored import the change was made on (a preview's or the page's
		 * dataset key): required, and it must still be the stored one.
		 */
		dataset?: unknown;
	}): HistorySelectionView {
		let next: ImportSelection;
		try {
			next = cleanSelection({ enabled: input.enabled, rules: input.rules });
		} catch (err) {
			if (err instanceof SelectionError)
				throw new HubError("bad_selection", `Ungültige Auswahl: ${err.message}`);
			throw err;
		}
		// A change names the stored import it was made on; without one it is not
		// known what was looked at, so nothing is taken.
		if (typeof input.dataset !== "string" || input.dataset.length === 0)
			throw new HubError(
				"bad_selection",
				"Ungültige Auswahl: der Import, auf den sie sich bezieht, fehlt — bitte die Seite neu laden.",
			);
		// Made on another stored import (replaced or deleted since, another tab or
		// a new upload): its preview's numbers do not hold, nothing is taken.
		if (input.dataset !== this.datasetKey())
			throw new HubError(
				"dataset_conflict",
				"Dein Import hat sich seit der Vorschau geändert (anderer Tab oder neuer Import). Die Vorschau wird neu berechnet — prüfe sie und übernimm dann noch einmal.",
				409,
			);
		const cur = this.appliedSelection();
		if (sameSelection({ enabled: cur.enabled, rules: cur.rules }, next))
			return this.selectionView();
		if (input.baseRevision !== cur.revision)
			throw new HubError(
				"selection_conflict",
				"Die Auswahl wurde inzwischen geändert (anderer Tab oder anderes Gerät). Sieh dir den aktuellen Stand an und übernimm deine Änderung dann noch einmal.",
				409,
			);
		const applied: AppliedSelection = {
			...next,
			revision: cur.revision + 1,
			appliedAt: this.now(),
		};
		let result: SelectionResult | undefined;
		if (applied.enabled && applied.rules.length > 0) {
			try {
				result = this.computeSelection(applied);
			} catch (err) {
				const why = err instanceof Error ? err.message : String(err);
				this.log("error", "history", `Auswahl nicht übernommen: ${why}`);
				throw new HubError(
					"selection_failed",
					`Die Auswahl konnte nicht berechnet werden (${why}). Es gilt weiter die bisherige.`,
					500,
				);
			}
		}
		this.importTransaction(() => {
			this.kvSet("history_selection", applied);
			if (result) this.materializeSelection(applied, result);
			this.importChanged(true);
		});
		this.log(
			"info",
			"history",
			!applied.enabled
				? "Hörverlauf-Import deaktiviert: er zählt jetzt nicht mehr"
				: `Auswahl des Hörverlaufs übernommen (Stand ${applied.revision}, ${applied.rules.length} Regeln)`,
		);
		return this.selectionView();
	}

	/** What deleting the stored import would remove (see deleteImport). */
	private deletableScope(): { songs: number; rows: number; summaryProfile: boolean } {
		return {
			songs: this.kvGet<{ tracks: number }>("history_import")?.tracks ?? 0,
			rows: this.kvGet<ListenMeta>("listens")?.rows ?? 0,
			summaryProfile: this.kvGet("history_profile") !== null,
		};
	}

	/**
	 * Deletes the stored import — its song totals, single plays, the old
	 * summary, uploads under way and everything computed from them — and only
	 * that: live plays, thumbs, hearts, bans, stations and the saved queue
	 * stay, and so does the selection (it applies to a later import). `dataset`
	 * must name the import the listener confirmed; a newer one is not deleted.
	 */
	deleteImport(dataset: unknown): {
		deleted: { songs: number; rows: number; summaryProfile: boolean };
		/** The stored state after the deletion (see HistorySelectionView.commit). */
		commit: number;
	} {
		if (!this.hasImport() && this.kvGet("history_profile") === null)
			throw new HubError("not_found", "Es ist kein Import gespeichert.", 404);
		if (dataset !== this.datasetKey())
			throw new HubError(
				"import_changed",
				"Der gespeicherte Import hat sich inzwischen geändert. Prüfe den Umfang noch einmal, bevor du löschst.",
				409,
			);
		const deleted = this.deletableScope();
		this.importTransaction(() => {
			for (const t of ["hist_pages", "hist_stage", "hist_effective", "listen_pages"])
				this.db.run(`DELETE FROM ${t}`);
			for (const k of [
				"history_import",
				"listens",
				"listens_upload",
				"hist_upload",
				"history_profile",
				"history_effective",
			])
				this.kvDel(k);
			this.listenCache = null;
			this.artistCache = null;
			// Uploads begun before (and plays that name no import) are refused from
			// now on (see importHistory, importListens).
			this.kvSet("history_deleted_at", this.now());
			this.kvSet("history_epoch", (this.kvGet<number>("history_epoch") ?? 0) + 1);
			this.importChanged();
		});
		this.log(
			"info",
			"history",
			`Hörverlauf-Import gelöscht: ${deleted.songs} Songs, ${deleted.rows} einzelne Wiedergaben`,
		);
		return { deleted, commit: this.importCommit() };
	}

	// =======================================================================
	// Songs across the listener's own playlists
	// =======================================================================

	/**
	 * Which playlists of the stored list count as the listener's own: owned by
	 * them, not made by true-shuffle (a station's playlist, the discoveries
	 * playlist), not of unclear origin (named like true-shuffle's, but none it
	 * knows: not counted, and said so). Playlists of others — followed or
	 * collaborative — never count; neither does one whose owner is unknown.
	 * Independent of which playlists feed stations.
	 */
	private ownPlaylists(): {
		own: string[];
		unclear: { id: string; name: string }[];
		trueShuffle: number;
		foreign: number;
	} {
		const me = this.kvGet<{ id: string }>("profile")?.id ?? "";
		const known = new Set(this.stations().flatMap((s) => (s.playlist_id ? [s.playlist_id] : [])));
		const discoveries = this.kvGet<string>("discoveries_playlist");
		if (discoveries) known.add(discoveries);
		const out = {
			own: [] as string[],
			unclear: [] as { id: string; name: string }[],
			trueShuffle: 0,
			foreign: 0,
		};
		for (const r of this.db.all<{
			id: string;
			name: string;
			owner_id: string | null;
			ours: number;
		}>(`SELECT id, name, owner_id, ours FROM playlists WHERE gone_at IS NULL ORDER BY sort, id`)) {
			if (known.has(r.id)) out.trueShuffle++;
			else if (!me || !r.owner_id) out.unclear.push({ id: r.id, name: r.name });
			else if (r.owner_id !== me) out.foreign++;
			else if (
				r.ours === 1 ||
				r.name.startsWith(DECK_NAME_PREFIX) ||
				r.name.startsWith(LEGACY_DECK_NAME_PREFIX)
			)
				out.unclear.push({ id: r.id, name: r.name });
			else out.own.push(r.id);
		}
		return out;
	}

	/**
	 * Count again: the playlist list is read first (unless that just happened),
	 * then every own playlist whose snapshot changed since it was last read,
	 * page by page, through the same job queue, request budget and Spotify
	 * waits as everything else. Only on request; never by itself.
	 */
	async requestPlaylistCounts(): Promise<PlaylistCountsView> {
		const meta = this.kvGet<PlaylistCountsMeta>("playlist_counts");
		if (!(meta?.state === "running" && this.jobExists("playlist-counts"))) {
			this.db.run(`DELETE FROM jobs WHERE key = 'playlist-counts'`);
			const needList = this.now() - this.syncState().lastPlaylistsAt >= 10 * MINUTE_MS;
			this.kvSet("playlist_counts", {
				needList,
				state: "running",
				startedAt: this.now(),
				finishedAt: null,
				listAt: null,
				targets: null,
				failed: [],
				unclear: [],
				trueShuffle: 0,
				foreign: 0,
			} satisfies PlaylistCountsMeta);
			this.playlistCountCache = null;
			if (needList) this.enqueue("playlists", "playlists", {}, 1);
			this.enqueue("playlist-counts", "playlist-counts", { phase: "wait" }, 7);
			this.log("info", "playlists", "Zählung der eigenen Playlists gestartet");
			if (this.isConnected()) await this.scheduleSoon(1000);
		}
		return this.playlistCountsView();
	}

	private async stepPlaylistCounts(
		client: SpotifyClient,
		state: PlaylistCountsState,
		budget: RequestBudget,
	): Promise<StepResult> {
		const meta = this.kvGet<PlaylistCountsMeta>("playlist_counts");
		if (meta?.state !== "running") return { done: true };
		if (state.phase !== "read" || !meta.targets) {
			// The playlist list first: what it holds decides what is read.
			if (this.jobExists("playlists")) return { done: false, state, delayMs: 15_000 };
			const plan = this.ownPlaylists();
			meta.targets = plan.own;
			meta.unclear = plan.unclear;
			meta.trueShuffle = plan.trueShuffle;
			meta.foreign = plan.foreign;
			meta.listAt = this.syncState().lastPlaylistsAt || null;
			// The walk this count asked for must have finished since it began; a
			// walk given up leaves an older list, which may lack own playlists.
			meta.listIncomplete =
				meta.listAt === null || (meta.needList === true && meta.listAt < meta.startedAt);
			const keep = new Set(plan.own);
			for (const r of this.db.all<{ playlist_id: string }>(`SELECT playlist_id FROM playlist_scan`))
				if (!keep.has(r.playlist_id)) {
					this.db.run(`DELETE FROM playlist_scan WHERE playlist_id = ?`, r.playlist_id);
					this.db.run(`DELETE FROM playlist_member_pages WHERE playlist_id = ?`, r.playlist_id);
				}
			this.kvSet("playlist_counts", meta);
			this.playlistCountCache = null;
			state = { phase: "read", i: 0, offset: 0 };
		}
		let i = state.i ?? 0;
		let offset = state.offset ?? 0;
		const failed = (id: string, reason: string) => {
			const name = this.playlistName(id) ?? id;
			meta.failed = [...meta.failed.filter((f) => f.id !== id), { id, name, reason }];
			this.db.run(
				`UPDATE playlist_scan SET complete = 0, error = ?, read_at = ? WHERE playlist_id = ?`,
				reason,
				this.now(),
				id,
			);
			this.kvSet("playlist_counts", meta);
			this.playlistCountCache = null;
		};
		while (budget.left > 4) {
			const id = meta.targets[i];
			if (id === undefined) {
				meta.state = "done";
				meta.finishedAt = this.now();
				this.kvSet("playlist_counts", meta);
				this.playlistCountCache = null;
				this.log(
					"info",
					"playlists",
					`Eigene Playlists gezählt: ${meta.targets.length - meta.failed.length} von ${meta.targets.length} gelesen`,
				);
				return { done: true };
			}
			if (offset === 0) {
				const snap =
					this.db.first<{ snapshot_id: string | null }>(
						`SELECT snapshot_id FROM playlists WHERE id = ?`,
						id,
					)?.snapshot_id ?? null;
				const scan = this.db.first<{ snapshot_id: string | null; complete: number }>(
					`SELECT snapshot_id, complete FROM playlist_scan WHERE playlist_id = ?`,
					id,
				);
				// Unchanged since it was read to its end: what was read stands.
				if (scan?.complete === 1 && snap !== null && scan.snapshot_id === snap) {
					i++;
					continue;
				}
				this.db.run(`DELETE FROM playlist_member_pages WHERE playlist_id = ?`, id);
				this.db.run(
					`INSERT INTO playlist_scan (playlist_id, snapshot_id, pages, complete, error, read_at)
					 VALUES (?, ?, 0, 0, NULL, NULL)
					 ON CONFLICT(playlist_id) DO UPDATE SET snapshot_id = excluded.snapshot_id,
					   pages = 0, complete = 0, error = NULL`,
					id,
					snap,
				);
				this.playlistCountCache = null;
			}
			let page: Awaited<ReturnType<SpotifyClient["playlistItems"]>>;
			try {
				page = await client.playlistItems(id, offset);
			} catch (err) {
				if (err instanceof SpotifyError && (err.kind === "forbidden" || err.kind === "not_found")) {
					failed(id, err.kind === "forbidden" ? "kein Zugriff" : "nicht gefunden");
					i++;
					offset = 0;
					continue;
				}
				throw err;
			}
			if (!page) {
				failed(id, "keine Antwort von Spotify");
				i++;
				offset = 0;
				continue;
			}
			// Each song once per page (and once per playlist when counted); local
			// files and podcast episodes are no songs of the library.
			const ids = [
				...new Set(
					page.items.flatMap((it) =>
						!it?.is_local && it?.item?.id && (it.item.type ?? "track") === "track"
							? [it.item.id]
							: [],
					),
				),
			];
			// Empty while Spotify announces more (a next page, or a total beyond
			// this offset): a missing page, not the end.
			if (page.items.length === 0 && (page.next || (page.total ?? 0) > offset)) {
				failed(id, "eine Seite fehlte");
				i++;
				offset = 0;
				continue;
			}
			const pageNo = Math.floor(offset / PAGE_SIZE);
			this.db.run(
				`INSERT INTO playlist_member_pages (playlist_id, page, data) VALUES (?, ?, ?)
				 ON CONFLICT(playlist_id, page) DO UPDATE SET data = excluded.data`,
				id,
				pageNo,
				JSON.stringify(ids),
			);
			offset += page.items.length || PAGE_SIZE;
			if (!page.next && (page.total ?? 0) > offset) {
				// The last page ends before the total Spotify announced.
				failed(id, "Seiten fehlten");
				i++;
				offset = 0;
				continue;
			}
			if (!page.next) {
				this.db.run(
					`UPDATE playlist_scan SET pages = ?, complete = 1, error = NULL, read_at = ? WHERE playlist_id = ?`,
					pageNo + 1,
					this.now(),
					id,
				);
				meta.failed = meta.failed.filter((f) => f.id !== id);
				this.kvSet("playlist_counts", meta);
				i++;
				offset = 0;
			} else
				this.db.run(`UPDATE playlist_scan SET pages = ? WHERE playlist_id = ?`, pageNo + 1, id);
			this.playlistCountCache = null;
		}
		return { done: false, state: { phase: "read", i, offset } };
	}

	/** Per song: in how many own playlists it is, from every own playlist read to its end. */
	private playlistCountMap(): { map: Map<TrackId, number>; complete: boolean } | null {
		const meta = this.kvGet<PlaylistCountsMeta>("playlist_counts");
		if (!meta) return null;
		if (this.playlistCountCache) return this.playlistCountCache;
		const targets = meta.targets ?? [];
		const done = new Set(
			this.db
				.all<{ playlist_id: string }>(`SELECT playlist_id FROM playlist_scan WHERE complete = 1`)
				.map((r) => r.playlist_id),
		);
		const map = new Map<TrackId, number>();
		for (const id of targets) {
			if (!done.has(id)) continue;
			const songs = new Set<TrackId>();
			for (const r of this.db.all<{ data: string }>(
				`SELECT data FROM playlist_member_pages WHERE playlist_id = ? ORDER BY page`,
				id,
			))
				for (const t of JSON.parse(r.data) as TrackId[]) songs.add(t);
			for (const t of songs) map.set(t, (map.get(t) ?? 0) + 1);
		}
		// Complete only when every own playlist of a fresh list was read to its
		// end and none is of unclear origin (it may be the listener's own).
		const complete =
			meta.state === "done" &&
			meta.targets !== null &&
			meta.listIncomplete !== true &&
			meta.failed.length === 0 &&
			meta.unclear.length === 0 &&
			targets.every((id) => done.has(id));
		this.playlistCountCache = { map, complete };
		return this.playlistCountCache;
	}

	/** A lookup for SongFacts: null while nothing was ever counted. */
	private playlistCountOf(): (id: TrackId) => PlaylistCount | null {
		const c = this.playlistCountMap();
		if (!c) return () => null;
		return (id) => ({ count: c.map.get(id) ?? 0, complete: c.complete });
	}

	playlistCountsView(): PlaylistCountsView {
		const meta = this.kvGet<PlaylistCountsMeta>("playlist_counts");
		const job = this.db.first<{ error: string | null }>(
			`SELECT error FROM jobs WHERE key = 'playlist-counts'`,
		);
		const c = this.playlistCountMap();
		const read =
			meta?.targets && meta.targets.length > 0
				? (this.db.first<{ n: number }>(
						`SELECT COUNT(*) AS n FROM playlist_scan WHERE complete = 1 AND playlist_id IN (${meta.targets.map(() => "?").join(",")})`,
						...meta.targets,
					)?.n ?? 0)
				: 0;
		const top = c
			? [...c.map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 20)
			: [];
		const found = this.lookupTracks(
			top.map(([id]) => id),
			this.usedSources(),
		);
		return {
			state: !meta ? "never" : meta.state === "done" ? "done" : job ? "running" : "stopped",
			startedAt: meta?.startedAt ?? null,
			finishedAt: meta?.finishedAt ?? null,
			listAt: meta?.listAt ?? null,
			complete: c?.complete ?? false,
			listIncomplete: meta?.listIncomplete === true,
			playlists: {
				own: meta?.targets?.length ?? 0,
				read,
				failed: meta?.failed ?? [],
				unclear: meta?.unclear ?? [],
				trueShuffle: meta?.trueShuffle ?? 0,
				foreign: meta?.foreign ?? 0,
			},
			songs: c?.map.size ?? 0,
			error: job?.error ?? null,
			top: top.flatMap(([id, n]) => {
				const t = found.get(id);
				return t ? [{ ...this.view(t), playlists: { count: n, complete: c!.complete } }] : [];
			}),
		};
	}

	// =======================================================================
	// Reading for the interface
	// =======================================================================

	async state(opts: { live?: boolean; refresh?: boolean } = {}): Promise<AppState> {
		await this.reconcileSharedCooldown();
		await this.reconcileSharedCooldown("artist-albums");
		this.primeKv("auth_lost", "auth_config", "authorized_at", "sources_denied", "sources_empty");
		const profile = this.kvGet<{ id: string; name: string; imageUrl: string | null }>(
			"profile",
		) ?? {
			id: "",
			name: "",
			imageUrl: null,
		};
		if (opts.live && this.isConnected()) {
			const snap = this.kvGet<PlayerSnapshot>("player");
			const now = this.now();
			const checkedAt = this.playerCheckedAt();
			// Reopen/focus within the shared five-second window still asks for a
			// new look. Keep one durable deadline rather than dropping that intent.
			if (opts.refresh && checkedAt !== null && now - checkedAt < 5000) {
				const due = checkedAt + 5000;
				const requested = this.kvGet<number>("player_observation_due");
				if (requested === null || requested > due) this.kvSet("player_observation_due", due);
				await this.scheduleSoon(Math.max(1, due - now));
			}
			const foregroundAt = foregroundObservationDeadline({
				now,
				checkedAt,
				playing: snap?.obs?.isPlaying === true,
				observedAt: snap?.obs?.at,
				durationMs: snap?.obs?.durationMs,
				progressMs: snap?.obs?.progressMs,
				failedAt: this.kvGet<number>("player_failed_at"),
			}).at;
			const refreshAt = opts.refresh ? (checkedAt ?? now - 5000) + 5000 : Infinity;
			const at = this.automaticReadAt(
				"GET /me/player",
				Math.max(
					Math.min(foregroundAt, refreshAt, this.backgroundObservationAt()),
					this.kvGet<number>("player_retry_at") ?? 0,
				),
			);
			if (at <= now) {
				const budget = new RequestBudget(8);
				await this.sync(budget);
				// What this look saw decides the next one (a song end, a held station).
				if (this.isConnected()) await this.scheduleNext(budget);
			}
		}
		const snap = this.kvGet<PlayerSnapshot>("player");
		const stations = this.stations().map((st) => this.summary(st, snap));
		const warnings: Warning[] = [];
		for (const st of stations) {
			if (st.sourceDenied)
				warnings.push({
					code: `source_denied_${st.id}`,
					message: `„${st.name}“: ${PLAYLIST_REFUSED} ${PICK_ANOTHER}`,
				});
			else if (st.sourceEmpty && !st.importing)
				warnings.push({
					code: `source_empty_${st.id}`,
					message: `„${st.name}“: ${PLAYLISTS_EMPTY} ${PICK_ANOTHER}`,
				});
		}
		const signInOld = () => {
			const at = this.kvGet<number>("authorized_at");
			return at !== null && this.now() - at >= 170 * DAY_MS;
		};
		// Before it is said: did a sign-in under an older version renew it?
		if (signInOld()) this.adoptLaterSignIn();
		if (this.kvGet("auth_lost") !== null)
			warnings.push({
				code: "auth",
				message: "Spotify-Anmeldung abgelaufen — bitte neu verbinden.",
			});
		else if (this.kvGet("auth_config"))
			warnings.push({ code: "auth_config", message: SPOTIFY_CONFIG_MESSAGE });
		else if (signInOld())
			warnings.push({
				code: "auth_expiring",
				message:
					"Deine Spotify-Anmeldung läuft bald ab. Verbinde dich erneut, damit deine Musik weiterlaufen kann.",
			});
		// A wait Spotify confirmed (a 429) on what Jetzt needs: said there, at the
		// keys, with its time or plainly as unknown. Since the per-operation policy
		// (v2) the old global "backoff" is never written, so this reads the holds
		// themselves; jobs and Likes keep their own notices (1.4.2).
		const states = this.operationStates();
		const active = (ops: readonly string[]) =>
			ops
				.map((op) => states[op]?.cooldown)
				.filter((c): c is SpotifyCooldown => !!c && (c.until === null || c.until > this.now()));
		const when = (held: SpotifyCooldown[]): string => {
			const known = held.filter((c) => c.until !== null);
			if (known.length === 0) return "Wann Spotify wieder annimmt, hat es nicht gesagt.";
			// Rounded up to the next minute, with the day when it is not today;
			// Spotify's wait is a minimum, not a promise. A known time is said even
			// when part of the same key has no time (1.4.2 re-review).
			const until = Math.ceil(Math.max(...known.map((c) => c.until ?? 0)) / 60_000) * 60_000;
			const partly =
				known.length < held.length ? " Für einen Teil hat Spotify keine Zeit genannt." : "";
			const zone = { timeZone: "Europe/Berlin" } as const;
			const day = (t: number) =>
				new Intl.DateTimeFormat("de-DE", { ...zone, dateStyle: "short" }).format(t);
			const time = new Intl.DateTimeFormat("de-DE", {
				...zone,
				hour: "2-digit",
				minute: "2-digit",
			}).format(until);
			return `Frühestens ab ${day(until) === day(this.now()) ? "" : `${day(until)}, `}${time} Uhr (deutsche Zeit) nimmt Spotify wieder an.${partly}`;
		};
		const commandHeld = active(PLAYER_COMMAND_HOLDS);
		// Player and device list each with their own wait and their own check key
		// (one summed-up line would hide a known time behind an unknown one).
		for (const [ops, suffix, what] of [
			[["GET /me/player"], "", "der Wiedergabestand"],
			[["GET /me/player/devices"], "_devices", "die Geräteliste"],
		] as const) {
			const held = active(ops);
			if (held.length === 0) continue;
			const quota = held.some((c) => c.kind === "quota");
			warnings.push({
				// The app offers „Spotify-Freigabe prüfen“ for these codes, for the held function.
				code: `${quota ? "quota" : "rate"}${suffix}`,
				message: `${quota ? "Spotify-Kontingent aufgebraucht" : "Spotify bremst gerade"}: ${what} wird nicht aktualisiert. Deine Stelle bleibt gespeichert. ${when(held)}`,
			});
		}
		if (commandHeld.length > 0) {
			// Each key with its own wait: an unknown wait on one never hides a known
			// time on another.
			const keys = [
				["Starten", ["PUT /me/player/play", "PUT /me/player/shuffle", "PUT /me/player/repeat"]],
				["Pause", ["PUT /me/player/pause"]],
				["Weiter", ["POST /me/player/next"]],
			] as const;
			const parts: string[] = [];
			for (const [label, ops] of keys) {
				const held = commandHeld.filter((c) =>
					(ops as readonly string[]).includes(c.operation ?? ""),
				);
				if (held.length > 0) parts.push(`${label}: ${when(held)}`);
			}
			const quota = commandHeld.some((c) => c.kind === "quota");
			warnings.push({
				code: quota ? "quota_command" : "rate_command",
				message: `${quota ? "Spotify-Kontingent aufgebraucht" : "Spotify bremst gerade"}: Spotify kann diese Tasten ablehnen. Deine Stelle bleibt gespeichert. ${parts.join(" ")}${commandHeld.some((c) => c.until === null) ? " Ein Tipp auf die Taste versucht es einmal." : ""}`,
			});
		}
		if (this.inPrivateNow())
			warnings.push({
				code: "private_session",
				message:
					"Private Sitzung in Spotify — true-shuffle zählt jetzt nur Songs, die es selbst 30 Sekunden laufen sieht, und keine Skips.",
			});
		const np = this.nowPlaying(snap);
		if (np?.smartShuffle) {
			warnings.push({
				code: "smart_shuffle",
				message:
					"Smart Shuffle ist in Spotify an — dann mischt Spotify fremde Songs dazu. Schalte es in der Spotify-App aus.",
			});
		} else if (np?.orderBroken) {
			warnings.push({
				code: "shuffle",
				message:
					"Spotify-Shuffle ist an — die true-shuffle-Reihenfolge hält erst wieder, wenn es aus ist.",
			});
		}
		// Say it when true-shuffle moved the player on by itself.
		const moved = this.kvGet<{
			id: TrackId;
			at: number;
			why?: string;
			station?: string;
			label?: string;
		}>("moved");
		if (moved?.why && this.now() - moved.at < 3 * MINUTE_MS)
			warnings.push({
				code: "guard",
				message: `Übersprungen auf „${moved.station}“: ${moved.label ?? this.describe(moved.id)} — ${moved.why}`,
			});
		for (const r of this.kvGet<{ id: string; name: string }[]>("sources_gone") ?? []) {
			const users = this.stations().filter(
				(st) =>
					st.kind !== "all" &&
					this.sourcesOf(st).some((x) => x.type === "playlist" && x.id === r.id),
			);
			if (users.length === 0) continue;
			const names = (list: StationRow[]) => list.map((st) => `„${st.name}“`).join(", ");
			const orphaned = users.filter((st) => this.stationOrphaned(st));
			const playingOn = users.filter((st) => !this.stationOrphaned(st));
			const parts: string[] = [];
			if (playingOn.length > 0)
				parts.push(
					`${names(playingOn)} ${playingOn.length === 1 ? "spielt" : "spielen"} ohne sie weiter`,
				);
			if (orphaned.length > 0)
				parts.push(
					`${names(orphaned)} ${orphaned.length === 1 ? "hat" : "haben"} damit keine Playlist mehr — wähle unter „Playlists auf dieser Kassette“ eine neue`,
				);
			warnings.push({
				code: "source_gone",
				message: `Die Playlist „${r.name}“ gibt es in deinem Spotify nicht mehr: ${parts.join("; ")}.`,
			});
		}
		const guestNow = this.guestPeriods().find((p) => this.now() >= p.from && this.now() < p.to);
		const hist = this.kvGet<{ at: number; tracks: number }>("history_import");
		return {
			profile,
			onboarded: this.kvGet<boolean>("onboarded") === true,
			stations,
			nowPlaying: np,
			observed: this.observedPlayer(snap),
			session: this.sessionView(),
			likes: this.likesView(),
			continueAfter: this.continueAfterView(),
			guest: {
				active: !!guestNow,
				until: guestNow?.to ?? null,
				devices: this.guestDevices(),
				device: guestNow?.device
					? (this.guestDevices().find((d) => d.id === guestNow.device)?.name ?? null)
					: null,
			},
			warnings,
			jobs: this.jobViews(),
			history: {
				importedTracks: hist?.tracks ?? 0,
				importedAt: hist?.at ?? null,
				liveSince: this.kvGet<number>("live_since"),
				effectiveTracks: this.hist().size,
				enabled: this.appliedSelection().enabled,
				rules: this.appliedSelection().rules.length,
			},
			aiSource:
				this.d.env.compliance?.ai === false
					? "off"
					: this.d.env.anthropicKey
						? "anthropic"
						: this.d.ai
							? "workers-ai"
							: "off",
			serverTime: this.now(),
		};
	}

	private summary(st: StationRow, snap: PlayerSnapshot | null): StationSummary {
		const uri = this.deckUri(st);
		const pool = st.pool_size;
		const fresh = st.fresh_remaining;
		const imageSource = this.sourcesOf(st).find((s) => s.type === "playlist") as
			| { type: "playlist"; id: string }
			| undefined;
		const image = imageSource
			? (this.db.first<{ image_url: string | null }>(
					`SELECT image_url FROM playlists WHERE id = ?`,
					imageSource.id,
				)?.image_url ?? null)
			: null;
		const sources = this.sourcesOf(st);
		const importing = sources.some((s) => this.jobExists(`import:${sourceKey(s)}`));
		return {
			id: st.id,
			name: st.name,
			kind: st.kind,
			sources: st.kind === "all" ? [] : (JSON.parse(st.sources) as StationSource[]),
			rules: this.rulesOf(st),
			roundNo: st.round_no,
			poolSize: pool,
			freshRemaining: fresh,
			progress:
				pool && fresh !== null && pool > 0 ? Math.min(1, Math.max(0, (pool - fresh) / pool)) : null,
			playlistId: st.playlist_id,
			ready: !!st.deck && !!st.playlist_id,
			importing,
			...(this.hasDeniedSource(st) ? { sourceDenied: true } : {}),
			...(this.onlyEmptySources(st) ? { sourceEmpty: true } : {}),
			lastPlayedAt: st.last_played_at,
			playing: !!(uri && snap?.obs?.contextUri === uri && snap.obs.isPlaying),
			imageUrl: image,
		};
	}

	private nowPlaying(snap: PlayerSnapshot | null): NowPlaying | null {
		if (!snap?.obs?.trackId) return null;
		const t =
			snap.track ??
			this.lookupTracks([snap.obs.trackId], this.usedSources()).get(snap.obs.trackId) ??
			null;
		if (!t) return null;
		let stationId: number | null = null;
		let kind: SlotKind | null = null;
		for (const st of this.stations()) {
			if (this.deckUri(st) === snap.obs.contextUri) {
				stationId = st.id;
				kind = this.deckOf(st)?.items.find((i) => i.id === t[0])?.kind ?? null;
			}
		}
		const elapsed = snap.obs.isPlaying ? this.now() - snap.at : 0;
		return {
			// The rating and its write number as one pair, from the same read.
			...this.view(t, this.ratingClock()),
			isPlaying: snap.obs.isPlaying,
			progressMs: Math.min(t[5], snap.obs.progressMs + elapsed),
			stationId,
			kind,
			deviceName: snap.device?.name ?? null,
			orderBroken: stationId !== null && (snap.obs.shuffle || snap.obs.smartShuffle),
			smartShuffle: stationId !== null && snap.obs.smartShuffle,
			observedAt: snap.at,
		};
	}

	/**
	 * What the latest look at Spotify saw, also outside true-shuffle (NP06):
	 * only from the stored snapshot, never a request. "station" only where the
	 * existing reconciliation (`checkpoint`) confirmed this very look as the
	 * saved queue's current entry; a station's context alone never makes a
	 * song the station's. No target there: true-shuffle's own controls act on
	 * its occurrence. A failed or old look says nothing about now ("unknown").
	 */
	private observedPlayer(snap: PlayerSnapshot | null): ObservedPlayer {
		const now = this.now();
		const checkedAt = this.playerCheckedAt();
		const failedAt = this.kvGet<number>("player_failed_at");
		const nothing = {
			checkedAt,
			track: null,
			progressMs: null,
			device: null,
			attribution: null,
			stationId: null,
			target: null,
		};
		if (
			!snap ||
			checkedAt === null ||
			now - checkedAt > OBSERVED_FRESH_MS ||
			(failedAt !== null && failedAt >= checkedAt)
		)
			return { state: "unknown", ...nothing };
		const obs = snap.obs;
		if (!obs) return { state: "none", ...nothing };
		const device = snap.device
			? {
					id: snap.device.id,
					name: snap.device.name,
					volume: snap.device.volume ?? null,
					volumeControl:
						!snap.device.restricted && snap.device.supportsVolume !== false && !!snap.device.id,
				}
			: null;
		// Episodes, ads, local files and unplayable items are not packed as songs.
		const t = snap.track;
		if (!obs.trackId || !t || t[0] !== obs.trackId)
			return { state: "unsupported", ...nothing, device };
		let attribution: "station" | "outside" | "unconfirmed" = "outside";
		let stationId: number | null = null;
		const st = obs.contextUri
			? this.stations().find((x) => this.deckUri(x) === obs.contextUri)
			: undefined;
		if (st) {
			stationId = st.id;
			attribution = "unconfirmed";
			const s = this.savedSession(st.id);
			const deck = this.deckOf(st);
			if (
				s &&
				s.controller !== "native" &&
				!s.pending &&
				s.contextUri === obs.contextUri &&
				(s.status === "active" || s.status === "paused") &&
				s.observedAt !== null &&
				s.observedAt >= obs.at &&
				deck?.items[s.currentIndex]?.id === obs.trackId
			)
				attribution = "station";
		}
		const account = this.kvGet<{ id: string }>("profile")?.id ?? "";
		const target: ObservedTarget | null =
			attribution === "station" || !account
				? null
				: {
						kind: "observed",
						account,
						trackId: obs.trackId,
						deviceId: snap.device?.id ?? null,
						observationId: String(snap.at),
						playId: this.observedPlayId(snap) ?? `${obs.trackId}@${snap.at}`,
					};
		const pending = target !== null && this.observedNextSent(snap) !== null;
		return {
			state: obs.isPlaying ? "playing" : "paused",
			checkedAt,
			track: this.view(t, this.ratingClock()),
			// Like nowPlaying: the time since the look is in it already.
			progressMs: Math.min(t[5], obs.progressMs + (obs.isPlaying ? now - snap.at : 0)),
			device,
			attribution,
			stationId,
			target,
			// A "next" sent for this very play, not yet shown done: not sent again.
			...(pending ? { nextPending: true } : {}),
		};
	}

	/**
	 * The play a look shows, as the looks followed it (see noteHeardSong);
	 * without that record (a private session) every look is its own play.
	 */
	private observedPlayId(snap: PlayerSnapshot): string | null {
		const id = snap.obs?.trackId;
		if (!id) return null;
		const heard = this.kvGet<HeardSong>("heard_song");
		return heard && heard.id === id ? `${id}:${heard.start}` : `${id}@${snap.at}`;
	}

	/**
	 * The "next" sent for the very play this look shows (ObservedNextSent): the
	 * same account, song and device, and no sign of another play of the song —
	 * both plays followed by the looks and begun at different times. A play the
	 * looks did not follow (a private session) is held as the same one until a
	 * look shows something else.
	 */
	private observedNextSent(snap: PlayerSnapshot | null): ObservedNextSent | null {
		if (!snap?.obs?.trackId) return null;
		const account = this.kvGet<{ id: string }>("profile")?.id;
		const device = snap.device?.id ?? null;
		return (
			this.observedNextHeld().find(
				(sent) =>
					sent.account === account &&
					sent.deviceId === device &&
					!this.observedPlayOver(sent, snap),
			) ?? null
		);
	}

	/** Every open "next" (ObservedNextSent), one per device; one stored alone before reads as one. */
	private observedNextHeld(): ObservedNextSent[] {
		const held = this.kvGet<ObservedNextSent | ObservedNextSent[]>("observed_next_sent");
		return held === null ? [] : Array.isArray(held) ? held : [held];
	}

	/**
	 * A look showing the play a "next" was sent for over: something else plays,
	 * or another play of the song — both followed by the looks and begun at
	 * different times — or the account is another. No player, or the play on
	 * another device, does not show it over.
	 */
	private observedPlayOver(sent: ObservedNextSent, snap: PlayerSnapshot): boolean {
		if (sent.account !== this.kvGet<{ id: string }>("profile")?.id) return true;
		if (!snap.obs) return false;
		if (snap.obs.trackId !== sent.trackId) return true;
		const play = this.observedPlayId(snap);
		return !!play && play !== sent.playId && play.includes(":") && sent.playId.includes(":");
	}

	/**
	 * A song as the page shows it. With the rating clock (read once by the
	 * caller), its rating comes with the write number it stands at, read
	 * together: the page orders what it hears by that number.
	 */
	private view(t: PackedTrack, clock?: RatingClock): TrackView {
		return {
			id: t[0],
			name: t[1],
			artists: artistLine(t),
			album: t[3],
			imageUrl: t[4],
			durationMs: t[5],
			thumb: (this.liveRow(t[0])?.thumb ?? 0) as -1 | 0 | 1,
			...(clock ? { rated: this.ratedSeq(t[0], clock) } : {}),
		};
	}

	/** A song's name for a log line, from what is already in memory — no reads. */
	private describe(id: TrackId): string {
		const snap = this.kvGet<PlayerSnapshot>("player");
		let t: PackedTrack | undefined = snap?.track?.[0] === id ? snap.track : undefined;
		if (!t)
			for (const list of this.sourceCache.values()) {
				t = list.find((x) => x[0] === id);
				if (t) break;
			}
		return t ? `${t[1]} — ${artistLine(t)}` : id;
	}

	private jobViews(): JobView[] {
		const out: JobView[] = [];
		for (const j of this.db.all<JobRow>(
			`SELECT * FROM jobs WHERE kind IN ('import', 'deck') ORDER BY priority, run_after`,
		)) {
			const s = JSON.parse(j.state) as ImportState & { stationId?: number };
			if (j.kind === "import") {
				out.push({
					key: j.key,
					label: `${sourceLabel(s.source, this)} einlesen`,
					done: s.part?.count ?? 0,
					total: s.part?.total ?? null,
					error: j.error,
				});
			} else if (j.kind === "deck" && s.stationId !== undefined) {
				const st = this.stationRow(s.stationId);
				if (st && !st.deck)
					out.push({
						key: j.key,
						label: `„${st.name}“ vorbereiten`,
						done: null,
						total: null,
						error: j.error,
					});
			}
		}
		return out;
	}

	playlistName(id: string): string | null {
		return (
			this.db.first<{ name: string }>(`SELECT name FROM playlists WHERE id = ?`, id)?.name ?? null
		);
	}

	/** Read the listener's playlist list again soon, unless that just happened. */
	async refreshPlaylistsSoon(): Promise<void> {
		if (this.now() - this.syncState().lastPlaylistsAt < 10 * MINUTE_MS) return;
		if (this.jobExists("playlists")) return;
		this.enqueue("playlists", "playlists", {}, 1);
		await this.scheduleSoon(1000);
	}

	listPlaylists(): PlaylistView[] {
		return this.db
			.all<{
				id: string;
				name: string;
				owner_name: string | null;
				image_url: string | null;
				total: number | null;
				readable: number;
				imported_at: number | null;
				imported_count: number | null;
				skipped_count: number | null;
			}>(`SELECT * FROM playlists WHERE ours = 0 AND gone_at IS NULL ORDER BY sort`)
			.map((p) => ({
				id: p.id,
				name: p.name,
				ownerName: p.owner_name,
				imageUrl: p.image_url,
				total: p.total,
				readable: p.readable === UNKNOWN ? "unknown" : p.readable === READABLE,
				imported: p.imported_at !== null,
				importedCount: p.imported_count,
				skippedCount: p.skipped_count,
			}));
	}

	stationDetail(id: number): StationDetail {
		const st = this.stationRow(id);
		if (!st) throw new HubError("not_found", "Diesen Sender gibt es nicht.", 404);
		const snap = this.kvGet<PlayerSnapshot>("player");
		const deck = this.deckOf(st);
		const upcoming: StationDetail["upcoming"] = [];
		if (deck) {
			const from = (position(deck) ?? -1) + 1;
			const next = deck.items
				.slice(from)
				.filter((it) => it.state === "pending")
				.slice(0, 12);
			const found = this.lookupTracks(
				next.map((it) => it.id),
				this.liveSources(st).map(sourceKey),
			);
			const facts = this.songFacts(st.id, next);
			for (const it of next) {
				const t = found.get(it.id);
				if (t) upcoming.push({ ...this.view(t), kind: it.kind, facts: facts(it) });
			}
		}
		const recentRows = this.db.all<{ played_at: number; track_id: string; meta: string | null }>(
			`SELECT played_at, track_id, meta FROM plays WHERE station_id = ? AND ignored = 0 ORDER BY played_at DESC LIMIT 15`,
			id,
		);
		const bare = recentRows.filter((r) => !r.meta).map((r) => r.track_id);
		const index =
			bare.length > 0 ? this.lookupTracks(bare, this.liveSources(st).map(sourceKey)) : new Map();
		const recent = recentRows
			.map((r) => {
				const t = (r.meta ? (JSON.parse(r.meta) as PackedTrack) : null) ?? index.get(r.track_id);
				return t ? { ...this.view(t), playedAt: r.played_at } : null;
			})
			.filter((x): x is TrackView & { playedAt: number } => x !== null);
		const disc = this.db.all<{ status: string; n: number }>(
			`SELECT status, COUNT(*) AS n FROM discoveries WHERE station_id = ? GROUP BY status`,
			id,
		);
		const count = (s: string) => disc.filter((d) => d.status === s).reduce((a, b) => a + b.n, 0);
		const stats = st.stats ? (JSON.parse(st.stats) as { counts: Record<SlotKind, number> }) : null;
		return {
			...this.summary(st, snap),
			upcoming,
			recent,
			counts: stats?.counts ?? null,
			discoveries: {
				pending: count("candidate") + count("probation"),
				kept: count("kept"),
				rejected: count("rejected"),
			},
		};
	}

	private requireFeature(feature: Feature) {
		if (this.d.env.compliance?.[feature] === false)
			throw new HubError("feature_off", disabledMessage(feature), 423);
	}

	/**
	 * Prepares a genre estimate (see `requestGenres`): at most one attempt every
	 * six hours, failed ones included, kept across restarts. Returns the stored
	 * estimate and, when an attempt is due, the artists to send — most-played
	 * from the import and live plays, weighted by listening time.
	 */
	prepareGenres(): { answer: GenreAnswer; request: GenreRequest | null } {
		this.requireFeature("profile_import_plays");
		this.requireFeature("ai");
		const now = this.now();
		const estimate = this.kvGet<GenreEstimate>("genre_estimate");
		const last = this.kvGet<{ at: number; id: string }>("genre_attempt");
		if (last && now - last.at < GENRE_EVERY_MS)
			return {
				answer: { estimate, retryAt: last.at + GENRE_EVERY_MS, failed: false },
				request: null,
			};
		// The whole timeline, by listening time.
		const p = periodProfile(this.timeline(), { from: null, to: now + 1 }, localTimes("UTC"));
		const weight = new Map(p.topArtists.map((a) => [a.name, a.minutes || a.plays * 3.5]));
		const total = [...weight.values()].reduce((a, b) => a + b, 0);
		if (total <= 0) throw new HubError("no_artists", "Noch zu wenig gehört für eine Einschätzung");
		const attempt = { at: now, id: randomToken(8) };
		this.kvSet("genre_attempt", attempt);
		return {
			answer: { estimate, retryAt: now + GENRE_EVERY_MS, failed: false },
			request: {
				attempt: attempt.id,
				artists: [...weight.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, 50)
					.map(([name, w]) => ({ name, share: (w / total) * 100 })),
			},
		};
	}

	/**
	 * Stores what an attempt brought back, only if it is still the latest one
	 * (a newer attempt or an import since makes it stale). Nothing usable
	 * leaves the stored estimate as it was.
	 */
	storeGenres(attempt: string, est: GenreEstimate | null): GenreAnswer {
		const last = this.kvGet<{ at: number; id: string }>("genre_attempt");
		const current = last?.id === attempt;
		if (current && est) this.kvSet("genre_estimate", est);
		return {
			estimate: this.kvGet<GenreEstimate>("genre_estimate"),
			retryAt: last ? last.at + GENRE_EVERY_MS : null,
			failed: !est,
		};
	}

	/** The AI call for a prepared request, outside any lock (see `requestGenres`). */
	runGenreEstimate(artists: GenreRequest["artists"]): Promise<GenreEstimate | null> {
		return estimateGenres(this.d.env, this.d.fetch, this.d.ai, artists, this.now());
	}

	/**
	 * Stores the summary of an imported streaming history (see `ImportedProfile`),
	 * replacing the one before — what an app from before the period profile
	 * sends. The Hörprofil reads the imported plays (see `importListens`); the
	 * summary only tells that importing again would show every period. It
	 * comes from the browser: only well-formed, bounded numbers and short
	 * names are kept.
	 */
	setImportedProfile(input: unknown): void {
		this.requireFeature("profile_import_plays");
		const bad = () => new HubError("bad_profile", "Ungültiges Hörprofil");
		// A summary belongs to stored song totals: after a deletion it brings nothing back.
		if (this.kvGet("history_import") === null)
			throw new HubError("no_import", "Es ist kein Import gespeichert.", 409);
		const p = input as ImportedProfile;
		const n = (v: unknown, max = 1e9) =>
			typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
		const str = (v: unknown) => typeof v === "string" && v.length <= 200;
		const latest = this.now() + DAY_MS;
		if (
			!p ||
			typeof p !== "object" ||
			!n(p.from, latest) ||
			!n(p.to, latest) ||
			p.from > p.to ||
			!n(p.plays) ||
			!n(p.minutes) ||
			!n(p.songs) ||
			!n(p.artists) ||
			!n(p.earlySkips) ||
			!Array.isArray(p.hourWeek) ||
			p.hourWeek.length !== 168 ||
			!p.hourWeek.every((v) => n(v)) ||
			!Array.isArray(p.months) ||
			p.months.length > 240 ||
			!p.months.every(
				(m) => /^\d{4}-\d{2}$/.test(String(m?.month)) && n(m.plays) && n(m.minutes),
			) ||
			!Array.isArray(p.topArtists) ||
			p.topArtists.length > 50 ||
			!p.topArtists.every((a) => str(a?.name) && n(a.plays) && n(a.minutes)) ||
			!Array.isArray(p.topSongs) ||
			p.topSongs.length > 50 ||
			!p.topSongs.every(
				(x) =>
					/^[A-Za-z0-9]{22}$/.test(String(x?.id)) && str(x.name) && str(x.artist) && n(x.plays),
			)
		)
			throw bad();
		const clean: ImportedProfile = {
			at: this.now(),
			from: p.from,
			to: p.to,
			plays: p.plays,
			minutes: p.minutes,
			songs: p.songs,
			artists: p.artists,
			earlySkips: p.earlySkips,
			hourWeek: p.hourWeek.slice(),
			months: p.months.map((m) => ({ month: m.month, plays: m.plays, minutes: m.minutes })),
			topArtists: p.topArtists.map((a) => ({ name: a.name, plays: a.plays, minutes: a.minutes })),
			topSongs: p.topSongs.map((x) => ({
				id: x.id,
				name: x.name,
				artist: x.artist,
				plays: x.plays,
			})),
		};
		// The page shows whether a summary is stored, not what it says: only a
		// first one changes what it shows (see HistorySelectionView.commit) —
		// stored together with its commit number, or not at all.
		this.importTransaction(() => {
			const first = this.kvGet("history_profile") === null;
			this.kvSet("history_profile", clean);
			if (first) this.importCommitted();
			// A pending estimate was asked from the old summary: it must not land.
			const attempt = this.kvGet<{ at: number; id: string }>("genre_attempt");
			if (attempt) this.kvSet("genre_attempt", { ...attempt, id: `${attempt.id}-stale` });
		});
	}

	/**
	 * The current imported plays (see core/listens), read once per generation
	 * and held compact: four numbers a play in typed arrays (about 13 bytes),
	 * so even the largest history stays a few megabytes in the object's memory.
	 */
	private listenCache: (ListenColumns & { gen: number }) | null = null;
	private listenData(): ListenColumns | null {
		const meta = this.currentListens();
		if (!meta) return null;
		if (this.listenCache?.gen !== meta.gen) {
			const pages = (kind: string) =>
				this.db.all<{ data: string }>(
					`SELECT data FROM listen_pages WHERE gen = ? AND kind = ? ORDER BY page`,
					meta.gen,
					kind,
				);
			const tracks = pages("tracks").flatMap((r) => JSON.parse(r.data) as ListenTrack[]);
			const at = new Uint32Array(meta.rows);
			const track = new Uint32Array(meta.rows);
			const ms = new Uint32Array(meta.rows);
			const meta2 = new Uint8Array(meta.rows * 2);
			let n = 0;
			for (const r of pages("rows"))
				for (const row of JSON.parse(r.data) as ListenRow[]) {
					if (n >= meta.rows) break;
					at[n] = row[0];
					track[n] = row[1];
					ms[n] = row[2];
					meta2[n * 2] = row[3];
					meta2[n * 2 + 1] = row[4];
					n++;
				}
			this.listenCache = { gen: meta.gen, tracks, at, track, ms, meta: meta2, rows: n };
		}
		return this.listenCache;
	}

	/**
	 * Takes one block of an imported history's plays (see core/listens): the
	 * song list first, then the plays, in order. They are written as the next
	 * generation; only the last block switches over to it, so a broken upload
	 * leaves the plays before in place. Everything comes from the browser and
	 * is checked: shapes, bounds, sizes, order.
	 */
	importListens(input: {
		upload?: unknown;
		/** The upload of song totals these plays belong to (see importHistory). */
		importId?: unknown;
		part: unknown;
		parts: unknown;
		tracks: unknown;
		kind: unknown;
		data: unknown;
	}): { stored: number; upload: string } {
		this.requireFeature("profile_import_plays");
		const bad = (why: string) => new HubError("bad_listens", `Ungültiger Hörverlauf: ${why}`);
		const { part, parts, tracks, kind, data } = input;
		const int = (v: unknown, max: number) =>
			typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
		if (!int(parts, LISTEN_MAX_PARTS) || (parts as number) < 1 || !int(part, (parts as number) - 1))
			throw bad("Block");
		if (!int(tracks, LISTEN_MAX_SONGS) || (kind !== "tracks" && kind !== "rows"))
			throw bad("Block");
		if (!Array.isArray(data) || data.length === 0 || data.length > LISTEN_PAGE)
			throw bad("Blockgröße");
		const current = this.kvGet<ListenMeta>("listens");
		let upload = this.kvGet<ListenUpload>("listens_upload");
		if (part === 0) {
			// The plays belong to the song totals uploaded just before (the import
			// page names them): once those were deleted or replaced, a late upload
			// of the old plays must not bring them back. Plays that name no import
			// (an app from before) are taken only where they cannot cross either:
			// with totals stored before uploads were named, or with no totals at
			// all and never a deletion.
			const hist = this.kvGet<{ id?: string }>("history_import");
			const named = input.importId !== undefined && input.importId !== null;
			if (
				named
					? !hist || input.importId !== hist.id
					: hist
						? hist.id !== undefined
						: this.kvGet("history_deleted_at") !== null
			)
				throw new HubError(
					"import_superseded",
					"Ungültiger Hörverlauf: der Import, zu dem diese Wiedergaben gehören, wurde gelöscht oder ersetzt — bitte die Dateien noch einmal importieren.",
					409,
				);
			// A new upload: whatever an unfinished one left behind goes first; a
			// block of that one is refused from now on (another id).
			this.db.run(`DELETE FROM listen_pages WHERE gen <> ?`, current?.gen ?? -1);
			upload = {
				id: randomToken(12),
				importId: typeof input.importId === "string" ? input.importId : null,
				gen: Math.max(current?.gen ?? 0, upload?.gen ?? 0) + 1,
				parts: parts as number,
				tracks: tracks as number,
				next: 0,
				songs: 0,
				rows: 0,
				lastSec: 0,
			};
		} else if (!upload || input.upload !== upload.id)
			throw bad("dieser Import wurde abgelöst — bitte noch einmal von vorn");
		if (upload.next !== part || upload.parts !== parts || upload.tracks !== tracks)
			throw bad("Reihenfolge — bitte noch einmal von vorn");
		const latest = Math.floor((this.now() + DAY_MS) / 1000);
		if (kind === "tracks") {
			if (upload.songs + data.length > upload.tracks) throw bad("Songliste");
			if (upload.rows > 0) throw bad("Songliste zuerst");
			if (!data.every(isListenTrack)) throw bad("Song");
			upload.songs += data.length;
		} else {
			if (upload.songs !== upload.tracks) throw bad("Songliste unvollständig");
			if (upload.rows + data.length > LISTEN_MAX_ROWS) throw bad("zu viele Wiedergaben");
			for (const r of data) {
				if (!isListenRow(r, upload.tracks, latest)) throw bad("Wiedergabe");
				// Oldest first, across blocks too.
				if (r[0] < upload.lastSec) throw bad("Reihenfolge der Wiedergaben");
				upload.lastSec = r[0];
			}
			upload.rows += data.length;
		}
		// The last block: everything declared came, or the plays before stay.
		if (part === upload.parts - 1 && (upload.songs !== upload.tracks || upload.rows === 0))
			throw bad("unvollständig — bitte noch einmal von vorn");
		const store = () =>
			this.db.run(
				`INSERT OR REPLACE INTO listen_pages (gen, kind, page, data) VALUES (?, ?, ?, ?)`,
				upload.gen,
				kind,
				part,
				JSON.stringify(data),
			);
		upload.next++;
		if (upload.next < upload.parts) {
			store();
			this.kvSet("listens_upload", upload);
			return { stored: data.length, upload: upload.id };
		}
		// Complete: the last block, the switch-over to its generation, dropping
		// the one before and the commit number are stored together or not at
		// all. On a failure the upload stays as it was: the same block can be
		// sent again.
		const plays = this.importTransaction(() => {
			store();
			let from: number | null = null;
			let to: number | null = null;
			let rows = 0;
			let plays = 0;
			for (const r of this.db.all<{ data: string }>(
				`SELECT data FROM listen_pages WHERE gen = ? AND kind = 'rows'`,
				upload.gen,
			))
				for (const row of JSON.parse(r.data) as ListenRow[]) {
					rows++;
					if (!countsAsPlay(row)) continue;
					plays++;
					from = from === null ? row[0] * 1000 : Math.min(from, row[0] * 1000);
					to = to === null ? row[0] * 1000 : Math.max(to, row[0] * 1000);
				}
			this.kvSet("listens", {
				gen: upload.gen,
				at: this.now(),
				importId: upload.importId ?? null,
				from,
				to,
				rows,
				plays,
				tracks: upload.tracks,
			} satisfies ListenMeta);
			this.kvDel("listens_upload");
			this.db.run(`DELETE FROM listen_pages WHERE gen <> ?`, upload.gen);
			this.listenCache = null;
			this.artistCache = null;
			// A new history: the selection is computed over it, a genre estimate on the way belongs to the old one.
			this.importChanged();
			return plays;
		});
		this.log("info", "history", `Hörverlauf für das Hörprofil übernommen: ${plays} Wiedergaben`);
		return { stored: data.length, upload: upload.id };
	}

	/**
	 * The listener's timeline, oldest first (see `ListeningProfile`): imported
	 * plays up to the first sign-in, true-shuffle's own count (guest time left
	 * out) from then on.
	 */
	private timeline(): () => Iterable<ListenEvent> {
		const liveSince = this.kvGet<number>("live_since") ?? Number.POSITIVE_INFINITY;
		// The listener's selection of the import holds here as in the memory.
		const sel = this.appliedSelection();
		const imported = sel.enabled ? this.listenData() : null;
		const pick = imported && sel.rules.length > 0 ? matcher(sel) : null;
		const artists = pick ? this.listenArtists() : undefined;
		// A song decided as a whole is in or out of the Hörprofil as a whole too.
		const partial = pick ? this.partialSongs() : null;
		const rows = this.db.all<{ played_at: number; track_id: string; meta: string | null }>(
			`SELECT played_at, track_id, meta FROM plays WHERE ignored = 0 AND played_at >= ? ORDER BY played_at`,
			Number.isFinite(liveSince) ? liveSince : 0,
		);
		const bare = [...new Set(rows.filter((r) => !r.meta).map((r) => r.track_id))];
		const index = bare.length > 0 ? this.lookupTracks(bare, this.usedSources()) : new Map();
		// Walked lazily: one event at a time, never the whole timeline at once.
		return function* () {
			if (imported)
				for (let i = 0; i < imported.rows; i++) {
					const at = imported.at[i]! * 1000;
					if (at >= liveSince) continue;
					const row: ListenRow = [
						imported.at[i]!,
						imported.track[i]!,
						imported.ms[i]!,
						imported.meta[i * 2]!,
						imported.meta[i * 2 + 1]!,
					];
					const play = countsAsPlay(row);
					const early = !play && isEarlySkip(row);
					if (!play && !early) continue;
					const t = imported.tracks[row[1]];
					if (!t) continue;
					if (
						pick &&
						!pick.included(
							partial!.has(row[1]) ? pick.summary(t[0]) : pick.event(at, t[0], artists![row[1]]!),
						)
					)
						continue;
					yield {
						at,
						song: t[0],
						name: t[1] || "Unbekannter Song",
						artist: t[2],
						album: t[3] || null,
						ms: row[2],
						exact: true,
						play,
						earlySkip: early,
						// Told by the import (see core/listens startTracker); older rows: never.
						opener: early && (row[3] & LISTEN_FLAG.opener) !== 0,
						rated: (row[3] & LISTEN_FLAG.rated) !== 0,
						platform: row[4],
						shuffle: (row[3] & LISTEN_FLAG.shuffle) !== 0,
						offline: (row[3] & LISTEN_FLAG.offline) !== 0,
						imageUrl: null,
					};
				}
			for (const r of rows) {
				const t = (r.meta ? (JSON.parse(r.meta) as PackedTrack) : null) ?? index.get(r.track_id);
				yield {
					at: r.played_at,
					song: r.track_id,
					name: t?.[1] ?? "Unbekannter Song",
					artist: t?.[2][0]?.[1] ?? "",
					album: t?.[3] || null,
					ms: t?.[5] ?? 0,
					exact: false,
					play: true,
					earlySkip: false,
					opener: false,
					rated: false,
					platform: null,
					shuffle: null,
					offline: null,
					imageUrl: t?.[4] ?? null,
				};
			}
		};
	}

	/**
	 * The Hörprofil of a period (see `ListeningProfile`): from inclusive, to
	 * exclusive, from null for everything. Covers of imported songs come from
	 * the library where known; nothing is written and Spotify is not asked.
	 */
	listeningProfile(
		timeZone: string,
		period: { from?: number | null; to?: number | null; previousFrom?: number | null } = {},
	): ListeningProfile {
		this.requireFeature("profile_import_plays");
		let zone = "UTC";
		try {
			new Intl.DateTimeFormat("en-US", { timeZone });
			zone = timeZone;
		} catch {
			// An unknown zone: hours in UTC rather than none.
		}
		const to = period.to ?? this.now() + 1;
		const from = period.from ?? null;
		// A start of comparison only within reason: before the period, at most as far back again.
		const prev = period.previousFrom ?? null;
		const previousFrom =
			from !== null && prev !== null && prev < from && from - prev <= 2 * (to - from) ? prev : null;
		const stats = periodProfile(
			this.timeline(),
			{ from, to, previousFrom: previousFrom ?? undefined },
			localTimes(zone),
		);
		const missing = stats.topSongs.filter((x) => !x.imageUrl && x.id).map((x) => x.id!);
		if (missing.length > 0) {
			const known = this.lookupTracks(missing, this.usedSources());
			for (const x of [...stats.topSongs, ...stats.comebacks])
				if (!x.imageUrl && x.id) x.imageUrl = known.get(x.id)?.[4] ?? null;
		}
		const meta = this.currentListens();
		const count = (sql: string) => this.db.first<{ n: number }>(sql)?.n ?? 0;
		return {
			...stats,
			coverage: {
				importedFrom: meta?.from ?? null,
				importedTo: meta?.to ?? null,
				importedPlays: meta?.plays ?? 0,
				liveSince: this.kvGet<number>("live_since"),
				summaryOnly: !meta && !!this.kvGet("history_profile"),
				...(() => {
					const sel = this.appliedSelection();
					if (sel.revision === 0 || (sel.enabled && sel.rules.length === 0)) return {};
					const c = this.appliedCounts();
					return {
						selection: {
							enabled: sel.enabled,
							rules: sel.rules.length,
							excludedPlays: c ? c.plays - c.includedPlays : 0,
						},
					};
				})(),
			},
			genres: this.kvGet<GenreEstimate>("genre_estimate"),
			canEstimate: !!this.d.env.anthropicKey || !!this.d.ai,
			genresRetryAt: (() => {
				const a = this.kvGet<{ at: number }>("genre_attempt");
				return a && this.now() - a.at < GENRE_EVERY_MS ? a.at + GENRE_EVERY_MS : null;
			})(),
			learned: {
				favorites: count(`SELECT COUNT(*) AS n FROM memory WHERE thumb = 1`),
				neverAgain: count(`SELECT COUNT(DISTINCT track_id) AS n FROM bans`),
				recommendationsKept: count(
					`SELECT COUNT(DISTINCT id) AS n FROM discoveries WHERE status = 'kept'`,
				),
				recommendationsDropped: count(
					`SELECT COUNT(DISTINCT id) AS n FROM discoveries WHERE status = 'rejected'`,
				),
				earlySkips: count(`SELECT COALESCE(SUM(early_skips), 0) AS n FROM memory`),
			},
		};
	}

	history(limit = 50, before?: number): HistoryEntry[] {
		const rows = this.db.all<PlayRow>(
			`SELECT played_at, track_id, meta, station_id, ignored, lane FROM plays WHERE played_at < ? ORDER BY played_at DESC LIMIT ?`,
			before ?? Number.MAX_SAFE_INTEGER,
			Math.min(200, Math.max(1, limit)),
		);
		return this.historyEntries(rows);
	}

	/**
	 * One page of the Verlauf, newest first, after `cursor` (1.4.4). The
	 * cursor is the play's whole key (time and song), so two songs stamped in
	 * the same millisecond are neither skipped nor shown twice at a page
	 * boundary, and the order is the same on every read. `next` comes from the
	 * stored rows, not from the shown ones: a play whose song cannot be named
	 * (no stored metadata, not in the catalog) is left out of `entries` but
	 * never makes the Verlauf look ended. One extra row read tells whether
	 * there is more.
	 */
	historyPage(limit = 60, cursor?: HistoryCursor): HistoryPage {
		const n = Math.min(200, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 60)));
		const rows = cursor
			? this.db.all<PlayRow>(
					`SELECT played_at, track_id, meta, station_id, ignored, lane FROM plays WHERE (played_at, track_id) < (?, ?) ORDER BY played_at DESC, track_id DESC LIMIT ?`,
					cursor.at,
					cursor.id,
					n + 1,
				)
			: this.db.all<PlayRow>(
					`SELECT played_at, track_id, meta, station_id, ignored, lane FROM plays ORDER BY played_at DESC, track_id DESC LIMIT ?`,
					n + 1,
				);
		const page = rows.slice(0, n);
		const last = page[page.length - 1];
		return {
			entries: this.historyEntries(page),
			next: rows.length > n && last ? { at: last.played_at, id: last.track_id } : null,
		};
	}

	/**
	 * Every stored play, bare (time, song id, context, station, guest flag,
	 * song length, write path), for the listener's own local reconciliation
	 * with their Spotify download (scripts/history-audit.ts, 1.4.2). Read on an
	 * explicit tap only, never by a poll; changes nothing. No names: of the
	 * stored metadata only the length leaves, picked by SQLite, so the metadata
	 * itself is never held here. The bare rows are: one answer, not a stream,
	 * and the log is not pruned, so it grows with the years (some 100 bytes a play).
	 */
	historyExport(): {
		schema: "ts-plays-export/3";
		exportedAt: string;
		/** [played_at, track_id, context_uri, station_id, ignored, duration_ms | null, origin | null] */
		rows: [
			number,
			string,
			string | null,
			number | null,
			number,
			number | null,
			PlayOrigin | null,
		][];
	} {
		// The length (packed track slot 5) counts only in a packed track of this
		// very song and as a positive whole number; anything else says null.
		const rows = this.db.all<{
			played_at: number;
			track_id: string;
			context_uri: string | null;
			station_id: number | null;
			ignored: number;
			duration: number | null;
			origin: PlayOrigin | null;
		}>(
			`SELECT played_at, track_id, context_uri, station_id, ignored, origin,
				CASE WHEN json_valid(meta) THEN
					CASE WHEN json_type(meta) = 'array' AND json_extract(meta, '$[0]') = track_id
						AND json_type(meta, '$[5]') = 'integer'
						AND json_extract(meta, '$[5]') BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
					THEN json_extract(meta, '$[5]') END
				END AS duration
			FROM plays ORDER BY played_at, track_id`,
		);
		return {
			schema: "ts-plays-export/3",
			exportedAt: new Date(this.now()).toISOString(),
			rows: rows.map((r) => [
				r.played_at,
				r.track_id,
				r.context_uri,
				r.station_id,
				r.ignored,
				r.duration,
				r.origin,
			]),
		};
	}

	/**
	 * S1: the Verlauf for the search, grouped by song — read once per app
	 * session, then only what was played after `since` (a range on the plays'
	 * primary key). The search itself runs in the app: no read per keystroke.
	 */
	historySearch(since = 0): HistorySearchAnswer {
		const rows = this.db.all<PlayRow>(
			`SELECT played_at, track_id, meta, station_id, ignored, lane FROM plays WHERE played_at > ? ORDER BY played_at DESC LIMIT ?`,
			Math.max(0, Number.isFinite(since) ? since : 0),
			HISTORY_SEARCH_MAX_PLAYS,
		);
		const latest: PlayRow[] = [];
		const plays = new Map<string, number[]>();
		for (const r of rows) {
			const list = plays.get(r.track_id);
			if (list) list.push(r.played_at);
			else {
				plays.set(r.track_id, [r.played_at]);
				latest.push(r);
			}
		}
		return {
			through: rows[0]?.played_at ?? since,
			complete: rows.length < HISTORY_SEARCH_MAX_PLAYS,
			songs: this.historyEntries(latest).map((entry) => ({
				entry,
				plays: plays.get(entry.id) ?? [entry.playedAt],
			})),
		};
	}

	private historyEntries(rows: PlayRow[]): HistoryEntry[] {
		const names = new Map(this.stations().map((s) => [s.id, s.name]));
		const bare = rows.filter((r) => !r.meta).map((r) => r.track_id);
		const index = bare.length > 0 ? this.lookupTracks(bare, this.usedSources()) : new Map();
		this.preloadMemory(new Set(rows.map((r) => r.track_id)));
		const pc = this.playlistCountOf();
		const counted = this.kvGet("playlist_counts") !== null;
		const clock = this.ratingClock();
		return rows
			.map((r) => {
				const t = (r.meta ? (JSON.parse(r.meta) as PackedTrack) : null) ?? index.get(r.track_id);
				if (!t) return null;
				const m = this.memory(r.track_id);
				const entry: HistoryEntry = {
					...this.view(t, clock),
					playedAt: r.played_at,
					stationName: r.station_id !== null ? (names.get(r.station_id) ?? null) : null,
					ignored: r.ignored === 1,
					facts: {
						plays: m.plays,
						lastPlayedAt: m.lastPlayedAt,
						inStation: true,
						// Only the lane stamped when this very play was recorded; plays from
						// before, or recorded in doubt, claim none.
						kind: LANES.has(r.lane as SlotKind) ? (r.lane as SlotKind) : null,
						...(counted ? { playlists: pc(r.track_id) } : {}),
					},
					rated: this.ratedSeq(r.track_id, clock),
				};
				return entry;
			})
			.filter((x): x is HistoryEntry => x !== null);
	}

	/**
	 * What a listening sample of one Verlauf row may look up (see
	 * docs/HISTORY_PREVIEW.md): only a play stored in this listener's Verlauf,
	 * named by song and time, and only its title, artists, album and length.
	 * Reads only — nothing is written, cached or asked of Spotify.
	 */
	previewSubject(
		trackId: unknown,
		playedAt: unknown,
	): { name: string; artists: string[]; album: string; durationMs: number } {
		if (
			typeof trackId !== "string" ||
			!/^[A-Za-z0-9:_-]{1,64}$/.test(trackId) ||
			typeof playedAt !== "number" ||
			!Number.isSafeInteger(playedAt)
		)
			throw new HubError("bad_request", "Ungültige Angabe", 400);
		const row = this.db.first<{ meta: string | null }>(
			`SELECT meta FROM plays WHERE track_id = ? AND played_at = ? LIMIT 1`,
			trackId,
			playedAt,
		);
		if (!row) throw new HubError("not_in_history", "Diesen Song gibt es im Verlauf nicht.", 404);
		const t =
			(row.meta ? (JSON.parse(row.meta) as PackedTrack) : null) ??
			this.lookupTracks([trackId], this.usedSources()).get(trackId);
		if (!t) throw new HubError("not_in_history", "Diesen Song gibt es im Verlauf nicht.", 404);
		return { name: t[1], artists: t[2].map(([, n]) => n), album: t[3], durationMs: t[5] };
	}

	// =======================================================================
	// Alarm — the only thing that runs without the listener
	// =======================================================================

	/**
	 * Taken off `ALLOWED_SPOTIFY_IDS`: no more background work on the shared
	 * free-plan quotas. Signing in again (once allowed) wakes the hub.
	 */
	suspend(): void {
		if (this.kvGet("suspended")) return;
		this.kvSet("suspended", 1);
		this.endSessions(); // signed out for good: a cookie from before never works again
	}

	/** On the allowlist (again): background work resumes. */
	async allow(): Promise<void> {
		if (this.kvGet("suspended")) this.kvDel("suspended");
		await this.ensureAlarm();
	}

	/**
	 * Once: playlists made before the owner's spelling of the name get it,
	 * "true-shuffle · Sender" instead of "True Shuffle · Sender".
	 */
	private renameLegacyPlaylists(): void {
		if (this.kvGet("names_v2") !== null) return;
		this.kvSet("names_v2", 1);
		for (const st of this.stations())
			if (st.playlist_id) this.enqueue(`rename:${st.id}`, "rename", { stationId: st.id }, 6);
		if (this.kvGet("discoveries_playlist"))
			this.enqueue("rename:discoveries", "rename-discoveries", {}, 6);
	}

	async alarm(): Promise<void> {
		this.primeKv("suspended", "tokens", "auth_lost", "auth_config");
		if (this.kvGet("suspended")) return;
		if (!this.isConnected() && this.kvGet("tokens") === null) return;
		const budget = new RequestBudget(BUDGET_PER_INVOCATION);
		try {
			this.renameLegacyPlaylists();
			// Jobs, player observations and history have independent deadlines.
			if (this.backgroundObservationAt() <= this.now()) await this.sync(budget);
			await this.runContinueAfter();
			if (this.historyReadAt() <= this.now()) {
				try {
					await this.freshenMemory(this.client(budget, false, false), true);
				} catch (err) {
					this.handleSyncError(err);
				}
			}
			await this.runJobs(budget);
		} catch (err) {
			this.log("error", "alarm", err instanceof Error ? err.message : String(err));
		} finally {
			await this.scheduleNext(budget);
		}
	}

	/** An independent history deadline cannot force repeated player requests. */
	private historyReadAt(
		active = !!this.operationStates()["GET /me/player"]?.cooldown &&
			this.kvGet<PlayerSnapshot>("player")?.obs?.isPlaying === true,
	): number {
		const checkedAt = this.syncState().lastRecentAt;
		let at = checkedAt + (active ? 90_000 : MAX_RECENT_INTERVAL_MS);
		if (this.kvGet("history_due"))
			at = Math.min(
				at,
				this.kvGet<number>("history_due_at") ?? (this.playerCheckedAt() ?? this.now()) + 1000,
			);
		return this.automaticReadAt(
			"GET /me/player/recently-played",
			Math.max(at, this.kvGet<number>("history_retry_at") ?? 0),
		);
	}

	/** Every interval is anchored to a successful GET, never an unrelated job wake. */
	private backgroundObservationAt(): number {
		const now = this.now();
		const checkedAt = this.playerCheckedAt();
		const base = checkedAt ?? now;
		const candidates: number[] = [];
		const s = this.syncState();
		const snap = this.kvGet<PlayerSnapshot>("player");
		const inDeck = snap?.obs?.contextUri
			? this.stations().some((st) => this.deckUri(st) === snap.obs?.contextUri)
			: false;
		const requested = this.kvGet<number>("player_observation_due");
		if (requested !== null) candidates.push(requested);
		else if (this.kvGet("player_stale")) candidates.push(base + 1000);
		if (snap?.obs?.isPlaying && this.guardedAhead(snap.obs.contextUri))
			candidates.push(base + 20_000);
		if (snap?.obs?.isPlaying && this.olderOrder(snap.obs)) candidates.push(base + 30_000);
		const privately = snap?.obs?.isPlaying === true && this.inPrivateNow();
		if (privately && snap!.obs!.progressMs < 30_000)
			candidates.push(Math.max(base + 15_000, snap!.obs!.at + 32_000 - snap!.obs!.progressMs));
		if (privately) candidates.push(base + 30_000);
		if (this.privateLately()) candidates.push(base + 2 * MINUTE_MS);
		const continueAt = this.continueAfterLookAt(snap, base);
		if (continueAt !== null) candidates.push(continueAt);
		const gp = this.guestPeriods().at(-1);
		if (gp && base < gp.to) candidates.push(gp.to + 2000);
		else if (gp && gp.last === undefined && now - gp.to < 10 * MINUTE_MS)
			candidates.push(base + 15_000);
		const last = this.guestLastOpen() ?? this.guestNextOpen();
		if (last && snap?.obs?.trackId === last.id) {
			const left = snap.obs.durationMs - snap.obs.progressMs;
			if (snap.obs.isPlaying && left > 0)
				candidates.push(Math.max(base + 15_000, snap.obs.at + left + 2000));
			else if (!snap.obs.isPlaying && now - last.to < 6 * HOUR_MS)
				candidates.push(base + 2 * MINUTE_MS);
		}
		let interval: number;
		if (snap?.obs?.isPlaying && (inDeck || privately)) {
			const left = snap.obs.durationMs - snap.obs.progressMs;
			const end = snap.obs.at + left + 1000;
			const aligned =
				snap.obs.durationMs > 0 &&
				left > 0 &&
				base - snap.obs.at <= PLAYER_FRESH_MS &&
				end - base <= 4 * MINUTE_MS;
			interval = aligned ? Math.max(1000, end - base) : 3 * MINUTE_MS;
			if (aligned) candidates.push(Math.max(base + 1000, end));
		} else if (snap?.obs?.isPlaying) interval = 10 * MINUTE_MS;
		else if (this.inPrivateNow() && s.idleSince !== null && base - s.idleSince < 6 * HOUR_MS)
			interval = base - s.idleSince < 30 * MINUTE_MS ? 30_000 : 2 * MINUTE_MS;
		else
			interval =
				this.heldPace(snap, base) ??
				(s.idleSince === null ? 20 * MINUTE_MS : pausedObservationPace(base - s.idleSince));
		const deadline = observationDeadline({
			now,
			checkedAt,
			intervalMs: interval,
			earlierAt: candidates,
			failedAt: this.kvGet<number>("player_failed_at"),
		});
		return this.automaticReadAt(
			"GET /me/player",
			Math.max(deadline.at, this.kvGet<number>("player_retry_at") ?? 0),
		);
	}

	private async scheduleNext(budget: RequestBudget): Promise<void> {
		const now = this.now();
		if (this.kvGet("auth_lost")) {
			await this.d.alarms.set(now + HOUR_MS);
			return;
		}
		const candidates = [this.backgroundObservationAt(), this.historyReadAt()];
		const job =
			this.db.first<{ t: number | null }>(`SELECT MIN(run_after) AS t FROM jobs`)?.t ?? null;
		if (job !== null)
			candidates.push(
				budget.left < 6 && job <= now
					? now + 2000
					: Math.min(Math.max(job, now + 1000), now + HOUR_MS),
			);
		const at = Math.min(...candidates);
		// Unknown operation waits do not generate provider probes. A slow local
		// wake can still discover configuration/auth changes and pending jobs.
		await this.d.alarms.set(Number.isFinite(at) ? (at > now ? at : now + 1000) : now + HOUR_MS);
	}

	private olderOrder(obs: PlayerObservation): boolean {
		const st = obs.contextUri
			? this.stations().find((x) => this.deckUri(x) === obs.contextUri)
			: null;
		const deck = st ? this.deckOf(st) : null;
		return !!deck && !!obs.trackId && !deck.items.some((it) => it.id === obs.trackId);
	}

	private guardedAhead(uri: string | null): boolean {
		const st = uri ? this.stations().find((x) => this.deckUri(x) === uri) : null;
		const deck = st ? this.deckOf(st) : null;
		const at = deck ? position(deck) : null;
		if (!deck || at === null) return false;
		// In a continued playlist's front (started from the top): today's songs
		// ahead are jumped over, also when the listener skips onto one by hand.
		const front = deck.continued === true && deck.heldAt != null && at < deck.heldAt;
		for (let i = at + 1; i <= at + 3 && i < deck.items.length; i++) {
			const m = this.memory(deck.items[i]!.id);
			if (deck.changedAt?.includes(i) || m.thumb === -1) return true;
			if (front && m.lastPlayedAt !== null && this.now() - m.lastPlayedAt < RECENT_GUARD_MS)
				return true;
		}
		// A song turned down that an older version held, still ahead in it:
		// where a player still in that order meets it is unknown, so it may come
		// any time. Not once true-shuffle started the playlist itself: that
		// replaced the order the player had (a second device is out of sight).
		if ((deck.continued === true || deck.ours !== true) && deck.formerOff?.length) {
			const former = formerNow(deck, this.now());
			if (deck.formerOff.some((id) => former.has(id))) return true;
		}
		return false;
	}

	/** Ordinary pauses slow down; legacy recently-heard fronts retain their guard. */
	private heldPace(snap: PlayerSnapshot | null, checkedAt: number): number | null {
		const uri = snap?.obs ? snap.obs.contextUri : this.kvGet<string>("last_context");
		if (!uri) return null;
		const st = this.stations().find((x) => this.deckUri(x) === uri);
		if (!st) return null;
		const active = Math.max(
			this.kvGet<Record<string, number>>("deck_activity")?.[String(st.id)] ?? 0,
			st.last_played_at ?? 0,
		);
		const deck = this.deckOf(st);
		const idle = checkedAt - active;
		// A song turned down right ahead, or among the first three (a restart
		// from the top): the guard looks every 20 s, however long the pause —
		// a resumed or restarted order reaches it within a song.
		if (deck && (this.guardedAhead(uri) || this.holdsTurnedDown(deck, 3))) return 20_000;
		// One anywhere else in the deck or a former order can only come much
		// later: the quick look for half an hour, then the ordinary paused pace.
		// 1.2.0 looked every 20 s all night with a full scan of the deck, and
		// on 22.10. that used up the account's daily Durable Object reads (P1).
		if (deck && idle < HELD_ANYWHERE_QUICK_MS && this.holdsTurnedDown(deck)) return 20_000;
		return pausedObservationPace(idle, (deck?.frontHeardUntil ?? 0) > this.now());
	}

	/** A song of the deck (its first `first`, or all and a former order's) is turned down — from memory, no scan. */
	private holdsTurnedDown(deck: Deck, first?: number): boolean {
		const ids =
			first === undefined
				? [...deck.items.map((it) => it.id), ...(deck.formerOff ?? [])]
				: deck.items.slice(0, first).map((it) => it.id);
		this.preloadMemory(ids);
		return ids.some((id) => this.liveRow(id)?.thumb === -1);
	}

	/** Explicit Sync queues observations even when the ordinary cache is fresh. */
	async requestSync(): Promise<void> {
		const now = this.now();
		for (const key of ["player_observation_due", "history_due_at"]) {
			const due = this.kvGet<number>(key);
			if (due === null || due > now) this.kvSet(key, now);
		}
		this.kvSet("history_due", 1);
		await this.scheduleSoon(0);
	}

	async scheduleSoon(ms: number): Promise<void> {
		const at = this.now() + ms;
		const cur = await this.d.alarms.get();
		if (cur === null || cur > at) await this.d.alarms.set(at);
	}

	async ensureAlarm(): Promise<void> {
		if (!this.isConnected() || this.kvGet("suspended")) return;
		const cur = await this.d.alarms.get();
		if (cur === null) await this.d.alarms.set(this.now() + 5000);
	}

	// =======================================================================
	// Leaving
	// =======================================================================

	async deleteAccount(): Promise<{ stuck: string[] }> {
		const budget = new RequestBudget(BUDGET_PER_INVOCATION);
		const client = this.client(budget);
		const ids = [
			...this.stations().map((s) => s.playlist_id),
			this.kvGet<string>("discoveries_playlist"),
			this.kvGet<string>("likes_playlist"),
		].filter((x): x is string => !!x);
		const stuck: string[] = [];
		for (const id of ids) {
			try {
				await client.unfollowPlaylist(id);
			} catch {
				stuck.push(id);
			}
		}
		if (this.d.wipe) await this.d.wipe();
		this.cache.kv.clear();
		this.cache.stations = null;
		return { stuck };
	}
}

// ---------------------------------------------------------------------------

/**
 * An order on its way into a station's playlist. `restore`: not a new plan but
 * the way back — the saved deck's own order, noted while a new one is written.
 */
interface DeckIntent {
	layout: PlannedSlot[];
	version: number;
	writtenAt: number;
	restore?: true;
}

/**
 * The newest SEEN_KEEP plays of the listener's and SEEN_KEEP_GUEST of a
 * guest's (1.4.4), in their order: a long guest time never pushes out a play
 * of the listener's that Spotify has yet to list, nor many own plays a guest's.
 */
function keepSeen(seen: SeenEntry[]): SeenEntry[] {
	let own = seen.filter((e) => !e.ignored).length - SEEN_KEEP;
	let guest = seen.filter((e) => e.ignored).length - SEEN_KEEP_GUEST;
	if (own <= 0 && guest <= 0) return seen;
	return seen.filter((e) => (e.ignored ? guest-- <= 0 : own-- <= 0));
}

function restoreIntent(deck: Deck): DeckIntent {
	return {
		layout: deck.items.map((it) => ({ trackId: it.id, kind: it.kind })),
		version: deck.version,
		writtenAt: deck.writtenAt,
		restore: true,
	};
}

/** What „Neu mischen“ took the place of, as it stood then. */
interface Replaced {
	row: StationRow;
	session: SavedSession;
	/** The session that took the place. */
	by: string;
	/** Its skips still waiting for their booking, handed on with the new order. */
	carried: PendingSkip[];
}

interface ImportState {
	source: string;
	/** Always 0 since 1.4.3: a version that reads only this begins again. */
	offset?: number;
	part?: {
		offset: number;
		skipped: number;
		count: number;
		snapshot: string | null;
		/** When this import read its first page. */
		startedAt: number;
		total: number;
		/** Pages waiting so far; they are numbered in the order they were read. */
		pages?: number;
		/** How often the list was read again from the top, and what the last round gave (read/total). */
		rounds?: number;
		last?: string;
		/** Set once every page is read: how many last looks at the list failed so far. */
		looks?: number;
	};
}

/** The Likes are read as a whole this often. */
const LIKED_EVERY_MS = 3 * DAY_MS;

/** A list that changes while it is read is read again this often. */
const IMPORT_ROUNDS = 5;

/** So many last looks before the takeover, and no longer wait between them than this. */
const IMPORT_LOOKS = 4;
const IMPORT_LOOK_WAIT_MS = 10 * MINUTE_MS;

const NO_DEVICE_MESSAGE = "Öffne Spotify auf einem Gerät und setze dann fort.";

/** Where a source's pages wait until its import is complete. */
const stagedSource = (source: string): string => `stage:${source}`;

/** Songs of earlier versions a player may still hold, as of `now`. */
/** A deck's plan: its version, its songs in order, its former versions' songs (not what was heard of it). */
function planKey(deck: Deck): string {
	return JSON.stringify([deck.writtenAt, deck.items.map((i) => i.id), deck.former ?? []]);
}

function formerNow(deck: Deck, now: number): Set<TrackId> {
	return new Set((deck.former ?? []).filter(([, until]) => until > now).map(([id]) => id));
}

/** Equal but for the moment of the last look at the player. */
export function sameDeck(a: Deck, b: Deck): boolean {
	// Each look moves its own time, and where it puts the song's end by a few
	// milliseconds: only a pause or a seek moves the end by more.
	const endA = a.lastEndAt ?? null;
	const endB = b.lastEndAt ?? null;
	const sameEnd =
		endA === endB || (endA !== null && endB !== null && Math.abs(endA - endB) < 1_000);
	return (
		sameEnd &&
		JSON.stringify({ ...a, lastObservedAt: null, lastEndAt: null }) ===
			JSON.stringify({ ...b, lastObservedAt: null, lastEndAt: null })
	);
}

function fail(code: PlayErrorCode, message: string): PlayResult {
	return { ok: false, error: { code, message } };
}

function sourceLabel(source: string, hub: HubCore): string {
	if (source === "liked") return "Lieblingssongs";
	if (source === LIKES_SOURCE) return `„${LIKES_NAME}“`;
	return `„${hub.playlistName(source.slice(3)) ?? "Playlist"}“`;
}

export function toObservation(
	state: SpPlaybackState | null,
	now: number,
): PlayerObservation | null {
	if (!state) return null;
	const item = state.item;
	return {
		at: now,
		contextUri: state.context?.uri ?? null,
		trackId: item?.id ?? null,
		isPlaying: state.is_playing === true,
		progressMs: state.progress_ms ?? 0,
		durationMs: item?.duration_ms ?? 0,
		shuffle: state.shuffle_state === true,
		smartShuffle: state.smart_shuffle === true,
	};
}

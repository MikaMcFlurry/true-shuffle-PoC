import {
	ChevronDown,
	ChevronsUp,
	Disc3,
	Heart,
	Pause,
	Play,
	Plus,
	RefreshCw,
	Shuffle,
	SkipForward,
	SlidersHorizontal,
	Speaker,
	ThumbsDown,
	UserRound,
} from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { sharesForRules } from "../../core/mix";
import type {
	AppState,
	DeviceView,
	ObservedSkip,
	ObservedTarget,
	StationSummary,
	TrackView,
} from "../../shared/api";
import { sourceNote } from "../../shared/source-notes";
import { ApiError, api, type NativeDevice, type PlayingOccurrence } from "../api";
import { Cassette, type ReelState, shellOf } from "../components/cassette";
import { FeatureGate } from "../components/compliance";
import { ContinueAfter } from "../components/continue-after";
import { RateHit, ThumbMark } from "../components/rate";
import { SongProgress } from "../components/song-progress";
import { factsOf, type SongFactsView, SongTags } from "../components/song-tags";
import { Cover, SpotifyLink } from "../components/ui";
import { VolumeKeys } from "../components/volume";
import { duration, num, pct } from "../format";
import { Answers } from "../home-answers";
import { playbackView, upcomingEntries } from "../playback-view";
import { type PlaybackAction, store, useStore } from "../store";
import { heartOff, MORE_OFTEN } from "../switch-text";

/**
 * The occurrence an answer was given on, sent along so the server can skip
 * exactly that one (and nothing else); none known: the server only rates.
 */
function bound(occurrence: string): PlayingOccurrence | undefined {
	const [sessionId, entryId] = JSON.parse(occurrence) as [string | null, string | null];
	// An observed play's key never names a queue occurrence.
	if (sessionId === "observed") return undefined;
	return sessionId && entryId ? { sessionId, entryId } : undefined;
}

/**
 * An observed play's key (NP06): account, song, device and play — the same
 * across the looks that keep seeing it, another one for a new play of the
 * same song. Answers about it never reach another play.
 */
function observedKey(t: ObservedTarget): string {
	return JSON.stringify(["observed", t.account, t.trackId, t.deviceId, t.playId]);
}

/** Why a tape cannot be played, short enough to stand before a "·". */
const shelfNote = (x: StationSummary) => sourceNote(x)?.replace(/\.$/, "");

const favoriteMessage = () => (heartOff() ? "Wird öfter gespielt" : "Als Favorit gemerkt");

/**
 * What a stored answer about an observed play that is over by now says
 * (TS-NP-OBSERVED-COR1-261017): named for its own song, shown beside what the
 * newer song said — never in its place, never offering to skip again.
 */
function lateAnswer(
	name: string | undefined,
	value: -1 | 0 | 1,
	result: { skipError?: string; observedSkip?: ObservedSkip } | null,
): string {
	const song = name ? `„${name}“` : "Der vorige Song";
	if (value === 1) return `${song}: ${heartOff() ? "wird öfter gespielt" : "als Favorit gemerkt"}.`;
	if (value === 0) return `${song}: Bewertung zurückgesetzt.`;
	switch (result?.observedSkip) {
		case "over":
			return `${song}: Nie wieder gespeichert. Der Song lief da schon nicht mehr – übersprungen wurde nichts.`;
		case "skipped":
			return `${song}: Nie wieder gespeichert und übersprungen.`;
		case "pending":
			return `${song}: Nie wieder gespeichert. Weiter war schon an Spotify gesendet – es wird nicht wiederholt.`;
		case "uncertain":
			return `${song}: Nie wieder gespeichert. Ob Spotify weitergesprungen ist, ist unklar – es wird nicht wiederholt.`;
		case "failed":
			return `${song}: Nie wieder gespeichert, nicht übersprungen${result.skipError ? ` (${result.skipError})` : ""}.`;
		default:
			return `${song}: Nie wieder gespeichert.`;
	}
}

const OBSERVED_LABELS = {
	outside: "Spotify · außerhalb deiner TrueShuffle-Folge",
	unconfirmed: "Spotify · Zuordnung unbestätigt",
};

const UNAVAILABLE = {
	none: {
		status: "Kein Spotify-Gerät aktiv",
		title: "Spotify spielt gerade nichts",
		line: "Kein Gerät meldet gerade einen Song.",
	},
	unknown: {
		status: "Spotify-Stand unbekannt",
		title: "Spotify-Stand unbekannt",
		line: "Die letzte Meldung von Spotify ist zu alt oder fehlgeschlagen.",
	},
	unsupported: {
		status: "Spotify · nicht anzeigbar",
		title: "Kein Song lesbar",
		line: "Spotify spielt etwas, das true-shuffle nicht als Song zeigen kann (etwa einen Podcast, Werbung oder eine lokale Datei).",
	},
};

export function roundLabel(s: StationSummary): string {
	return `${s.roundNo || 1}. Durchgang`;
}

const SESSION_LABELS = {
	active: "Spielt",
	paused: "Pausiert",
	disconnected: "Kein Gerät verbunden",
	external: "Wartet auf dich",
	ambiguous: "Stand unklar",
	saved: "Gespeichert",
};

export function Home({ state }: { state: AppState }) {
	const s = useStore();
	const session = state.session;
	const neutral = heartOff();
	const ha = state.compliance?.native_ma_bridge !== false;
	// A cassette chosen on the shelf arrives as ?sender=<id>: it is inserted, not played.
	const [selected, setSelected] = useState<number | null>(() => {
		const asked = Number(new URLSearchParams(location.search).get("sender"));
		return Number.isInteger(asked) && asked > 0 ? asked : null;
	});
	useEffect(() => {
		if (!location.search.includes("sender=")) return;
		history.replaceState(history.state, "", location.pathname);
	}, []);
	const station =
		state.stations.find((x) => x.id === (selected ?? session?.stationId)) ??
		state.stations.find((x) => x.playing) ??
		state.stations[0];
	const [nativeDevices, setNativeDevices] = useState<NativeDevice[]>([]);
	const [nativeError, setNativeError] = useState("");
	const [devices, setDevices] = useState<DeviceView[] | null>(null);
	const [device, setDevice] = useState(() => {
		try {
			return localStorage.getItem("ts-device") ?? "";
		} catch {
			return "";
		}
	});
	const [deviceError, setDeviceError] = useState("");
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, []);
	const command = s.command;
	const busy = command?.phase === "sending" || command?.phase === "accepted";
	const unsettled = !!command && command.phase !== "failed";
	const deviceNames = useRef(new Map<string, string>());
	const deviceRequest = useRef(0);
	const [confirm, setConfirm] = useState(false);
	/** The cassette cases (a sheet of J-card spines) and the key a chosen tape is started with. */
	const cases = useRef<HTMLDialogElement>(null);
	const mainKey = useRef<HTMLButtonElement>(null);
	const swapKey = useRef<HTMLButtonElement>(null);
	const picked = useRef(false);
	/** Progressive reveal of the stored plan; presentation only, no extra requests. */
	const [shown, setShown] = useState(5);
	const refreshDevices = () => {
		setDeviceError("");
		const request = ++deviceRequest.current;
		if (!ha) {
			setNativeDevices([]);
			setNativeError("");
		} else
			void api
				.nativeDevices()
				.then((result) => {
					if (request !== deviceRequest.current) return;
					for (const d of result.devices) deviceNames.current.set(`native:${d.id}`, d.name);
					setNativeDevices(result.devices);
					setNativeError("");
				})
				.catch((e: Error) => {
					if (request === deviceRequest.current) setNativeError(e.message);
				});
		void api
			.devices()
			.then((list) => {
				if (request !== deviceRequest.current) return;
				for (const d of list) deviceNames.current.set(d.id, d.name);
				setDevices(list);
			})
			.catch((e: Error) => {
				if (request === deviceRequest.current) setDeviceError(e.message);
			});
	};
	useEffect(() => {
		refreshDevices();
		return () => {
			deviceRequest.current++;
		};
	}, [ha]);
	const savedTrack =
		session?.queue.find((e) => e.entryId === session.entryId)?.track ?? session?.queue[0]?.track;
	const ownNow =
		state.nowPlaying &&
		state.nowPlaying.stationId === session?.stationId &&
		(!savedTrack || state.nowPlaying.id === savedTrack.id)
			? state.nowPlaying
			: null;
	const view = playbackView(state, s.receivedAt, now, s.stale, unsettled ? command?.frozen : null);
	const track = view.track;
	const target = view.source === "observed" ? (view.observed?.target ?? null) : null;
	// Answers about the song playing belong to this occurrence of it in the queue (CTO-03),
	// or to this observed play of it (NP06); an observed song without a target: rating only.
	const occurrence = target
		? observedKey(target)
		: view.source === "observed"
			? JSON.stringify([null, null])
			: JSON.stringify([session?.sessionId ?? null, view.entryId ?? null]);
	const occ = useRef(occurrence);
	occ.current = occurrence;
	// The newest look of each observed play shown: what an answer about it names when sent.
	const targets = useRef(new Map<string, ObservedTarget>());
	if (target) targets.current.set(occurrence, target);
	// Its song's name, for an answer that arrives once another song is shown.
	const names = useRef(new Map<string, string>());
	if (target && track) names.current.set(occurrence, track.name);
	// A late answer about an earlier observed play, said beside the song shown when it came.
	const [late, setLate] = useState<{ text: string; on: string } | null>(null);
	const nameFor = (o: string) => targets.current.get(o) ?? bound(o);
	const [, answered] = useState(0);
	const [thumbs] = useState(
		() =>
			new Answers<
				-1 | 0 | 1,
				{
					skipped?: boolean;
					skipError?: string;
					observedSkip?: ObservedSkip;
				}
			>(
				(id, v, o) => api.thumb(id, v, nameFor(o)),
				() => occ.current,
				() => answered((n) => n + 1),
				(a, final) => {
					// An answer about an observed play of another account changes nothing here.
					const named = targets.current.get(a.occurrence);
					if (
						named &&
						(store.load.kind !== "ready" || store.load.state.profile.id !== named.account)
					)
						return;
					// Every stored rating holds until a newer one is stored (CTO-01/02).
					store.setThumb(a.trackId, a.value);
					// About an observed play no longer shown: said for its own song, beside
					// the newer song's message, never replacing it (COR1).
					if (final && named && a.occurrence !== occ.current)
						setLate({
							text: lateAnswer(names.current.get(a.occurrence), a.value, a.result),
							on: occ.current,
						});
					else if (final && a.result?.observedSkip === "over")
						store.say(
							"Nie wieder gespeichert. Der Song lief da schon nicht mehr – übersprungen wurde nichts.",
						);
					else if (final && a.occurrence === occ.current)
						store.say(
							a.value === 1
								? favoriteMessage()
								: a.value === -1
									? "Kommt nie wieder"
									: "Bewertung zurückgesetzt",
						);
					void store.refresh(true);
				},
			),
	);
	const [verdicts] = useState(
		() =>
			new Answers<boolean, { skipped?: boolean; skipError?: string }>(
				(id, keep, o) => api.retestVerdict(id, keep, bound(o)),
				() => occ.current,
				() => answered((n) => n + 1),
				() => void store.refresh(true),
			),
	);
	useEffect(
		() => () => {
			thumbs.close();
			verdicts.close();
		},
		[],
	);
	// A failed skip may be retried once, on the occurrence it was about only.
	const [skipAsked, setSkipAsked] = useState<string | null>(null);
	const chooseDevice = (value: string) => {
		setDevice(value);
		try {
			if (value) localStorage.setItem("ts-device", value);
			else localStorage.removeItem("ts-device");
			const name = deviceNames.current.get(value);
			if (name) localStorage.setItem("ts-device-name", name);
			else localStorage.removeItem("ts-device-name");
		} catch {
			/* Keep this selection for the current page in private mode. */
		}
	};
	const missingDevice =
		device &&
		device !== "spotify" &&
		!devices?.some((d) => d.id === device) &&
		!nativeDevices.some((d) => `native:${d.id}` === device);
	let savedDeviceName = deviceNames.current.get(device);
	if (!savedDeviceName) {
		try {
			savedDeviceName = localStorage.getItem("ts-device-name") ?? undefined;
		} catch {
			/* private mode */
		}
	}
	const nativeController =
		session?.controller?.kind === "home-assistant" ? session.controller : null;
	const nativeBlocked = !ha && (device.startsWith("native:") || (!device && !!nativeController));
	const activeNative = nativeDevices.find((d) => d.id === nativeController?.deviceId);
	const selectedNative = nativeDevices.find((d) => `native:${d.id}` === device);
	/** The saved session's tape is playing, whatever tape sits in the bay. */
	const sessionPlaying =
		session?.status === "active" && (!!ownNow?.isPlaying || !!nativeController);
	const playing = sessionPlaying && station?.id === session?.stationId;
	/** Said as "still running" only on a current, confirmed look, never on an old snapshot. */
	const stillRunning =
		sessionPlaying && view.source !== "unavailable" && !view.awaitingObservation && !view.projected;
	const expected = session
		? {
				sessionId: session.sessionId,
				entryId: session.entryId,
				orderRevision: session.orderRevision,
			}
		: undefined;
	const act = async (action: PlaybackAction, retry = false, saved = false) => {
		const targetStation =
			action === "pause" || action === "next"
				? state.stations.find((candidate) => candidate.id === session?.stationId)
				: retry && command
					? state.stations.find((candidate) => candidate.id === command.stationId)
					: // Retrying the saved song is about the saved session's tape, never the one just inserted.
						saved
						? state.stations.find((candidate) => candidate.id === session?.stationId)
						: station;
		if (
			busy ||
			s.stale ||
			!targetStation ||
			(view.projected && action === "next") ||
			(unsettled && !retry)
		)
			return;
		// A true-shuffle command holds true-shuffle's own song: the saved place
		// while Spotify plays something else (NP06), never the observed song.
		const commandId = store.beginCommand(
			action,
			targetStation.id,
			view.source === "station"
				? {
						entryId: view.entryId,
						position: view.position,
						track: view.track,
						projected: view.projected,
					}
				: {
						entryId: view.checkpoint?.entryId ?? null,
						position: view.checkpoint?.position ?? null,
						track: view.checkpoint?.track ?? null,
						projected: false,
					},
		);
		if (commandId === null) return;
		try {
			let result = null;
			if ((action === "pause" || action === "next") && nativeController && session)
				result = await api.nativePlayer(
					session.stationId,
					nativeController.deviceId,
					action,
					expected,
				);
			else if (action === "pause" || action === "next")
				result = await api.player(action, {
					sessionId: session?.sessionId,
					entryId: session?.entryId,
				});
			else if (targetStation && device.startsWith("native:"))
				result = await api.nativePlay(targetStation.id, device.slice("native:".length), {
					...expected,
					newQueue: action === "new",
				});
			else if (targetStation && nativeController && !device && action === "new")
				result = await api.nativePlay(targetStation.id, nativeController.deviceId, {
					...expected,
					newQueue: true,
				});
			else if (
				targetStation &&
				nativeController &&
				!device &&
				action === "play" &&
				targetStation.id === session?.stationId
			)
				result = await api.nativePlayer(
					targetStation.id,
					nativeController.deviceId,
					"resume",
					expected,
				);
			else if (targetStation)
				result = await api.play(
					targetStation.id,
					device === "spotify" ? undefined : device || undefined,
					{
						newQueue: action === "new",
						sessionId: targetStation.id === session?.stationId ? session.sessionId : undefined,
					},
				);

			if (!result) throw new Error("Leg eine Kassette ein und versuche es erneut.");
			const accepted = store.acceptCommand(commandId, result);
			if (accepted && action === "new") setConfirm(false);
			// Do not reuse a poll that started before this command. This read is not UI busy time.
			void store.refresh(true, true);
		} catch (e) {
			store.failCommand(
				commandId,
				e instanceof Error ? e.message : String(e),
				!(e instanceof ApiError) ||
					e.status === 0 ||
					e.status >= 500 ||
					e.code === "invalid_response",
			);
			void store.refresh(false, true);
		}
	};
	const retrySaved = () => act("play", true, true);
	/**
	 * "Weiter" on the song Spotify plays outside true-shuffle (NP06): the observed
	 * target, in the store's one command slot. The server looks again first; an
	 * unclear answer is never sent again from here — a new look decides.
	 */
	const skipObserved = async () => {
		if (!target || !track || busy || s.stale || unsettled) return;
		const commandId = store.beginObserved(target, {
			entryId: null,
			position: view.position,
			track,
			projected: false,
			observed: view.observed,
		});
		if (commandId === null) return;
		try {
			const result = await api.observedNext(target);
			store.acceptCommand(commandId, result);
			void store.refresh(true, true);
		} catch (e) {
			store.failCommand(
				commandId,
				e instanceof Error ? e.message : String(e),
				!(e instanceof ApiError) ||
					e.status === 0 ||
					e.status >= 500 ||
					e.code === "invalid_response",
			);
			void store.refresh(false, true);
		}
	};
	const commandLabel =
		command?.phase === "failed"
			? "Befehl fehlgeschlagen"
			: command?.phase === "unconfirmed"
				? "Bestätigung steht aus"
				: command?.phase === "accepted"
					? command.action === "pause"
						? "Pause angenommen …"
						: command.action === "next"
							? "Songwechsel angenommen …"
							: "Start angenommen …"
					: command?.action === "pause"
						? "Pause angefordert …"
						: command?.action === "next"
							? "Songwechsel angefordert …"
							: "Start angefordert …";

	// One answer per song on its way; a tap repeating it changes nothing; a newer one waits (CTO-01/02).
	const thumb = (value: -1 | 1) => {
		if (!track || view.projected || view.awaitingObservation || unsettled) return;
		const pending = thumbs.pending(track.id, occurrence);
		if (pending === value) return;
		thumbs.give(
			track.id,
			occurrence,
			pending !== undefined ? value : store.thumbOf(track) === value ? 0 : value,
		);
	};
	const shownThumb = track ? (thumbs.pending(track.id, occurrence) ?? store.thumbOf(track)) : 0;
	const thumbAnswer = track ? thumbs.of(track.id) : null;
	const thumbHere = thumbAnswer?.occurrence === occurrence ? thumbAnswer : null;
	// A retest ("Nachprüfung"): the answer for this occurrence of the song now playing.
	const retest = (keep: boolean) => {
		if (!track || view.projected || view.awaitingObservation || unsettled) return;
		verdicts.give(track.id, occurrence, keep);
	};
	const verdict = track ? verdicts.of(track.id) : null;
	const verdictHere = verdict?.occurrence === occurrence ? verdict : null;
	const skipError = (a: typeof thumbHere | typeof verdictHere, skipping: boolean) =>
		a?.phase === "saved" && skipping && !a.result?.skipped ? (a.result?.skipError ?? null) : null;
	const thumbSkipError = skipError(thumbHere, thumbHere?.value === -1);
	const verdictSkipError = skipError(verdictHere, verdictHere?.value === false);
	// A "next" the hub already sent for this very play, not yet shown done: never
	// sent again, from this tab or any other (shared command status, COR1).
	const nextPending =
		!!target && !!state.observed?.nextPending && state.observed.target?.playId === target.playId;
	// The observed play's own "next" (NP06): only with a target naming a device.
	const canSkipObserved =
		view.source === "observed" &&
		!!target?.deviceId &&
		!nextPending &&
		!unsettled &&
		!s.stale &&
		!view.awaitingObservation;
	const canSkip =
		view.source === "observed"
			? canSkipObserved && skipAsked !== occurrence
			: !unsettled &&
				!s.stale &&
				!!session &&
				!view.projected &&
				!view.awaitingObservation &&
				!session.pending &&
				session.status !== "ambiguous" &&
				(!nativeController || !!activeNative?.queue) &&
				skipAsked !== occurrence;
	const skipNow = () => {
		setSkipAsked(occurrence);
		void (view.source === "observed" ? skipObserved() : act("next"));
	};
	// How a "Nie wieder" on an observed play ended, where it did not simply skip it.
	const observedSkip =
		thumbHere?.phase === "saved" && thumbHere.value === -1
			? thumbHere.result?.observedSkip
			: undefined;
	// Presentation only: which station the screen is about, and how far the command signal has come.
	const posterStation = state.stations.find((x) => x.id === session?.stationId) ?? station ?? null;
	const startsOther = !!station && !!session && station.id !== session.stationId;
	const statusText = command
		? commandLabel
		: view.source === "observed" && view.observed
			? OBSERVED_LABELS[view.observed.attribution]
			: view.source === "unavailable" && view.unavailable
				? UNAVAILABLE[view.unavailable].status
				: view.projected
					? "Nächster Song · geschätzt"
					: view.awaitingObservation ||
							session?.pending ||
							(session?.status === "active" && !view.playing) ||
							(session?.status === "paused" && !nativeController && ownNow?.isPlaying)
						? "Gerätebestätigung steht aus"
						: session
							? SESSION_LABELS[session.status]
							: "Bereit";
	// 1 requested, 2 accepted by Spotify/device, 3 confirmed by a fresh observation.
	const signal: { level: 0 | 1 | 2 | 3; tone: "ok" | "wait" | "estimate" | "error" } = command
		? command.phase === "sending"
			? { level: 1, tone: "wait" }
			: command.phase === "accepted"
				? { level: 2, tone: "wait" }
				: command.phase === "unconfirmed"
					? { level: 2, tone: "error" }
					: { level: 1, tone: "error" }
		: !session
			? { level: 0, tone: "ok" }
			: view.projected
				? { level: 3, tone: "estimate" }
				: statusText === "Gerätebestätigung steht aus"
					? { level: 2, tone: "wait" }
					: { level: 3, tone: "ok" };
	// After true-shuffle's own song, or after its saved place; never the song playing now (P10).
	const successors = session?.queue.length ? upcomingEntries(session.queue, view) : [];
	const where =
		ownNow?.deviceName ??
		nativeController?.deviceName ??
		(selectedNative ? selectedNative.name : undefined) ??
		(device && device !== "spotify" ? savedDeviceName : undefined);
	// One plain sentence: what is true now and what the next step is.
	const sentence =
		startsOther && station && !command
			? stillRunning
				? // The song card above already names the old tape; the sentence says what the key does.
					`„Wiedergabe starten“ wechselt zu ${station.name}. Die Stelle oben bleibt gespeichert.`
				: `„Wiedergabe starten“ spielt ${station.name}. Die Stelle oben bleibt gespeichert.`
			: command
				? command.phase === "sending"
					? "Befehl wird gesendet …"
					: command.phase === "accepted"
						? "Befehl angenommen. Wir warten, bis das Gerät ihn bestätigt."
						: command.phase === "unconfirmed"
							? "Das Gerät hat noch nicht bestätigt. Dein Song bleibt gespeichert."
							: "Das hat nicht geklappt. Dein Song bleibt gespeichert."
				: view.source === "observed" && view.observed
					? `${view.playing ? "Läuft" : "Pausiert"} in Spotify${view.observed.deviceName ? ` auf ${view.observed.deviceName}` : ""}${
							view.observed.attribution === "unconfirmed"
								? " – in deiner Kassette, aber nicht als ihr nächster Song bestätigt."
								: " – außerhalb deiner TrueShuffle-Folge."
						}${session ? " Deine TrueShuffle-Stelle bleibt gespeichert." : ""}`
					: view.source === "unavailable" && view.unavailable
						? `${UNAVAILABLE[view.unavailable].line} Deine TrueShuffle-Stelle bleibt gespeichert.`
						: view.projected
							? "Der nächste Song ist geschätzt. Spotify hat ihn noch nicht bestätigt."
							: statusText === "Gerätebestätigung steht aus"
								? "Wir warten auf eine aktuelle Meldung vom Gerät."
								: !session
									? state.stations.length
										? `${station?.name ?? "Eine Kassette"} ist eingelegt. Tippe auf „Wiedergabe starten“.`
										: "Mach zuerst aus deinen Playlists eine Kassette."
									: session.status === "active"
										? where
											? `Läuft auf ${where}.`
											: "Läuft in Spotify."
										: session.status === "paused"
											? "Fortsetzen spielt genau an dieser Stelle weiter."
											: session.status === "external"
												? "Deine Warteschlange wartet. Fortsetzen holt sie zurück."
												: session.status === "disconnected"
													? "Kein Gerät verbunden. Öffne Spotify auf einem Gerät und tippe auf Fortsetzen."
													: session.status === "ambiguous"
														? "Unklar, wo Spotify gerade steht. Fortsetzen spielt deinen gespeicherten Song."
														: "Fortsetzen spielt genau an dieser Stelle weiter.";
	const heard =
		posterStation && posterStation.poolSize !== null && posterStation.freshRemaining !== null
			? posterStation.poolSize - posterStation.freshRemaining
			: null;
	/** U1-08: soft hyphens where the start key's long words may break, in every engine. */
	const syllables = (t: string) =>
		t
			.replace(/Wiedergabe/g, "Wieder­gabe")
			.replace(/angenommen/g, "an­ge­nom­men")
			.replace(/(F|f)ortsetzen/g, "$1ort­setzen")
			.replace(/TrueShuffle/g, "True­Shuffle");
	const mainLabel = unsettled
		? keyLabel(commandLabel)
		: playing
			? "Pause"
			: station && session?.stationId === station.id
				? // Says plainly that it is true-shuffle that resumes, not the song shown.
					view.source !== "station"
					? "TrueShuffle fortsetzen"
					: "Fortsetzen"
				: "Wiedergabe starten";
	const inserted = startsOther ? station : (posterStation ?? station ?? null);
	/** A tape in the bay that has not been started yet: another one, or the first one ever. */
	const fresh = !!inserted && !playing && !unsettled && (startsOther || !session);
	// The spine counts the tape in the bay, so a freshly inserted one shows its own count.
	const tapeHeard =
		inserted && inserted.poolSize !== null && inserted.freshRemaining !== null
			? inserted.poolSize - inserted.freshRemaining
			: null;
	const reels: ReelState =
		unsettled || statusText === "Gerätebestätigung steht aus" || view.projected
			? "waiting"
			: playing
				? "running"
				: "still";
	const counterLabel =
		tapeHeard !== null && inserted?.poolSize
			? `${inserted.name}: ${num(tapeHeard)} von ${num(inserted.poolSize)} Songs gehört`
			: inserted
				? `${inserted.name}: zählt ab dem ersten Song`
				: "Noch keine Kassette eingelegt";
	// The state line's form: solid green only when playback is confirmed; a command's own state first.
	const line =
		signal.tone !== "ok"
			? signal.tone
			: view.source === "unavailable" && view.unavailable
				? // No device is a stop to act on, an unknown state is a wait, the rest is held.
					view.unavailable === "none"
					? "error"
					: view.unavailable === "unknown"
						? "wait"
						: "held"
				: !session
					? "held"
					: session.status === "active"
						? "ok"
						: session.status === "disconnected"
							? "error"
							: session.status === "ambiguous"
								? "wait"
								: "held";
	// One state class: a command's own state (wait/error) wins over the estimate's dotted square.
	const stateClass = `now now--${line}${unsettled ? " now--pending" : ""}`;
	/** The spine lamp says what really plays: the old tape still running, a failure, or the bay's reels. */
	const lamp =
		line === "error" ? "error" : startsOther && stillRunning && line === "ok" ? "running" : reels;

	return (
		<div class={stateClass}>
			<section class="player jcard" aria-labelledby="listen-title">
				{/* The J-card's spine: which tape, which side, how far; and the way to another tape. */}
				<header class="jcard__spine player-heading">
					<h1 id="listen-title" class="sr-only">
						{posterStation?.name ?? "Noch keine Kassette eingelegt"}
					</h1>
					<span class={`led led--${lamp}`} aria-hidden="true" />
					<p class="counter">
						<span class="sr-only">{counterLabel}</span>
						<span class="counter__digits" aria-hidden="true">
							{String(tapeHeard ?? 0).padStart(
								Math.max(3, String(inserted?.poolSize ?? 0).length),
								"0",
							)}
						</span>
						<span class="player-heading__span" aria-hidden="true">
							{tapeHeard !== null && inserted?.poolSize
								? `von ${num(inserted.poolSize)} gehört`
								: inserted
									? "zählt ab dem ersten Song"
									: "keine Kassette"}
						</span>
					</p>
					{state.stations.length > 1 ? (
						<button
							ref={swapKey}
							type="button"
							class="spine-swap"
							aria-haspopup="dialog"
							onClick={() => cases.current?.showModal()}
						>
							<Disc3 size={18} aria-hidden="true" />
							Kassette wechseln
						</button>
					) : null}
					{state.guest.active ? (
						<p class="player-heading__guest">
							<UserRound size={16} aria-hidden="true" />
							{state.guest.device
								? `Gast-Modus: „${state.guest.device}“ spielt, das zählt nicht`
								: "Gast-Modus: was jetzt läuft, zählt nicht"}
						</p>
					) : null}
				</header>
				<div class={`jcard__bay${fresh ? " jcard__bay--fresh" : ""}`}>
					{inserted ? (
						<Cassette
							key={inserted.id}
							class="cassette--inserted"
							name={inserted.name}
							shell={shellOf(inserted)}
							heard={inserted.progress}
							reels={startsOther ? "still" : reels}
						/>
					) : (
						<div class="jcard__empty">Leg eine Kassette ein</div>
					)}
					<p class="jcard__fresh" role="status">
						{fresh && inserted ? (
							<>
								<span class="sr-only">{inserted.name}: </span>Eingelegt · noch nicht gestartet
							</>
						) : null}
					</p>
				</div>
				{startsOther && posterStation ? (
					<div class="jcard__from">
						<p>
							{stillRunning ? "Läuft noch:" : "Deine Stelle in"} {posterStation.name}
						</p>
						<button
							type="button"
							class="act"
							aria-label={`Zurück zu ${posterStation.name}${stillRunning ? ", Pause zeigen" : ""}`}
							onClick={() => {
								setSelected(posterStation.id);
								setConfirm(false);
								// This button goes away with the switch: the focus moves on to the main key.
								requestAnimationFrame(() =>
									(mainKey.current && !mainKey.current.disabled
										? mainKey.current
										: swapKey.current
									)?.focus(),
								);
							}}
						>
							Zurück
						</button>
					</div>
				) : null}
				<div class="player-song">
					<Cover src={track?.imageUrl ?? posterStation?.imageUrl} class="player-song__art" eager />
					<div class="now-copy">
						<h2>
							{posterTitle(
								track?.name ??
									(view.unavailable ? UNAVAILABLE[view.unavailable].title : "Noch kein Song"),
							)}
						</h2>
						<p class="artist">
							{track?.artists ??
								(view.unavailable
									? UNAVAILABLE[view.unavailable].line
									: "Hier steht dein Song, sobald die Kassette läuft.")}
						</p>
						{track ? (
							<SongTags
								kind={view.projected ? null : (ownNow?.kind ?? null)}
								facts={factsOf(session?.queue.find((e) => e.entryId === view.entryId))}
								thumb={store.thumbOf(track)}
								known={(state.history.effectiveTracks ?? state.history.importedTracks) > 0}
							/>
						) : null}
					</div>
				</div>

				{view.checkpoint ? (
					// The saved true-shuffle place, apart from what Spotify plays (NP06).
					<section class="notice" aria-label="Gespeicherte TrueShuffle-Stelle">
						<p>
							<strong>Deine TrueShuffle-Stelle:</strong> {view.checkpoint.track.name} ·{" "}
							{view.checkpoint.track.artists}
							{view.checkpoint.position === null
								? " · Position unbekannt, derselbe Song von vorn"
								: ` · bei ${duration(view.checkpoint.position)}`}
						</p>
						<p>
							„TrueShuffle fortsetzen“ spielt dort weiter. Songs außerhalb deiner TrueShuffle-Folge
							verschieben sie nicht.
						</p>
						{view.source === "observed" && view.playing && view.track ? (
							<ContinueAfter
								trackId={view.track.id}
								armed={state.continueAfter ?? null}
								disabled={s.stale}
							/>
						) : null}
						{state.continueAfter?.result && !state.continueAfter.result.ok ? (
							<p class="notice notice--warn">{state.continueAfter.result.message}</p>
						) : null}
					</section>
				) : null}

				{track &&
				view.source === "station" &&
				!view.projected &&
				ownNow?.kind === "probe" &&
				ownNow.id === track.id ? (
					<fieldset class="retest" aria-label="Nachprüfung">
						{verdictHere?.phase === "saved" ? (
							<>
								<p class="transport-note" role="status">
									{verdictHere.value
										? "Danke. Der Song kommt wieder wie jeder andere."
										: "Danke. Er kommt seltener, und true-shuffle fragt später noch einmal."}
								</p>
								{verdictSkipError ? (
									<p class="transport-note retest__note" role="alert">
										Antwort gespeichert. Überspringen fehlgeschlagen: {verdictSkipError}{" "}
										{canSkip ? (
											<button type="button" class="act" onClick={skipNow}>
												Jetzt überspringen
											</button>
										) : null}
									</p>
								) : null}
							</>
						) : (
							<>
								<p class="transport-note">
									Nachprüfung: Diesen Song hast du früher oft früh weggeschaltet. Magst du ihn
									wieder? Hörst du ihn einfach weiter, zählt das auch als Ja.
								</p>
								<div class="retest__keys">
									<button
										type="button"
										class="key key--lit"
										aria-pressed={verdictHere?.phase === "saving" && verdictHere.value}
										disabled={s.stale || view.awaitingObservation || unsettled}
										onClick={() => retest(true)}
									>
										Gern wieder
									</button>
									<button
										type="button"
										class="key"
										aria-pressed={verdictHere?.phase === "saving" && !verdictHere.value}
										disabled={s.stale || view.awaitingObservation || unsettled}
										onClick={() => retest(false)}
									>
										Eher nicht
									</button>
								</div>
								{verdictHere?.phase === "saving" ? (
									<p class="transport-note" role="status">
										Wird gesendet …
									</p>
								) : verdictHere?.phase === "failed" ? (
									<p class="transport-note retest__note" role="alert">
										Nicht gesendet: {verdictHere.error}{" "}
										<button
											type="button"
											class="act"
											disabled={s.stale}
											onClick={() => track && verdicts.retry(track.id)}
										>
											Nochmal senden
										</button>
									</p>
								) : null}
							</>
						)}
					</fieldset>
				) : null}

				{track ? (
					<SongProgress
						position={view.position}
						estimating={view.estimating}
						pending={unsettled}
						projected={view.projected}
						durationMs={track.durationMs}
					/>
				) : null}

				<div class="player-state">
					<p class="session-status" role="status">
						{statusText}
					</p>
					<p class="player-state__line">
						{sentence}
						{nativeBlocked && !unsettled ? " Wähle zum Abspielen unten ein Spotify-Gerät." : null}
					</p>
					{state.warnings.map((w) => (
						<div class={w.code === "auth_expiring" ? "notice" : "notice notice--warn"} key={w.code}>
							<p>{w.message}</p>
							{/^(quota|rate)(_devices)?$/.test(w.code) ? (
								<button
									type="button"
									class="act"
									onClick={() =>
										void api
											.retrySpotify(w.code.endsWith("_devices") ? "devices" : "player")
											.then(() => store.refresh(true))
											.catch((e: Error) => store.say(e.message, "error"))
									}
								>
									Spotify-Freigabe prüfen
								</button>
							) : w.code === "auth" || w.code === "auth_expiring" ? (
								// The same Spotify login again: tokens are replaced, the listener's
								// data, Kassetten and saved place stay (same account, same hub).
								<a class={w.code === "auth" ? "key key--lit" : "key"} href="/auth/login">
									Neu mit Spotify verbinden
								</a>
							) : null}
						</div>
					))}
					{command ? (
						<ol class={`signal signal--${signal.tone}`} aria-label="Stand des Befehls">
							{(["Angefordert", "Angenommen", "Bestätigt"] as const).map((label, i) => (
								<li
									key={label}
									class={i < signal.level ? "signal__step signal__step--on" : "signal__step"}
									aria-current={i === signal.level - 1 ? "step" : undefined}
								>
									{label}
								</li>
							))}
						</ol>
					) : null}
				</div>

				<div class="transport">
					<button
						ref={mainKey}
						type="button"
						class="transport-main"
						disabled={
							unsettled ||
							s.stale ||
							!station?.ready ||
							nativeBlocked ||
							session?.pending ||
							(playing && !!nativeController && !activeNative?.pause)
						}
						onClick={() => void act(playing ? "pause" : "play")}
						aria-label={typeof mainLabel === "string" ? mainLabel : undefined}
					>
						{playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
						<span
							class="transport-main__label"
							aria-hidden={typeof mainLabel === "string" ? "true" : undefined}
						>
							{typeof mainLabel === "string" ? syllables(mainLabel) : mainLabel}
						</span>
					</button>
					<div class="transport-keys">
						<button
							type="button"
							class="tkey"
							aria-label="Weiter: Nächster Song"
							disabled={
								view.source === "observed"
									? !canSkipObserved
									: view.source === "unavailable" ||
										unsettled ||
										s.stale ||
										!session ||
										view.projected ||
										view.awaitingObservation ||
										session.pending ||
										session.status === "ambiguous" ||
										(!!nativeController && !activeNative?.queue)
							}
							onClick={() => void (view.source === "observed" ? skipObserved() : act("next"))}
						>
							<SkipForward aria-hidden="true" />
							<span aria-hidden="true">Weiter</span>
						</button>
						<button
							type="button"
							class="tkey"
							aria-label={neutral ? MORE_OFTEN : "Daumen hoch: Favorit"}
							aria-describedby={neutral ? "often-explained" : undefined}
							aria-pressed={!!track && shownThumb === 1}
							disabled={
								!track || s.stale || view.projected || view.awaitingObservation || unsettled
							}
							onClick={() => void thumb(1)}
						>
							{neutral ? <ChevronsUp aria-hidden="true" /> : <Heart aria-hidden="true" />}
							<span aria-hidden="true">{neutral ? MORE_OFTEN : "Favorit"}</span>
						</button>
						<button
							type="button"
							class="tkey"
							aria-label="Daumen runter: diesen Song nie wieder"
							aria-pressed={!!track && shownThumb === -1}
							disabled={
								!track || s.stale || view.projected || view.awaitingObservation || unsettled
							}
							onClick={() => void thumb(-1)}
						>
							<ThumbsDown aria-hidden="true" />
							<span aria-hidden="true">Nie wieder</span>
						</button>
					</div>
					{neutral ? (
						<p id="often-explained" class="hint">
							„Öfter spielen“ gilt auf allen Kassetten. Der Song landet in deiner Playlist
							„TrueShuffle Likes“.
						</p>
					) : null}
					{state.observed?.device &&
					(state.observed.state === "playing" || state.observed.state === "paused") ? (
						<VolumeKeys device={state.observed.device} disabled={s.stale} />
					) : null}
					{observedSkip === "over" || observedSkip === "uncertain" || observedSkip === "pending" ? (
						<p class="transport-note answer-note" role="status">
							{observedSkip === "over"
								? "Nie wieder gespeichert. Der Song lief da schon nicht mehr – übersprungen wurde nichts."
								: observedSkip === "pending"
									? "Nie wieder gespeichert. Weiter ist für diesen Song schon an Spotify gesendet – es wird nicht wiederholt."
									: "Nie wieder gespeichert. Ob Spotify weitergesprungen ist, ist unklar. Es wird nicht wiederholt; die nächste Meldung von Spotify zeigt es."}
						</p>
					) : nextPending && !command?.observed ? (
						<p class="transport-note answer-note" role="status">
							Weiter ist für diesen Song schon an Spotify gesendet und noch nicht bestätigt. Es wird
							nicht wiederholt; die nächste Meldung von Spotify zeigt es.
						</p>
					) : null}
					{late && late.on === occurrence ? (
						<p class="transport-note answer-note" role="status">
							{late.text}
						</p>
					) : null}
					{thumbHere &&
					(thumbHere.phase !== "saved" || thumbSkipError) &&
					observedSkip !== "uncertain" &&
					observedSkip !== "pending" ? (
						<div
							class="transport-note answer-note"
							role={thumbHere.phase === "failed" ? "alert" : "status"}
						>
							{thumbHere.phase === "saving" ? (
								"Wird gespeichert …"
							) : thumbHere.phase === "failed" ? (
								<>
									Nicht gespeichert: {thumbHere.error}{" "}
									<button
										type="button"
										class="act"
										disabled={s.stale}
										onClick={() => track && thumbs.retry(track.id)}
									>
										Nochmal speichern
									</button>
								</>
							) : (
								<>
									Nie wieder gespeichert. Überspringen fehlgeschlagen: {thumbSkipError}{" "}
									{canSkip ? (
										<button type="button" class="act" onClick={skipNow}>
											Jetzt überspringen
										</button>
									) : null}
								</>
							)}
						</div>
					) : null}
				</div>

				{track ? <SpotifyLink id={track.id} /> : null}
				<FeatureGate feature="native_ma_bridge" />
				<div class="device-row">
					<label class="device-select">
						<span class="device-select__label">
							<Speaker size={18} aria-hidden="true" />
							Gerät
						</span>
						<select
							aria-label="Wiedergabegerät"
							value={device}
							disabled={busy}
							onChange={(e) => chooseDevice(e.currentTarget.value)}
						>
							<option value="">
								{nativeController
									? `Gespeichert: ${nativeController.deviceName ?? nativeController.deviceId}`
									: "Aktives Spotify-Gerät"}
							</option>
							<option value="spotify">Spotify · aktives Gerät</option>
							{missingDevice ? (
								<option value={device}>
									{savedDeviceName ?? "Gespeichertes Gerät"} · zurzeit nicht sichtbar
								</option>
							) : null}
							{nativeDevices.map((d) => (
								<option key={d.id} value={`native:${d.id}`}>
									{d.name} · Home Assistant{d.queue ? "" : " · nur ein Song"}
								</option>
							))}
							{devices?.map((d) => (
								<option key={d.id} value={d.id} disabled={d.restricted}>
									{d.name}
									{d.restricted ? " · nicht steuerbar" : d.active ? " · aktiv" : ""}
								</option>
							))}
						</select>
					</label>
					<button
						type="button"
						class="icon-key"
						aria-label="Geräte aktualisieren"
						title="Geräte aktualisieren"
						onClick={refreshDevices}
					>
						<RefreshCw size={18} aria-hidden="true" />
					</button>
				</div>
				<p class="device-note">
					{ownNow?.deviceName
						? `Zuletzt auf ${ownNow.deviceName}`
						: devices?.length === 0
							? "Kein Spotify-Gerät sichtbar. Öffne Spotify auf deinem Gerät."
							: "Alle Geräte, die du in Spotify siehst."}
				</p>
				{ha && (selectedNative || nativeController) ? (
					<p class="hint">
						{(selectedNative ?? activeNative)?.queue
							? "Home Assistant spielt deine Warteschlange der Reihe nach."
							: "Dieses Gerät spielt nur einen Song und schaltet nicht selbst weiter."}{" "}
						{(selectedNative ?? activeNative)?.seek
							? "Es setzt an der gespeicherten Stelle ein."
							: "Es beginnt den Song von vorn."}
					</p>
				) : null}
				{nativeError && !deviceError ? (
					<p class="note note--error">Home-Assistant-Geräte nicht erreichbar: {nativeError}</p>
				) : null}
				{deviceError ? (
					<p class="note note--error" role="alert">
						Geräte nicht geladen: {deviceError}
					</p>
				) : null}
			</section>

			<div class="notices">
				{view.awaitingObservation ? (
					<p class="notice">
						Zuletzt bestätigter Song. Eine aktuelle Meldung vom Gerät fehlt noch.
					</p>
				) : null}
				{view.projected ? (
					<p class="notice notice--estimate">
						Geschätzter Songwechsel aus deiner Warteschlange. Spotify hat diesen Song noch nicht
						bestätigt.
					</p>
				) : null}
				{command?.observed && (command.phase === "failed" || command.phase === "unconfirmed") ? (
					// An observed "next" is never sent again from here: a new look decides (NP06).
					<div
						class={`notice${command.phase === "failed" ? " notice--error" : " notice--warn"}`}
						role={command.phase === "failed" ? "alert" : "status"}
					>
						<p>
							{command.phase === "failed"
								? `${command.error} Deine TrueShuffle-Stelle bleibt gespeichert.`
								: `${command.error ? `${command.error} ` : ""}Ob Spotify weitergesprungen ist, ist noch unklar. Es wird nicht wiederholt. Deine TrueShuffle-Stelle bleibt gespeichert.`}
						</p>
						<div class="row-actions">
							<button
								type="button"
								class="key"
								disabled={s.stale}
								onClick={() => void store.refresh(true, false, true)}
							>
								Spotify neu ansehen
							</button>
						</div>
					</div>
				) : command && (command.phase === "failed" || command.phase === "unconfirmed") ? (
					<div
						class={`notice${command.phase === "failed" ? " notice--error" : " notice--warn"}`}
						role={command.phase === "failed" ? "alert" : "status"}
					>
						<p>
							{command.phase === "failed"
								? // A confirmed Spotify wait already says when; no „try again“ on top.
									/^Spotify(-Kontingent| bremst)/.test(command.error ?? "")
									? command.error
									: `${command.error} Bitte erneut versuchen.`
								: `${command.error ? `${command.error} ` : ""}Die Gerätebestätigung fehlt noch. Der gespeicherte Song bleibt erhalten. Erneutes Fortsetzen kann zur gespeicherten Position zurückspringen.`}
						</p>
						<div class="row-actions">
							{command.phase === "unconfirmed" && command.action === "pause" ? (
								<button
									type="button"
									class="key"
									disabled={s.stale}
									onClick={() => void act("play", true)}
								>
									Gespeicherten Song fortsetzen
								</button>
							) : null}
							<button
								type="button"
								class="key"
								disabled={s.stale}
								onClick={() =>
									void act(
										// A refused „Neu mischen“ left the old queue: only then is it
										// shuffled again, else the new one is started.
										(command.action === "new" &&
											(command.phase === "unconfirmed" ||
												command.sessionId !== session?.sessionId)) ||
											(command.phase === "unconfirmed" && command.action === "next")
											? "play"
											: command.action,
										true,
									)
								}
							>
								{command.phase === "unconfirmed"
									? command.action === "pause"
										? "Pause erneut versuchen"
										: "Gespeicherten Befehl erneut versuchen"
									: "Befehl erneut versuchen"}
							</button>
						</div>
					</div>
				) : null}
				{session?.pending && !command ? (
					<p class="notice">
						Das Gerät bestätigt den Wechsel noch. Der bisherige Song bleibt gesichert.
					</p>
				) : null}
				{session?.pending && !nativeController && !command ? (
					<div class="notice notice--warn">
						<p>
							Es ist unklar, ob Spotify den Befehl ausgeführt hat. Erneutes Fortsetzen spielt
							denselben gespeicherten Song und kann auf die zuletzt gespeicherte Position
							zurückspringen.
						</p>
						<button
							type="button"
							class="key"
							disabled={busy || s.stale}
							onClick={() => void retrySaved()}
						>
							Gespeicherten Song erneut fortsetzen
						</button>
					</div>
				) : null}
				{ha && nativeController && session?.pending ? (
					<div class="notice notice--warn">
						<p>
							Ein Gerätebefehl ist noch ungeklärt. Du kannst ihn verwerfen und die gespeicherte
							Position behalten.
						</p>
						<button
							type="button"
							class="key"
							onClick={() =>
								void api
									.nativeCancel(expected)
									.then(() => store.refresh(false))
									.catch((e: Error) => store.say(e.message, "error"))
							}
						>
							Befehl verwerfen · Position beibehalten
						</button>
					</div>
				) : null}
			</div>

			<section class="queue" aria-labelledby="queue-title">
				<div class="section-head">
					<h2 id="queue-title">Als Nächstes</h2>
					<p class="section-head__lead">Feste Reihenfolge. Fortsetzen mischt nichts neu.</p>
				</div>
				{successors.length ? (
					<>
						<ol class="queue-list">
							{successors.slice(0, shown).map((e, i) => (
								<QueueRow
									key={e.entryId}
									track={e.track}
									index={i + 1}
									facts={factsOf(e)}
									known={(state.history.effectiveTracks ?? state.history.importedTracks) > 0}
								/>
							))}
						</ol>
						{successors.length > shown ? (
							<button
								type="button"
								class="key key--wide"
								onClick={() => setShown((n) => Math.min(successors.length, n + 20))}
							>
								<ChevronDown size={18} aria-hidden="true" />
								{Math.min(20, successors.length - shown)} weitere Songs zeigen
							</button>
						) : null}
					</>
				) : (
					<p class="empty-state">
						Sobald eine Kassette läuft, stehen hier die nächsten Songs in ihrer festen Reihenfolge.
					</p>
				)}
				<p class="hint">
					<strong>Aus der Kassette</strong>: gehört zu dieser Kassette und kommt in ihrem Lauf dran.{" "}
					<strong>Empfehlung</strong>: gehört noch nicht zur Kassette, true-shuffle schlägt den Song
					vor.{" "}
					{neutral ? (
						<>
							{" "}
							<strong>Öfter</strong>: kommt öfter, weil du den Song hervorgehoben hast.
						</>
					) : (
						<>
							{" "}
							<strong>Favorit</strong>: kommt öfter, weil du ihn magst.
						</>
					)}{" "}
					Was du in Spotify selbst einreihst, steht nicht in dieser Liste.
				</p>
			</section>

			<section class="promise" aria-labelledby="promise-title">
				<h2 id="promise-title">Was true-shuffle für dich tut</h2>
				<ul class="promise-list">
					<li>
						<strong>Jeder Song kommt dran.</strong>{" "}
						{heard !== null && posterStation?.poolSize
							? heard === 0
								? `Alle ${num(posterStation.poolSize)} Songs aus ${posterStation.name} kommen der Reihe nach je einmal dran. Erst danach beginnt alles von vorn.`
								: `${num(heard)} von ${num(posterStation.poolSize)} Songs aus ${posterStation.name} hast du schon gehört, ${num(posterStation.poolSize - heard)} kommen noch. Erst danach beginnt alles von vorn.`
							: "Erst wenn du alle Songs einer Kassette gehört hast, beginnt sie von vorn."}
					</li>
					<li>
						<strong>Keine schnellen Wiederholungen.</strong> Was du gehört hast, kommt eine Weile
						nicht wieder. Favoriten kommen öfter, aber erst nach einer Pause von{" "}
						{pause(posterStation?.rules.favoriteCooldownDays ?? 7)}.
					</li>
					<li>
						<strong>Deine Stelle bleibt.</strong> Auch wenn du zwischendurch etwas anderes in
						Spotify hörst oder die App schließt.
					</li>
					<li>
						<strong>Es weiß, was du kennst.</strong>{" "}
						{(state.history.effectiveTracks ?? state.history.importedTracks) > 0 ? (
							`Dein Spotify-Hörverlauf mit ${num(state.history.effectiveTracks ?? state.history.importedTracks)} Songs ist eingerechnet.`
						) : (
							<>
								Mit deinem Spotify-Hörverlauf weiß es sofort, was du schon oft gehört hast.{" "}
								<a href="/import">Hörverlauf importieren</a>
							</>
						)}
					</li>
				</ul>
			</section>

			<section class="switcher" aria-labelledby="stations-title">
				<div class="section-head">
					<h2 id="stations-title">Andere Kassette einlegen</h2>
					<a class="act" href="/sender/neu">
						<Plus size={16} aria-hidden="true" />
						Neue Kassette
					</a>
				</div>
				<ul class="tape-strip">
					{state.stations.map((x) => {
						const xHeard =
							x.poolSize !== null && x.freshRemaining !== null
								? x.poolSize - x.freshRemaining
								: null;
						return (
							<li
								class={`tape-pick${station?.id === x.id ? " tape-pick--selected" : ""}${session?.stationId === x.id ? " tape-pick--saved" : ""}`}
								key={x.id}
							>
								<button
									type="button"
									aria-pressed={station?.id === x.id}
									onClick={() => {
										setSelected(x.id);
										setConfirm(false);
									}}
								>
									<span class="tape-pick__name">{x.name}</span>
									<Cassette name={x.name} shell={shellOf(x)} heard={x.progress} />
									<span class="tape-pick__meta">
										{shelfNote(x) ??
											(x.importing
												? "Wird eingelesen …"
												: xHeard !== null && x.poolSize !== null
													? `${num(xHeard)} von ${num(x.poolSize)} gehört`
													: `${x.poolSize ?? "–"} Songs`)}
										{session?.stationId === x.id ? " · eingelegt" : ""}
									</span>
								</button>
								<a href={`/sender/${x.id}`} aria-label={`${x.name}: Mix und Regeln`}>
									<SlidersHorizontal size={16} aria-hidden="true" />
									Einstellen
								</a>
							</li>
						);
					})}
				</ul>
				{station ? (
					<div class="station-actions">
						{confirm ? (
							<div class="new-queue-confirm">
								<p>
									{station.name} neu mischen? Deine bisherige Warteschlange wird ersetzt. Was du
									schon gehört hast, bleibt gezählt.
								</p>
								<div class="row-actions">
									<button type="button" class="key" onClick={() => setConfirm(false)}>
										Abbrechen
									</button>
									<button
										type="button"
										class="key key--lit"
										disabled={unsettled || s.stale || nativeBlocked || session?.pending}
										onClick={() => void act("new")}
									>
										Ja, neu mischen
									</button>
								</div>
							</div>
						) : (
							<button
								type="button"
								class="act"
								disabled={unsettled || s.stale || nativeBlocked || session?.pending}
								onClick={() => setConfirm(true)}
							>
								<Shuffle size={16} aria-hidden="true" />„{station.name}“ neu mischen …
							</button>
						)}
					</div>
				) : null}
			</section>

			<dialog
				ref={cases}
				class="sheet sheet--cases"
				aria-labelledby="cases-title"
				onClose={() => {
					// Focus moves only after the native close, onto the key that starts the tape.
					// When that key is locked (a command on its way, a tape still being read in), back to the swap key.
					if (picked.current)
						(mainKey.current && !mainKey.current.disabled
							? mainKey.current
							: swapKey.current
						)?.focus();
					picked.current = false;
				}}
			>
				<div class="sheet__body">
					<div class="cases__head">
						<h2 id="cases-title">Kassette wechseln</h2>
						<button type="button" class="key" onClick={() => cases.current?.close()}>
							Schließen
						</button>
					</div>
					<p class="hint">
						Tippe eine Kassette an. Sie wird eingelegt, gespielt wird erst mit „Wiedergabe starten“.
						{posterStation ? ` Deine Stelle in ${posterStation.name} bleibt gespeichert.` : ""}
					</p>
					<ul class="spines">
						{state.stations.map((x) => {
							const here = inserted?.id === x.id;
							const xHeard =
								x.poolSize !== null && x.freshRemaining !== null
									? x.poolSize - x.freshRemaining
									: null;
							return (
								<li key={x.id}>
									<button
										type="button"
										class={`spine spine--${shellOf(x)}${here ? " spine--in" : ""}`}
										aria-current={here ? "true" : undefined}
										onClick={() => {
											// The tape already in the bay: nothing to insert, the sheet just closes.
											if (here) {
												cases.current?.close();
												return;
											}
											picked.current = true;
											setSelected(x.id);
											setConfirm(false);
											cases.current?.close();
										}}
									>
										<span class="spine__name">{x.name}</span>
										<span class="spine__meta">
											{shelfNote(x) ??
												(x.importing
													? "wird eingelesen …"
													: xHeard !== null && x.poolSize !== null
														? `${num(xHeard)} von ${num(x.poolSize)} gehört`
														: `${x.poolSize ?? "–"} Songs`)}
											{session?.stationId === x.id ? " · deine Stelle" : ""}
										</span>
										<span class="spine__state">{here ? "Im Fach" : "Einlegen"}</span>
									</button>
								</li>
							);
						})}
					</ul>
					<a class="act" href="/sender/neu">
						<Plus size={16} aria-hidden="true" />
						Neue Kassette
					</a>
				</div>
			</dialog>
		</div>
	);
}

/** Share of a station heard so far, as a tape: heard solid, still to come dashed. */
export function TapeLine({ share }: { share: number | null }) {
	const p = share === null ? 0 : Math.max(0, Math.min(1, share));
	return (
		<span class="tape" aria-hidden="true">
			<span class="tape__heard" style={{ width: `${p * 100}%` }} />
		</span>
	);
}

/** Keep the last word and its ellipsis together on a held key. */
function keyLabel(label: string) {
	const cut = label.lastIndexOf(" ", label.length - 3);
	if (!label.endsWith(" …") || cut < 0) return label;
	return (
		<span>
			{label.slice(0, cut + 1)}
			<span class="nowrap">{label.slice(cut + 1)}</span>
		</span>
	);
}

/** Keep a title's dash with the word before it, so no title line opens with "–". */
function posterTitle(name: string): string {
	return name.replace(/ ([–—-]) /g, "\u00a0$1 ");
}

function QueueRow({
	track,
	index,
	facts,
	known,
}: {
	track: TrackView;
	index: number;
	facts: SongFactsView | null;
	known: boolean;
}) {
	return (
		<li class="queue-row track--rate">
			<span class="queue-number" aria-hidden="true">
				{index}
			</span>
			<Cover src={track.imageUrl} />
			<span class="track__main">
				<strong>{track.name}</strong>
				<span class="muted">{track.artists}</span>
				<SongTags facts={facts} thumb={store.thumbOf(track)} known={known} class="tags--row" />
			</span>
			<ThumbMark t={track} />
			<span class="queue-duration">{duration(track.durationMs)}</span>
			<RateHit t={track} />
		</li>
	);
}

export function MixReadout({ s, mix }: { s: StationSummary; mix: number }) {
	const shares = sharesForRules({ ...s.rules, mix });
	return (
		<span>
			{pct(shares.fresh)} ungehört · {pct(shares.favorite)} Favoriten · {pct(shares.discovery)}{" "}
			Entdeckungen
		</span>
	);
}
export async function playStation(station: StationSummary) {
	if (!station.ready || store.tuning || store.stale) return;
	store.tuning = { stationId: station.id, since: Date.now() };
	store.emit();
	try {
		const session = store.load.kind === "ready" ? store.load.state.session : null;
		const native =
			session?.stationId === station.id && session.controller?.kind === "home-assistant"
				? session.controller
				: null;
		const result = native
			? await api.nativePlayer(station.id, native.deviceId, "resume", {
					sessionId: session?.sessionId,
					entryId: session?.entryId,
					orderRevision: session?.orderRevision,
				})
			: await api.play(station.id, undefined, {
					sessionId: session?.stationId === station.id ? session.sessionId : undefined,
				});
		if (!result.ok) store.say(result.error?.message ?? "Wiedergabe nicht möglich", "error");
		await store.refresh(true);
	} catch (e) {
		store.say(e instanceof Error ? e.message : String(e), "error");
	} finally {
		store.tuning = null;
		store.emit();
	}
}

/** "einer Woche", "3 Tagen", or no pause at all. */
function pause(days: number): string {
	if (days <= 0) return "keiner Pause";
	if (days === 7) return "einer Woche";
	if (days === 1) return "einem Tag";
	return `${days} Tagen`;
}

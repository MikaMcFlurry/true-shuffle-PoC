import {
	ChartColumn,
	ChevronRight,
	ChevronsUp,
	FileDown,
	FileUp,
	Headphones,
	Heart,
	History,
	House,
	Info,
	ListFilter,
	LogOut,
	type LucideIcon,
	Speaker,
	Square,
	ThumbsDown,
	Trash2,
	Watch,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
	aggregateHistory,
	detectHistoryFile,
	type ExtendedEntry,
	emptyAggregate,
	type HistoryRow,
	toRows,
} from "../../core/history";
import {
	addListens,
	countsAsPlay,
	finishListens,
	LISTEN_PAGE,
	type ListenEntry,
	type ListenRow,
	type ListenTrack,
	newListens,
} from "../../core/listens";
import {
	FAMILIAR_PLAYS,
	isOverplayed,
	RARE_AFTER_EARLY_SKIPS,
	skipsWeigh,
} from "../../core/memory";
import { DAY_MS, emptyMemory } from "../../core/types";
import type { AppState, DeviceView, HistoryCursor, HistoryEntry } from "../../shared/api";
import { ApiError, api, type NativeDevice } from "../api";
import { FeatureGate, RuleList } from "../components/compliance";
import { buildLine, loadedLine, ReleaseNotes } from "../components/release-notes";
import { factsOf, SongTags } from "../components/song-tags";
import { SpotifyStatus } from "../components/spotify-availability";
import { SpotifyFallback } from "../components/spotify-fallback";
import { Cover, PageBar, Section, SpotifyLink } from "../components/ui";
import { clock, clockSeconds, DECK_PREFIX, day, num, SEP } from "../format";
import { appendPage, playKey, readPage, sameCursor, sameMinute } from "../history-pages";
import { historyPreview, usePreview } from "../history-preview";
import {
	lastSaid,
	rate,
	busy as ratingBusy,
	shown as ratingShown,
	ratingsFor,
	ratingsGeneration,
	recheck,
	recheckUndo,
	startListRead,
	takeListed,
	undo as undoRating,
	useHistoryRatings,
} from "../history-ratings";
import { playbackHint, ratingLine } from "../history-ratings-text";
import { HistorySearch, type SearchSong, search } from "../history-search";
import { showReleaseNotes } from "../release-notice";
import { navigate } from "../router";
import { getIllumination, type Illumination, setIllumination, store, useStore } from "../store";
import { heartOff, MORE_OFTEN } from "../switch-text";

// ------------------------------------------------------------------ shared

const fullDate = new Intl.DateTimeFormat("de-DE", {
	day: "numeric",
	month: "long",
	year: "numeric",
});

/** "12. März 2024": a date that also names its year. */
function date(at: number): string {
	return fullDate.format(at);
}

/** A row that opens another page: the whole row is the link. */
function LinkRow(props: {
	href: string;
	icon: LucideIcon;
	title: string;
	children?: ComponentChildren;
}) {
	const Icon = props.icon;
	return (
		<li>
			<a class="row mehr-row" href={props.href}>
				<Icon class="mehr-row__icon" size={22} aria-hidden="true" />
				<span class="row__main">
					<span class="row__title">{props.title}</span>
					{props.children ? <span class="row__sub">{props.children}</span> : null}
				</span>
				<ChevronRight class="mehr-row__chev" size={20} aria-hidden="true" />
			</a>
		</li>
	);
}

/** Choices printed as segments over native radios (arrow keys, screen readers). */
function Segments<T extends string>(props: {
	name: string;
	legend: string;
	options: readonly (readonly [T, string])[];
	value: T;
	onChange: (v: T) => void;
}) {
	return (
		<fieldset class="segmented">
			<legend class="segmented__legend">{props.legend}</legend>
			<div class="segmented__row">
				{props.options.map(([v, label]) => (
					<label key={v} class="segmented__opt">
						<input
							type="radio"
							name={props.name}
							value={v}
							checked={props.value === v}
							onChange={() => props.onChange(v)}
						/>
						<span>{label}</span>
					</label>
				))}
			</div>
		</fieldset>
	);
}

// -------------------------------------------------------------------- Mehr

const GUEST_HOURS = [2, 4, 6, 12, 24].map((h) => [String(h), `${h} Std.`] as const);

const ILLUMINATIONS = [
	["day", "Hell"],
	["night", "Dunkel"],
	["auto", "Automatisch"],
] as const;

/** "21:30" today, "Morgen, 09:00" or a weekday when it ends on another day. */
function until(at: number): string {
	const d = day(at);
	const tomorrow = new Date();
	tomorrow.setDate(tomorrow.getDate() + 1);
	const label =
		d === "Heute"
			? ""
			: new Date(at).toDateString() === tomorrow.toDateString()
				? "morgen, "
				: `${d}, `;
	return `${label}${clock(at)} Uhr`;
}

export function MenuScreen({ state }: { state: AppState }) {
	const [illum, setIllum] = useState<Illumination>(getIllumination());
	const [hours, setHours] = useState(6);
	const [confirm, setConfirm] = useState(false);
	const [busy, setBusy] = useState(false);
	const guest = state.guest;
	const hist = state.history;

	/** The switch moves at once; the saved state follows from the server. */
	const [wanted, setWanted] = useState<boolean | null>(null);
	const toggleGuest = (on: boolean) => {
		setBusy(true);
		setWanted(on);
		api
			.guest(on, hours)
			.then(() => {
				store.say(
					on
						? `Gast-Modus an: ${hours} Stunden lang zählt nichts`
						: "Gast-Modus aus: was du ab jetzt hörst, zählt wieder",
					"info",
					4000,
				);
				void store.refresh(false);
			})
			.catch((e: Error) => store.say(e.message, "error"))
			.finally(() => {
				setBusy(false);
				setWanted(null);
			});
	};

	const signOut = () =>
		api.logout().finally(() => {
			store.load = { kind: "signed-out" };
			store.emit();
			navigate("/", true);
		});

	const deleteAccount = () =>
		api
			.deleteAccount()
			.then((r) => {
				store.load = { kind: "signed-out" };
				store.emit();
				if (r.stuck.length) {
					store.say(
						`${r.stuck.length} Playlist(s) „${DECK_PREFIX}…“ bitte in Spotify selbst löschen. Sie ließen sich nicht entfernen.`,
						"warn",
						20000,
					);
				}
				navigate("/", true);
			})
			.catch((e: Error) => store.say(e.message, "error"));

	return (
		<div class="page mehr">
			<PageBar
				title="Mehr"
				noBack
				sub="Wo die Musik spielt, was true-shuffle über dich weiß, Darstellung und Konto."
			/>

			<Section title="Wiedergabe" id="mehr-play">
				<ul class="list">
					<LinkRow href="/geraete" icon={Speaker} title="Geräte">
						Wo die Musik spielt: Handy, Computer, Lautsprecher, Auto oder Home Assistant.
					</LinkRow>
					<li>
						<label class="row mehr-switch">
							<span class="row__main">
								<span class="row__title">Gast-Modus</span>
								<span class="row__sub">
									{guest.active && guest.device
										? `An, weil „${guest.device}“ spielt. Solange zählt nichts; spielt ein anderes Gerät, zählt es wieder.`
										: guest.active && guest.until
											? `Läuft bis ${until(guest.until)}. Bis dahin zählt nichts, was du hörst. Danach schaltet er sich selbst aus.`
											: guest.active
												? "Läuft. Bis du ihn ausschaltest, zählt nichts, was du hörst."
												: `Hört jemand anderes über dein Konto? Dann zählt nichts davon. Schaltet sich nach ${hours} Stunden selbst aus.`}
								</span>
							</span>
							<input
								type="checkbox"
								role="switch"
								class="switch"
								aria-checked={wanted ?? guest.active}
								checked={wanted ?? guest.active}
								aria-busy={busy}
								onChange={(e) => toggleGuest(e.currentTarget.checked)}
							/>
						</label>
					</li>
					{guest.active ? (
						<li>
							<button
								type="button"
								class="row mehr-row"
								disabled={busy}
								onClick={() => toggleGuest(true)}
							>
								<span class="row__main">
									<span class="row__title">Verlängern</span>
									<span class="row__sub">Noch einmal {hours} Stunden ab jetzt</span>
								</span>
							</button>
						</li>
					) : (
						<li class="row mehr-stack">
							<Segments
								name="guest-hours"
								legend="Schaltet sich aus nach"
								options={GUEST_HOURS}
								value={String(hours)}
								onChange={(v) => setHours(Number(v))}
							/>
						</li>
					)}
				</ul>
			</Section>

			<Section title="Was true-shuffle über dich weiß" id="mehr-memory">
				<p class="section__lead">
					Für jeden Song: wie oft du ihn gehört hast, wann zuletzt und ob du ihn früh übersprungen
					hast. Daraus plant es, was als Nächstes kommt.
				</p>
				<ul class="list">
					<LinkRow href="/import" icon={FileUp} title="Hörverlauf importieren">
						{hist.importedTracks > 0
							? `${num(hist.effectiveTracks ?? hist.importedTracks)} Songs aus deinem Spotify-Verlauf sind eingerechnet${hist.importedAt ? ` (seit ${date(hist.importedAt)})` : ""}.`
							: "Noch nicht importiert. Mit deinem Spotify-Verlauf weiß true-shuffle sofort, was du schon kennst."}
					</LinkRow>
					<LinkRow href="/auswahl" icon={ListFilter} title="Hörverlauf auswählen">
						{hist.importedTracks > 0
							? hist.enabled === false
								? "Import ausgeschaltet: er zählt gerade nicht. Durchsehen, einschalten oder löschen."
								: hist.rules
									? `${num(hist.rules)} Regeln aktiv: ${num(hist.effectiveTracks ?? 0)} von ${num(hist.importedTracks)} Songs prägen dein Profil.`
									: "Durchsehen, was zählt: Zeiträume, Künstler oder Songs ausschließen, ausschalten oder löschen."
							: "Durchsehen, was dein Import zählt, und in wie vielen eigenen Playlists ein Song steht."}
					</LinkRow>
					<LinkRow href="/verlauf" icon={History} title="Verlauf">
						Jeder Song ab 30 Sekunden, nach Tagen geordnet.
						{hist.liveSince ? ` Selbst mitgezählt seit ${date(hist.liveSince)}.` : ""}
					</LinkRow>
					<LinkRow href="/profil" icon={ChartColumn} title="Dein Hörprofil">
						Wann und was du hörst, deine Top-Künstler und was true-shuffle über dich weiß.
					</LinkRow>
					<li>
						{/* Own plays as a file on this device, for the local check against the Spotify download. */}
						<a class="row mehr-row" href="/api/history/export" download="true-shuffle-plays.json">
							<FileDown class="mehr-row__icon" size={22} aria-hidden="true" />
							<span class="row__main">
								<span class="row__title">Verlauf für den Abgleich herunterladen</span>
								<span class="row__sub">
									Deine mitgezählten Plays als Datei auf diesem Gerät, zum Vergleich mit deinem
									Spotify-Download. Es wird nichts geändert und nichts verschickt.
								</span>
							</span>
						</a>
					</li>
				</ul>
			</Section>

			<Section title="Von außen steuern" id="mehr-remote">
				<ul class="list">
					<LinkRow href="/fernbedienung" icon={Watch} title="Fernbedienung">
						Kurzbefehle für iPhone, CarPlay, Apple Watch und Android: Favorit, Nie wieder, Weiter,
						ohne die App zu öffnen.
					</LinkRow>
					<LinkRow href="/geraete" icon={House} title="Home Assistant">
						Lautsprecher aus Home Assistant und Music Assistant als Wiedergabegerät.
					</LinkRow>
				</ul>
			</Section>

			<Section title="App" id="mehr-app">
				<ul class="list">
					<li class="row mehr-stack">
						<Segments
							name="illumination"
							legend="Darstellung"
							options={ILLUMINATIONS}
							value={illum}
							onChange={(v) => {
								setIllumination(v);
								setIllum(v);
							}}
						/>
						<p class="row__sub">Automatisch folgt deinem Gerät. Gilt nur auf diesem Gerät.</p>
					</li>
					<li>
						<SpotifyStatus />
					</li>
					<LinkRow href="/info" icon={Info} title="Über true-shuffle">
						Was es verspricht und was Spotify nicht zulässt.
					</LinkRow>
					<li>
						<RuleList />
					</li>
				</ul>
			</Section>

			<Section title="Konto" id="mehr-account">
				<ul class="list">
					<li class="row">
						<Cover src={state.profile.imageUrl} class="mehr-avatar" />
						<span class="row__main">
							<span class="row__title">{state.profile.name || "Dein Spotify-Konto"}</span>
							<span class="row__sub">Angemeldet mit Spotify</span>
						</span>
					</li>
					<li>
						<button type="button" class="row mehr-row" onClick={() => void signOut()}>
							<LogOut class="mehr-row__icon" size={22} aria-hidden="true" />
							<span class="row__main">
								<span class="row__title">Abmelden</span>
								<span class="row__sub">
									Deine Kassetten und alles, was du gehört hast, bleiben gespeichert.
								</span>
							</span>
						</button>
					</li>
					<li>
						<button
							type="button"
							class="row mehr-row mehr-row--danger"
							aria-expanded={confirm}
							onClick={() => setConfirm((c) => !c)}
						>
							<Trash2 class="mehr-row__icon" size={22} aria-hidden="true" />
							<span class="row__main">
								<span class="row__title">Konto löschen</span>
								<span class="row__sub">
									Löscht alles, was true-shuffle über dich gespeichert hat.
								</span>
							</span>
						</button>
					</li>
				</ul>
				{confirm ? (
					<div class="notice notice--error" role="alert">
						<p>
							Wirklich alles löschen? Deinen Hörverlauf, alle Kassetten und ihre Spotify-Playlists „
							{DECK_PREFIX}…“ werden entfernt. Das lässt sich nicht rückgängig machen. Deine eigenen
							Playlists und Lieblingssongs in Spotify bleiben.
						</p>
						<div class="row-actions">
							<button type="button" class="key" onClick={() => setConfirm(false)}>
								Behalten
							</button>
							<button type="button" class="key key--danger" onClick={() => void deleteAccount()}>
								Endgültig löschen
							</button>
						</div>
					</div>
				) : null}
			</Section>
		</div>
	);
}

// ----------------------------------------------------------------- Verlauf

const PAGE = 60;

export function HistoryScreen() {
	const s = useStore();
	const ready = s.load.kind === "ready" ? s.load.state : null;
	const account = ready?.profile.id ?? null;
	// Another account: nothing of the one before is shown or answered (the
	// controller also follows signing out and in while this page is closed).
	if (ready) ratingsFor(ready.profile.id, true);
	useHistoryRatings();
	usePreview(historyPreview);
	// Leaving the Verlauf stops a listening sample; it never plays on elsewhere.
	useEffect(() => () => historyPreview.reset(), [ready?.compliance?.deezer_preview]);
	// The song playing now, as the app last saw it, and whether a Home Assistant
	// player plays it (never skipped from here: see docs/HISTORY_RATINGS.md).
	const playing = ready?.nowPlaying?.isPlaying
		? { id: ready.nowPlaying.id, native: ready.session?.controller?.kind === "home-assistant" }
		: null;
	const [list, setList] = useState<{ account: string | null; items: HistoryEntry[] } | null>(null);
	// Only the list of the account shown now (1.4.4): right after a switch,
	// before the reload, nothing of the account before.
	const items = list && list.account === account ? list.items : null;
	const setItems = (f: (prev: HistoryEntry[] | null) => HistoryEntry[] | null) =>
		setList((l) => {
			const next = f(l && l.account === account ? l.items : null);
			return next ? { account, items: next } : null;
		});
	// Where the next page starts; null when nothing older is stored (1.4.4).
	const [next, setNext] = useState<HistoryCursor | null>(null);
	const more = next !== null;
	// 1.4.4: which list a page answers. A reload starts a new one: a page asked
	// for the list before (still on its way) is not added to it. One page is
	// asked for at a time, synchronously guarded (a second tap before the
	// button shows „Lädt …“ asks nothing).
	const listRef = useRef(0);
	const loadingRef = useRef(false);
	const nextRef = useRef<HistoryCursor | null>(null);
	// S1: the search. Typed text is searched here, 200 ms after the last key.
	const [query, setQuery] = useState("");
	const [asked, setAsked] = useState("");
	// Hits and errors belong to the account (and sign-in) that asked: after
	// another account or signing out and in, none of them shows, not even once.
	const whose = `${account}:${ratingsGeneration()}`;
	const [found, setFound] = useState<{
		whose: string;
		hits: SearchSong[] | null;
		err: string | null;
	} | null>(null);
	const mine = found?.whose === whose ? found : null;
	const hits = mine?.hits ?? null;
	const searchErr = mine?.err ?? null;
	useEffect(() => {
		const t = window.setTimeout(() => setAsked(query), 200);
		return () => window.clearTimeout(t);
	}, [query]);
	useEffect(() => {
		setFound(null);
		if (!asked.trim() || !account) return;
		let live = true;
		const read = startListRead();
		historySearch
			.load(account)
			.then((index) => {
				if (!live || !current(read.gen) || index.account !== account) return;
				const list = search(index, asked);
				takeListed(
					list.map((x) => x.entry),
					read,
					false,
				);
				setFound({ whose, hits: list, err: null });
			})
			.catch((e: Error) => {
				if (live && current(read.gen)) setFound({ whose, hits: null, err: e.message });
			});
		return () => {
			live = false;
		};
	}, [asked, whose]);
	const [loading, setLoading] = useState(false);
	// What „Ältere laden“ did, for a screen reader (the key keeps its focus while it loads).
	const [said, setSaid] = useState("");
	const [err, setErr] = useState<string | null>(null);
	// A list answers only the page that asked, for the account it asked for:
	// one arriving after leaving the page, or after signing out and in (even
	// as the same account), changes nothing.
	const alive = useRef(true);
	useEffect(
		() => () => {
			alive.current = false;
		},
		[],
	);
	const current = (gen: number) => alive.current && gen === ratingsGeneration();
	useEffect(() => {
		// What this app had rated when the list was asked for (see takeListed).
		const read = startListRead();
		const list = ++listRef.current;
		loadingRef.current = false;
		nextRef.current = null;
		setItems(() => null);
		setNext(null);
		setErr(null);
		setLoading(false);
		setSaid("");
		api
			.historyPage()
			.then((x) => {
				const page = readPage(x, PAGE);
				if (list !== listRef.current) return;
				if (!alive.current || !takeListed(page.entries, read, true)) return;
				setItems(() => appendPage([], page.entries));
				nextRef.current = page.next;
				setNext(page.next);
			})
			.catch((e: Error) => {
				if (list === listRef.current && current(read.gen)) setErr(e.message);
			});
	}, [account]);
	const loadMore = () => {
		const from = nextRef.current;
		if (!from || loadingRef.current) return;
		const read = startListRead();
		const gen = read.gen;
		const list = listRef.current;
		loadingRef.current = true;
		setLoading(true);
		setSaid("Lädt ältere Einträge …");
		setErr(null);
		const mine = () => list === listRef.current && sameCursor(from, nextRef.current);
		api
			.historyPage(from)
			.then((x) => {
				const page = readPage(x, PAGE);
				if (!mine() || !alive.current || !takeListed(page.entries, read, false)) return;
				setItems((prev) => appendPage(prev ?? [], page.entries));
				nextRef.current = page.next;
				setNext(page.next);
				setSaid(
					page.entries.length === 0
						? page.next
							? "Keine anzeigbaren Einträge auf dieser Seite. Älteres ist gespeichert."
							: "Keine weiteren anzeigbaren Einträge."
						: page.next
							? "Ältere Einträge geladen."
							: "Ältere Einträge geladen. Älteres ist nicht gespeichert.",
				);
			})
			.catch((e: Error) => {
				if (mine() && current(gen)) {
					setErr(e.message);
					setSaid("");
				}
			})
			.finally(() => {
				if (list !== listRef.current) return;
				loadingRef.current = false;
				if (current(gen)) setLoading(false);
			});
	};
	const twins = sameMinute(items ?? []);
	const groups: [string, HistoryEntry[]][] = [];
	for (const it of items ?? []) {
		const d = day(it.playedAt);
		const g = groups[groups.length - 1];
		if (g && g[0] === d) g[1].push(it);
		else groups.push([d, [it]]);
	}
	return (
		<div class="page">
			<PageBar
				title="Verlauf"
				action={
					<a class="key" href="/profil">
						<ChartColumn size={18} aria-hidden="true" />
						Dein Hörprofil
					</a>
				}
				noBack
				sub={`Jeder Song ab 30 Sekunden, auch außerhalb von true-shuffle. Mit „${heartOff() ? MORE_OFTEN : "Favorit"}“ oder „Nie wieder“ bewertest du ihn direkt.`}
			/>
			<p class="sr-only" role="status" aria-live="polite">
				{lastSaid()}
			</p>
			{/* What „Ältere laden“ did, apart from the ratings' status line; mounted
			    through a search, so nothing is said again. */}
			<p class="sr-only hist-more__said" aria-live="polite">
				{said}
			</p>
			{/* The sample's own announcements, apart from the ratings' status line. */}
			<p class="sr-only hist-preview__said" aria-live="polite">
				{historyPreview.said}
			</p>
			<FeatureGate feature="deezer_preview" />
			<search class="hist-search">
				<label class="sr-only" for="hist-search">
					Im Verlauf suchen
				</label>
				<input
					id="hist-search"
					class="hist-search__field"
					type="search"
					inputMode="search"
					enterKeyHint="search"
					autoComplete="off"
					spellcheck={false}
					placeholder="Song oder Künstler suchen"
					value={query}
					onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
					onFocus={() => {
						// Opening the search fetches what was played since (once, not per key).
						if (account) void historySearch.load(account, true).catch(() => undefined);
					}}
				/>
			</search>
			{asked.trim() ? (
				<SearchResults query={asked} hits={hits} err={searchErr} playing={playing} />
			) : null}
			{asked.trim() ? null : (
				<>
					{!items && !err ? <div class="skeleton" style={{ height: "300px" }} /> : null}
					{items && items.length === 0 && !more ? (
						<p class="empty-state">
							Noch nichts gehört. Sobald du etwas in Spotify hörst, steht es hier, egal ob über
							true-shuffle oder nicht.
						</p>
					) : null}
					{groups.map(([d, list], gi) => (
						<Section key={d} title={d} id={`verlauf-${gi}`}>
							<ol
								class={
									list.some((t) => twins.has(playKey(t))) ? "list hist hist--seconds" : "list hist"
								}
							>
								{list.map((t) => (
									<RatedHistoryRow
										key={playKey(t)}
										t={t}
										playing={playing?.id === t.id ? playing : null}
										seconds={twins.has(playKey(t))}
									/>
								))}
							</ol>
						</Section>
					))}
					{err ? (
						<p class="notice notice--error" role="alert">
							Verlauf nicht geladen: {err}
						</p>
					) : null}
					{items && items.length === 0 && more ? (
						<p class="empty-state">
							Die neuesten Einträge lassen sich nicht anzeigen, weil ihre Songdaten fehlen. Ältere
							sind gespeichert.
						</p>
					) : null}
					{items && more ? (
						<button
							type="button"
							class="key key--wide"
							aria-disabled={loading}
							aria-busy={loading}
							onClick={loadMore}
						>
							{loading ? "Lädt …" : "Ältere laden"}
						</button>
					) : null}
				</>
			)}
		</div>
	);
}

/** S1: one Verlauf for the whole app session (see history-search.ts). */
const historySearch = new HistorySearch((since) => api.historySearch(since));
// Signing out, or another account signed in, keeps nothing of the Verlauf
// before, also while this page is closed (a request on its way included).
let searchGeneration = ratingsGeneration();
store.subscribe(() => {
	if (ratingsGeneration() === searchGeneration) return;
	searchGeneration = ratingsGeneration();
	historySearch.forget();
});

const BERLIN = new Intl.DateTimeFormat("de-DE", {
	timeZone: "Europe/Berlin",
	weekday: "short",
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
});
// 1.4.4: in the opened list of plays, two of one minute are told apart.
const BERLIN_SECONDS = new Intl.DateTimeFormat("de-DE", {
	timeZone: "Europe/Berlin",
	weekday: "short",
	day: "numeric",
	month: "short",
	year: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
});

function SearchResults({
	query,
	hits,
	err,
	playing,
}: {
	query: string;
	hits: SearchSong[] | null;
	err: string | null;
	playing: { id: string; native: boolean } | null;
}) {
	if (err)
		return (
			<p class="notice notice--error" role="alert">
				Suche nicht möglich: {err}
			</p>
		);
	if (!hits) return <div class="skeleton" style={{ height: "120px" }} />;
	if (hits.length === 0)
		return (
			<p class="empty-state" role="status">
				Nichts gefunden für „{query.trim()}“. Gesucht wird in Titel und Künstler.
			</p>
		);
	return (
		<Section title={hits.length === 1 ? "1 Song" : `${num(hits.length)} Songs`} id="hist-hits">
			<ol class="list hist hist--hits">
				{hits.map((h) => (
					<li key={h.entry.id} class="hist-hit">
						<ol class="list hist">
							<RatedHistoryRow t={h.entry} playing={playing?.id === h.entry.id ? playing : null} />
						</ol>
						<details class="hist-hit__plays">
							<summary>
								{h.plays.length === 1 ? "1-mal gehört" : `${num(h.plays.length)}-mal gehört`},
								zuletzt {BERLIN.format(h.plays[0]!)}
							</summary>
							<ul class="hist-hit__times">
								{h.plays.map((at) => (
									<li key={at}>
										<time dateTime={new Date(at).toISOString()}>{BERLIN_SECONDS.format(at)}</time>
									</li>
								))}
							</ul>
						</details>
					</li>
				))}
			</ol>
		</Section>
	);
}

/**
 * A Verlauf row with its rating right there, always: "Favorit" (the heart, as
 * on the deck) and "Nie wieder" say whether they are set and set or clear it;
 * one change at a time per song, in every row of that song.
 */
function RatedHistoryRow({
	t,
	playing,
	seconds = false,
}: {
	t: HistoryEntry;
	playing: { native: boolean } | null;
	/** Another play of this song in the same minute: the time with seconds (1.4.4). */
	seconds?: boolean;
}) {
	const { value, s } = ratingShown(t);
	const working = ratingBusy(s);
	const fav = useRef<HTMLButtonElement>(null);
	const row = useRef<HTMLLIElement>(null);
	// A button that goes away once it did its work hands the focus to "Favorit".
	const [refocus, setRefocus] = useState(false);
	useEffect(() => {
		if (!refocus || working) return;
		setRefocus(false);
		const a = document.activeElement;
		if (!a || a === document.body || !row.current?.contains(a)) fav.current?.focus();
	}, [refocus, working]);
	const canUndo = s?.phase === "saved" && !!s.receipt && !s.receipt.undo && !s.receipt.superseded;
	const lasting = s?.receipt?.skip === "skipped";
	const line = ratingLine(value, s);
	const neutral = heartOff();
	const hint = playbackHint(value, s, playing);
	const tap = (v: -1 | 0 | 1) => {
		if (!working) rate(t, v);
	};
	return (
		<li ref={row} class="hist-row hist-row--rated" aria-busy={working}>
			<time class="hist-row__time" dateTime={new Date(t.playedAt).toISOString()}>
				{seconds ? clockSeconds(t.playedAt) : clock(t.playedAt)}
			</time>
			<Cover src={t.imageUrl} />
			<span class="hist-row__main">
				<span class="hist-row__title">{t.name}</span>
				<span class="hist-row__sub">{t.artists}</span>
				<span class="hist-row__station">
					{t.stationName ? `Kassette ${t.stationName}` : "außerhalb von true-shuffle"}
				</span>
				{t.ignored ? null : (
					<SongTags
						kind={t.facts?.kind ?? null}
						facts={factsOf(t)}
						thumb={value}
						history
						class="tags--row"
					/>
				)}
			</span>
			<span class="hist-row__marks">
				{t.ignored ? (
					<span class="tag" title="Lief im Gast-Modus und zählt nicht">
						Gast
					</span>
				) : null}
			</span>
			<fieldset class="hist-rate">
				<legend class="sr-only">Bewertung von „{t.name}“</legend>
				<button
					ref={fav}
					type="button"
					class="key hist-rate__key"
					aria-pressed={value === 1}
					aria-disabled={working}
					onClick={() => tap(value === 1 ? 0 : 1)}
				>
					{neutral ? (
						<ChevronsUp size={18} aria-hidden="true" />
					) : (
						<Heart size={18} aria-hidden="true" />
					)}
					{neutral ? MORE_OFTEN : "Favorit"}
				</button>
				<button
					type="button"
					class="key hist-rate__key"
					aria-pressed={value === -1}
					aria-disabled={working}
					onClick={() => tap(value === -1 ? 0 : -1)}
				>
					<ThumbsDown size={18} aria-hidden="true" />
					Nie wieder
				</button>
				{canUndo ? (
					<button
						type="button"
						class="key hist-rate__key hist-rate__undo"
						onClick={() => {
							setRefocus(true);
							undoRating(t);
						}}
					>
						{lasting ? "Rückgängig (Überspringen bleibt)" : "Rückgängig"}
					</button>
				) : null}
				{(s?.phase === "failed" || (s?.phase === "unclear" && s.intent?.mayStillArrive)) &&
				s.intent ? (
					<button
						type="button"
						class="key hist-rate__key"
						onClick={() => {
							setRefocus(true);
							rate(t, s.intent!.value, true);
						}}
					>
						Nochmal speichern
					</button>
				) : null}
				{s?.phase === "unclear" ? (
					<button
						type="button"
						class="key hist-rate__key"
						onClick={() => {
							setRefocus(true);
							recheck(t);
						}}
					>
						Nachsehen
					</button>
				) : null}
				{s?.phase === "undo-unclear" && s.receipt ? (
					<button
						type="button"
						class="key hist-rate__key"
						onClick={() => {
							setRefocus(true);
							recheckUndo(t);
						}}
					>
						Nachsehen
					</button>
				) : null}
				{s?.phase === "undo-failed" && s.receipt ? (
					<button
						type="button"
						class="key hist-rate__key"
						onClick={() => {
							setRefocus(true);
							undoRating(t);
						}}
					>
						Nochmal zurücknehmen
					</button>
				) : null}
				{line || hint ? (
					<p
						class={`hist-rate__state${s?.phase === "failed" || s?.phase === "undo-failed" || s?.phase === "unclear" || s?.phase === "undo-unclear" ? " hist-rate__state--error" : ""}`}
					>
						{line ? <span class="hist-rate__status">{line}</span> : null}
						{line && hint ? " " : null}
						{hint ? <span class="hist-rate__hint">{hint}</span> : null}
					</p>
				) : null}
			</fieldset>
			<FeatureGate
				feature="deezer_preview"
				fallback={
					<div class="hist-preview">
						<SpotifyLink id={t.id} about={`„${t.name}“ von ${t.artists}`} />
						<SpotifyFallback t={t} />
					</div>
				}
			>
				<PreviewKey t={t} />
			</FeatureGate>
		</li>
	);
}

const PREVIEW_LABEL = {
	idle: "Hörprobe",
	loading: "Sucht … (abbrechen)",
	ready: "Abspielen",
	playing: "Stopp",
	stopped: "Nochmal hören",
	unavailable: "Keine Hörprobe",
	error: "Nochmal versuchen",
} as const;

/**
 * A short sample of this row's song from Deezer, on this key only (see
 * docs/HISTORY_PREVIEW.md). Spotify is not asked or controlled; the rating
 * keys above keep their order.
 */
function PreviewKey({ t }: { t: HistoryEntry }) {
	const v = historyPreview.view(t.id, t.playedAt);
	const Icon = v.phase === "playing" ? Square : Headphones;
	const shown = v.found && (v.phase === "ready" || v.phase === "playing" || v.phase === "stopped");
	return (
		<div class="hist-preview">
			<button
				type="button"
				class="key hist-preview__key"
				aria-disabled={v.phase === "unavailable"}
				aria-busy={v.phase === "loading"}
				onClick={() => historyPreview.tap(t.id, t.playedAt)}
			>
				<Icon size={18} aria-hidden="true" />
				{PREVIEW_LABEL[v.phase]}
				<span class="sr-only">
					{" "}
					– „{t.name}“ von {t.artists}
				</span>
			</button>
			<SpotifyLink id={t.id} about={`„${t.name}“ von ${t.artists}`} />
			{v.message ? (
				<p class={`hist-preview__state${v.phase === "error" ? " hist-preview__state--error" : ""}`}>
					{v.message}
				</p>
			) : null}
			{v.phase === "unavailable" || v.phase === "error" ? <SpotifyFallback t={t} /> : null}
			{shown ? (
				<p class="hist-preview__source">
					Kurze Hörprobe von Deezer (höchstens 30 Sekunden)
					{v.found!.title ? `: ${v.found!.title} – ${v.found!.artist}` : ""}. Nur zum privaten
					Anhören; Spotify wird dabei nicht gesteuert.{" "}
					{v.found!.link ? (
						<a href={v.found!.link} target="_blank" rel="noopener noreferrer">
							Bei Deezer ansehen
						</a>
					) : null}
				</p>
			) : null}
		</div>
	);
}

// ------------------------------------------------------------------ Geräte

const DEVICE_TYPES: Record<string, string> = {
	Smartphone: "Handy",
	Computer: "Computer",
	Tablet: "Tablet",
	Speaker: "Lautsprecher",
	TV: "Fernseher",
	AVR: "Receiver",
	STB: "TV-Box",
	AudioDongle: "Audio-Stick",
	GameConsole: "Konsole",
	CastVideo: "Chromecast",
	CastAudio: "Cast-Lautsprecher",
	Automobile: "Auto",
};

function deviceType(t: string): string {
	return DEVICE_TYPES[t] ?? t;
}

/**
 * Devices whose music never counts: true-shuffle switches guest mode on while
 * it sees one of them playing, and off when it sees another device or none.
 */
function GuestDevices({ state, visible }: { state: AppState; visible: DeviceView[] }) {
	const saved = state.guest.devices ?? [];
	const [busy, setBusy] = useState(false);
	// Shown at once on tap; the saved list takes over when the state comes back.
	const [wanted, setWanted] = useState<{ id: string; on: boolean } | null>(null);
	const rows = [
		...saved,
		...visible
			.filter((d) => !saved.some((g) => g.id === d.id))
			.map((d) => ({ id: d.id, name: d.name })),
	];
	// Two devices may share a name: the type tells them apart.
	const kindOf = (d: { id: string }) => {
		const v = visible.find((x) => x.id === d.id);
		return v ? deviceType(v.type) : null;
	};
	const isGuest = (d: { id: string; name: string }) =>
		wanted?.id === d.id ? wanted.on : saved.some((g) => g.id === d.id);
	const toggle = (d: { id: string; name: string }, on: boolean) => {
		const next = on ? [...saved, d] : saved.filter((g) => g.id !== d.id);
		setBusy(true);
		setWanted({ id: d.id, on });
		api
			.guestDevices(next)
			.then(() => store.refresh(false))
			.then(() =>
				store.say(on ? `„${d.name}“ zählt ab jetzt nie mit.` : `„${d.name}“ zählt wieder mit.`),
			)
			.catch((e: Error) => store.say(`Nicht gespeichert: ${e.message}`, "error"))
			.finally(() => {
				setWanted(null);
				setBusy(false);
			});
	};
	return (
		<Section title="Immer im Gast-Modus" id="dev-guest">
			<p class="section__lead">
				Für Geräte, auf denen andere hören, etwa im Partyraum. Spielt eines davon, schaltet
				true-shuffle den Gast-Modus von selbst an, und nichts davon zählt. Sieht es danach ein
				anderes Gerät spielen, zählt wieder alles.
			</p>
			<p class="hint">
				true-shuffle sieht nur, was gerade spielt, wenn es nachschaut: bei offener App etwa jede
				Minute, sonst etwa alle zehn Minuten. Ein Song, der dazwischen kurz auf dem Gerät lief, kann
				noch zählen.
			</p>
			{rows.length === 0 ? (
				<p class="empty-state">
					Gerade ist kein Spotify-Gerät sichtbar. Öffne Spotify auf dem Gerät und tippe oben auf
					„Geräte aktualisieren“.
				</p>
			) : (
				<ul class="list">
					{rows.map((d) => (
						<li key={d.id}>
							<label class="row mehr-switch">
								<span class="row__main">
									<span class="row__title">{d.name}</span>
									<span class="row__sub">
										{kindOf(d) ? `${kindOf(d)}${SEP}` : ""}
										{isGuest(d) ? "Was hier spielt, zählt nie." : "Zählt mit, wie jedes Gerät."}
									</span>
								</span>
								<input
									type="checkbox"
									role="switch"
									class="switch"
									aria-label={`${d.name}${kindOf(d) ? ` (${kindOf(d)})` : ""}: immer im Gast-Modus`}
									checked={isGuest(d)}
									aria-checked={isGuest(d)}
									disabled={busy}
									onChange={(e) => toggle(d, e.currentTarget.checked)}
								/>
							</label>
						</li>
					))}
				</ul>
			)}
		</Section>
	);
}

export function DevicesScreen({ state }: { state: AppState }) {
	const ha = state.compliance?.native_ma_bridge !== false;
	const [devices, setDevices] = useState<DeviceView[] | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [native, setNative] = useState<{ configured: boolean; devices: NativeDevice[] } | null>(
		null,
	);
	const [nativeErr, setNativeErr] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const request = useRef(0);
	const [chosen, setChosen] = useState<string | null>(() => {
		try {
			return localStorage.getItem("ts-device");
		} catch {
			return null;
		}
	});
	const load = () => {
		const n = ++request.current;
		setErr(null);
		setNativeErr(null);
		setLoading(true);
		void Promise.allSettled([
			api
				.devices()
				.then((list) => n === request.current && setDevices(list))
				.catch((e: Error) => n === request.current && setErr(e.message)),
			ha &&
				api
					.nativeDevices()
					.then((r) => n === request.current && setNative(r))
					.catch((e: Error) => n === request.current && setNativeErr(e.message)),
		]).finally(() => n === request.current && setLoading(false));
	};
	useEffect(() => {
		load();
		return () => {
			request.current++;
		};
	}, [ha]);
	const choose = (id: string | null, name?: string) => {
		setChosen(id);
		try {
			if (id) localStorage.setItem("ts-device", id);
			else localStorage.removeItem("ts-device");
			if (name) localStorage.setItem("ts-device-name", name);
			else localStorage.removeItem("ts-device-name");
		} catch {
			/* private mode: kept for this page only */
		}
	};
	const nativeList = ha ? (native?.devices ?? []) : [];
	const known =
		!chosen ||
		devices === null ||
		devices?.some((d) => d.id === chosen) ||
		nativeList.some((d) => `native:${d.id}` === chosen);
	const anyActive = devices?.some((d) => d.active) ?? false;
	return (
		<div class="page">
			<PageBar title="Geräte" sub="Wo deine Musik spielt" backTo="/mehr" />
			<p class="lede">
				true-shuffle spielt nicht selbst. Es sagt Spotify oder Home Assistant, wo deine Musik laufen
				soll. Was du hier wählst, gilt auf diesem Gerät für Starten und Fortsetzen.
			</p>

			<Section title="Spotify-Geräte" id="dev-spotify">
				<p class="section__lead">
					Alles, was die Spotify-App unter „Geräte“ zeigt: Handy, Computer, Lautsprecher, Auto. Ein
					Gerät erscheint nur, solange Spotify darauf offen ist.
				</p>
				{devices && !anyActive ? (
					<p class="notice notice--warn">
						{devices.length === 0
							? "Gerade ist kein Spotify-Gerät sichtbar. Öffne Spotify auf dem Gerät, auf dem du hören willst, und tippe dann auf „Geräte aktualisieren“."
							: "Kein Gerät aktiv. Starte true-shuffle mit einem Gerät aus der Liste, oder spiel kurz etwas in Spotify an."}
					</p>
				) : null}
				{err ? (
					<p class="notice notice--error" role="alert">
						Spotify-Geräte nicht geladen: {err}
					</p>
				) : null}
				<ul class="list">
					<li>
						<label class="row mehr-choice">
							<input type="radio" name="dev" checked={!chosen} onChange={() => choose(null)} />
							<span class="row__main">
								<span class="row__title">Automatisch</span>
								<span class="row__sub">Das gerade aktive Gerät, sonst dein Handy</span>
							</span>
						</label>
					</li>
					{!known ? (
						<li class="row">
							<span class="row__main">
								<span class="row__title">
									{chosen === "spotify"
										? "Spotify · aktives Gerät"
										: chosen?.startsWith("native:")
											? "Gespeichertes Home-Assistant-Gerät"
											: "Gespeichertes Spotify-Gerät"}
								</span>
								<span class="row__sub">
									Bleibt ausgewählt.{" "}
									{chosen === "spotify"
										? "Spotify nimmt das gerade aktive Gerät."
										: "Zurzeit nicht sichtbar."}
								</span>
							</span>
						</li>
					) : null}
					{(devices ?? []).map((d) => (
						<li key={d.id}>
							<label class="row mehr-choice" aria-disabled={d.restricted}>
								<input
									type="radio"
									name="dev"
									disabled={d.restricted}
									checked={chosen === d.id}
									onChange={() => choose(d.id, d.name)}
								/>
								<span class="row__main">
									<span class="row__title">{d.name}</span>
									<span class="row__sub">
										{deviceType(d.type)}
										{d.active ? `${SEP}gerade aktiv` : ""}
										{d.restricted ? `${SEP}nimmt keine Befehle an` : ""}
									</span>
								</span>
							</label>
						</li>
					))}
				</ul>
			</Section>

			<GuestDevices state={state} visible={devices ?? []} />

			<Section title="Home Assistant" id="dev-home">
				<FeatureGate feature="ha_resume" />
				<FeatureGate feature="native_ma_bridge">
					<p class="section__lead">
						Lautsprecher, die Home Assistant oder Music Assistant steuert, auch wenn Spotify sie
						nicht kennt. true-shuffle schickt ihnen deine Songs direkt. Music-Assistant-Lautsprecher
						mit Spotify Connect stehen oben bei den Spotify-Geräten.
					</p>
					{nativeErr ? (
						<p class="notice notice--error">Home Assistant nicht erreichbar: {nativeErr}</p>
					) : native && !native.configured ? (
						<p class="empty-state">
							Für dein Konto ist keine Verbindung zu Home Assistant eingerichtet. Das richtet der
							Betreiber von true-shuffle auf dem Server ein.
						</p>
					) : native && nativeList.length === 0 ? (
						<p class="empty-state">Home Assistant meldet gerade keinen Lautsprecher.</p>
					) : null}
					{nativeList.length ? (
						<ul class="list">
							{nativeList.map((d) => (
								<li key={d.id}>
									<label class="row mehr-choice">
										<input
											type="radio"
											name="dev"
											checked={chosen === `native:${d.id}`}
											onChange={() => choose(`native:${d.id}`, d.name)}
										/>
										<span class="row__main">
											<span class="row__title">{d.name}</span>
											<span class="row__sub">
												{d.queue
													? "Spielt deine Warteschlange der Reihe nach."
													: "Spielt nur einen Song und schaltet nicht selbst weiter."}{" "}
												{d.seek
													? "Setzt an der gespeicherten Stelle ein."
													: "Beginnt den Song von vorn."}
											</span>
										</span>
									</label>
								</li>
							))}
						</ul>
					) : null}
				</FeatureGate>
			</Section>

			<button type="button" class="key key--wide" disabled={loading} onClick={load}>
				{loading ? "Sucht Geräte …" : "Geräte aktualisieren"}
			</button>
		</div>
	);
}

// -------------------------------------------------------------------- Info

export function AboutScreen() {
	return (
		<div class="page mehr-info">
			<PageBar
				title="Über true-shuffle"
				sub="Shuffle, das sich merkt, was du gehört hast"
				backTo="/mehr"
			/>
			<ul class="promise-list mehr-promise">
				<li>
					<strong>Jeder Song kommt dran.</strong> Erst wenn du alle Songs einer Kassette gehört
					hast, beginnt er von vorn.
				</li>
				<li>
					<strong>Keine schnellen Wiederholungen.</strong> Was du gehört hast, kommt eine Weile
					nicht wieder. Favoriten öfter, aber erst nach einer Pause, die du pro Kassette einstellst
					(zu Beginn eine Woche).
				</li>
				<li>
					<strong>Deine Stelle bleibt.</strong> Fortsetzen spielt genau dort weiter, auch nach
					Pausen, anderem Hören in Spotify oder einem Gerätewechsel.
				</li>
				<li>
					<strong>Neues dazwischen.</strong> Songs, die du noch nicht kennst, mischt es nach deinem
					Geschmack dazu.
				</li>
			</ul>

			<Section title="Wie es funktioniert" id="info-how">
				<p>
					Jede Kassette ist eine private Playlist „{DECK_PREFIX}…“ in deinem Spotify, mit fester
					Reihenfolge. Spotify spielt sie ab, auf jedem Gerät, auch wenn du sie direkt in Spotify
					startest. Nur „neu mischen“ ändert die Reihenfolge.
				</p>
				<p>
					Alle paar Minuten liest true-shuffle, was du gehört hast. Jeder Song ab 30 Sekunden zählt,
					egal wo er lief. Was du früh überspringst, kommt später und seltener wieder. Nach einer
					Weile fragt true-shuffle nach: Hörst du den Song dann, zählen die Sprünge nicht mehr.
				</p>
			</Section>

			<Section title="Was Spotify nicht zulässt" id="info-limits">
				<ul class="list">
					<li class="row">
						<span class="row__main">
							<span class="row__title">Nur mit Premium</span>
							<span class="row__sub">
								Starten und Weiterschalten aus der App geht nur mit Spotify Premium.
							</span>
						</span>
					</li>
					<li class="row">
						<span class="row__main">
							<span class="row__title">Autoplay</span>
							<span class="row__sub">
								Am Ende einer Playlist spielt Spotify eigene Empfehlungen, wenn true-shuffle sie
								gerade nicht verlängern konnte. Deine Stelle bleibt gespeichert.
							</span>
						</span>
					</li>
					<li class="row">
						<span class="row__main">
							<span class="row__title">Smart Shuffle</span>
							<span class="row__sub">
								Lässt sich von außen nicht abschalten und mischt fremde Songs dazu. true-shuffle
								sagt dir, wenn es an ist.
							</span>
						</span>
					</li>
					<li class="row">
						<span class="row__main">
							<span class="row__title">Höchstens fünf Konten</span>
							<span class="row__sub">
								Spotify erlaubt privaten Apps nur fünf freigeschaltete Nutzer.
							</span>
						</span>
					</li>
				</ul>
			</Section>

			<Section title="Woher Neues kommt" id="info-sources">
				<p>
					Weitere Songs deiner Künstler, ihre Neuerscheinungen und die Genre-Suche von Spotify.
					<FeatureGate feature="external_discovery" fallback={null}>
						{" "}
						Last.fm und Deezer helfen, ähnliche Künstler zu finden.
					</FeatureGate>
					<FeatureGate feature="ai" fallback={null}>
						{" "}
						Auch eine KI kann Songs vorschlagen.
					</FeatureGate>{" "}
					Jeder Vorschlag wird bei Spotify geprüft, bevor er auf eine Kassette darf.
				</p>
			</Section>

			<Section title="Version" id="info-version" class="release">
				<p>{loadedLine()}</p>
				<p class="hint">{buildLine()}</p>
				<ReleaseNotes />
				<button type="button" class="act" onClick={() => showReleaseNotes()}>
					Was ist neu?
				</button>
			</Section>
		</div>
	);
}

// ------------------------------------------------------------------ Import

/** What an import changes, counted from the rows that would be (or were) uploaded. */
interface Effects {
	tracks: number;
	plays: number;
	favorites: number;
	rarer: number;
	barely: number;
	longAgo: number;
	/** Heard often, skipped later (core/memory isOverplayed): rested, not held against. */
	overplayed: number;
	/** Early skips of the first song after a start, not held against it. */
	openers: number;
	files: number;
	from: number | null;
	to: number | null;
}

const LONG_AGO_MS = 180 * DAY_MS;

function effectsOf(
	rows: readonly HistoryRow[],
	agg: { counted: number; openers: number; firstAt: number | null; lastAt: number | null },
	files: number,
): Effects {
	const now = Date.now();
	let favorites = 0;
	let rarer = 0;
	let barely = 0;
	let longAgo = 0;
	let overplayed = 0;
	for (const [id, plays, skips, last, skippedAt = 0, before = 0] of rows) {
		// Same rule as the planner's favourite (core/memory isFavorite), from the history alone.
		if (plays >= FAMILIAR_PLAYS && skips <= plays * 0.2) favorites++;
		const m = {
			...emptyMemory(id),
			earlySkips: skips,
			lastPlayedAt: last > 0 ? last : null,
			lastSkippedAt: skippedAt > 0 ? skippedAt : null,
			playedBeforeSkips: before,
		};
		if (isOverplayed(m)) overplayed++;
		// Only skips that still weigh (core/memory skipsWeigh).
		const weighs = skipsWeigh(m, now);
		if (weighs && skips >= RARE_AFTER_EARLY_SKIPS) barely++;
		else if (weighs) rarer++;
		if (plays > 0 && last > 0 && now - last >= LONG_AGO_MS) longAgo++;
	}
	return {
		tracks: rows.length,
		plays: agg.counted,
		favorites,
		rarer,
		barely,
		longAgo,
		overplayed,
		openers: agg.openers,
		files,
		from: agg.firstAt,
		to: agg.lastAt,
	};
}

/** The import cutoff as a moment: "17. Oktober 2026 um 01:23 Uhr", not a whole day. */
function moment(at: number): string {
	return `${date(at)} um ${clock(at)} Uhr`;
}

function songs(n: number): string {
	return n === 1 ? "1 Song" : `${num(n)} Songs`;
}

function EffectList({ e, done }: { e: Effects; done: boolean }) {
	return (
		<div class="import-result">
			<p class="import-result__lead">
				{done
					? `${songs(e.tracks)} kennt true-shuffle jetzt aus deinem Verlauf.`
					: `${songs(e.tracks)} kennt true-shuffle danach aus deinem Verlauf.`}
			</p>
			<p class="hint">
				{num(e.plays)} Mal gehört
				{e.from && e.to ? `, ${date(e.from)} bis ${date(e.to)}` : ""}
				{SEP}aus {e.files} {e.files === 1 ? "Datei" : "Dateien"}
			</p>
			<ul class="effects">
				<li>
					<strong>Favoriten kommen öfter.</strong> {songs(e.favorites)} hast du mindestens{" "}
					{FAMILIAR_PLAYS}-mal gehört und selten früh übersprungen. Sie gelten als Favoriten und
					kommen öfter, jeweils nach der Pause, die für die Kassette eingestellt ist.
				</li>
				<li>
					<strong>Früh Übersprungenes kommt seltener.</strong> {songs(e.rarer)} hast du ein- oder
					zweimal in den ersten 30 Sekunden weitergeschaltet: Sie kommen seltener. {songs(e.barely)}{" "}
					hast du dreimal oder öfter früh übersprungen: Sie kommen kaum noch. Das gilt nicht für
					immer: Einen Monat nach dem letzten Sprung, mit jedem weiteren doppelt so lange, höchstens
					ein Jahr, spielt true-shuffle den Song wieder wie jeden anderen. Hörst du ihn dann, zählen
					die Sprünge nicht mehr; was du nach dem letzten Sprung schon gehört hast, gilt sofort
					wieder normal.
					{e.openers > 0
						? ` Nicht mitgezählt sind ${num(e.openers)} frühe Skips des ersten Songs nach einem Start: Spotifys Shuffle beginnt gern mit denselben Songs, und die wegzuschalten heißt nicht, dass du sie nicht magst.`
						: ""}
				</li>
				{e.overplayed > 0 ? (
					<li>
						<strong>Überhörtes macht Pause.</strong> {songs(e.overplayed)} hast du erst mindestens{" "}
						{FAMILIAR_PLAYS}-mal ganz gehört und erst danach früh weggeschaltet: Die kamen wohl zu
						oft, nicht ungern. true-shuffle sortiert sie nicht aus. Nach dem letzten Wegschalten
						ruhen sie drei Monate, dann kommen sie wieder wie jeder andere Song.
					</li>
				) : null}
				<li>
					<strong>Lange nicht Gehörtes kommt eher.</strong> {songs(e.longAgo)} hast du seit über
					einem halben Jahr nicht gehört. Sie kommen eher dran als Songs, die du gerade erst gehört
					hast.
				</li>
				<li>
					<strong>Neues bleibt neu.</strong> Was nicht in deinem Verlauf steht, gilt weiter als
					„noch nie gehört“.
				</li>
			</ul>
			<p class="hint">
				Seltener und kaum noch gilt mit der Voreinstellung „Nicht jetzt, später seltener“. Wie oft
				Favoriten kommen dürfen und was ein früher Skip bewirkt, stellst du pro Kassette ein.
			</p>
		</div>
	);
}

/** Every play of the files, for the Hörprofil (see core/listens). */
interface Listens {
	tracks: ListenTrack[];
	rows: ListenRow[];
	plays: number;
	from: number;
	to: number;
}

type ProfileState = "saved" | { saving: number } | { failed: string };

function ProfileSaved({
	listens,
	state,
	retry,
}: {
	listens: Listens | null;
	state: ProfileState;
	retry: () => void;
}) {
	if (!listens) return null;
	if (state === "saved")
		return (
			<a class="key key--lit key--wide" href="/profil">
				Dein Hörprofil ansehen
			</a>
		);
	if ("saving" in state)
		return (
			<p class="hint" role="status">
				Hörprofil wird gespeichert … {Math.round(state.saving * 100)} %
			</p>
		);
	return (
		<div class="import-partial">
			<p class="notice notice--error" role="alert">
				Das Hörprofil wurde nicht gespeichert: {state.failed} Was oben steht, gilt trotzdem.
			</p>
			<button type="button" class="key key--lit key--wide" onClick={retry}>
				Hörprofil erneut speichern
			</button>
		</div>
	);
}

export function ImportScreen({ state }: { state: AppState }) {
	const profileEnabled = state.compliance?.profile_import_plays !== false;
	const [confirmed, setConfirmed] = useState(false);
	useEffect(
		() => setConfirmed(false),
		[profileEnabled, state.profile.id, state.history.importedAt],
	);
	const [phase, setPhase] = useState<"idle" | "reading" | "ready" | "upload" | "done">("idle");
	const [effects, setEffects] = useState<Effects | null>(null);
	const [rows, setRows] = useState<HistoryRow[]>([]);
	const [err, setErr] = useState<string | null>(null);
	const [sent, setSent] = useState(0);
	const [listens, setListens] = useState<Listens | null>(null);
	// Saved, how far along, or why the Hörprofil could not be kept (the counts still stand).
	const [profileState, setProfileState] = useState<ProfileState>("saved");
	// The upload of song totals the plays belong to: the server refuses plays of a deleted one.
	const importIdRef = useRef<string | null>(null);
	const hist = state.history;

	const read = async (files: FileList | null) => {
		if (!files || files.length === 0) return;
		setErr(null);
		setEffects(null);
		setConfirmed(false);
		setPhase("reading");
		const agg = emptyAggregate();
		// Every play of the files; finishListens below cuts the Hörprofil at the cutoff.
		const all = newListens();
		let used = 0;
		let problem: string | null = null;
		for (const f of Array.from(files)) {
			try {
				const data = JSON.parse(await f.text()) as unknown;
				const kind = detectHistoryFile(data);
				if (kind === "account") {
					problem = `„${f.name}“ ist der einfache Datenexport ohne Song-Kennungen. Fordere den erweiterten Streamingverlauf an (Dateien „Streaming_History_Audio_…“).`;
					continue;
				}
				if (kind !== "extended") continue;
				// Only plays before the cutoff fixed at the first sign-in shape the import; later
				// ones stay out, whether or not true-shuffle saw them live.
				aggregateHistory(data as ExtendedEntry[], agg, { before: hist.liveSince });
				addListens(data as ListenEntry[], all);
				used++;
			} catch {
				problem = `„${f.name}“ konnte nicht gelesen werden.`;
			}
		}
		const r = toRows(agg);
		// The Hörprofil takes the same cutoff, by the whole second its rows keep.
		const done = finishListens(all, hist.liveSince);
		const onlyLater = all.rows.size > 0 && done.rows.length === 0;
		const counted = done.rows.filter(countsAsPlay);
		const summary: Listens | null =
			counted.length > 0
				? {
						...done,
						plays: counted.length,
						from: counted[0]![0] * 1000,
						to: counted.at(-1)![0] * 1000,
					}
				: null;
		setRows(r);
		setListens(summary);
		if (r.length > 0) {
			setEffects(effectsOf(r, agg, used));
			setPhase("ready");
		} else {
			setErr(
				problem ??
					(onlyLater && hist.liveSince
						? `Alle Wiedergaben in diesen Dateien sind vom ${moment(hist.liveSince)} oder später. Sie liegen außerhalb der aktuellen Import-Gewichtung und werden deshalb nicht übernommen, auch nicht ins Hörprofil. true-shuffle hat sie möglicherweise nicht selbst erfasst.`
						: "In diesen Dateien steht kein Song, den true-shuffle übernehmen kann. Wähle die Dateien „Streaming_History_Audio_…json“."),
			);
			setPhase("idle");
		}
		if (problem && r.length > 0) setErr(problem);
	};

	// The song list, then the plays, block by block; the server switches over only at the end.
	const saveProfile = async (importId = importIdRef.current) => {
		if (!profileEnabled || !listens || !importId) return;
		const pages = (xs: unknown[]) =>
			Array.from({ length: Math.ceil(xs.length / LISTEN_PAGE) }, (_, i) =>
				xs.slice(i * LISTEN_PAGE, (i + 1) * LISTEN_PAGE),
			);
		const blocks = [
			...pages(listens.tracks).map((data) => ({ kind: "tracks" as const, data })),
			...pages(listens.rows).map((data) => ({ kind: "rows" as const, data })),
		];
		setProfileState({ saving: 0 });
		try {
			let upload: string | undefined;
			for (const [part, b] of blocks.entries()) {
				const r = await api.importListens({
					upload,
					importId: part === 0 ? importId : undefined,
					part,
					parts: blocks.length,
					tracks: listens.tracks.length,
					...b,
				});
				upload = r.upload;
				setProfileState({ saving: (part + 1) / blocks.length });
			}
			setProfileState("saved");
		} catch (e) {
			setProfileState({ failed: (e as Error).message });
		}
	};

	const upload = async () => {
		if (!profileEnabled && !confirmed) return;
		setPhase("upload");
		setErr(null);
		setSent(0);
		const size = 2000;
		const parts = Math.max(1, Math.ceil(rows.length / size));
		let id: string | undefined;
		try {
			const { start } = await api.startImport();
			for (let i = 0; i < parts; i++) {
				id = (
					await api.importHistory(
						rows.slice(i * size, (i + 1) * size),
						i,
						parts,
						id,
						i === 0 ? start : undefined,
						profileEnabled ? undefined : confirmed,
					)
				).upload;
				setSent(Math.min(rows.length, (i + 1) * size));
			}
			importIdRef.current = id ?? null;
		} catch (e) {
			setErr((e as Error).message);
			setPhase("ready");
			// The operator switched a function since this page opened: show the way that is open now.
			if (e instanceof ApiError && e.status === 409) void store.refresh(false);
			return;
		}
		// Every play for the Hörprofil; the counts above stand without it, and a retry sends only it.
		await saveProfile(id ?? null);
		setPhase("done");
		void store.refresh(false);
	};

	const picking = phase === "idle" || phase === "reading" || phase === "ready";

	return (
		<div class="page">
			<PageBar
				title="Hörverlauf importieren"
				sub="Damit true-shuffle vom ersten Tag an weiß, was du kennst, liebst und überspringst."
				backTo="/mehr"
			/>

			<FeatureGate feature="profile_import_plays" />
			{hist.importedTracks > 0 && phase !== "done" ? (
				<p class="notice">
					Gespeichert sind {songs(hist.importedTracks)} aus deinem Spotify-Verlauf
					{hist.importedAt ? `, importiert am ${date(hist.importedAt)}` : ""}. Ein neuer Import
					ersetzt diesen.{" "}
					{hist.enabled === false
						? "Dein Import ist ausgeschaltet; ein neuer bleibt es auch, bis du ihn einschaltest. "
						: hist.rules
							? `Deine ${num(hist.rules)} Auswahlregeln gelten auch für den neuen Import. `
							: ""}
					<a href="/auswahl">Auswahl ansehen</a>
				</p>
			) : null}

			{phase === "done" ? (
				<section class="section import-done" aria-labelledby="import-done-title" role="status">
					<h2 id="import-done-title">Übernommen. Das ist jetzt anders:</h2>
					{effects ? <EffectList e={effects} done /> : null}
					<p>
						Kassetten ohne gespeicherte Warteschlange planen ab sofort damit. Eine gespeicherte
						Warteschlange behält ihre Reihenfolge, bis du sie neu mischst.
					</p>
					<ProfileSaved
						listens={profileEnabled ? listens : null}
						state={profileState}
						retry={() => void saveProfile()}
					/>
					<a class="key key--wide" href="/">
						Zu Jetzt
					</a>
				</section>
			) : (
				<ol class="steps">
					<li class="step">
						<h2 class="step__title">Verlauf bei Spotify anfordern</h2>
						<p>
							Auf spotify.com unter Konto → Datenschutz den „erweiterten Streamingverlauf“
							anfordern. Spotify schickt dir die Dateien per Mail, das kann bis zu 30 Tage dauern.
						</p>
					</li>
					<li class="step">
						<h2 class="step__title">Dateien auswählen</h2>
						<p>
							Alle Dateien „Streaming_History_Audio_…json“ auf einmal. Sie werden hier im Browser
							gelesen. Zu true-shuffle geht nur, wie oft du welchen Song gehört oder früh
							übersprungen hast und wann zuletzt.
						</p>
						{picking ? (
							<label class={`key file-key${phase === "ready" ? "" : " key--lit"}`}>
								<input
									class="file-key__input"
									type="file"
									accept="application/json,.json"
									multiple
									disabled={phase === "reading"}
									onChange={(e) => void read(e.currentTarget.files)}
								/>
								{phase === "reading"
									? "Wird gelesen …"
									: phase === "ready"
										? "Andere Dateien wählen"
										: "Dateien auswählen"}
							</label>
						) : null}
						{hist.liveSince ? (
							<p class="hint">
								Für die Import-Gewichtung zählen nur Wiedergaben vor dem {moment(hist.liveSince)}.
								Diesen Zeitpunkt hat true-shuffle bei deiner ersten Anmeldung festgelegt. Spätere
								Wiedergaben aus deinen Dateien bleiben unberücksichtigt; true-shuffle hat sie
								möglicherweise nicht selbst erfasst.
							</p>
						) : null}
					</li>
					<li class="step">
						<h2 class="step__title">Prüfen und übernehmen</h2>
						{effects && (phase === "ready" || phase === "upload") ? (
							<>
								<EffectList e={effects} done={false} />
								{profileEnabled && listens ? (
									<p class="hint">
										Hörprofil: {num(listens.plays)} Mal gehört, {date(listens.from)} bis{" "}
										{date(listens.to)}
									</p>
								) : null}
								{!profileEnabled && phase === "ready" ? (
									<div class="notice notice--warn">
										<p>
											<Info aria-hidden="true" size={18} />{" "}
											{hist.importedTracks > 0
												? "Die neuen Song-Summen ersetzen den bisherigen Import. Frühere Einzelwiedergaben bleiben gespeichert, zählen aber auch nach dem Wiedereinschalten nicht mehr. Die bisherige Genreschätzung wird entfernt."
												: "Übernommen werden nur Song-Summen, keine einzelnen Wiedergaben. Das Hörprofil bleibt ausgeschaltet."}
										</p>
										<label class="check">
											<input
												type="checkbox"
												checked={confirmed}
												onChange={(event) => setConfirmed(event.currentTarget.checked)}
											/>
											{hist.importedTracks > 0
												? "Nur Song-Summen übernehmen und bisherigen Import ersetzen"
												: "Nur Song-Summen übernehmen"}
										</label>
									</div>
								) : null}
								{phase === "upload" ? (
									<div class="import-progress">
										<progress max={Math.max(1, rows.length)} value={sent} aria-label="Übernahme" />
										<p class="hint" role="status">
											Wird übernommen: {num(sent)} von {num(rows.length)} Songs
										</p>
									</div>
								) : (
									<button
										type="button"
										class="key key--lit key--wide"
										disabled={!profileEnabled && !confirmed}
										onClick={() => void upload()}
									>
										Übernehmen
									</button>
								)}
							</>
						) : (
							<p class="muted">
								Hier steht dann, was sich durch deinen Verlauf ändert, bevor du ihn übernimmst.
							</p>
						)}
					</li>
				</ol>
			)}
			{err ? (
				<p class="notice notice--error" role="alert">
					{err}
				</p>
			) : null}
		</div>
	);
}

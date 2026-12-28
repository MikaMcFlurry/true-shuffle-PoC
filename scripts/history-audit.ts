// Local, read-only reconciliation of true-shuffle's Verlauf against your Spotify
// extended streaming history. Runs ONLY on your own computer; it sends nothing
// anywhere and changes nothing in true-shuffle.
//
//   node scripts/history-audit.ts <true-shuffle-plays.json> <Spotify folder or files...> [--cases <local-file.json>]
//
// <true-shuffle-plays.json>: from Mehr → „Verlauf für den Abgleich herunterladen“
//   (GET /api/history/export while signed in). Versions 1 (1.4.2), 2 (with the
//   song's length) and 3 (with the write path of newer rows) are read.
// Spotify: the folder of your "Extended streaming history" download, or the
//   Streaming_History_Audio_*.json files themselves.
//
// Output on screen: anonymous counts, known category names and month-level
// coverage only (no songs, no ids, no exact times; device/IP/user fields of the
// Spotify files are parsed with the file but never used or printed). This
// summary is meant to be shareable for debugging; check it before you share it.
// Errors are fixed sentences with a file's number: never its name, its path or
// a piece of it. If any input cannot be read in full there is no result at all.
// With --cases, a per-case list WITH song ids is written to a NEW file you name
// (never overwriting one): keep it on your machine, do not paste it anywhere.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AppPlay,
	auditHistory,
	PLAY_ORIGINS,
	type PlayOrigin,
	parseTs,
	type SpotifyEntry,
	trackId as songOf,
} from "../src/core/history-audit.ts";

/** Ends the run with a fixed sentence; nothing of the input is ever in it. */
class Refused extends Error {}
const refuse = (message: string): never => {
	throw new Refused(message);
};

/** Read and parse. System and JSON errors quote paths and content: dropped. */
function readJson(path: string, what: string): unknown {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return refuse(`${what} lässt sich nicht lesen. Kein Abgleich.`);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return refuse(`${what} ist kein vollständiges JSON. Kein Abgleich.`);
	}
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const textOrNull = (v: unknown): v is string | null => v === null || typeof v === "string";

function readExport(path: string): { rows: AppPlay[]; version: number } {
	const data = readJson(path, "Die true-shuffle-Datei") as {
		schema?: unknown;
		rows?: unknown;
	} | null;
	const version = [1, 2, 3].find((v) => data?.schema === `ts-plays-export/${v}`);
	const raw = data?.rows;
	if (!version || !Array.isArray(raw))
		return refuse("Die true-shuffle-Datei ist kein Export „ts-plays-export/1“, „/2“ oder „/3“.");
	if (raw.length === 0)
		return refuse("Der true-shuffle-Export enthält keine Zeilen. Kein Abgleich.");
	const rows: AppPlay[] = [];
	const keys = new Set<string>();
	let odd = 0;
	let twice = 0;
	for (const r of raw as unknown[]) {
		// v1: 5 fields, v2: + length, v3: + write path.
		if (!Array.isArray(r) || r.length !== version + 4) {
			odd++;
			continue;
		}
		const [at, trackId, context, station, ignored, duration = null, origin = null] = r as unknown[];
		if (
			!isInt(at) ||
			at < 0 ||
			at > 8.64e15 ||
			typeof trackId !== "string" ||
			!/^[A-Za-z0-9]{22}$/.test(trackId) ||
			!textOrNull(context) ||
			!(station === null || isInt(station)) ||
			(ignored !== 0 && ignored !== 1) ||
			// null = unknown. A length of zero, below it or beyond any number is a
			// broken row, not an unknown one ("1e999" is Infinity to JSON.parse).
			!(
				duration === null ||
				// Whole milliseconds, as the export writes them (hub: safe integer > 0).
				(isInt(duration) && duration > 0)
			) ||
			!(origin === null || PLAY_ORIGINS.includes(origin as PlayOrigin))
		) {
			odd++;
			continue;
		}
		// Time and song are the table's key: twice means a file put together by hand.
		const key = `${at}|${trackId}`;
		if (keys.has(key)) twice++;
		keys.add(key);
		rows.push({
			at,
			trackId,
			context,
			station,
			ignored,
			durationMs: duration as number | null,
			origin: origin as PlayOrigin | null,
		});
	}
	if (odd > 0)
		return refuse(
			`Der true-shuffle-Export hat ${odd} Zeilen in unerwarteter Form. Kein Abgleich, bitte neu herunterladen.`,
		);
	if (twice > 0)
		return refuse(
			`Der true-shuffle-Export hat ${twice} Zeilen mit doppeltem Schlüssel (Zeit und Song). Kein Abgleich, bitte neu herunterladen.`,
		);
	return { rows, version };
}

/**
 * One entry, or null when a field the comparison rests on is broken: the time,
 * ms_played, or a URI that is neither a song's nor another Spotify one. No URI
 * at all is fine (podcasts, audiobooks): such entries are counted, never matched.
 * Only these fields are taken; username, ip, platform, conn_country, names are never read.
 */
function pick(raw: unknown): SpotifyEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const e = raw as Record<string, unknown>;
	const text = (v: unknown) => (typeof v === "string" ? v : null);
	const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
	if (typeof e.ts !== "string" || parseTs(e.ts).time === null) return null;
	// Whole milliseconds, never below zero: 1e38 or 0.5 is no play time.
	if (!isInt(e.ms_played) || e.ms_played < 0) return null;
	const uri = e.spotify_track_uri ?? null;
	if (uri !== null) {
		if (typeof uri !== "string") return null;
		if (uri !== "" && !songOf(uri) && !/^spotify:(?!track:)[a-z]+:./.test(uri)) return null;
	}
	return {
		ts: e.ts,
		ms_played: e.ms_played,
		spotify_track_uri: uri,
		reason_start: text(e.reason_start),
		reason_end: text(e.reason_end),
		skipped: flag(e.skipped),
		shuffle: flag(e.shuffle),
		offline: flag(e.offline),
		incognito_mode: flag(e.incognito_mode),
	};
}

function readSpotify(paths: readonly string[]): { entries: SpotifyEntry[]; files: number } {
	const files: string[] = [];
	for (const [i, p] of paths.entries())
		try {
			if (statSync(p).isDirectory()) {
				for (const f of readdirSync(p).sort())
					if (/^Streaming_History_Audio_.*\.json$/.test(f)) files.push(join(p, f));
			} else files.push(p);
		} catch {
			refuse(`Spotify-Angabe ${i + 1} von ${paths.length} lässt sich nicht lesen. Kein Abgleich.`);
		}
	if (files.length === 0)
		refuse("Keine Spotify-Dateien „Streaming_History_Audio_*.json“ gefunden. Kein Abgleich.");
	const entries: SpotifyEntry[] = [];
	let usable = 0;
	for (const [i, f] of files.entries()) {
		const what = `Spotify-Datei ${i + 1} von ${files.length}`;
		const data = readJson(f, what);
		if (!Array.isArray(data)) return refuse(`${what} ist keine Liste. Kein Abgleich.`);
		let odd = 0;
		for (const raw of data as unknown[]) {
			const e = pick(raw);
			if (!e) {
				odd++;
				continue;
			}
			entries.push(e);
			if (songOf(e.spotify_track_uri) && parseTs(e.ts).utc) usable++;
		}
		if (odd > 0)
			refuse(
				`${what} hat ${odd} Einträge in unerwarteter Form (erwartet: erweiterter Streaming-Verlauf). Kein Abgleich.`,
			);
	}
	if (usable === 0)
		refuse("Die Spotify-Dateien enthalten keinen Song mit eindeutiger Zeit (UTC). Kein Abgleich.");
	return { entries, files: files.length };
}

function main(args: readonly string[]): void {
	const casesAt = args.indexOf("--cases");
	const casesFile = casesAt >= 0 ? args[casesAt + 1] : undefined;
	const [appFile, ...spotifyPaths] = args.filter(
		(_, i) => casesAt < 0 || (i !== casesAt && i !== casesAt + 1),
	);
	if (!appFile || spotifyPaths.length === 0 || (casesAt >= 0 && !casesFile))
		throw new Refused(
			"Aufruf: node scripts/history-audit.ts <true-shuffle-plays.json> <Spotify-Ordner oder Dateien…> [--cases <lokale-datei.json>]",
		);
	const app = readExport(appFile);
	const spotify = readSpotify(spotifyPaths);
	const { summary, cases } = auditHistory(app.rows, spotify.entries, {}, casesFile !== undefined);
	if (casesFile) {
		// Only a NEW file, readable by you alone: never overwrites the export or a Spotify file.
		try {
			writeFileSync(
				casesFile,
				JSON.stringify(
					{
						note: "NUR LOKAL: enthält Song-IDs. Nicht teilen, nicht hochladen, nicht in KI-Tools.",
						cases,
					},
					null,
					1,
				),
				{ flag: "wx", mode: 0o600 },
			);
		} catch {
			refuse(
				"Die Datei für die Einzelfälle gibt es schon oder sie lässt sich nicht anlegen. Nichts wurde überschrieben.",
			);
		}
		console.error("Einzelfälle (nur lokal) in die angegebene Datei geschrieben.");
	}
	if (app.version === 1)
		console.error(
			"Hinweis: Export v1 ohne Songlänge und ohne Herkunft. Stempel nach dem Songende werden großzügiger zugeordnet, und Zeilen ohne Treffer am Rand des Zeitraums lassen sich nicht sicher in „app_only“ und „outside_spotify_coverage“ trennen; ein neuer Export hat die Länge.",
		);
	else if (app.version === 2)
		console.error("Hinweis: Export v2 ohne Herkunft. Alle Schreibwege sind nur geschätzt.");
	if (summary.spotify.tsWithoutUtc > 0)
		console.error(
			`Hinweis: ${summary.spotify.tsWithoutUtc} Spotify-Einträge ohne Zeitzone sind gezählt, aber nicht zugeordnet. Der Abgleich ist dort unvollständig; Zeilen dazu können als „app_only“ erscheinen.`,
		);
	console.log(JSON.stringify({ ...summary, spotifyFiles: spotify.files }, null, 2));
}

try {
	main(process.argv.slice(2));
} catch (err) {
	console.error(
		err instanceof Refused ? err.message : "Unerwarteter Fehler beim Abgleich. Kein Ergebnis.",
	);
	process.exitCode = 2;
}

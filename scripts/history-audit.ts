// Local, read-only reconciliation of true-shuffle's Verlauf against your Spotify
// extended streaming history. Runs ONLY on your own computer; it sends nothing
// anywhere and changes nothing in true-shuffle.
//
//   node scripts/history-audit.ts <true-shuffle-plays.json> <Spotify folder or files...> [--cases <local-file.json>]
//
// <true-shuffle-plays.json>: from Mehr → „Verlauf für den Abgleich herunterladen“
//   (GET /api/history/export while signed in).
// Spotify: the folder of your "Extended streaming history" download, or the
//   Streaming_History_Audio_*.json files themselves.
//
// Output on screen: anonymous counts, known category names and month-level
// coverage only (no songs, no ids, no exact times; device/IP/user fields of the
// Spotify files are parsed with the file but never used or printed). This
// summary is meant to be shareable for debugging; check it before you share it.
// With --cases, a per-case list WITH song ids is written to a NEW file you name
// (never overwriting one): keep it on your machine, do not paste it anywhere.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type AppPlay, auditHistory, type SpotifyEntry } from "../src/core/history-audit.ts";

const args = process.argv.slice(2);
const casesAt = args.indexOf("--cases");
const casesFile = casesAt >= 0 ? args[casesAt + 1] : undefined;
const paths = args.filter((_, i) => casesAt < 0 || (i !== casesAt && i !== casesAt + 1));
const [appFile, ...spotifyPaths] = paths;
if (!appFile || spotifyPaths.length === 0) {
	console.error(
		"Aufruf: node scripts/history-audit.ts <true-shuffle-plays.json> <Spotify-Ordner oder Dateien…> [--cases <lokale-datei.json>]",
	);
	process.exit(2);
}

const app = JSON.parse(readFileSync(appFile, "utf8")) as {
	schema?: string;
	rows?: [number, string, string | null, number | null, number, (number | null)?][];
};
// v1 (1.4.2) has no song length: own counts of long songs then look app_only.
if (
	(app.schema !== "ts-plays-export/1" && app.schema !== "ts-plays-export/2") ||
	!Array.isArray(app.rows)
) {
	console.error("Die true-shuffle-Datei ist kein Export „ts-plays-export/1“ oder „/2“.");
	process.exit(2);
}
if (app.schema === "ts-plays-export/1")
	console.error(
		"Hinweis: Export v1 ohne Songlänge. Eigene Zählungen langer Songs erscheinen als „app_only“; ein neuer Export (ab 1.4.3) ordnet sie zu.",
	);
const appRows: AppPlay[] = app.rows.map(([at, trackId, context, station, ignored, durationMs]) => ({
	at,
	trackId,
	context,
	station,
	ignored: ignored === 1 ? 1 : 0,
	durationMs: typeof durationMs === "number" ? durationMs : null,
}));

const files: string[] = [];
for (const p of spotifyPaths) {
	if (statSync(p).isDirectory()) {
		for (const f of readdirSync(p).sort())
			if (/^Streaming_History_Audio_.*\.json$/.test(f)) files.push(join(p, f));
	} else files.push(p);
}
const pick = (e: Record<string, unknown>): SpotifyEntry => ({
	// Only these fields are taken; username, ip, platform, conn_country, names are never read.
	ts: String(e.ts ?? ""),
	ms_played: Number(e.ms_played ?? 0),
	spotify_track_uri: (e.spotify_track_uri as string | null | undefined) ?? null,
	reason_start: (e.reason_start as string | null | undefined) ?? null,
	reason_end: (e.reason_end as string | null | undefined) ?? null,
	skipped: (e.skipped as boolean | null | undefined) ?? null,
	shuffle: (e.shuffle as boolean | null | undefined) ?? null,
	offline: (e.offline as boolean | null | undefined) ?? null,
	incognito_mode: (e.incognito_mode as boolean | null | undefined) ?? null,
});
const entries: SpotifyEntry[] = [];
for (const f of files) {
	const data = JSON.parse(readFileSync(f, "utf8")) as unknown;
	if (!Array.isArray(data)) {
		console.error(`${basename(f)}: keine Liste, übersprungen.`);
		continue;
	}
	for (const e of data)
		if (e && typeof e === "object") entries.push(pick(e as Record<string, unknown>));
}

const { summary, cases } = auditHistory(appRows, entries, {}, casesFile !== undefined);
console.log(JSON.stringify({ ...summary, spotifyFiles: files.length }, null, 2));
if (casesFile) {
	// Only a NEW file, readable by you alone: never overwrites the export or a Spotify file.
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
	console.error(`Einzelfälle (nur lokal) in ${casesFile}`);
}

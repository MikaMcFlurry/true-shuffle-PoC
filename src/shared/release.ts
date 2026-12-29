/**
 * What this build is, said once for both halves: the page the listener
 * loaded (Mehr → Über, the "Was ist neu?" notice) and the Worker's health
 * answer. Both import this record, so a built page and a built Worker always
 * name the same release. The version is the package's own (package.json);
 * nothing here repeats it.
 */

import { version } from "../../package.json";

export interface Release {
	/** The package version this build was made from. */
	version: string;
	/** The day this release was put together (YYYY-MM-DD). */
	date: string;
	/** What changed for the listener: at most four short lines. */
	changes: readonly string[];
	/** A known limit that stays with this release, said plainly. */
	known: string | null;
}

/** A notice is short: never more changes than this. */
export const MAX_CHANGES = 4;
/** A change is one short line. */
export const MAX_CHANGE_LENGTH = 140;

export const RELEASE: Release = Object.freeze({
	version,
	date: "2026-12-29",
	changes: Object.freeze([
		"Beim Nachladen im Verlauf erscheint kein Eintrag mehr doppelt, auch bei schnellem Doppeltipp oder verspäteter Antwort.",
		"Steht ein Song mehrmals in derselben Minute im Verlauf, zeigt die Liste diese Einträge mit Sekunden.",
		"„Ältere laden“ bleibt, solange Älteres gespeichert ist; zeitgleiche Einträge an einer Seitengrenze fehlen nicht mehr.",
		"Einträge, die Spotify erneut oder in einer Antwort doppelt meldet, stehen nicht mehr doppelt im Verlauf.",
	]),

	known:
		"Schon gespeicherte doppelte Einträge bleiben im Verlauf stehen. Stempelt Spotify einen in der App gezählten Song über 10 Minuten nach der Zählung (sehr lange Songs, lange Pausen), steht er weiter zweimal da. Gast-Songs aus der App stehen weiter zweimal da, zählen aber nicht. Neu gestaltet ist vor allem Jetzt; die übrigen Seiten haben die neuen Schriften, Tasten und Farben, aber noch ihren alten Aufbau. Reihst du in Spotify von Hand einen späteren Song deiner Kassette ein, hält true-shuffle ihn für die Fortsetzung und rückt deine gespeicherte Stelle dorthin vor. „Nach diesem Song fortsetzen“ setzt nur fort, wenn Spotify den Song angehalten an seinem Ende zeigt, und das tut Spotify nicht immer. Nimmt Spotify beim Likes-Abgleich einen Probeversuch an und lehnt gleich danach wieder ab, kann die Likes-Playlist bis zum nächsten erfolgreichen Abgleich kürzer sein oder Songs doppelt enthalten.",
});

/** "1.2.3" as numbers; anything else (a pre-release, a word) is no version here. */
export function versionParts(v: unknown): [number, number, number] | null {
	if (typeof v !== "string") return null;
	const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(v);
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Whether `a` is a later version than `b`; false when either is no version. */
export function isLater(a: unknown, b: unknown): boolean {
	const x = versionParts(a);
	const y = versionParts(b);
	if (!x || !y) return false;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
	return false;
}

/** What is wrong with a release record (empty: nothing). */
export function releaseProblems(r: Release): string[] {
	const out: string[] = [];
	if (!versionParts(r.version)) out.push(`version "${r.version}" is not x.y.z`);
	const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(r.date);
	const day = d ? new Date(Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]))) : null;
	if (!day || day.toISOString().slice(0, 10) !== r.date) out.push(`date "${r.date}" is no day`);
	if (r.changes.length === 0 || r.changes.length > MAX_CHANGES)
		out.push(`${r.changes.length} changes (1 to ${MAX_CHANGES})`);
	for (const c of r.changes)
		if (!c.trim() || c.length > MAX_CHANGE_LENGTH) out.push(`change not one short line: "${c}"`);
	return out;
}

/** App-wide Worker configuration. No listener or persisted preference can override it. */
export const DEFAULT_SWITCHES = {
	ai: true,
	deezer_preview: true,
	external_discovery: true,
	remote: true,
	ha_resume: true,
	native_ma_bridge: true,
	profile_import_plays: true,
	favorite_heart: true,
};
export type Switches = typeof DEFAULT_SWITCHES;
export type Rule = keyof Switches;
export type Feature = Exclude<Rule, "favorite_heart">;

/** Optional COMPLIANCE entries, e.g. "ai=off, favorite_heart=off". Never echo raw configuration. */
export function switches(raw?: string): Switches {
	const result = { ...DEFAULT_SWITCHES };
	for (const entry of raw?.split(",") ?? []) {
		const [name, value, ...extra] = entry.split("=").map((part) => part.trim());
		if (name && Object.hasOwn(result, name) && !extra.length && (value === "on" || value === "off"))
			result[name as Rule] = value === "on";
	}
	return result;
}

// Topics for owner review. A switch is not a legal determination.
export const RULES: Record<Rule, { name: string; reason: string; reference: string }> = {
	ai: {
		name: "KI-Vorschläge und Genres",
		reason: "Für Vorschläge und Schätzungen gehen Musikdaten an eine KI.",
		reference: "Spotify Developer Policy · KI und maschinelles Lernen",
	},
	deezer_preview: {
		name: "Deezer-Hörproben",
		reason: "Die Hörprobe kommt von einem anderen Musikdienst.",
		reference: "Spotify Developer Policy · andere Streamingdienste",
	},
	external_discovery: {
		name: "Entdeckungen über Last.fm und Deezer",
		reason: "Die Suche übermittelt Künstlernamen an andere Dienste.",
		reference: "Spotify Developer Terms · Weitergabe von Spotify-Inhalten",
	},
	remote: {
		name: "Fernbedienung und Kurzbefehle",
		reason: "Kurzbefehle steuern die Wiedergabe außerhalb der App.",
		reference: "Spotify Developer Policy · Steuerung der Wiedergabe",
	},
	ha_resume: {
		name: "Fortsetzen über Home Assistant",
		reason: "Home Assistant kann die letzte Kassette auf einem Spotify-Gerät starten.",
		reference: "Spotify Developer Policy · Steuerung der Wiedergabe",
	},
	native_ma_bridge: {
		name: "Native Music-Assistant-Brücke",
		reason: "Music Assistant erhält die Warteschlange für die Wiedergabe.",
		reference: "Spotify Developer Policy · Integration mit anderen Diensten",
	},
	profile_import_plays: {
		name: "Hörprofil und einzelne Wiedergaben beim Import",
		reason: "Das Hörprofil wertet einzelne Wiedergaben aus.",
		reference: "Spotify Developer Policy · Analyse von Hörgewohnheiten",
	},
	favorite_heart: {
		name: "Herz auf Jetzt",
		reason: "Ohne Herz zeigt die Taste „Öfter spielen“. Die Bewertung gilt auf allen Kassetten.",
		reference: "Spotify Developer Policy · Abgrenzung von Spotify-Funktionen",
	},
};
export function disabledMessage(feature: Feature): string {
	const rule = RULES[feature];
	return `${rule.name} – ausgeschaltet. ${rule.reason} Deine Daten bleiben erhalten. Der App-Betreiber kann die Funktion wieder einschalten.`;
}

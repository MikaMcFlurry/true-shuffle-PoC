/** What the screens say while the operator has functions switched off. */
import { afterEach, expect, it } from "vitest";
import { ratingLine } from "../../src/client/history-ratings-text";
import { store } from "../../src/client/store";
import { discoverySources, heartOff, switchesLine } from "../../src/client/switch-text";
import type { AppState } from "../../src/shared/api";
import { DEFAULT_SWITCHES } from "../../src/shared/compliance";
import { PLAYLIST_REFUSED, PLAYLISTS_EMPTY, sourceNote } from "../../src/shared/source-notes";

const before = store.load;
afterEach(() => {
	store.load = before;
});
const heart = (on: boolean) => {
	const compliance = { ...DEFAULT_SWITCHES, favorite_heart: on };
	store.load = { kind: "ready", state: { compliance } as AppState } as typeof store.load;
};

it("joins the sources of discoveries as one clean list, whatever is switched off", () => {
	const own = "mehr von Künstlern, die du magst";
	const fresh = `${own}, ihre neuen Veröffentlichungen und Vorschläge von`;
	expect(discoverySources({ external: true, ai: true })).toBe(
		`${fresh} Last.fm, Deezer und einer KI`,
	);
	expect(discoverySources({ external: true, ai: false })).toBe(`${fresh} Last.fm und Deezer`);
	expect(discoverySources({ external: false, ai: true })).toBe(`${fresh} einer KI`);
	expect(discoverySources({ external: false, ai: false })).toBe(
		`${own}, und ihre neuen Veröffentlichungen`,
	);
});

it("sums up the switches in one line", () => {
	expect(switchesLine(DEFAULT_SWITCHES)).toBe("Alle 8 Funktionen freigegeben");
	expect(switchesLine({ ...DEFAULT_SWITCHES, ai: false, remote: false })).toBe(
		"2 von 8 Funktionen ausgeschaltet",
	);
});

it("names a good rating by what it does once the heart is off", () => {
	heart(true);
	expect(heartOff()).toBe(false);
	expect(ratingLine(1, null)).toBe("Favorit.");
	heart(false);
	expect(heartOff()).toBe(true);
	expect(ratingLine(1, null)).toBe("Wird öfter gespielt.");
});

it("says why a cassette cannot play, and nothing while it only prepares", () => {
	const s = { ready: false, importing: false };
	expect(sourceNote(s)).toBeNull();
	expect(sourceNote({ ...s, sourceDenied: true, importing: true })).toBe(PLAYLIST_REFUSED);
	expect(sourceNote({ ...s, sourceEmpty: true })).toBe(PLAYLISTS_EMPTY);
	expect(sourceNote({ ...s, sourceEmpty: true, importing: true })).toBeNull();
	expect(sourceNote({ ...s, ready: true, sourceDenied: true, sourceEmpty: true })).toBeNull();
});

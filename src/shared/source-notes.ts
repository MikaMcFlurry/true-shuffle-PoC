/** What is said when a cassette's own playlists cannot fill it — the same words in the app and on the server. */

export const PLAYLIST_REFUSED = "Spotify gibt diese Playlist für Apps nicht frei.";
export const PLAYLISTS_EMPTY = "Spotify hat für diese Kassette keine abspielbaren Songs geliefert.";
/** Where to change it, named as the section on the cassette's page is headed. */
export const PICK_ANOTHER = "Wähle unter „Playlists auf dieser Kassette“ eine andere.";

/** Why a cassette that cannot play never will without another playlist; null while it only prepares. */
export function sourceNote(s: {
	ready: boolean;
	importing: boolean;
	sourceDenied?: boolean;
	sourceEmpty?: boolean;
}): string | null {
	if (s.ready) return null;
	if (s.sourceDenied) return PLAYLIST_REFUSED;
	return s.sourceEmpty && !s.importing ? PLAYLISTS_EMPTY : null;
}

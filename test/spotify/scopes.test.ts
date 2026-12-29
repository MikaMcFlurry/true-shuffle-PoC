import { expect, it } from "vitest";
import { SPOTIFY_SCOPES_MINIMAL, SpotifyClient } from "../../src/worker/spotify/client";

it("requests the original scopes unless minimal login is explicitly enabled", () => {
	const login = (flag?: string) =>
		new URL(
			SpotifyClient.authorizeUrl(
				{ clientId: "test", accountsBase: "https://accounts.test", apiBase: "https://api.test" },
				"https://app.test/callback",
				"state",
				"challenge",
				flag,
			),
		).searchParams
			.get("scope")
			?.split(" ");
	const full =
		"user-read-private playlist-read-private playlist-read-collaborative playlist-modify-private playlist-modify-public user-library-read user-top-read user-read-recently-played user-read-playback-state user-read-currently-playing user-modify-playback-state".split(
			" ",
		);
	expect(login()).toEqual(full);
	expect(login("false")).toEqual(full);
	expect(login("true")).toEqual(
		full.filter(
			(s) =>
				!["playlist-modify-public", "user-top-read", "user-read-currently-playing"].includes(s),
		),
	);
	expect(login("true")).toEqual(SPOTIFY_SCOPES_MINIMAL);
});

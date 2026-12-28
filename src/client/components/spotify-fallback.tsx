/**
 * P3: the row always links to Spotify. When Deezer has no sample,
 * also offer playback on the named device after the listener
 * confirmed that it replaces what plays there.
 */

import { Play } from "lucide-preact";
import { useState } from "preact/hooks";
import type { HistoryEntry } from "../../shared/api";
import { api } from "../api";
import { store } from "../store";

export function SpotifyFallback({ t }: { t: HistoryEntry }) {
	const [asking, setAsking] = useState(false);
	const [busy, setBusy] = useState(false);
	const state = store.load.kind === "ready" ? store.load.state : null;
	const seen = state?.observed?.device ?? null;
	const device = seen?.id ? { id: seen.id, name: seen.name ?? "dem Gerät" } : null;
	const play = async () => {
		if (!device) return;
		setBusy(true);
		try {
			const r = await api.playFromHistory(t.id, t.playedAt, device.id);
			store.say(`„${t.name}“ läuft auf ${r.deviceName ?? device.name}.`, "info");
			setAsking(false);
			await store.refresh(true, true);
		} catch (e) {
			store.say(e instanceof Error ? e.message : String(e), "error");
		} finally {
			setBusy(false);
		}
	};
	if (!device) return null;
	return (
		<div class="spotify-fallback">
			{asking ? (
				<fieldset class="stack">
					<legend class="sr-only">In Spotify abspielen?</legend>
					<p>
						Spielt „{t.name}“ in Spotify auf <strong>{device.name}</strong>. Was dort gerade läuft,
						wird unterbrochen; deine TrueShuffle-Stelle bleibt gespeichert.
					</p>
					<div class="row-actions">
						<button type="button" class="key" disabled={busy} onClick={() => setAsking(false)}>
							Abbrechen
						</button>
						<button type="button" class="key key--lit" disabled={busy} onClick={() => void play()}>
							Auf {device.name} abspielen
						</button>
					</div>
				</fieldset>
			) : (
				<button type="button" class="key" onClick={() => setAsking(true)}>
					<Play size={18} aria-hidden="true" />
					In Spotify abspielen …
				</button>
			)}
		</div>
	);
}

/**
 * Home Assistant: „letzte Kassette fortsetzen“ (1.4.1).
 *
 * One narrow endpoint for one account. Home Assistant proves itself with a
 * Bearer key (`HA_RESUME_KEY`, a Worker secret, compared in constant time);
 * the account it acts for is fixed by the Worker (`HA_RESUME_ACCOUNT`), never
 * named by the request. Either one unset: the endpoint is off (503).
 *
 * The work itself happens in the listener's UserHub (`haResume`), in the same
 * lock and command line as „Fortsetzen“ in the app. Every answer is a fixed
 * German text chosen by code; nothing a provider wrote is passed on.
 */

import type { HaDeviceSelector, HaResumeCode, HaResumeResult } from "../hub/hub";

export const HA_RESUME_PATH = "/api/integrations/ha/resume";

/** Below this the key is treated as not set: a short key is a guessable key. */
const MIN_KEY_LENGTH = 32;

/** UserHub's answer shape (src/worker/userhub.ts), repeated so tests need no Workers runtime types. */
type RpcResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: { code: string; message: string; status: number } };

export interface HaResumeEnv {
	HA_RESUME_KEY?: string;
	HA_RESUME_ACCOUNT?: string;
}

export interface HaResumeHub {
	haResume(account: string, selector: HaDeviceSelector): Promise<unknown>;
}

export type HaResumeAnswer =
	| {
			ok: true;
			message: string;
			cassette: { id: number; name: string };
			position: Extract<HaResumeResult, { ok: true }>["position"];
			track: Extract<HaResumeResult, { ok: true }>["track"];
			device: { id: string; name: string };
	  }
	| { ok: false; error: { code: string; message: string }; devices?: string[] };

type EdgeCode = "not_configured" | "unauthorized" | "bad_request" | "account" | "internal";

/** Status and fixed text per code; a code not listed here answers as `unknown`. */
const ANSWERS: Record<HaResumeCode | EdgeCode, [number, string]> = {
	not_configured: [503, "Die Home-Assistant-Anbindung ist nicht eingerichtet."],
	unauthorized: [401, "Kein gültiger Schlüssel für die Home-Assistant-Anbindung."],
	bad_request: [400, "Bitte genau eines angeben: device_name oder spotify_device_id."],
	account: [403, "Dieses Konto ist für die Home-Assistant-Anbindung nicht freigegeben."],
	internal: [500, "Interner Fehler – bitte gleich noch einmal versuchen."],
	not_connected: [
		409,
		"true-shuffle ist nicht mit Spotify verbunden. Bitte in der App neu anmelden.",
	],
	no_cassette: [
		409,
		"Es gibt noch keine Kassette zum Fortsetzen. Starte einmal eine Kassette in true-shuffle.",
	],
	finished: [
		409,
		"Die Kassette hat an der gespeicherten Stelle keinen Song mehr. Bitte in true-shuffle neu starten.",
	],
	device_not_found: [
		404,
		"Dieses Spotify-Gerät ist gerade nicht erreichbar. Spotify darauf öffnen oder den Namen prüfen.",
	],
	device_ambiguous: [
		409,
		"Der Gerätename passt auf mehrere Spotify-Geräte. Bitte genauer angeben.",
	],
	device_restricted: [409, "Dieses Spotify-Gerät nimmt keine Fernsteuerung an."],
	unconfirmed: [202, "Spotify hat den Start noch nicht bestätigt. true-shuffle prüft den Zustand."],
	premium: [409, "Spotify erlaubt das Starten nur mit Premium."],
	no_device: [
		404,
		"Dieses Spotify-Gerät ist gerade nicht erreichbar. Spotify darauf öffnen oder den Namen prüfen.",
	],
	restricted: [409, "Dieses Spotify-Gerät nimmt keine Fernsteuerung an."],
	not_ready: [409, "Diese Kassette wird noch vorbereitet. Bitte gleich noch einmal versuchen."],
	empty: [409, "Diese Kassette hat keine abspielbaren Songs."],
	rate: [429, "Spotify bremst gerade – bitte gleich noch einmal versuchen."],
	quota: [429, "Spotify-Kontingent aufgebraucht – bitte später erneut versuchen."],
	auth: [409, "Die Spotify-Anmeldung ist abgelaufen. Bitte in true-shuffle neu verbinden."],
	unknown: [502, "Das hat nicht geklappt. Bitte gleich noch einmal versuchen."],
};

function refuse(code: string, devices?: string[]): { status: number; body: HaResumeAnswer } {
	const known = (code in ANSWERS ? code : "unknown") as keyof typeof ANSWERS;
	const [status, message] = ANSWERS[known];
	return {
		status,
		body: { ok: false, error: { code: known, message }, ...(devices ? { devices } : {}) },
	};
}

/** Equal strings, decided without an early exit on the first differing byte. */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(given)),
		crypto.subtle.digest("SHA-256", enc.encode(expected)),
	]);
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	let diff = x.length ^ y.length;
	for (let i = 0; i < x.length; i++) diff |= x[i]! ^ (y[i] ?? 0);
	return diff === 0;
}

/** `{device_name}` or `{spotify_device_id}`, exactly one, a short non-empty text. */
export function parseHaSelector(body: unknown): HaDeviceSelector | null {
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const o = body as Record<string, unknown>;
	const text = (v: unknown) =>
		typeof v === "string" && v.trim().length > 0 && v.length <= 200 ? v : null;
	const name = o.device_name === undefined ? undefined : text(o.device_name);
	const id = o.spotify_device_id === undefined ? undefined : text(o.spotify_device_id);
	if (name === null || id === null) return null;
	if (name !== undefined && id === undefined) return { name };
	if (id !== undefined && name === undefined) return { id };
	return null;
}

const num = (n: number) => n.toLocaleString("de-DE");

/** One sentence for a speaker or a notification. */
export function haResumeMessage(r: Extract<HaResumeResult, { ok: true }>): string {
	const where =
		r.position.song !== null && r.position.of !== null
			? ` bei Song ${num(r.position.song)} von ${num(r.position.of)} (${r.position.round}. Durchgang)`
			: "";
	const song = r.track.title
		? `, „${r.track.title}“${r.track.artists.length ? ` von ${r.track.artists.join(", ")}` : ""}`
		: "";
	return `„${r.cassette.name}“ läuft weiter auf „${r.device.name}“${where}${song}.`;
}

/**
 * The whole endpoint without the HTTP framework: the route hands in the
 * Authorization header, the parsed body (or `undefined` when it was not
 * JSON), the bound hub and the allowlist.
 */
export async function handleHaResume(input: {
	env: HaResumeEnv;
	authorization: string | undefined;
	body: unknown;
	allowed: (account: string) => boolean;
	hubFor: (account: string) => HaResumeHub;
}): Promise<{ status: number; body: HaResumeAnswer }> {
	const key = input.env.HA_RESUME_KEY ?? "";
	const account = (input.env.HA_RESUME_ACCOUNT ?? "").trim();
	if (key.length < MIN_KEY_LENGTH || !account) return refuse("not_configured");
	const m = /^Bearer\s+(\S+)$/i.exec(input.authorization ?? "");
	if (!(await sameSecret(m?.[1] ?? "", key)) || !m) return refuse("unauthorized");
	if (!input.allowed(account)) return refuse("account");
	const selector = parseHaSelector(input.body);
	if (!selector) return refuse("bad_request");
	const r = (await input.hubFor(account).haResume(account, selector)) as RpcResult<HaResumeResult>;
	if (!r.ok) return refuse(r.error.code);
	const v = r.value;
	if (!v.ok) return refuse(v.code, v.devices);
	return {
		status: 200,
		body: {
			ok: true,
			message: haResumeMessage(v),
			cassette: v.cassette,
			position: v.position,
			track: v.track,
			device: v.device,
		},
	};
}

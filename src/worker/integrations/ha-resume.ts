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

import {
	HA_RESUME_BUDGET_MS,
	type HaDeviceSelector,
	type HaResumeCode,
	type HaResumeResult,
} from "../hub/hub";

export const HA_RESUME_PATH = "/api/integrations/ha/resume";

/** Below this the key is treated as not set: a short key is a guessable key. */
const MIN_KEY_LENGTH = 32;

/** `{"device_name": …}` fits many times over; more is read no further. */
export const HA_BODY_LIMIT = 1024;

/** Fixed text when the body could not be read at all (connection broke, stream failed). */
export const HA_UNREADABLE_MESSAGE = "Die Anfrage konnte nicht gelesen werden.";

/** The request body, read only after the key was proven. */
export type HaBody =
	| { ok: true; value: unknown }
	| { ok: false; reason: "too_large" | "invalid" | "unreadable" };

/** UserHub's answer shape (src/worker/userhub.ts), repeated so tests need no Workers runtime types. */
type RpcResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: { code: string; message: string; status: number } };

export interface HaResumeEnv {
	HA_RESUME_KEY?: string;
	HA_RESUME_ACCOUNT?: string;
}

export interface HaResumeHub {
	haResume(account: string, selector: HaDeviceSelector, budgetMs: number): Promise<unknown>;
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

type EdgeCode =
	| "not_configured"
	| "unauthorized"
	| "bad_request"
	| "too_large"
	| "account"
	| "internal";

/** Status and fixed text per code; a code not listed here answers as `unknown`. */
const ANSWERS: Record<HaResumeCode | EdgeCode, [number, string]> = {
	not_configured: [503, "Die Home-Assistant-Anbindung ist nicht eingerichtet."],
	unauthorized: [401, "Kein gültiger Schlüssel für die Home-Assistant-Anbindung."],
	bad_request: [400, "Bitte genau eines angeben: device_name oder spotify_device_id."],
	too_large: [413, "Die Anfrage ist zu groß."],
	busy: [
		503,
		"true-shuffle ist gerade beschäftigt. Es wurde nichts gestartet – bitte gleich noch einmal versuchen.",
	],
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

/** Cloudflare's Web Crypto extension; the Node test types do not list it. */
type WorkersSubtle = SubtleCrypto & {
	timingSafeEqual(a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView): boolean;
};

/**
 * Equal strings, decided by the runtime's constant-time comparison
 * (Cloudflare Web Crypto `crypto.subtle.timingSafeEqual`). Both sides are
 * hashed first: equal lengths, so the length of the key leaks nothing either.
 */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(given)),
		crypto.subtle.digest("SHA-256", enc.encode(expected)),
	]);
	return (crypto.subtle as WorkersSubtle).timingSafeEqual(a, b);
}

/** JSON from a request body of at most `limit` bytes; past it, reading stops. */
export async function readHaBody(req: Request, limit = HA_BODY_LIMIT): Promise<HaBody> {
	const declared = Number(req.headers.get("content-length") ?? Number.NaN);
	if (Number.isFinite(declared) && declared > limit) return { ok: false, reason: "too_large" };
	if (!req.body) return { ok: false, reason: "invalid" };
	const parts: Uint8Array[] = [];
	let size = 0;
	try {
		const reader = req.body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) {
				// Answer 413 now; the rest of the stream is dropped in the background.
				reader.cancel().catch(() => undefined);
				return { ok: false, reason: "too_large" };
			}
			parts.push(value);
		}
	} catch {
		// The connection broke or the stream failed: a defined 400, never a 500.
		return { ok: false, reason: "unreadable" };
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const p of parts) {
		bytes.set(p, at);
		at += p.byteLength;
	}
	try {
		return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
	} catch {
		return { ok: false, reason: "invalid" };
	}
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
 * Authorization header, a reader for the body (called only after the key and
 * the account passed), the bound hub and the allowlist.
 */
export async function handleHaResume(input: {
	env: HaResumeEnv;
	authorization: string | undefined;
	readBody: () => Promise<HaBody>;
	allowed: (account: string) => boolean;
	hubFor: (account: string) => HaResumeHub;
}): Promise<{ status: number; body: HaResumeAnswer }> {
	const key = input.env.HA_RESUME_KEY ?? "";
	const account = (input.env.HA_RESUME_ACCOUNT ?? "").trim();
	if (key.length < MIN_KEY_LENGTH || !account) return refuse("not_configured");
	const m = /^Bearer\s+(\S+)$/i.exec(input.authorization ?? "");
	if (!(await sameSecret(m?.[1] ?? "", key)) || !m) return refuse("unauthorized");
	if (!input.allowed(account)) return refuse("account");
	let body: HaBody;
	try {
		body = await input.readBody();
	} catch {
		body = { ok: false, reason: "unreadable" };
	}
	if (!body.ok && body.reason === "too_large") return refuse("too_large");
	if (!body.ok && body.reason === "unreadable")
		return {
			status: 400,
			body: { ok: false, error: { code: "bad_request", message: HA_UNREADABLE_MESSAGE } },
		};
	const selector = parseHaSelector(body.ok ? body.value : undefined);
	if (!selector) return refuse("bad_request");
	const r = (await input
		.hubFor(account)
		.haResume(account, selector, HA_RESUME_BUDGET_MS)) as RpcResult<HaResumeResult>;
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

/**
 * The Worker: sign-in with Spotify, a small JSON API in front of each
 * listener's UserHub, and the cron safety net. Static client assets are
 * served by Workers Static Assets and never reach this code.
 */

import { Hono, type MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { HistoryRow } from "../core/history";
import type { StationRules } from "../core/types";
import type { ObservedTarget, RemoteAction, RemoteKeyView, StationSource } from "../shared/api";
import { disabledMessage, type Feature, switches } from "../shared/compliance";
import { RELEASE } from "../shared/release";
import { type Env, endpoints } from "./env";
import type { Occurrence } from "./hub/hub";
import { HA_RESUME_PATH, handleHaResume, readHaBody } from "./integrations/ha-resume";
import { Keys, randomToken, sha256b64url } from "./lib/crypto";
import { readRemoteKey, remoteKeyFor } from "./lib/remote-key";
import {
	isStorageFull,
	isStorageLimit,
	STORAGE_FULL_CODE,
	STORAGE_LIMIT_CODE,
	storageFullMessage,
	storageLimitMessage,
} from "./lib/storage-limit";
import { RequestBudget, SpotifyClient, SpotifyError, type SpotifyTokens } from "./spotify/client";
import { boundedSpotifyRpc } from "./spotify/rpc";
import type { RpcResult, UserHub } from "./userhub";

export { Registry } from "./registry";
export { UserHub } from "./userhub";

const SESSION_COOKIE = "ts_session";
const OAUTH_COOKIE = "ts_oauth";
const SESSION_DAYS = 180;

type Vars = { uid: string; epoch: number; hub: DurableObjectStub<UserHub> };
type AppEnv = { Bindings: Env; Variables: Vars };
const app = new Hono<AppEnv>();

function requireFeature(feature: Feature): MiddlewareHandler<AppEnv> {
	return async (c, next) => {
		if (switches(c.env.COMPLIANCE)[feature]) return next();
		const why = disabledMessage(feature);
		return c.json({ off: feature, why, error: { code: "feature_off", message: why } }, 423, {
			"cache-control": "no-store",
		});
	};
}
app.use("/remote/*", requireFeature("remote"));
app.use(HA_RESUME_PATH, requireFeature("ha_resume"));

function origin(c: { req: { url: string }; env: Env }): string {
	return c.env.PUBLIC_URL?.replace(/\/$/, "") || new URL(c.req.url).origin;
}

function secure(c: { req: { url: string } }): boolean {
	return new URL(c.req.url).protocol === "https:";
}

function configured(env: Env): string | null {
	if (!env.SPOTIFY_CLIENT_ID) return "SPOTIFY_CLIENT_ID fehlt";
	if (!env.APP_SECRET || env.APP_SECRET.length < 32)
		return "APP_SECRET fehlt oder ist zu kurz (mind. 32 Zeichen)";
	return null;
}

/** The signed session cookie: who, until when, which sign-in generation. */
async function readSession(c: {
	env: Env;
	req: { raw: Request };
}): Promise<{ uid: string; epoch: number } | null> {
	const signed = getCookie(c as never, SESSION_COOKIE);
	const payload = signed ? await new Keys(c.env.APP_SECRET!).verify(signed) : null;
	const [uid, exp, epoch] = payload?.split("|") ?? [];
	if (!uid || !(Number(exp) >= Date.now()) || !Number.isInteger(Number(epoch))) return null;
	// Taken off the list: signed out at once, not when the cookie runs out.
	if (!allowed(c.env, uid)) return null;
	return { uid, epoch: Number(epoch) };
}

/** `ALLOWED_SPOTIFY_IDS`, if set, names everyone who may use this true-shuffle. */
function allowed(env: Env, uid: string): boolean {
	const allow = (env.ALLOWED_SPOTIFY_IDS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return allow.length === 0 || allow.includes(uid);
}

function hubFor(env: Env, uid: string): DurableObjectStub<UserHub> {
	return env.USER_HUB.get(env.USER_HUB.idFromName(uid));
}

// ---------------------------------------------------------------------------
// Sign-in with Spotify (Authorization Code + PKCE)
// ---------------------------------------------------------------------------

app.get("/auth/login", async (c) => {
	const missing = configured(c.env);
	if (missing) return c.redirect(`/?setup=${encodeURIComponent(missing)}`);
	const keys = new Keys(c.env.APP_SECRET!);
	const state = randomToken(16);
	const verifier = randomToken(48);
	const challenge = await sha256b64url(verifier);
	const exp = Date.now() + 10 * 60_000;
	setCookie(c, OAUTH_COOKIE, await keys.sign(`${state}.${verifier}.${exp}`), {
		httpOnly: true,
		secure: secure(c),
		sameSite: "Lax",
		path: "/auth",
		maxAge: 600,
	});
	const redirectUri = `${origin(c)}/auth/callback`;
	return c.redirect(
		SpotifyClient.authorizeUrl(
			endpoints(c.env),
			redirectUri,
			state,
			challenge,
			c.env.SPOTIFY_MINIMAL_SCOPES,
		),
	);
});

app.get("/auth/callback", async (c) => {
	const missing = configured(c.env);
	if (missing) return c.redirect(`/?setup=${encodeURIComponent(missing)}`);
	const keys = new Keys(c.env.APP_SECRET!);
	const url = new URL(c.req.url);
	if (url.searchParams.get("error")) return c.redirect("/?login=denied");
	const signed = getCookie(c, OAUTH_COOKIE);
	deleteCookie(c, OAUTH_COOKIE, { path: "/auth" });
	const payload = signed ? await keys.verify(signed) : null;
	const [state, verifier, exp] = payload?.split(".") ?? [];
	if (!state || !verifier || Number(exp) < Date.now() || state !== url.searchParams.get("state")) {
		return c.redirect("/?login=expired");
	}
	const code = url.searchParams.get("code");
	if (!code) return c.redirect("/?login=denied");
	const e = endpoints(c.env);
	const registry = c.env.REGISTRY.get(c.env.REGISTRY.idFromName("registry"));
	const flowKey = `@signin:${await sha256b64url(state)}`;
	const spotifyPolicy = {
		getCooldown: () => null,
		setCooldown: () => {},
		getOperationSnapshot: (operation: string) =>
			boundedSpotifyRpc(registry.spotifyOperationSnapshot(flowKey, operation)),
		setOperationCooldown: async (cooldown: import("./spotify/client").SpotifyCooldown) => {
			await boundedSpotifyRpc(registry.spotifyOperationBlocked(flowKey, cooldown));
		},
		finishOperation: (operation: string, revision: number) =>
			boundedSpotifyRpc(registry.finishSpotifyOperation(flowKey, operation, revision)),
		record: (metric: import("./spotify/client").SpotifyRequestMetric) =>
			boundedSpotifyRpc(registry.recordSpotifyUsage(flowKey, metric)),
	};
	let tokens: SpotifyTokens;
	try {
		tokens = await SpotifyClient.exchangeCode(
			e,
			(r) => fetch(r),
			code,
			`${origin(c)}/auth/callback`,
			verifier,
			Date.now(),
			spotifyPolicy,
		);
	} catch {
		return c.redirect("/?login=failed");
	}
	let held = tokens;
	const client = new SpotifyClient({
		endpoints: e,
		tokens: {
			get: async () => held,
			set: async (t) => {
				held = t;
			},
		},
		budget: new RequestBudget(5),
		fetch: (r) => fetch(r),
		now: () => Date.now(),
		policy: spotifyPolicy,
	});
	let me: Awaited<ReturnType<SpotifyClient["me"]>>;
	try {
		me = await client.me();
	} catch (err) {
		// Development Mode answers 403 for accounts not allowlisted in the dashboard.
		if (err instanceof SpotifyError && err.kind === "forbidden")
			return c.redirect("/?login=not_allowed");
		return c.redirect("/?login=failed");
	}
	if (!me?.id) return c.redirect("/?login=failed");
	if (!allowed(c.env, me.id)) return c.redirect("/?login=not_allowed");

	const hub = hubFor(c.env, me.id);
	const res = (await hub.attach(
		{ id: me.id, name: me.display_name || me.id, imageUrl: me.images?.[0]?.url ?? null },
		held,
	)) as RpcResult<number>;
	if (!res.ok) return c.redirect("/?login=failed");
	await c.env.REGISTRY.get(c.env.REGISTRY.idFromName("registry")).register(me.id);
	const sessionExp = Date.now() + SESSION_DAYS * 86_400_000;
	setCookie(c, SESSION_COOKIE, await keys.sign(`${me.id}|${sessionExp}|${res.value}`), {
		httpOnly: true,
		secure: secure(c),
		sameSite: "Lax",
		path: "/",
		maxAge: SESSION_DAYS * 86_400,
	});
	return c.redirect("/");
});

app.post("/auth/logout", async (c) => {
	if (c.req.header("x-ts") !== "1")
		return c.json({ error: { code: "csrf", message: "Ungültige Anfrage" } }, 403);
	// Ends every session of this listener, not just this browser's cookie.
	const session = configured(c.env) ? null : await readSession(c);
	if (session) await hubFor(c.env, session.uid).logout(session.epoch);
	deleteCookie(c, SESSION_COOKIE, { path: "/" });
	return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Remote: one POST per command, for Siri Shortcuts, a watch, a widget
// ---------------------------------------------------------------------------

const REMOTE_ACTIONS: readonly RemoteAction[] = ["like", "dislike", "skip"];

app.post("/remote/:action", async (c) => {
	// Plain text, so a Shortcut can speak or show the answer as it comes.
	const say = (text: string, status: ContentfulStatusCode) =>
		c.text(text, status, { "cache-control": "no-store" });
	const missing = configured(c.env);
	if (missing) return say(`true-shuffle ist nicht eingerichtet: ${missing}`, 503);
	const action = c.req.param("action") as RemoteAction;
	if (!REMOTE_ACTIONS.includes(action))
		return say("Unbekannter Befehl. Es gibt like, dislike und skip.", 404);
	const m = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
	const key = m ? await readRemoteKey(c.env.APP_SECRET!, m[1]!) : null;
	if (!key || !allowed(c.env, key.uid))
		return say(
			"Kein gültiger Schlüssel. Den Schlüssel gibt es in true-shuffle unter Menü, Fernbedienung.",
			401,
		);
	const r = (await hubFor(c.env, key.uid).remote(key.kid, action)) as RpcResult<string>;
	return r.ok ? say(r.value, 200) : say(r.error.message, r.error.status as ContentfulStatusCode);
});

app.all("/remote/*", (c) =>
	c.text("Befehle an true-shuffle kommen als POST.", 405, { "cache-control": "no-store" }),
);

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

app.get("/api/health", (c) =>
	c.json({
		ok: true,
		version: RELEASE.version,
		released: RELEASE.date,
		configured: configured(c.env) === null,
	}),
);

// ---------------------------------------------------------------------------
// Home Assistant: the last cassette, at its saved place (1.4.1)
// ---------------------------------------------------------------------------

app.post(HA_RESUME_PATH, async (c) => {
	const missing = configured(c.env);
	if (missing)
		return c.json(
			{
				ok: false,
				error: { code: "not_configured", message: "true-shuffle ist nicht eingerichtet." },
			},
			503,
			{ "cache-control": "no-store" },
		);
	const r = await handleHaResume({
		env: c.env,
		authorization: c.req.header("authorization"),
		// Read only after the key passed, and at most HA_BODY_LIMIT bytes of it.
		readBody: () => readHaBody(c.req.raw),
		allowed: (uid) => allowed(c.env, uid),
		hubFor: (uid) => hubFor(c.env, uid),
	});
	return c.json(r.body, r.status as ContentfulStatusCode, { "cache-control": "no-store" });
});

app.all(HA_RESUME_PATH, (c) =>
	c.json({ ok: false, error: { code: "method", message: "Bitte als POST senden." } }, 405, {
		"cache-control": "no-store",
	}),
);

app.use("/api/*", async (c, next) => {
	if (c.req.path === "/api/health") return next();
	// Home Assistant brings its own key (above), never a session cookie.
	if (c.req.path === HA_RESUME_PATH) return next();
	const missing = configured(c.env);
	if (missing) return c.json({ error: { code: "setup", message: missing } }, 503);
	// Mutations must carry a custom header: a cross-site form cannot set one.
	if (c.req.method !== "GET" && c.req.header("x-ts") !== "1") {
		return c.json({ error: { code: "csrf", message: "Ungültige Anfrage" } }, 403);
	}
	const session = await readSession(c);
	if (!session) {
		return c.json({ error: { code: "auth", message: "Bitte mit Spotify anmelden." } }, 401);
	}
	c.set("uid", session.uid);
	c.set("epoch", session.epoch);
	c.set("hub", hubFor(c.env, session.uid));
	return next();
});

app.use("/api/remote", requireFeature("remote"));
app.use("/api/native/*", requireFeature("native_ma_bridge"));
app.use("/api/history/preview", requireFeature("deezer_preview"));
app.use("/api/history/profile", requireFeature("profile_import_plays"));
app.use("/api/history/listens", requireFeature("profile_import_plays"));
app.use("/api/profile/*", requireFeature("profile_import_plays"));
app.use("/api/profile/genres", requireFeature("ai"));

async function unwrap<T>(
	c: { json: (b: unknown, s?: ContentfulStatusCode) => Response },
	p: Promise<unknown>,
): Promise<Response> {
	const r = (await p) as RpcResult<T>;
	if (r.ok) return c.json(r.value ?? { ok: true });
	return c.json(
		{ error: { code: r.error.code, message: r.error.message } },
		r.error.status as ContentfulStatusCode,
	);
}

async function body<T>(c: { req: { json: () => Promise<unknown> } }): Promise<T> {
	try {
		return (await c.req.json()) as T;
	} catch {
		return {} as T;
	}
}

app.get("/api/state", async (c) => {
	const r = (await c.var.hub.state(
		c.var.epoch,
		c.req.query("live") === "1",
		c.req.query("refresh") === "1",
	)) as RpcResult<{
		profile: { id: string };
	}>;
	if (r.ok && !r.value.profile.id) {
		// The account was deleted on another device.
		deleteCookie(c, SESSION_COOKIE, { path: "/" });
		return c.json({ error: { code: "auth", message: "Bitte mit Spotify anmelden." } }, 401);
	}
	return r.ok
		? c.json({ ...r.value, compliance: switches(c.env.COMPLIANCE) })
		: c.json({ error: r.error }, r.error.status as ContentfulStatusCode);
});

app.get("/api/playlists", (c) => unwrap(c, c.var.hub.playlists(c.var.epoch)));

app.post("/api/onboarding", async (c) => {
	const b = await body<{ playlistIds?: unknown }>(c);
	const ids = Array.isArray(b.playlistIds)
		? b.playlistIds.filter((x): x is string => typeof x === "string").slice(0, 100)
		: [];
	return unwrap(c, c.var.hub.onboard(c.var.epoch, ids));
});

function parseSources(v: unknown): StationSource[] | undefined {
	if (!Array.isArray(v)) return undefined;
	const out: StationSource[] = [];
	for (const s of v.slice(0, 50)) {
		const o = s as Record<string, unknown>;
		if (o?.type === "liked") out.push({ type: "liked" });
		else if (
			o?.type === "playlist" &&
			typeof o.id === "string" &&
			/^[A-Za-z0-9]{1,64}$/.test(o.id)
		) {
			out.push({ type: "playlist", id: o.id });
		}
	}
	return out;
}

app.post("/api/stations", async (c) => {
	const b = await body<{ name?: string; sources?: unknown; rules?: Partial<StationRules> }>(c);
	const sources = parseSources(b.sources) ?? [];
	if (sources.length === 0)
		return c.json(
			{ error: { code: "no_sources", message: "Wähle mindestens eine Playlist." } },
			400,
		);
	return unwrap(
		c,
		c.var.hub.createStation(c.var.epoch, {
			name: String(b.name ?? "Neuer Sender"),
			sources,
			rules: b.rules,
		}),
	);
});

app.patch("/api/stations/:id", async (c) => {
	const b = await body<{ name?: string; sources?: unknown; rules?: Partial<StationRules> }>(c);
	return unwrap(
		c,
		c.var.hub.updateStation(c.var.epoch, Number(c.req.param("id")), {
			name: typeof b.name === "string" ? b.name : undefined,
			rules: b.rules && typeof b.rules === "object" ? b.rules : undefined,
			sources: parseSources(b.sources),
		}),
	);
});

app.delete("/api/stations/:id", (c) =>
	unwrap(c, c.var.hub.deleteStation(c.var.epoch, Number(c.req.param("id")))),
);
app.get("/api/stations/:id", (c) =>
	unwrap(c, c.var.hub.stationDetail(c.var.epoch, Number(c.req.param("id")))),
);

app.post("/api/stations/:id/play", async (c) => {
	const b = await body<{ deviceId?: string; newQueue?: boolean; sessionId?: string }>(c);
	return unwrap(
		c,
		c.var.hub.play(
			c.var.epoch,
			Number(c.req.param("id")),
			typeof b.deviceId === "string" ? b.deviceId : null,
			{
				newQueue: b.newQueue === true,
				sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
			},
		),
	);
});

app.post("/api/player/:action", async (c) => {
	const expected = await body<{ sessionId?: string; entryId?: string; target?: unknown }>(c);
	const action = c.req.param("action");
	if (action !== "pause" && action !== "resume" && action !== "next") {
		return c.json({ error: { code: "bad_action", message: "Unbekannte Aktion" } }, 400);
	}
	// "Next" on an observed play (NP06): the target alone, never with a true-shuffle occurrence.
	if (expected && typeof expected === "object" && "target" in expected) {
		if (action !== "next" || Object.keys(expected).length !== 1) return c.json(BAD_TARGET, 400);
		const target = observedTarget(expected.target, c.var.uid);
		if (target === "bad") return c.json(BAD_TARGET, 400);
		if (target === "stale") return c.json(STALE_TARGET, 409);
		return unwrap(c, c.var.hub.observedNext(c.var.epoch, target));
	}
	return unwrap(
		c,
		c.var.hub.playerAction(c.var.epoch, action, {
			sessionId: typeof expected.sessionId === "string" ? expected.sessionId : undefined,
			entryId: typeof expected.entryId === "string" ? expected.entryId : undefined,
		}),
	);
});

app.get("/api/native/devices", (c) => unwrap(c, c.var.hub.nativeDevices(c.var.epoch, c.var.uid)));
app.post("/api/native/cancel", async (c) => {
	const b = await body<{ sessionId?: string; entryId?: string }>(c);
	return unwrap(
		c,
		c.var.hub.nativeCancel(c.var.epoch, {
			sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
			entryId: typeof b.entryId === "string" ? b.entryId : undefined,
		}),
	);
});
app.get("/api/native/state", (c) => unwrap(c, c.var.hub.nativeState(c.var.epoch, c.var.uid)));
app.post("/api/native/play", async (c) => {
	const b = await body<{
		stationId?: number;
		deviceId?: string;
		sessionId?: string;
		entryId?: string;
		orderRevision?: number;
		newQueue?: boolean;
	}>(c);
	if (!Number.isSafeInteger(b.stationId) || typeof b.deviceId !== "string")
		return c.json(
			{ error: { code: "bad_native", message: "Gerät und Warteschlange fehlen." } },
			400,
		);
	return unwrap(
		c,
		c.var.hub.nativePlay(c.var.epoch, c.var.uid, b.stationId!, b.deviceId, "resume", {
			sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
			entryId: typeof b.entryId === "string" ? b.entryId : undefined,
			orderRevision: typeof b.orderRevision === "number" ? b.orderRevision : undefined,
			newQueue: b.newQueue === true,
		}),
	);
});
app.post("/api/native/player", async (c) => {
	const b = await body<{
		stationId?: number;
		deviceId?: string;
		action?: string;
		sessionId?: string;
		entryId?: string;
		orderRevision?: number;
	}>(c);
	if (
		!Number.isSafeInteger(b.stationId) ||
		typeof b.deviceId !== "string" ||
		!["resume", "pause", "next"].includes(b.action ?? "")
	)
		return c.json({ error: { code: "bad_native", message: "Ungültiger Native Befehl." } }, 400);
	return unwrap(
		c,
		c.var.hub.nativePlay(
			c.var.epoch,
			c.var.uid,
			b.stationId!,
			b.deviceId,
			b.action as "resume" | "pause" | "next",
			{
				sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
				entryId: typeof b.entryId === "string" ? b.entryId : undefined,
				orderRevision: typeof b.orderRevision === "number" ? b.orderRevision : undefined,
			},
		),
	);
});
app.post("/api/spotify/availability-test", (c) =>
	unwrap(c, c.var.hub.testSpotifyAvailability(c.var.epoch)),
);
app.post("/api/spotify/retry", async (c) => {
	const b = await body<{ scope?: unknown }>(c);
	if (
		!b ||
		typeof b !== "object" ||
		Array.isArray(b) ||
		(b.scope !== undefined &&
			(typeof b.scope !== "string" ||
				!["artist-albums", "devices", "player", "history"].includes(b.scope)))
	)
		return c.json({ error: { code: "bad_request", message: "Unbekannte Spotify-Funktion." } }, 400);
	const scope = b.scope as "artist-albums" | "devices" | "player" | "history" | undefined;
	return unwrap(c, c.var.hub.retryQuota(c.var.epoch, scope));
});
app.get("/api/spotify/usage", (c) => unwrap(c, c.var.hub.spotifyUsage(c.var.epoch)));
app.get("/api/spotify/diagnostics", (c) => unwrap(c, c.var.hub.spotifyDiagnostics(c.var.epoch)));

app.get("/api/devices", (c) => unwrap(c, c.var.hub.devices(c.var.epoch)));

/**
 * The occurrence an answer from Home was given on (optional, CTO playback
 * boundary 2026-10-15): with it "Nie wieder" / "Eher nicht" may skip exactly
 * that one; without it the answer only rates. A malformed one is refused.
 */
function occurrence(v: unknown): Occurrence | null | "bad" {
	if (v === undefined || v === null) return null;
	const o = v as { sessionId?: unknown; entryId?: unknown };
	const ok = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 200;
	// A true-shuffle occurrence never carries an observed target's fields (NP06).
	if (typeof v === "object" && OBSERVED_KEYS.some((k) => k !== "trackId" && k in o)) return "bad";
	return typeof v === "object" && ok(o.sessionId) && ok(o.entryId)
		? { sessionId: o.sessionId as string, entryId: o.entryId as string }
		: "bad";
}

const OBSERVED_KEYS = [
	"kind",
	"account",
	"trackId",
	"deviceId",
	"observationId",
	"playId",
] as const;

/**
 * The observed play an answer or an external "next" names (NP06): exactly
 * these fields, nothing of a true-shuffle occurrence mixed in, the song of the
 * route where there is one. Another account's (a page left open over a change
 * of account) is stale. The hub checks everything else against a fresh look.
 */
function observedTarget(
	v: unknown,
	uid: string,
	trackId?: string,
): ObservedTarget | "bad" | "stale" {
	if (!v || typeof v !== "object" || Array.isArray(v)) return "bad";
	const o = v as Record<string, unknown>;
	const ok = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 200;
	if (
		Object.keys(o).length !== OBSERVED_KEYS.length ||
		!OBSERVED_KEYS.every((k) => k in o) ||
		o.kind !== "observed" ||
		!ok(o.account) ||
		typeof o.trackId !== "string" ||
		!/^[A-Za-z0-9]{22}$/.test(o.trackId) ||
		(trackId !== undefined && o.trackId !== trackId) ||
		(o.deviceId !== null && !ok(o.deviceId)) ||
		typeof o.observationId !== "string" ||
		!/^\d{1,16}$/.test(o.observationId) ||
		!ok(o.playId)
	)
		return "bad";
	if (o.account !== uid) return "stale";
	return {
		kind: "observed",
		account: o.account as string,
		trackId: o.trackId,
		deviceId: o.deviceId as string | null,
		observationId: o.observationId,
		playId: o.playId as string,
	};
}

const BAD_TARGET = { error: { code: "bad_request", message: "Ungültige Wiedergabe-Angabe" } };
const STALE_TARGET = {
	error: { code: "stale_target", message: "Die Ansicht ist veraltet. Bitte aktualisieren." },
};

app.post("/api/tracks/:id/thumb", async (c) => {
	const b = (await body<{ value?: number; expected?: unknown }>(c)) ?? {};
	const v = b.value === 1 ? 1 : b.value === -1 ? -1 : 0;
	const observed =
		!!b.expected && typeof b.expected === "object" && "kind" in (b.expected as object);
	const bound = observed
		? observedTarget(b.expected, c.var.uid, c.req.param("id"))
		: occurrence(b.expected);
	if (bound === "bad") return c.json(BAD_TARGET, 400);
	if (bound === "stale") return c.json(STALE_TARGET, 409);
	return unwrap(c, c.var.hub.thumb(c.var.epoch, c.req.param("id"), v, bound));
});

// A rating from the Verlauf with its receipt: asked again by the page's own
// id after a lost answer, and taken back exactly (see docs/HISTORY_RATINGS.md).
app.post("/api/history/ratings", async (c) => {
	const b = await body<Record<string, unknown>>(c);
	return unwrap(c, c.var.hub.rateFromHistory(c.var.epoch, b));
});
app.get("/api/history/ratings/:id", (c) => {
	const basis = c.req.query("basis");
	return unwrap(
		c,
		c.var.hub.historyRatingReceipt(
			c.var.epoch,
			c.req.param("id"),
			c.req.query("track"),
			basis === undefined ? undefined : Number(basis),
		),
	);
});
app.post("/api/history/ratings/:id/undo", (c) =>
	unwrap(c, c.var.hub.undoHistoryRating(c.var.epoch, c.req.param("id"))),
);

// The answer to a retest ("Nachprüfung"): keep true = "Gern wieder".
app.post("/api/tracks/:id/retest", async (c) => {
	const b = await body<{ keep?: unknown; expected?: unknown }>(c);
	if (typeof b.keep !== "boolean")
		return c.json({ error: { code: "bad_verdict", message: "Ungültige Antwort" } }, 400);
	const bound = occurrence(b.expected);
	if (bound === "bad")
		return c.json({ error: { code: "bad_request", message: "Ungültige Wiedergabe-Angabe" } }, 400);
	return unwrap(c, c.var.hub.retestVerdict(c.var.epoch, c.req.param("id"), b.keep, bound));
});

async function remoteView(
	c: { env: Env; var: Vars },
	k: { kid: string; createdAt: number; usedAt: number | null } | null,
): Promise<RemoteKeyView> {
	return k
		? {
				key: await remoteKeyFor(c.env.APP_SECRET!, c.var.uid, k.kid),
				createdAt: k.createdAt,
				usedAt: k.usedAt,
			}
		: { key: null, createdAt: null, usedAt: null };
}

app.get("/api/remote", async (c) => {
	const r = (await c.var.hub.remoteKey(c.var.epoch)) as RpcResult<{
		kid: string;
		createdAt: number;
		usedAt: number | null;
	} | null>;
	if (!r.ok) return c.json({ error: r.error }, r.error.status as ContentfulStatusCode);
	return c.json(await remoteView(c, r.value));
});

app.post("/api/remote", async (c) => {
	const r = (await c.var.hub.newRemoteKey(c.var.epoch)) as RpcResult<string>;
	if (!r.ok) return c.json({ error: r.error }, r.error.status as ContentfulStatusCode);
	return c.json(await remoteView(c, { kid: r.value, createdAt: Date.now(), usedAt: null }));
});

app.delete("/api/remote", (c) => unwrap(c, c.var.hub.dropRemoteKey(c.var.epoch)));

app.post("/api/guest", async (c) => {
	const b = await body<{ on?: boolean; hours?: number }>(c);
	return unwrap(
		c,
		c.var.hub.setGuest(
			c.var.epoch,
			b.on === true,
			typeof b.hours === "number" ? b.hours : undefined,
		),
	);
});

app.put("/api/guest/devices", async (c) => {
	const b = await body<{ devices?: { id: string; name: string }[] }>(c);
	return unwrap(
		c,
		c.var.hub.setGuestDevices(c.var.epoch, Array.isArray(b.devices) ? b.devices : []),
	);
});

app.post("/api/history/import", async (c) => {
	const b = await body<{
		rows?: unknown;
		part?: number;
		parts?: number;
		upload?: unknown;
		start?: unknown;
		confirmTotalsOnly?: unknown;
	}>(c);
	const rows = Array.isArray(b.rows) ? (b.rows as HistoryRow[]) : [];
	const part = Number(b.part ?? 0);
	const parts = Number(b.parts ?? 1);
	if (
		!Number.isInteger(part) ||
		!Number.isInteger(parts) ||
		part < 0 ||
		part >= parts ||
		parts > 200
	) {
		return c.json({ error: { code: "bad_import", message: "Ungültiger Import-Block" } }, 400);
	}
	return unwrap(
		c,
		c.var.hub.importHistory(
			c.var.epoch,
			rows,
			part,
			parts,
			b.upload,
			b.start,
			b.confirmTotalsOnly === true,
		),
	);
});

// Beginning an import on purpose: the first block names the epoch it began in.
app.post("/api/history/begin", (c) => unwrap(c, c.var.hub.startImport(c.var.epoch)));

// The listener's selection of the imported history (see core/import-selection).
app.get("/api/history/selection", (c) => unwrap(c, c.var.hub.historySelection(c.var.epoch)));

// A look under a draft selection: read-only.
app.post("/api/history/selection/preview", async (c) => {
	const b = await body<Record<string, unknown>>(c);
	return unwrap(
		c,
		c.var.hub.previewSelection(c.var.epoch, { enabled: b.enabled, rules: b.rules, query: b.query }),
	);
});

// Taking a selection over (also switching the import off or on again).
app.post("/api/history/selection", async (c) => {
	const b = await body<Record<string, unknown>>(c);
	return unwrap(
		c,
		c.var.hub.applySelection(c.var.epoch, {
			baseRevision: b.baseRevision,
			enabled: b.enabled,
			rules: b.rules,
			dataset: b.dataset,
		}),
	);
});

// Deleting the stored import: `dataset` names the one the listener confirmed.
app.post("/api/history/delete", async (c) => {
	const b = await body<{ dataset?: unknown }>(c);
	return unwrap(c, c.var.hub.deleteImport(c.var.epoch, b.dataset));
});

// Songs across the listener's own playlists: the count so far, and counting again.
app.get("/api/playlist-counts", (c) => unwrap(c, c.var.hub.playlistCounts(c.var.epoch)));
app.post("/api/playlist-counts", (c) => unwrap(c, c.var.hub.countPlaylists(c.var.epoch)));

app.get("/api/history/search", (c) => {
	const since = Number(c.req.query("since") ?? 0);
	return unwrap(c, c.var.hub.historySearch(c.var.epoch, Number.isFinite(since) ? since : 0));
});

// The listener's own plays as a download for the local reconciliation with
// their Spotify streaming history (scripts/history-audit.ts). Own account only,
// on a tap; nothing leaves the listener's device after that.
app.get("/api/history/export", async (c) => {
	const r = (await c.var.hub.historyExport(c.var.epoch)) as RpcResult<unknown>;
	if (!r.ok)
		return c.json(
			{ error: { code: r.error.code, message: r.error.message } },
			r.error.status as ContentfulStatusCode,
		);
	return c.json(r.value, 200, {
		"cache-control": "no-store",
		"content-disposition": 'attachment; filename="true-shuffle-plays.json"',
	});
});

app.get("/api/history", (c) => {
	// 1.4.4: a page with its own cursor and end signal; without v=2 the old
	// bare list, for an app still open from before the update.
	if (c.req.query("v") === "2") {
		// A cursor is both parts or none: a whole number of milliseconds and a song id.
		const rawAt = c.req.query("before");
		const id = c.req.query("beforeId");
		let cursor: { at: number; id: string } | undefined;
		if (rawAt !== undefined || id !== undefined) {
			const at = rawAt !== undefined && /^\d{1,16}$/.test(rawAt) ? Number(rawAt) : Number.NaN;
			if (!Number.isSafeInteger(at) || !id || id.length > 200)
				return c.json(
					{ error: { code: "bad_cursor", message: "Ungültige Stelle im Verlauf." } },
					400,
				);
			cursor = { at, id };
		}
		return unwrap(
			c,
			c.var.hub.historyPage(c.var.epoch, Number(c.req.query("limit") ?? 60), cursor),
		);
	}
	const before = c.req.query("before");
	return unwrap(
		c,
		c.var.hub.history(
			c.var.epoch,
			Number(c.req.query("limit") ?? 50),
			before ? Number(before) : undefined,
		),
	);
});

// A listening sample of one Verlauf row, on a tap only: the row's song and
// time, nothing else; the answer is Deezer's sample address or why there is
// none (docs/HISTORY_PREVIEW.md). Never sent to Spotify, never stored.
app.post("/api/history/preview", async (c) => {
	const b = await body<{ trackId?: unknown; playedAt?: unknown }>(c);
	const r = (await c.var.hub.historyPreview(
		c.var.epoch,
		b.trackId,
		b.playedAt,
	)) as RpcResult<unknown>;
	if (!r.ok)
		return c.json(
			{ error: { code: r.error.code, message: r.error.message } },
			r.error.status as ContentfulStatusCode,
		);
	return c.json(r.value, 200, { "cache-control": "no-store" });
});

app.post("/api/history/profile", async (c) => {
	const b = await body<{ profile?: unknown }>(c);
	return unwrap(c, c.var.hub.setImportedProfile(c.var.epoch, b.profile ?? null));
});

// Every play of an imported history for the Hörprofil, block by block (see core/listens).
app.post("/api/history/listens", async (c) => {
	const b = await body<Record<string, unknown>>(c);
	return unwrap(
		c,
		c.var.hub.importListens(c.var.epoch, {
			upload: b.upload,
			importId: b.importId,
			part: b.part,
			parts: b.parts,
			tracks: b.tracks,
			kind: b.kind,
			data: b.data,
		}),
	);
});

app.post("/api/profile/genres", (c) => unwrap(c, c.var.hub.estimateGenres(c.var.epoch)));

app.get("/api/profile", (c) => {
	// A period: from inclusive, to exclusive (ms); from left out = everything.
	const time = (v: string | undefined) => {
		const n = v ? Number(v) : Number.NaN;
		return Number.isFinite(n) && n >= 0 && n <= 8.64e15 ? Math.floor(n) : null;
	};
	return unwrap(
		c,
		c.var.hub.listeningProfile(c.var.epoch, (c.req.query("tz") ?? "UTC").slice(0, 64), {
			from: time(c.req.query("from")),
			to: time(c.req.query("to")),
			// The period it is compared with starts here (a calendar year: the year before).
			previousFrom: time(c.req.query("prev")),
		}),
	);
});

app.post("/api/sync", (c) => unwrap(c, c.var.hub.syncNow(c.var.epoch)));

app.post("/api/likes/sync", (c) => unwrap(c, c.var.hub.likesSync(c.var.epoch)));

app.post("/api/volume", async (c) => {
	const b = await body<{ deviceId?: unknown; step?: unknown }>(c);
	return unwrap(c, c.var.hub.changeVolume(c.var.epoch, { deviceId: b?.deviceId, step: b?.step }));
});

app.post("/api/history/play", async (c) => {
	const b = await body<{ trackId?: unknown; playedAt?: unknown; deviceId?: unknown }>(c);
	return unwrap(
		c,
		c.var.hub.playFromHistory(c.var.epoch, {
			trackId: b?.trackId,
			playedAt: b?.playedAt,
			deviceId: b?.deviceId,
		}),
	);
});

app.post("/api/continue-after", async (c) => {
	const b = await body<{ trackId?: unknown }>(c);
	return unwrap(c, c.var.hub.continueAfter(c.var.epoch, b?.trackId));
});
app.delete("/api/continue-after", (c) => unwrap(c, c.var.hub.cancelContinueAfter(c.var.epoch)));

app.delete("/api/account", async (c) => {
	const r = (await c.var.hub.deleteAccount(c.var.epoch)) as RpcResult<{ stuck: string[] }>;
	if (!r.ok) return c.json({ error: r.error }, r.error.status as ContentfulStatusCode);
	// Only a deletion that happened takes the account out of the cron's list.
	await c.env.REGISTRY.get(c.env.REGISTRY.idFromName("registry")).remove(c.var.uid);
	deleteCookie(c, SESSION_COOKIE, { path: "/" });
	return c.json(r.value);
});

app.notFound((c) => c.json({ error: { code: "not_found", message: "Nicht gefunden" } }, 404));
app.onError((err, c) => {
	console.error(err);
	// The Durable Object itself refused (its daily limit): say so, not "Interner Fehler".
	if (isStorageLimit(err))
		return c.json({ error: { code: STORAGE_LIMIT_CODE, message: storageLimitMessage() } }, 503);
	// Full or another storage limit: said as such, with no promised end.
	if (isStorageFull(err))
		return c.json({ error: { code: STORAGE_FULL_CODE, message: storageFullMessage() } }, 503);
	return c.json(
		{ error: { code: "internal", message: "Interner Fehler — bitte nochmal versuchen." } },
		500,
	);
});

export default {
	fetch: app.fetch,
	async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
		// Safety net: every listener's hub re-arms its own sync alarm if it lost it.
		// One taken off the allowlist stops working in the background, and one
		// put back on it starts again.
		const uids = await env.REGISTRY.get(env.REGISTRY.idFromName("registry")).list();
		ctx.waitUntil(
			Promise.allSettled(
				uids.map((uid) =>
					allowed(env, uid) ? hubFor(env, uid).allow() : hubFor(env, uid).suspend(),
				),
			),
		);
	},
} satisfies ExportedHandler<Env>;

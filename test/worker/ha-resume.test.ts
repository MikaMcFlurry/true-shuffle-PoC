/**
 * Home Assistant „letzte Kassette fortsetzen“ (1.4.1): the endpoint's edge
 * (src/worker/integrations/ha-resume.ts, imported as is), the actual UserHub
 * methods `exclusive`, `session`, `play` and `haResume` (their source run as is,
 * as in observed-player-userhub.test.ts) and the real HubCore against the
 * Spotify fake. HA resumes the last true-shuffle cassette at its saved place on
 * one named device, through the app's own resume path, or writes nothing.
 */
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { ScriptTarget, transpileModule } from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NativeError } from "../../src/worker/controllers/native";
import { HubError, matchHaDevice } from "../../src/worker/hub/hub";
import {
	HA_BODY_LIMIT,
	HA_UNREADABLE_MESSAGE,
	type HaBody,
	type HaResumeHub,
	handleHaResume,
	parseHaSelector,
	readHaBody,
	sameSecret,
} from "../../src/worker/integrations/ha-resume";
import * as storageLimit from "../../src/worker/lib/storage-limit";
import {
	RequestBudget,
	type SpotifyCooldown,
	SpotifyError,
	type SpotifyRequestMetric,
} from "../../src/worker/spotify/client";
import { boundedSpotifyRpc } from "../../src/worker/spotify/rpc";
import { onboarded } from "../hub/harness";

const KEY = "ha-key-ha-key-ha-key-ha-key-ha-key-0042";

/** Cloudflare's `crypto.subtle.timingSafeEqual`, which Node lacks: Node's own, watched. */
const timingSafe = vi.fn((a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => {
	const view = (x: ArrayBuffer | ArrayBufferView) =>
		x instanceof ArrayBuffer
			? new Uint8Array(x)
			: new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
	return nodeTimingSafeEqual(view(a), view(b));
});
Object.defineProperty(crypto.subtle, "timingSafeEqual", { value: timingSafe, configurable: true });
const ENV = { HA_RESUME_KEY: KEY, HA_RESUME_ACCOUNT: "mika" };

const hubSource = transpileModule(readFileSync("src/worker/userhub.ts", "utf8"), {
	compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
function method(name: string) {
	const start = hubSource.search(new RegExp(`\\n {4}(async )?${name}\\(`));
	if (start < 0) throw new Error(`UserHub ${name} not found`);
	const end = hubSource.slice(start + 1).search(/\n {4}\}/);
	return hubSource.slice(start + 1, start + 1 + end + 6);
}
const real = runInNewContext(
	`({${["exclusive", "session", "play", "haResume"].map(method).join(",")}})`,
	{ HubError, NativeError, SpotifyError, console, setTimeout, clearTimeout, ...storageLimit },
) as Record<string, (this: unknown, ...args: unknown[]) => Promise<unknown>>;

type H = Awaited<ReturnType<typeof onboarded>>;
type Shared = NonNullable<Parameters<typeof onboarded>[0]>["sharedSpotify"];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The harness clock runs with real time from here on (as `Date.now` does live). */
function liveClock(h: H): () => void {
	let last = Date.now();
	const timer = setInterval(() => {
		const now = Date.now();
		h.clock.t += now - last;
		last = now;
	}, 2);
	return () => clearInterval(timer);
}

/**
 * The Registry as the UserHub reaches it: each call through the real
 * `boundedSpotifyRpc`, its 15 s scaled down to `rpcMs`. `hang(operation)` makes
 * that operation's RPCs wait for ever (they then end by the RPC's own timeout);
 * `failRecord(metric)` makes that usage record fail.
 */
function registry(
	rpcMs: number,
	ctl: {
		hang?: (operation: string) => boolean;
		hangRecord?: (m: SpotifyRequestMetric) => boolean;
		failRecord?: (m: SpotifyRequestMetric) => boolean;
	},
): NonNullable<Shared> {
	const never = new Promise<never>(() => {});
	return {
		getOperationSnapshot: (operation) =>
			boundedSpotifyRpc(
				ctl.hang?.(operation) ? never : Promise.resolve({ revision: 0, cooldown: null }),
				rpcMs,
			),
		recordRequest: (m) =>
			boundedSpotifyRpc(
				ctl.hangRecord?.(m)
					? never
					: ctl.failRecord?.(m)
						? Promise.reject(new Error("registry down"))
						: Promise.resolve(),
				rpcMs,
			),
		getCooldown: async () => null,
		getSnapshot: async () => ({ revision: 0, cooldown: null }),
		setCooldown: async () => 0,
		beginRecheck: async () => false,
		finishRecheck: async () => {},
	};
}

/** The UserHub shell around the harness's HubCore: the real lock and methods. */
function userHub(h: H) {
	const s: Record<string, unknown> = { chain: Promise.resolve(), hub: () => h.hub };
	for (const name of ["exclusive", "session"]) s[name] = real[name]!.bind(s);
	return {
		shell: s,
		haResume: (account: string, selector: unknown, budgetMs: number) =>
			real.haResume!.call(s, account, selector, budgetMs),
		play: (epoch: number, stationId: number, deviceId: string | null, opts: unknown) =>
			real.play!.call(s, epoch, stationId, deviceId, opts),
	};
}

/** The endpoint as the route calls it, bound to the harness. */
function call(
	h: H | null,
	body: unknown,
	opts: {
		auth?: string;
		env?: Record<string, string | undefined>;
		allowed?: boolean;
		readBody?: () => Promise<HaBody>;
	} = {},
) {
	const hub = h ? userHub(h) : null;
	return handleHaResume({
		env: opts.env ?? ENV,
		authorization: opts.auth ?? `Bearer ${KEY}`,
		readBody: opts.readBody ?? (async () => ({ ok: true, value: body })),
		allowed: () => opts.allowed ?? true,
		hubFor: () => {
			if (!hub) throw new Error("the hub must not be reached");
			return hub as HaResumeHub;
		},
	});
}

const deckIds = (h: H, id: number): string[] =>
	JSON.parse(
		h.sql.first<{ deck: string }>("SELECT deck FROM stations WHERE id = ?", id)!.deck,
	).items.map((it: { id: string }) => it.id);

const plays = (h: H) => h.fake.calls.filter((c) => c === "PUT /v1/me/player/play").length;
const saved = (h: H) =>
	h.sql.all<{ station_id: number; data: string }>(
		"SELECT station_id, data FROM playback_sessions ORDER BY station_id",
	);
const look = (h: H) => h.hub.sync(new RequestBudget(25), { force: true });

/** A listener who played station `sid` for a few songs and paused. */
async function listened(songs = 4, opts: { sharedSpotify?: Shared } = {}) {
	const h = await onboarded({
		tracks: 200,
		playlists: [100, 100],
		durationMs: 180_000,
		sharedSpotify: opts.sharedSpotify,
	});
	const u = h.fake.user("mika");
	u.devices.push(
		{ id: "wz-box", name: "Wohnzimmer", type: "Speaker", restricted: false },
		{ id: "wz-tv", name: "Wohnzimmer TV", type: "TV", restricted: false },
		{ id: "kueche", name: "Küche Echo", type: "Speaker", restricted: false },
		{ id: "auto", name: "Auto", type: "Automobile", restricted: true },
	);
	const sid = h.stationIds[0]!;
	expect(await h.hub.play(sid)).toMatchObject({ ok: true });
	await h.listen(songs * 180_000 + 30_000);
	await look(h);
	expect(await h.hub.playerAction("pause")).toMatchObject({ ok: true });
	await h.listen(60_000);
	await look(h);
	const s = h.hub.savedSession(sid)!;
	expect(s.currentIndex).toBeGreaterThanOrEqual(songs);
	return { h, sid, place: s.currentIndex, progress: s.progressMs };
}

describe("edge", () => {
	it("is off without both settings, and with a short key", async () => {
		for (const env of [
			{},
			{ HA_RESUME_KEY: KEY },
			{ HA_RESUME_ACCOUNT: "mika" },
			{ HA_RESUME_KEY: "short-key", HA_RESUME_ACCOUNT: "mika" },
			{ HA_RESUME_KEY: KEY, HA_RESUME_ACCOUNT: "  " },
		]) {
			const r = await call(null, { device_name: "Wohnzimmer" }, { env });
			expect(r.status).toBe(503);
			expect(r.body).toMatchObject({ ok: false, error: { code: "not_configured" } });
		}
	});

	it("refuses a missing, wrong or differently shaped key before the hub is reached", async () => {
		for (const auth of [
			"",
			"Bearer",
			`Bearer ${KEY}x`,
			`Bearer ${KEY.slice(0, -1)}`,
			`Basic ${KEY}`,
			KEY,
			`Bearer ${KEY} extra`,
		]) {
			const r = await call(null, { device_name: "Wohnzimmer" }, { auth });
			expect(r.status).toBe(401);
			expect(r.body).toMatchObject({
				ok: false,
				error: { code: "unauthorized", message: expect.stringContaining("Schlüssel") },
			});
		}
		expect(await sameSecret(KEY, KEY)).toBe(true);
		expect(await sameSecret(`${KEY}`, `${KEY} `)).toBe(false);
		expect(await sameSecret("", KEY)).toBe(false);
	});

	it("takes exactly one of device_name and spotify_device_id", async () => {
		expect(parseHaSelector({ device_name: "Wohnzimmer" })).toEqual({ name: "Wohnzimmer" });
		expect(parseHaSelector({ spotify_device_id: "abc" })).toEqual({ id: "abc" });
		for (const bad of [
			undefined,
			null,
			[],
			{},
			{ device_name: "" },
			{ device_name: "   " },
			{ device_name: 5 },
			{ device_name: "x".repeat(201) },
			{ device_name: "a", spotify_device_id: "b" },
			{ spotify_device_id: null },
		]) {
			expect(parseHaSelector(bad)).toBeNull();
			const r = await call(null, bad);
			expect(r.status).toBe(400);
			expect(r.body).toMatchObject({ error: { code: "bad_request" } });
		}
	});

	it("is bound to the configured account: off the allowlist, or another hub's account, nothing moves", async () => {
		const r = await call(null, { device_name: "Wohnzimmer" }, { allowed: false });
		expect(r).toMatchObject({ status: 403, body: { error: { code: "account" } } });

		const { h } = await listened(2);
		const before = JSON.stringify(saved(h));
		const calls = h.fake.calls.length;
		const other = await call(
			h,
			{ device_name: "Wohnzimmer" },
			{ env: { HA_RESUME_KEY: KEY, HA_RESUME_ACCOUNT: "someone-else" } },
		);
		expect(other).toMatchObject({ status: 403, body: { error: { code: "account" } } });
		expect(JSON.stringify(saved(h))).toBe(before);
		expect(h.fake.calls.length).toBe(calls);
	});
});

describe("device by name", () => {
	const list = [
		{ id: "1", name: "Wohnzimmer", type: "Speaker", active: false, restricted: false },
		{ id: "2", name: "Wohnzimmer TV", type: "TV", active: false, restricted: false },
		{ id: "3", name: "Küche Echo", type: "Speaker", active: false, restricted: false },
	];
	it("exact first, then ignoring case, then one partial hit; two partial hits are ambiguous", () => {
		expect(matchHaDevice(list, { name: "Wohnzimmer" })).toMatchObject({ device: { id: "1" } });
		expect(matchHaDevice(list, { name: "wohnzimmer tv" })).toMatchObject({ device: { id: "2" } });
		expect(matchHaDevice(list, { name: "küche" })).toMatchObject({ device: { id: "3" } });
		expect(matchHaDevice(list, { name: "zimmer" })).toEqual({
			kind: "ambiguous",
			names: ["Wohnzimmer", "Wohnzimmer TV"],
		});
		expect(matchHaDevice(list, { name: "Bad" })).toEqual({ kind: "none" });
		expect(matchHaDevice(list, { id: "2" })).toMatchObject({ device: { id: "2" } });
		expect(matchHaDevice(list, { id: "Wohnzimmer" })).toEqual({ kind: "none" });
	});
});

describe("resume through true-shuffle", () => {
	it("resumes the last cassette at its saved place on the named device", async () => {
		const { h, sid, place, progress } = await listened();
		const st = (await h.hub.state()).stations.find((s) => s.id === sid)!;
		const r = await call(h, { device_name: "wohnzimmer" });
		expect(r.status).toBe(200);
		const ids = deckIds(h, sid);
		expect(h.fake.current()).toBe(ids[place]);
		const p = h.fake.user("mika").player;
		expect(p.deviceId).toBe("wz-box");
		expect(p.isPlaying).toBe(true);
		expect(p.index).toBe(place);
		expect(p.progressMs).toBe(progress ?? 0);
		const heard = st.poolSize! - st.freshRemaining!;
		expect(r.body).toMatchObject({
			ok: true,
			cassette: { id: sid, name: st.name },
			position: { song: heard + 1, of: st.poolSize, heard, round: 1, progressMs: progress },
			track: { id: ids[place], title: expect.any(String) },
			device: { id: "wz-box", name: "Wohnzimmer" },
		});
		expect((r.body as { message: string }).message).toContain(`„${st.name}“ läuft weiter`);
		// Saved as the app's own start: the same occurrence, now under Spotify.
		const s = h.hub.savedSession(sid)!;
		expect(s).toMatchObject({ currentIndex: place, controller: "spotify", pending: null });
		// Never touches the volume.
		expect(h.fake.calls.some((c) => c.includes("/me/player/volume"))).toBe(false);
	});

	it("resumes the cassette, not the other Spotify playback that came after it", async () => {
		const { h, sid, place } = await listened();
		const sessionId = h.hub.savedSession(sid)!.sessionId;
		// Mika plays another playlist and a single song in Spotify itself.
		const other = h.fake.addPlaylist("mika", "Fremd", [...h.fake.tracks.keys()].slice(0, 5));
		h.fake.startContext("mika", `spotify:playlist:${other.id}`, 2, "kueche", false);
		await h.listen(200_000);
		await look(h);
		h.fake.playSong("mika", [...h.fake.tracks.keys()][7]!);
		await h.listen(40_000);
		await look(h);
		expect(h.hub.savedSession(sid)!.status).toBe("external");

		const r = await call(h, { spotify_device_id: "wz-box" });
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({ cassette: { id: sid }, device: { id: "wz-box" } });
		const p = h.fake.user("mika").player;
		expect(p.contextUri).toBe(h.hub.savedSession(sid)!.contextUri);
		expect(p.index).toBe(place);
		expect(h.fake.current()).toBe(deckIds(h, sid)[place]);
		expect(h.hub.savedSession(sid)!.sessionId).toBe(sessionId);
	});

	it("without a cassette ever played: refused, nothing sent", async () => {
		const h = await onboarded({ tracks: 20, playlists: [10, 10] });
		const before = JSON.stringify(saved(h));
		const n = plays(h);
		const r = await call(h, { device_name: "iPhone" });
		expect(r).toMatchObject({ status: 409, body: { error: { code: "no_cassette" } } });
		expect(JSON.stringify(saved(h))).toBe(before);
		expect(plays(h)).toBe(n);
	});

	it("a saved place past the cassette's last song: refused as finished, nothing written", async () => {
		const { h, sid } = await listened(1);
		const s = h.hub.savedSession(sid)!;
		h.sql.run(
			"UPDATE playback_sessions SET data = ? WHERE station_id = ?",
			JSON.stringify({ ...s, currentIndex: s.entryIds.length }),
			sid,
		);
		const before = JSON.stringify(saved(h));
		const n = plays(h);
		const r = await call(h, { device_name: "Wohnzimmer" });
		expect(r).toMatchObject({ status: 409, body: { error: { code: "finished" } } });
		expect(JSON.stringify(saved(h))).toBe(before);
		expect(plays(h)).toBe(n);
	});

	it("an unknown, ambiguous or restricted device: refused before anything is written", async () => {
		const { h } = await listened(2);
		const before = JSON.stringify(saved(h));
		const n = plays(h);
		const unknown = await call(h, { device_name: "Badezimmer" });
		expect(unknown).toMatchObject({ status: 404, body: { error: { code: "device_not_found" } } });
		expect((unknown.body as { devices: string[] }).devices).toContain("Wohnzimmer TV");
		const ambiguous = await call(h, { device_name: "zimmer" });
		expect(ambiguous).toMatchObject({
			status: 409,
			body: { error: { code: "device_ambiguous" }, devices: ["Wohnzimmer", "Wohnzimmer TV"] },
		});
		const restricted = await call(h, { device_name: "Auto" });
		expect(restricted).toMatchObject({
			status: 409,
			body: { error: { code: "device_restricted" } },
		});
		const byId = await call(h, { spotify_device_id: "gone-device" });
		expect(byId).toMatchObject({ status: 404, body: { error: { code: "device_not_found" } } });
		expect(JSON.stringify(saved(h))).toBe(before);
		expect(plays(h)).toBe(n);
		for (const r of [unknown, ambiguous, restricted, byId])
			expect(JSON.stringify(r.body)).not.toMatch(/Spotify meldet|Player command failed/);
	});

	it("a device that appeared within the cached minute is found by one fresh look", async () => {
		const { h, sid, place } = await listened(2);
		await h.hub.devices();
		h.fake
			.user("mika")
			.devices.push({ id: "bad", name: "Badezimmer", type: "Speaker", restricted: false });
		const r = await call(h, { device_name: "Badezimmer" });
		expect(r).toMatchObject({ status: 200, body: { device: { id: "bad" } } });
		expect(h.fake.current()).toBe(deckIds(h, sid)[place]);
	});

	it("a provider refusal is answered with the fixed text, never Spotify's own", async () => {
		const { h } = await listened(2);
		h.fake.user("mika").premium = false;
		const r = await call(h, { device_name: "Wohnzimmer" });
		expect(r).toMatchObject({
			status: 409,
			body: { error: { code: "premium", message: "Spotify erlaubt das Starten nur mit Premium." } },
		});
	});

	it("a tap in the app at the same moment: both run one after the other, one occurrence, same place", async () => {
		const { h, sid, place } = await listened();
		const hub = userHub(h);
		const sessionId = h.hub.savedSession(sid)!.sessionId;
		const epoch = h.hub.sessionEpoch();
		const n = plays(h);
		const [app, ha] = await Promise.all([
			hub.play(epoch, sid, null, { sessionId }),
			call(h, { device_name: "Wohnzimmer" }),
		]);
		expect(app).toMatchObject({ ok: true, value: { ok: true } });
		expect(ha).toMatchObject({ status: 200, body: { cassette: { id: sid } } });
		const s = h.hub.savedSession(sid)!;
		expect(s.sessionId).toBe(sessionId);
		expect(s.pending).toBeNull();
		expect(s.currentIndex).toBe(place);
		expect(h.fake.current()).toBe(deckIds(h, sid)[place]);
		expect(h.fake.user("mika").player.deviceId).toBe("wz-box");
		// Each command reached Spotify once at most; none replaced the occurrence.
		expect(plays(h) - n).toBeLessThanOrEqual(2);
		expect(saved(h).filter((r) => r.station_id === sid)).toHaveLength(1);
	});
});

describe("Sol review (PR #48)", () => {
	it("P1: a cached partial hit is not trusted — the device named exactly, online now, plays", async () => {
		const { h, sid, place } = await listened(2);
		// The cached list of the last minute holds only „Küche Echo“ for „Echo“.
		await h.hub.devices();
		h.fake
			.user("mika")
			.devices.push({ id: "echo", name: "Echo", type: "Speaker", restricted: false });
		const r = await call(h, { device_name: "Echo" });
		expect(r).toMatchObject({ status: 200, body: { device: { id: "echo", name: "Echo" } } });
		expect(h.fake.user("mika").player.deviceId).toBe("echo");
		expect(h.fake.current()).toBe(deckIds(h, sid)[place]);
	});

	it("P1: a second partial hit online now makes the name ambiguous — 409, nothing sent", async () => {
		const { h } = await listened(2);
		await h.hub.devices();
		h.fake
			.user("mika")
			.devices.push({ id: "bad-echo", name: "Bad Echo", type: "Speaker", restricted: false });
		const before = JSON.stringify(saved(h));
		const n = plays(h);
		const r = await call(h, { device_name: "echo" });
		expect(r).toMatchObject({
			status: 409,
			body: { error: { code: "device_ambiguous" }, devices: ["Küche Echo", "Bad Echo"] },
		});
		expect(plays(h)).toBe(n);
		expect(JSON.stringify(saved(h))).toBe(before);
	});

	it("P2: a confirmed start stays a success when the song details cannot be read", async () => {
		const { h, sid, place } = await listened(2);
		const n = plays(h);
		const hub = h.hub as unknown as Record<string, (...a: unknown[]) => unknown>;
		const lookup = hub.lookupTracks!;
		hub.lookupTracks = function (this: unknown, ...a: unknown[]) {
			if (plays(h) > n) throw new Error("storage hiccup");
			return lookup.apply(this, a);
		};
		const r = await call(h, { device_name: "Wohnzimmer" });
		expect(plays(h)).toBe(n + 1);
		expect(r.body).toMatchObject({ ok: true });
		expect(r.status).toBe(200);
		expect(r.body).toMatchObject({
			ok: true,
			cassette: { id: sid },
			track: { id: deckIds(h, sid)[place], title: null, artists: [] },
			device: { id: "wz-box", name: "Wohnzimmer" },
		});
		expect((r.body as { message: string }).message).toContain("läuft weiter auf „Wohnzimmer“");
		expect(h.fake.user("mika").player.isPlaying).toBe(true);
	});

	it("P3: not let into the listener's lock before the call's end — busy, and the queued turn sends nothing", async () => {
		const { h, sid } = await listened(2);
		const hub = userHub(h);
		let release!: () => void;
		hub.shell.chain = new Promise<void>((r) => {
			release = r;
		});
		const before = JSON.stringify(saved(h));
		const n = plays(h);
		const started = Date.now();
		const r = await Promise.race([
			hub.haResume("mika", { name: "Wohnzimmer" }, 50),
			new Promise((r) => setTimeout(() => r("still waiting"), 2_000)),
		]);
		expect(r).toEqual({ ok: true, value: { ok: false, code: "busy" } });
		expect(Date.now() - started).toBeLessThan(1_000);
		release();
		await hub.shell.chain;
		await new Promise((r) => setTimeout(r, 20));
		expect(plays(h)).toBe(n);
		expect(JSON.stringify(saved(h))).toBe(before);
		expect(h.hub.savedSession(sid)!.pending ?? null).toBeNull();
		// The edge answers it as 503 „busy“, with a fixed text.
		const edge = await handleHaResume({
			env: ENV,
			authorization: `Bearer ${KEY}`,
			readBody: async () => ({ ok: true, value: { device_name: "Wohnzimmer" } }),
			allowed: () => true,
			hubFor: () => ({ haResume: async () => r }),
		});
		expect(edge).toMatchObject({
			status: 503,
			body: {
				ok: false,
				error: { code: "busy", message: expect.stringContaining("nichts gestartet") },
			},
		});
	});

	it("P3: Spotify slow before the start — the call's end stops it, 503 busy, nothing sent", async () => {
		for (const slowPath of ["/v1/me/player/devices", "/v1/me/player"]) {
			const { h, sid, place } = await listened(2);
			const n = plays(h);
			const handle = h.fake.handle.bind(h.fake);
			h.fake.handle = async (req: Request) => {
				const res = await handle(req);
				if (req.method === "GET" && new URL(req.url).pathname === slowPath) h.clock.t += 25_000;
				return res;
			};
			const r = await call(h, { device_name: "Wohnzimmer" });
			expect(r, slowPath).toMatchObject({ status: 503, body: { error: { code: "busy" } } });
			expect(plays(h)).toBe(n);
			const s = h.hub.savedSession(sid)!;
			expect(s.currentIndex).toBe(place);
			expect(s.pending ?? null).toBeNull();
		}
	});

	it("R3 (c): less than the safety margin left before the play command — 503 busy, nothing sent", async () => {
		// Changed in round 3: with 100 ms of 20 s left the start used to go out and end
		// as 202. Now the checkpoint before the play command refuses it (margin 5 s).
		const { h, sid, place } = await listened(2);
		const n = plays(h);
		const t0 = h.clock.t;
		const handle = h.fake.handle.bind(h.fake);
		h.fake.handle = async (req: Request) => {
			const res = await handle(req);
			// Spotify took nearly the whole call: 100 ms remain.
			h.clock.t = Math.max(h.clock.t, t0 + 19_900);
			return res;
		};
		const r = await call(h, { device_name: "Wohnzimmer" });
		expect(r).toMatchObject({ status: 503, body: { error: { code: "busy" } } });
		expect(plays(h)).toBe(n);
		const s = h.hub.savedSession(sid)!;
		expect(s.currentIndex).toBe(place);
		expect(s.pending ?? null).toBeNull();
	});

	it("P3: the start sent but not confirmed by the call's end — 202 unconfirmed, without waiting out Spotify's own timeout", async () => {
		// Scaled (call 400 ms, margin 100 ms): Spotify answers the reads slowly, the
		// start still has more than the margin left, then never answers.
		const BUDGET = 400;
		const { h } = await listened(2);
		const handle = h.fake.handle.bind(h.fake);
		let slow = true;
		h.fake.handle = async (req: Request) => {
			if (req.method === "PUT" && new URL(req.url).pathname === "/v1/me/player/play") {
				h.fake.calls.push("PUT /v1/me/player/play");
				return new Promise<Response>(() => {});
			}
			if (slow && req.method === "GET" && new URL(req.url).pathname === "/v1/me/player/devices") {
				slow = false;
				await sleep(150);
			}
			return handle(req);
		};
		const hub = userHub(h);
		const stopClock = liveClock(h);
		const n = plays(h);
		const started = Date.now();
		const r = await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET);
		stopClock();
		expect(Date.now() - started).toBeLessThan(BUDGET + 150);
		expect(r).toEqual({ ok: true, value: { ok: false, code: "unconfirmed" } });
		expect(plays(h)).toBe(n + 1);
	});

	it("hardening: the key is compared by the runtime's crypto.subtle.timingSafeEqual", async () => {
		timingSafe.mockClear();
		expect(await sameSecret(KEY, KEY)).toBe(true);
		expect(await sameSecret("short", KEY)).toBe(false);
		expect(timingSafe).toHaveBeenCalledTimes(2);
	});

	it("hardening: the body is read only after the key, and at most 1 KB of it", async () => {
		const readBody = vi.fn(async (): Promise<HaBody> => ({ ok: true, value: {} }));
		const wrong = await call(null, undefined, { auth: `Bearer ${KEY}x`, readBody });
		expect(wrong.status).toBe(401);
		const off = await call(null, undefined, { allowed: false, readBody });
		expect(off.status).toBe(403);
		expect(readBody).not.toHaveBeenCalled();

		const big = await call(null, undefined, {
			readBody: async () => ({ ok: false, reason: "too_large" }),
		});
		expect(big).toMatchObject({ status: 413, body: { error: { code: "too_large" } } });
		const notJson = await call(null, undefined, {
			readBody: async () => ({ ok: false, reason: "invalid" }),
		});
		expect(notJson.status).toBe(400);

		const post = (body: BodyInit, headers: Record<string, string> = {}) =>
			new Request("https://x/api/integrations/ha/resume", {
				method: "POST",
				body,
				headers,
				duplex: "half",
			} as RequestInit);
		expect(await readHaBody(post('{"device_name":"Wohnzimmer"}'))).toEqual({
			ok: true,
			value: { device_name: "Wohnzimmer" },
		});
		expect(await readHaBody(post("x".repeat(HA_BODY_LIMIT + 1)))).toEqual({
			ok: false,
			reason: "too_large",
		});
		expect(await readHaBody(post("{nope"))).toEqual({ ok: false, reason: "invalid" });
		// Without a length up front: reading stops right past the limit.
		let pulls = 0;
		const endless = new ReadableStream<Uint8Array>({
			pull(c) {
				pulls++;
				c.enqueue(new Uint8Array(300).fill(32));
			},
		});
		expect(await readHaBody(post(endless))).toEqual({ ok: false, reason: "too_large" });
		expect(pulls).toBeLessThan(10);
	});
});

describe("Sol review round 2 (PR #48)", () => {
	/** Armed only after the setup's own play: the record of a confirmed start. */
	const armed = { on: false };
	const isPlay = (m: SpotifyRequestMetric) =>
		armed.on && m.endpoint === "/me/player/play" && m.status === 204;
	beforeEach(() => {
		armed.on = false;
	});

	it("R3 limit: a hanging Registry RPC is not cut by the call's end — it ends by its own timeout, as in the app", async () => {
		// Changed in round 3 (was R2-1 „busy by the call's end“): Registry RPCs are
		// never cut by the HA deadline (a cut RPC could later write a stale hold).
		// Scaled: call 400 ms, Registry RPC timeout 2 000 ms (live 20 s / 15 s).
		const BUDGET = 400;
		const RPC = 2_000;
		for (const [hangOn, code] of [
			// Before the start: nothing sent, „busy“.
			["GET /me/player/devices", "busy"],
			// The hold check of the play command itself: exactly the app's answer
			// to a Registry failure at that point (uncertain → 202 unconfirmed).
			["PUT /me/player/play", "unconfirmed"],
		] as const) {
			let hanging = false;
			const { h, sid, place } = await listened(2, {
				sharedSpotify: registry(RPC, { hang: (op) => hanging && op === hangOn }),
			});
			const hub = userHub(h);
			const stopClock = liveClock(h);
			const n = plays(h);
			hanging = true;
			const started = Date.now();
			const r = await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET);
			const took = Date.now() - started;
			hanging = false;
			expect(r, hangOn).toEqual({ ok: true, value: { ok: false, code } });
			expect(took, hangOn).toBeGreaterThanOrEqual(RPC - 20);
			expect(took, hangOn).toBeLessThan(RPC + 400);
			// Afterwards the lock is free for the next app request.
			const t1 = Date.now();
			const next = await (hub.shell.exclusive as (fn: () => string) => Promise<unknown>)(
				() => "app",
			);
			expect(next, hangOn).toEqual({ ok: true, value: "app" });
			expect(Date.now() - t1, hangOn).toBeLessThan(100);
			// No start went out; the cassette keeps its place.
			expect(plays(h), hangOn).toBe(n);
			expect(h.hub.savedSession(sid)!.currentIndex, hangOn).toBe(place);
			stopClock();
		}
	});

	it("R3 limit: the start was sent and its failure record hangs — 202 after the RPC's own timeout, as in the app", async () => {
		// Changed in round 3 (was R2-1 „within the call's end“): the record of a
		// failed request is awaited like in the app; only records of answers
		// Spotify confirmed run in the background.
		const BUDGET = 400;
		const RPC = 2_000;
		let hanging = false;
		const { h } = await listened(2, {
			sharedSpotify: registry(RPC, {
				hangRecord: (m) => hanging && m.endpoint === "/me/player/play",
			}),
		});
		const handle = h.fake.handle.bind(h.fake);
		h.fake.handle = async (req: Request) => {
			if (req.method === "PUT" && new URL(req.url).pathname === "/v1/me/player/play") {
				h.fake.calls.push("PUT /v1/me/player/play");
				return new Promise<Response>(() => {});
			}
			return handle(req);
		};
		hanging = true;
		const hub = userHub(h);
		const stopClock = liveClock(h);
		const n = plays(h);
		const started = Date.now();
		const r = await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET);
		const took = Date.now() - started;
		stopClock();
		expect(r).toEqual({ ok: true, value: { ok: false, code: "unconfirmed" } });
		expect(took).toBeLessThan(BUDGET + RPC + 300);
		expect(plays(h)).toBe(n + 1);
		const next = await (hub.shell.exclusive as (fn: () => string) => Promise<unknown>)(() => "app");
		expect(next).toEqual({ ok: true, value: "app" });
	});

	it("R2-2: Spotify confirmed the start, the usage record after it fails — still 200", async () => {
		const { h, sid } = await listened(2, {
			sharedSpotify: registry(2_000, { failRecord: isPlay }),
		});
		const n = plays(h);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		armed.on = true;
		const r = await call(h, { device_name: "Wohnzimmer" });
		expect(plays(h)).toBe(n + 1);
		expect(r).toMatchObject({
			status: 200,
			body: { ok: true, cassette: { id: sid }, device: { id: "wz-box" } },
		});
		expect(warn).toHaveBeenCalled();
		warn.mockRestore();
		expect(h.fake.user("mika").player.isPlaying).toBe(true);
	});

	it("R2-2: the usage record after a confirmed start hangs — 200 within the call's end, not after the RPC timeout", async () => {
		const BUDGET = 400;
		const { h } = await listened(2, {
			sharedSpotify: registry(2_000, { hangRecord: isPlay }),
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const hub = userHub(h);
		const n = plays(h);
		armed.on = true;
		const stopClock = liveClock(h);
		const started = Date.now();
		const r = (await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET)) as {
			ok: true;
			value: { ok: boolean };
		};
		warn.mockRestore();
		stopClock();
		expect(Date.now() - started).toBeLessThan(BUDGET + 150);
		expect(r.value.ok).toBe(true);
		expect(plays(h)).toBe(n + 1);
	});

	it("unchanged app path: no deadline, a slow Registry RPC is waited out and a failed record after a start stays as before", async () => {
		// Slow (600 ms) but answering: the app's own play waits for it and succeeds.
		const slow = await listened(2, {
			sharedSpotify: {
				...registry(2_000, {}),
				getOperationSnapshot: (operation) =>
					boundedSpotifyRpc(
						sleep(armed.on && operation === "PUT /me/player/play" ? 600 : 0).then(() => ({
							revision: 0,
							cooldown: null,
						})),
						2_000,
					),
			},
		});
		armed.on = true;
		const t0 = Date.now();
		const ok = await userHub(slow.h).play(slow.h.hub.sessionEpoch(), slow.sid, "wz-box", {});
		expect(Date.now() - t0).toBeGreaterThanOrEqual(550);
		expect(ok).toMatchObject({ ok: true, value: { ok: true } });
		armed.on = false;

		// A failing record after the app's start: exactly the pre-1.4.1 answer (uncertain).
		const { h, sid } = await listened(2, {
			sharedSpotify: registry(2_000, { failRecord: isPlay }),
		});
		const n = plays(h);
		armed.on = true;
		const r = await h.hub.play(sid, "wz-box");
		expect(plays(h)).toBe(n + 1);
		expect(r).toMatchObject({ ok: false, uncertain: true });
	});

	it("R2-3: a body that cannot be read is a fixed 400 bad_request, never a 500", async () => {
		const broken = new ReadableStream<Uint8Array>({
			pull(c) {
				c.error(new Error("connection reset"));
			},
		});
		const req = new Request("https://x/api/integrations/ha/resume", {
			method: "POST",
			body: broken,
			duplex: "half",
		} as RequestInit);
		expect(await readHaBody(req)).toEqual({ ok: false, reason: "unreadable" });
		for (const readBody of [
			async (): Promise<HaBody> => ({ ok: false, reason: "unreadable" }),
			async (): Promise<HaBody> => {
				throw new TypeError("body stream failed");
			},
		]) {
			const r = await call(null, undefined, { readBody });
			expect(r).toEqual({
				status: 400,
				body: { ok: false, error: { code: "bad_request", message: HA_UNREADABLE_MESSAGE } },
			});
		}
	});

	it("R2-3: past 1 KB the answer is 413 at once — the stream's cancel() is not waited for", async () => {
		let cancelled = false;
		const stuck = new ReadableStream<Uint8Array>({
			pull(c) {
				c.enqueue(new Uint8Array(600).fill(32));
			},
			cancel() {
				cancelled = true;
				return new Promise<void>(() => {});
			},
		});
		const req = new Request("https://x/api/integrations/ha/resume", {
			method: "POST",
			body: stuck,
			duplex: "half",
		} as RequestInit);
		const r = await Promise.race([readHaBody(req), sleep(1_000).then(() => "still waiting")]);
		expect(r).toEqual({ ok: false, reason: "too_large" });
		expect(cancelled).toBe(true);
	});
});

/**
 * A Registry that keeps the shared hold per operation with revisions (like
 * the real one), each RPC through `boundedSpotifyRpc`. A snapshot answers
 * with the state at the moment it was read, delivered after `snapshotDelay`.
 */
function holdRegistry(rpcMs: number) {
	type Op = { revision: number; cooldown: SpotifyCooldown | null };
	const ops = new Map<string, Op>();
	const ctl = {
		snapshotDelay: (_op: string) => 0,
		setDelay: 0,
		/** Runs when a usage record arrives (e.g. to let it use up time). */
		onRecord: (_m: SpotifyRequestMetric) => {},
	};
	const get = (op: string): Op => ops.get(op) ?? { revision: 0, cooldown: null };
	const shared: NonNullable<Shared> = {
		getOperationSnapshot: (op) => {
			const at = structuredClone(get(op));
			return boundedSpotifyRpc(
				sleep(ctl.snapshotDelay(op)).then(() => at),
				rpcMs,
			);
		},
		setOperationCooldown: (c) =>
			boundedSpotifyRpc(
				sleep(ctl.setDelay).then(() => {
					const op = c.operation!;
					const next = { revision: get(op).revision + 1, cooldown: c };
					ops.set(op, next);
					return next.revision;
				}),
				rpcMs,
			),
		finishOperation: (op, revision) =>
			boundedSpotifyRpc(
				Promise.resolve().then(() => {
					if (get(op).revision === revision)
						ops.set(op, { revision: revision + 1, cooldown: null });
				}),
				rpcMs,
			),
		recordRequest: (m) => {
			ctl.onRecord(m);
			return boundedSpotifyRpc(Promise.resolve(), rpcMs);
		},
		getCooldown: async () => null,
		getSnapshot: async () => ({ revision: 0, cooldown: null }),
		setCooldown: async () => 0,
		beginRecheck: async () => false,
		finishRecheck: async () => {},
	};
	return { ops, ctl, shared, get };
}

const localHolds = (h: H) => {
	const row = h.sql.first<{ v: string }>(
		"SELECT v FROM kv WHERE k = ?",
		"spotify_operation_cooldowns",
	);
	return (row ? JSON.parse(row.v) : {}) as Record<
		string,
		{ revision: number; cooldown: SpotifyCooldown | null }
	>;
};

describe("Sol review round 3 (PR #48): Registry RPCs are never cut by the HA deadline", () => {
	const DEVICES = "GET /me/player/devices";

	it("R3 (a): a late snapshot after the hold was released leaves a consistent hold", async () => {
		// Sol: the HA call's snapshot answer arrives after its 20 s; meanwhile the
		// hold was released. Cut at the deadline (646e3ce), the lock was freed, the
		// app read the released state, and then the late answer wrote the old hold
		// (no end time) back over it, pausing the app's player looks.
		// Scaled: call 400 ms, the snapshot arrives after 600 ms.
		const BUDGET = 400;
		const reg = holdRegistry(2_000);
		const { h } = await listened(2, { sharedSpotify: reg.shared });
		const hold: SpotifyCooldown = {
			operation: DEVICES,
			endpoint: "/me/player/devices",
			until: null,
			kind: "rate",
			retryAfter: null,
			observedAt: h.clock.t,
		};
		reg.ops.set(DEVICES, { revision: 1, cooldown: hold });
		reg.ctl.snapshotDelay = (op) => (op === DEVICES ? 600 : 0);
		const hub = userHub(h);
		const stopClock = liveClock(h);
		// Another instance releases the hold while the HA call's snapshot is under way.
		setTimeout(() => reg.ops.set(DEVICES, { revision: 2, cooldown: null }), 100);
		const r = (await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET)) as {
			ok: true;
			value: { ok: boolean; code?: string };
		};
		expect(r.value).toMatchObject({ ok: false, code: "busy" });
		reg.ctl.snapshotDelay = () => 0;
		// The app's next look in the listener's lock reads the hold afresh …
		await (hub.shell.exclusive as (fn: () => Promise<unknown>) => Promise<unknown>)(() =>
			(h.hub as unknown as { operationSnapshot(op: string): Promise<unknown> }).operationSnapshot(
				DEVICES,
			),
		);
		// … and nothing late arrives after it: local and shared hold agree.
		await sleep(800);
		stopClock();
		expect(reg.get(DEVICES)).toEqual({ revision: 2, cooldown: null });
		expect(localHolds(h)[DEVICES]).toEqual(reg.get(DEVICES));
	});

	it("R3 (b): 429 with Retry-After right at the call's end — the hold is set in the Registry and locally", async () => {
		// Sol: Spotify's 429 with Retry-After arrives at the deadline. Cut at it
		// (646e3ce), setting the hold never started — neither shared nor local.
		// Scaled: call 400 ms, the 429 arrives as the call's time runs out; the
		// Registry write of the hold takes 50 ms.
		const BUDGET = 400;
		const reg = holdRegistry(2_000);
		const { h } = await listened(2, { sharedSpotify: reg.shared });
		reg.ctl.setDelay = 50;
		const handle = h.fake.handle.bind(h.fake);
		let once = true;
		h.fake.handle = async (req: Request) => {
			if (once && req.method === "GET" && new URL(req.url).pathname === "/v1/me/player/devices") {
				once = false;
				await sleep(300);
				h.clock.t += 150; // Spotify's answer lands right at the end.
				h.fake.failNext = {
					status: 429,
					count: 1,
					headers: { "Retry-After": "60" },
					body: { error: { status: 429, message: "API rate limit exceeded" } },
				};
			}
			return handle(req);
		};
		const hub = userHub(h);
		const stopClock = liveClock(h);
		const n = plays(h);
		const r = (await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET)) as {
			ok: true;
			value: { ok: boolean; code?: string };
		};
		// Nothing of it arrives later: what holds now is final.
		const atAnswer = { shared: reg.get(DEVICES), local: localHolds(h)[DEVICES] };
		await sleep(300);
		stopClock();
		expect(r.value.ok).toBe(false);
		expect(["busy", "rate"]).toContain(r.value.code);
		expect(plays(h)).toBe(n);
		const shared = reg.get(DEVICES);
		expect(shared.revision).toBe(1);
		expect(shared.cooldown).toMatchObject({ operation: DEVICES, kind: "rate", retryAfter: "60" });
		expect(shared.cooldown!.until).not.toBeNull();
		expect(localHolds(h)[DEVICES]).toEqual(shared);
		expect(atAnswer).toEqual({ shared, local: shared });
	});

	it("R3 (b'): a slow usage record after Spotify answered no longer skips releasing the hold", async () => {
		// Sol: after a confirmed answer the usage record used up the rest of the
		// call, and releasing the (expired) hold then never started (646e3ce):
		// the Registry kept a hold Spotify had already lifted. Now the record of
		// a confirmed answer runs in the background and the release runs to its end.
		const BUDGET = 400;
		const reg = holdRegistry(2_000);
		const { h } = await listened(2, { sharedSpotify: reg.shared });
		const expired: SpotifyCooldown = {
			operation: DEVICES,
			endpoint: "/me/player/devices",
			until: h.clock.t - 1,
			kind: "rate",
			retryAfter: "1",
			observedAt: h.clock.t - 1_000,
		};
		reg.ops.set(DEVICES, { revision: 1, cooldown: expired });
		reg.ctl.onRecord = (m) => {
			// The record of the successful device read takes the rest of the call.
			if (m.endpoint === "/me/player/devices" && m.status === 200) h.clock.t += 1_000;
		};
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const hub = userHub(h);
		const stopClock = liveClock(h);
		await hub.haResume("mika", { name: "Wohnzimmer" }, BUDGET);
		const atAnswer = { shared: reg.get(DEVICES), local: localHolds(h)[DEVICES] };
		await sleep(300);
		stopClock();
		warn.mockRestore();
		expect(reg.get(DEVICES)).toEqual({ revision: 2, cooldown: null });
		expect(localHolds(h)[DEVICES]).toEqual(reg.get(DEVICES));
		expect(atAnswer).toEqual({ shared: reg.get(DEVICES), local: reg.get(DEVICES) });
	});
});

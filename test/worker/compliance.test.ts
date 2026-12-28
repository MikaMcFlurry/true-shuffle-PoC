import { timingSafeEqual } from "node:crypto";
import { expect, it, vi } from "vitest";
import { type DiscoveryContext, discoverStep } from "../../src/worker/hub/discovery";
import { Keys } from "../../src/worker/lib/crypto";
import { remoteKeyFor } from "../../src/worker/lib/remote-key";
import { RequestBudget } from "../../src/worker/spotify/client";

// Exercise Hono and the actual alarm without a workerd runtime.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
Object.assign(crypto.subtle, { timingSafeEqual });
const entry = "../../src/worker/index";
const { default: worker, UserHub } = await import(entry);
const config = "../../src/worker/env";
const { hubEnv } = await import(config);
const secret = "synthetic".repeat(5);
const auth = await new Keys(secret).sign(`listener|${Date.now() + 3_600_000}|1`);
const key = await remoteKeyFor(secret, "listener", "kid");

function request(path: string, method: string, hub: object, COMPLIANCE?: string) {
	return worker.fetch(
		new Request(`https://local.test${path}`, {
			method,
			headers: {
				"x-ts": "1",
				cookie: `ts_session=${auth}`,
				authorization: `Bearer ${path.startsWith("/remote/") ? key : secret}`,
			},
			body: method === "POST" ? JSON.stringify({ device_name: "test" }) : undefined,
		}),
		{
			APP_SECRET: secret,
			SPOTIFY_CLIENT_ID: "fixture",
			HA_RESUME_KEY: secret,
			HA_RESUME_ACCOUNT: "listener",
			COMPLIANCE,
			USER_HUB: { get: () => hub, idFromName: () => 1 },
		},
	) as Promise<Response>;
}

it.each([
	["ai", "POST", "/api/profile/genres", "estimateGenres"],
	["deezer_preview", "POST", "/api/history/preview", "historyPreview"],
	["remote", "POST", "/remote/like", "remote"],
	["remote", "GET", "/api/remote", "remoteKey"],
	["remote", "DELETE", "/api/remote", "dropRemoteKey"],
	["ha_resume", "POST", "/api/integrations/ha/resume", "haResume"],
	["native_ma_bridge", "GET", "/api/native/devices", "nativeDevices"],
	["native_ma_bridge", "GET", "/api/native/state", "nativeState"],
	["profile_import_plays", "GET", "/api/profile", "listeningProfile"],
	["profile_import_plays", "POST", "/api/profile/genres", "estimateGenres"],
	["profile_import_plays", "POST", "/api/history/listens", "importListens"],
	["profile_import_plays", "POST", "/api/history/profile", "setImportedProfile"],
])("%s %s %s: on, blocked before any RPC, on again", async (flag, method, path, rpc) => {
	const call = vi.fn(async () => ({
		ok: true,
		value: rpc === "haResume" ? { ok: false, code: "no_cassette" } : null,
	}));
	const hub = { [rpc]: call };
	const first = await request(path, method, hub);
	expect(call).toHaveBeenCalledTimes(1);
	const off = await request(path, method, hub, `${flag}=off`);
	expect(off.status).toBe(423);
	expect(await off.json()).toMatchObject({
		off: flag,
		why: expect.stringMatching(/Daten bleiben.*wieder einschalten/),
	});
	expect(call).toHaveBeenCalledTimes(1);
	const other =
		flag === "ha_resume"
			? ",native_ma_bridge=off"
			: flag === "native_ma_bridge"
				? ",ha_resume=off"
				: "";
	const restored = await request(path, method, hub, `${flag}=on${other}`);
	expect(call).toHaveBeenCalledTimes(2);
	expect(restored.status).toBe(first.status);
	expect(await restored.text()).toBe(await first.text());
});

it("only exposes boolean switches in state, with today's defaults", async () => {
	const state = async (config?: string) =>
		(
			await (
				await request(
					"/api/state",
					"GET",
					{ state: () => ({ ok: true, value: { profile: { id: "listener" } } }) },
					config,
				)
			).json()
		).compliance;
	const defaults = {
		ai: true,
		deezer_preview: true,
		external_discovery: true,
		ha_resume: true,
		native_ma_bridge: true,
		profile_import_plays: true,
		remote: true,
		favorite_heart: true,
	};
	expect(await state()).toEqual(defaults);
	expect(await state("ai=off, remote=off, favorite_heart=off, other=on")).toEqual({
		...defaults,
		ai: false,
		remote: false,
		favorite_heart: false,
	});
	expect(await state("favorite_heart=on")).toEqual(defaults);
});

it("an alarm skips an existing HA transport without changing it and resumes after re-enabling", async () => {
	const observeNative = vi.fn();
	const transport = Object.freeze({ uid: "listener" });
	const shell = {
		env: {
			NATIVE_BRIDGES: JSON.stringify({
				listener: { url: "https://bridge.test", token: secret },
			}),
			COMPLIANCE: "",
		},
		ctx: { storage: { get: async () => transport, getAlarm: async () => 1 } },
		hub: () => ({ alarm: async () => {} }),
		exclusive: (fn: () => Promise<void>) => fn(),
		observeNative,
	};
	for (const [value, n] of [
		["", 1],
		["native_ma_bridge=off", 1],
		["native_ma_bridge=on", 2],
	] as const) {
		shell.env.COMPLIANCE = value;
		await UserHub.prototype.alarm.call(shell);
		expect(observeNative).toHaveBeenCalledTimes(n);
	}
});

it.each(["ai", "external_discovery"])(
	"resumed discovery phases respect %s independently",
	async (flag) => {
		for (const enabled of [true, false, true]) {
			const fetch = vi.fn(async () => Response.json({}));
			const run = vi.fn(async () => ({}));
			const seeds = [1, 2, 3, 4].map((i) => ({ id: String(i), name: "Test", weight: 1 }));
			const env = hubEnv({ COMPLIANCE: flag + (enabled ? "=on" : "=off"), LASTFM_API_KEY: "fake" });
			const ctx = {
				env,
				fetch,
				ai: { run },
				seeds: () => seeds,
				client: {},
				budget: new RequestBudget(100),
				rng: () => 0.5,
			} as unknown as DiscoveryContext;
			await discoverStep(ctx, { phase: 2, seeds });
			expect(fetch).toHaveBeenCalledTimes(flag === "external_discovery" && !enabled ? 0 : 4);
			expect(run).toHaveBeenCalledTimes(flag === "ai" && !enabled ? 0 : 1);
		}
	},
);

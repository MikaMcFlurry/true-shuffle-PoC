import { expect, it } from "vitest";
import { type Harness, onboarded, T0 } from "./harness";

const DAY = 86_400_000;
const listener = () => onboarded({ tracks: 12, playlists: [6] });

async function scan(h: Harness) {
	h.clock.t += 601_000;
	await h.hub.refreshPlaylistsSoon();
	await h.settle();
}

async function followed(owner = "other") {
	const h = await listener();
	const p = h.fake.addPlaylist(owner, "Fremder Mix", [...h.fake.tracks.keys()].slice(6, 12));
	p.followedBy.add("mika");
	await scan(h);
	const view = () => h.hub.listPlaylists().find((x) => x.id === p.id)!;
	const reads = () => h.fake.calls.filter((c) => c === `GET /v1/playlists/${p.id}/items`).length;
	return { h, p, view, reads };
}

it("offers an unprobed foreign playlist even from legacy metadata, then imports it once", async () => {
	const { h, p, view, reads } = await followed();
	expect(reads()).toBe(0);
	h.sql.run("UPDATE playlists SET readable=0 WHERE id=?", p.id);
	h.restart();
	expect(view().readable).toBe("unknown");
	await h.hub.onboard([p.id]);
	await h.settle();
	await scan(h);
	expect(reads()).toBe(1);
	expect(view()).toMatchObject({ readable: true, importedCount: 6 });
	expect((await h.hub.state()).stations.find((s) => s.name === p.name)).toMatchObject({
		ready: true,
		poolSize: 6,
	});
});

it.each([403, 404])(
	"remembers a real %i through a restart, changed snapshot and new selection",
	async (status) => {
		const { h, p, view, reads } = await followed(status === 404 ? "spotify" : "other");
		if (status === 403) p.public = false;
		await h.hub.onboard([p.id]);
		await h.settle();
		h.restart();
		p.snapshot++;
		await scan(h);
		expect(view()).toMatchObject({ readable: false, imported: false });
		const metrics = h.sql.first<{ v: string }>(
			"SELECT v FROM kv WHERE k='spotify_request_metrics'",
		)!;
		expect(JSON.parse(metrics.v).counts[`read:/playlists/:id/items:${status}:none`]).toBe(1);
		expect(
			(await h.hub.state()).warnings.some((w) =>
				w.message.includes("Spotify gibt diese Playlist für Apps nicht frei"),
			),
		).toBe(true);
		const cassette = (await h.hub.state()).stations.find((s) => s.name === p.name)!;
		expect(await h.hub.play(cassette.id)).toMatchObject({
			ok: false,
			error: { message: expect.stringContaining("Spotify gibt diese Playlist") },
		});
		h.hub.createStation({
			name: "Noch ein Mix",
			sources: [{ type: "playlist", id: p.id }, { type: "liked" }],
		});
		await h.hub.alarm();
		expect(reads()).toBe(1);
	},
);

it.each([null, "120"])(
	"playlist import respects the operation hold with Retry-After %s",
	async (retry) => {
		const { h, p, view, reads } = await followed();
		h.fake.failWhen = (m, path) =>
			m === "GET" && path === `/playlists/${p.id}/items`
				? { status: 429, headers: retry ? { "retry-after": retry } : undefined }
				: null;
		await h.hub.onboard([p.id]);
		await h.settle();
		expect(reads()).toBe(1);
		expect(view().readable).toBe("unknown");
		const holds = h.sql.first<{ v: string }>(
			"SELECT v FROM kv WHERE k='spotify_operation_cooldowns'",
		)!;
		const hold = JSON.parse(holds.v)["GET /playlists/:id/items"].cooldown;
		expect(hold.retryAfter).toBe(retry);
		h.fake.failWhen = null;
		h.restart();
		await h.listen(60_000);
		expect(reads()).toBe(1);
		p.snapshot++;
		await scan(h);
		expect(reads()).toBe(retry ? 2 : 1);
		expect(view().readable).toBe(retry ? true : "unknown");
	},
);

const tokens = (h: Harness) => h.sql.first<{ v: string }>("SELECT v FROM kv WHERE k='tokens'")?.v;
const warnings = async (h: Harness) =>
	(await h.hub.state()).warnings.filter((w) => w.code.startsWith("auth"));

it("invalid_grant on a device request erases only the grant, stops retries and keeps the session", async () => {
	const h = await listener();
	const epoch = h.hub.sessionEpoch();
	const ids = (await h.hub.state()).stations.map((s) => s.id);
	h.fake.refreshTokens.clear();
	h.clock.t += 3_600_000;
	const start = h.fake.calls.length;
	await expect(h.hub.devices()).rejects.toMatchObject({ kind: "auth" });
	h.restart();
	expect(tokens(h) === undefined).toBe(true);
	expect(await warnings(h)).toMatchObject([{ code: "auth" }]);
	expect(h.hub.sessionEpoch()).toBe(epoch);
	expect((await h.hub.state()).stations.map((s) => s.id)).toEqual(ids);
	await h.hub.alarm();
	await h.hub.devices().catch(() => {});
	expect(h.fake.calls.slice(start).filter((x) => x.endsWith("/api/token"))).toHaveLength(1);
});

it.each([
	[400, "invalid_client"],
	[401, "invalid_client"],
	[400, "unrecognised"],
	[401, null],
] as const)("refresh %i %s keeps credentials and recovers without login", async (status, error) => {
	const h = await listener();
	const saved = tokens(h);
	const handle = h.fake.handle.bind(h.fake);
	h.fake.handle = async (req) =>
		new URL(req.url).pathname.endsWith("/api/token")
			? Response.json(error ? { error } : null, { status })
			: handle(req);
	h.clock.t += 3_600_000;
	await expect(h.hub.devices()).rejects.toMatchObject({ kind: "auth_config" });
	await h.hub.alarm();
	h.restart();
	expect(tokens(h) === saved).toBe(true);
	expect(h.hub.isConnected()).toBe(true);
	expect(await warnings(h)).toMatchObject([
		{ code: "auth_config", message: expect.stringContaining("Anmeldung bleibt gespeichert") },
	]);
	h.fake.handle = handle;
	await h.hub.devices();
	expect(await warnings(h)).toEqual([]);
});

it("warns exactly 170 days after authorisation across refresh and eviction, resets only on reconnect", async () => {
	const h = await listener();
	h.clock.t = T0 + 170 * DAY - 1;
	await h.hub.devices();
	expect(await warnings(h)).toEqual([]);
	h.restart();
	h.clock.t++;
	expect(await warnings(h)).toMatchObject([{ code: "auth_expiring" }]);
	await h.hub.connect(
		{ id: "mika", name: "Test", imageUrl: null },
		{
			accessToken: h.fake.issueToken("mika"),
			refreshToken: "new",
			expiresAt: h.clock.t + 3_600_000,
			scope: "all",
		},
	);
	expect(await warnings(h)).toEqual([]);
	h.sql.run("DELETE FROM kv WHERE k='authorized_at'");
	h.clock.t += 180 * DAY;
	expect(await warnings(h)).toEqual([]);
});

it("a token endpoint refusal cannot mark a playlist unreadable", async () => {
	const { h, p, view } = await followed();
	const handle = h.fake.handle.bind(h.fake);
	h.fake.handle = async (req) =>
		new URL(req.url).pathname.endsWith("/api/token")
			? Response.json({ error: "forbidden" }, { status: 403 })
			: handle(req);
	h.clock.t += 3_600_000;
	await h.hub.onboard([p.id]);
	await h.settle();
	expect(view().readable).toBe("unknown");
});

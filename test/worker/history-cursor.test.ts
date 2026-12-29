/** `/api/history?v=2`: a cursor is both parts or none, else 400 before any RPC (1.4.4). */
import { timingSafeEqual } from "node:crypto";
import { expect, it, vi } from "vitest";
import { Keys } from "../../src/worker/lib/crypto";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
Object.assign(crypto.subtle, { timingSafeEqual });
const entry = "../../src/worker/index";
const { default: worker } = await import(entry);
const secret = "synthetic".repeat(5);
const auth = await new Keys(secret).sign(`listener|${Date.now() + 3_600_000}|1`);

function get(query: string, hub: object) {
	return worker.fetch(
		new Request(`https://local.test/api/history?${query}`, {
			headers: { "x-ts": "1", cookie: `ts_session=${auth}` },
		}),
		{
			APP_SECRET: secret,
			SPOTIFY_CLIENT_ID: "fixture",
			USER_HUB: { get: () => hub, idFromName: () => 1 },
		},
	) as Promise<Response>;
}

const hub = () => ({
	historyPage: vi.fn(async () => ({ ok: true, value: { entries: [], next: null } })),
	history: vi.fn(async () => ({ ok: true, value: [] })),
});

it.each([
	"before=1700000000000",
	"beforeId=T1",
	"before=&beforeId=T1",
	"before=1e12&beforeId=T1",
	"before=-5&beforeId=T1",
	"before=12.5&beforeId=T1",
	"before=0x10&beforeId=T1",
	"before=99999999999999999&beforeId=T1",
	"before=1700000000000&beforeId=",
	`before=1700000000000&beforeId=${"x".repeat(201)}`,
])("v=2&%s: 400 bad_cursor, the hub is not asked", async (q) => {
	const h = hub();
	const res = await get(`limit=60&v=2&${q}`, h);
	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ error: { code: "bad_cursor" } });
	expect(h.historyPage).not.toHaveBeenCalled();
});

it("a whole cursor and none both reach the hub; without v=2 the old list", async () => {
	const h = hub();
	expect((await get("limit=60&v=2&before=1700000000000&beforeId=T1", h)).status).toBe(200);
	expect(h.historyPage).toHaveBeenLastCalledWith(1, 60, { at: 1700000000000, id: "T1" });
	expect(await (await get("limit=60&v=2", h)).json()).toEqual({ entries: [], next: null });
	expect(h.historyPage).toHaveBeenLastCalledWith(1, 60, undefined);
	expect(await (await get("limit=60", h)).json()).toEqual([]);
	expect(h.history).toHaveBeenCalledTimes(1);
});

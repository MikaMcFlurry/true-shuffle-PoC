/**
 * The command itself (scripts/history-audit.ts), run as the listener runs it:
 * a separate Node process on synthetic files. What it prints is meant to be
 * shareable, also when a file is broken.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const id = (n: number) => `T${String(n).padStart(21, "0")}`;
const END = Date.parse("2026-11-01T10:05:00Z");
const entry = (n: number, ts = "2026-11-01T10:05:00Z") => ({
	ts,
	ms_played: 300_000,
	spotify_track_uri: `spotify:track:${id(n)}`,
	reason_start: "trackdone",
	reason_end: "trackdone",
	username: "SECRET-user",
	ip_addr: "SECRET-ip",
	master_metadata_track_name: "SECRET-title",
});

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ts-audit-SECRET-dir-"));
	mkdirSync(join(dir, "spotify"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, content: unknown) => {
	const path = join(dir, name);
	writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
	return path;
};
const plays = (v: 1 | 2 | 3, rows: unknown[]) =>
	file("SECRET-plays.json", { schema: `ts-plays-export/${v}`, rows });
const audio = (n: number, content: unknown) =>
	file(`spotify/Streaming_History_Audio_SECRET_${n}.json`, content);
const run = (...args: string[]) => {
	const r = spawnSync(process.execPath, ["scripts/history-audit.ts", ...args], {
		encoding: "utf8",
	});
	return { code: r.status, out: r.stdout, err: r.stderr };
};
const folder = () => join(dir, "spotify");
const row = (...rest: unknown[]) => [END, id(1), null, null, 0, ...rest];

describe("history-audit CLI", () => {
	it("reads export v1, v2 and v3", () => {
		audio(0, [entry(1)]);
		for (const [v, rows] of [
			[1, [row()]],
			[2, [row(300_000)]],
			[3, [row(300_000, "private"), [END + 1, id(1), null, null, 0, null, null]]],
		] as const) {
			const r = run(plays(v, [...rows]), folder());
			expect(r.code).toBe(0);
			const summary = JSON.parse(r.out);
			expect(summary.schema).toBe("ts-history-audit/3");
			expect(summary.app.families.matched).toBe(1);
			expect(summary.app.origin.recorded.rows).toBe(v === 3 ? 1 : 0);
			expect(summary.app.origin.estimated.rows).toBe(1);
			expect(r.out + r.err).not.toMatch(/SECRET|T0000/);
		}
	});

	it("v1: the note names both families such rows can land in", () => {
		audio(0, [entry(1)]);
		const { err } = run(plays(1, [row()]), folder());
		expect(err).toMatch(/app_only/);
		expect(err).toMatch(/outside_spotify_coverage/);
	});

	it("a broken Spotify file: a fixed message with its number, no piece of it, no result", () => {
		audio(0, [entry(1)]);
		audio(1, '[{"master_metadata_track_name": "SECRET-title" SECRET-tail');
		const r = run(plays(2, [row(300_000)]), folder());
		expect(r.code).toBe(2);
		expect(r.out).toBe("");
		expect(r.err).toMatch(/Spotify-Datei 2 von 2/);
		expect(r.err).not.toMatch(/SECRET/);
	});

	it("a broken export: a fixed message, no piece of it", () => {
		audio(0, [entry(1)]);
		const r = run(file("SECRET-plays.json", 'SECRET {"rows"'), folder());
		expect(r.code).toBe(2);
		expect(r.out).toBe("");
		expect(r.err).not.toMatch(/SECRET|SyntaxError/);
	});

	it("a missing file: a fixed message without its path", () => {
		const good = plays(2, [row(300_000)]);
		for (const r of [
			run(join(dir, "SECRET-none.json"), folder()),
			run(good, join(dir, "SECRET-none")),
		]) {
			expect(r.code).toBe(2);
			expect(r.out).toBe("");
			expect(r.err).not.toMatch(/SECRET|ENOENT/);
		}
	});

	it("a Spotify file that is no list, or with entries of another shape: no result", () => {
		const good = plays(2, [row(300_000)]);
		for (const bad of [
			{ SECRET: 1 },
			[entry(1), "SECRET"],
			[{ ...entry(2), ts: undefined }],
			[{ ...entry(2), ms_played: "SECRET" }],
			[{ endTime: "2026-11-01 10:05", trackName: "SECRET", msPlayed: 1 }],
		]) {
			audio(0, [entry(1)]);
			audio(1, bad);
			const r = run(good, folder());
			expect(r.code).toBe(2);
			expect(r.out).toBe("");
			expect(r.err).toMatch(/Spotify-Datei 2 von 2/);
			expect(r.err).not.toMatch(/SECRET/);
		}
	});

	it("nothing to compare is no comparison: empty folder, empty lists, empty export", () => {
		const good = plays(2, [row(300_000)]);
		expect(run(good, folder())).toMatchObject({ code: 2, out: "" });
		audio(0, []);
		expect(run(good, folder())).toMatchObject({ code: 2, out: "" });
		audio(1, [{ ...entry(1), spotify_track_uri: null }]);
		expect(run(good, folder())).toMatchObject({ code: 2, out: "" });
		audio(2, [entry(1)]);
		expect(run(good, folder()).code).toBe(0);
		expect(run(plays(3, []), folder())).toMatchObject({ code: 2, out: "" });
	});

	it("export rows of another shape or with the same key twice are refused", () => {
		audio(0, [entry(1)]);
		for (const rows of [
			["SECRET"],
			[["SECRET", id(1), null, null, 0, null, null]],
			[row(300_000, "SECRET")],
			[row(300_000)],
			[row(300_000, "recent"), row(200_000, "private")],
			[row(300_000, "recent"), row(300_000, "recent")],
		]) {
			const r = run(plays(3, rows), folder());
			expect(r.code).toBe(2);
			expect(r.out).toBe("");
			expect(r.err).not.toMatch(/SECRET|T0000/);
		}
	});

	it("a broken time, song or length in a Spotify file: refused, also beside a good entry", () => {
		const good = plays(3, [row(300_000, "recent")]);
		for (const bad of [
			{ ts: "BROKEN" },
			{ ts: "BROKEN 1" },
			{ ts: "2026-02-30T10:00:00Z" },
			{ spotify_track_uri: "BAD" },
			{ spotify_track_uri: "spotify:track:SECRET" },
			{ spotify_track_uri: 7 },
			{ ms_played: -1 },
			{ ms_played: 1e38 },
			{ ms_played: 300000.5 },
		])
			for (const content of [[{ ...entry(1), ...bad }], [entry(1), { ...entry(2), ...bad }]]) {
				audio(0, content);
				const r = run(good, folder());
				expect(r.code).toBe(2);
				expect(r.out).toBe("");
				expect(r.err).toMatch(/Spotify-Datei 1 von 1 hat 1 Einträge/);
				expect(r.err).not.toMatch(/SECRET|BROKEN|BAD/);
			}
	});

	it("podcasts, audiobooks and entries without a URI are counted apart, no error", () => {
		const { spotify_track_uri: _, ...bare } = entry(1);
		audio(0, [
			entry(1),
			{ ...entry(1, "2026-11-01T11:00:00Z"), spotify_track_uri: null },
			{ ...entry(1, "2026-11-01T12:00:00Z"), spotify_track_uri: "spotify:episode:SECRET" },
			{ ...bare, ts: "2026-11-01T13:00:00Z", audiobook_uri: "spotify:show:SECRET" },
		]);
		const r = run(plays(3, [row(300_000, "recent")]), folder());
		expect(r.code).toBe(0);
		expect(JSON.parse(r.out).spotify).toMatchObject({ entries: 4, tracks: 1, nonTrack: 3 });
		expect(r.out + r.err).not.toMatch(/SECRET/);
	});

	it("times without an offset: said with their number; with nothing else to match no result", () => {
		const good = plays(3, [row(300_000, "recent")]);
		audio(0, [entry(1), entry(2, "2026-11-01 11:00:00")]);
		const some = run(good, folder());
		expect(some.code).toBe(0);
		expect(JSON.parse(some.out).spotify.tsWithoutUtc).toBe(1);
		expect(some.err).toMatch(/1 Spotify-Einträge ohne Zeitzone/);
		audio(0, [entry(1, "2026-11-01 11:00:00")]);
		expect(run(good, folder())).toMatchObject({ code: 2, out: "" });
	});

	it("a length that is none is a broken export row, never an unknown length", () => {
		audio(0, [entry(1)]);
		const text = (v: number, length: string) =>
			`{"schema":"ts-plays-export/${v}","rows":[[${END},"${id(1)}",null,null,0,${length}${v === 3 ? ',"recent"' : ""}]]}`;
		for (const v of [2, 3])
			for (const length of ["-300000", "0", "1e999", '"SECRET"', "400000.5", "1e38"]) {
				const r = run(file("SECRET-plays.json", text(v, length)), folder());
				expect(r.code).toBe(2);
				expect(r.out).toBe("");
				expect(r.err).toMatch(/1 Zeilen in unerwarteter Form/);
				expect(r.err).not.toMatch(/SECRET/);
			}
		expect(run(file("SECRET-plays.json", text(3, "null")), folder()).code).toBe(0);
	});

	it("an export row whose time or song id cannot be one is refused", () => {
		audio(0, [entry(1)]);
		for (const r of [
			[-1, id(1), null, null, 0, null, null],
			[END, "SECRET", null, null, 0, null, null],
		])
			expect(run(plays(3, [r]), folder())).toMatchObject({ code: 2, out: "" });
	});

	it("--cases writes a new file only, never over another one", () => {
		audio(0, [entry(1)]);
		const good = plays(2, [row(300_000)]);
		const target = join(dir, "SECRET-cases.json");
		expect(run(good, folder(), "--cases", target).code).toBe(0);
		const written = readFileSync(target, "utf8");
		expect(JSON.parse(written).cases).toHaveLength(1);
		const again = run(good, folder(), "--cases", target);
		expect(again.code).toBe(2);
		expect(again.err).not.toMatch(/SECRET|EEXIST/);
		expect(readFileSync(target, "utf8")).toBe(written);
		expect(run(good, folder(), "--cases").code).toBe(2);
	});
});

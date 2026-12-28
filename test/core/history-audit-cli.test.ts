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

/**
 * 1.4.4: the Verlauf pages (GET /api/history?v=2) with synthetic plays only.
 * Each case first shows what the old time-only cursor did (the counter-check),
 * then that the tuple cursor reads every stored play exactly once.
 */

import { expect, it } from "vitest";
import type { HistoryEntry } from "../../src/shared/api";
import { onboarded } from "./harness";

const PAGE = 60;
const T = Date.UTC(2026, 11, 1, 12, 0, 0);

/** A fresh Verlauf of exactly the plays given: [time, song index, named?]. */
async function seeded(plays: [number, number, boolean?][]) {
	const h = await onboarded({ tracks: 80, durationMs: 120_000 });
	h.sql.run("DELETE FROM plays");
	const ids = [...h.fake.tracks.keys()].slice(0, 80);
	for (const [at, i, named = true] of plays) {
		// An unnamed play is of a song this listener's library never had.
		const id = named ? ids[i]! : `ghost${String(i).padStart(17, "0")}`;
		const meta = named
			? JSON.stringify([id, `Song ${i}`, [["a1", "Band"]], "Album", null, 180_000])
			: null;
		h.sql.run(
			"INSERT INTO plays (played_at, track_id, context_uri, station_id, ignored, meta) VALUES (?, ?, NULL, NULL, 0, ?)",
			at,
			id,
			meta,
		);
	}
	return { h, ids };
}

const key = (e: HistoryEntry) => `${e.playedAt}|${e.id}`;

/** Every page, the way the 1.4.4 app reads them. */
function readAll(h: Awaited<ReturnType<typeof seeded>>["h"]) {
	const out: HistoryEntry[] = [];
	let page = h.hub.historyPage(PAGE);
	let pages = 1;
	out.push(...page.entries);
	while (page.next && pages < 50) {
		page = h.hub.historyPage(PAGE, page.next);
		out.push(...page.entries);
		pages++;
	}
	return { out, pages };
}

/** Every page, the way the 1.4.3 app read them (time-only cursor, short page = end). */
function readAllOld(h: Awaited<ReturnType<typeof seeded>>["h"]) {
	const out: HistoryEntry[] = [];
	let page = h.hub.history(PAGE);
	out.push(...page);
	while (page.length >= PAGE) {
		page = h.hub.history(PAGE, page[page.length - 1]!.playedAt);
		out.push(...page);
	}
	return out;
}

it("two songs stamped in the same millisecond at a page boundary: both shown, once each", async () => {
	// 61 plays a minute apart, except that plays 60 and 61 (oldest first: 0 and 1) share a stamp.
	const plays: [number, number][] = [];
	for (let i = 0; i < 61; i++) plays.push([T + i * 60_000, i]);
	plays[0] = [T + 60_000, 0]; // same ms as song 1
	const { h } = await seeded(plays);
	// Counter-check: the old cursor skips one of the two.
	expect(readAllOld(h)).toHaveLength(60);
	const { out } = readAll(h);
	expect(out).toHaveLength(61);
	expect(new Set(out.map(key)).size).toBe(61);
});

it("real repeats of one song (seconds and milliseconds apart) stay separate plays", async () => {
	const plays: [number, number][] = [
		[T, 5],
		[T + 1, 5],
		[T + 20_000, 5],
		[T + 40_000, 5],
	];
	for (let i = 0; i < 70; i++) plays.push([T - (i + 1) * 60_000, 10 + (i % 50)]);
	const { h } = await seeded(plays);
	const { out } = readAll(h);
	expect(out).toHaveLength(74);
	expect(out.filter((e) => e.playedAt >= T).map((e) => e.playedAt)).toEqual([
		T + 40_000,
		T + 20_000,
		T + 1,
		T,
	]);
});

it("plays without a name inside a page never make the Verlauf look ended", async () => {
	// 130 plays; 10 of the newest page are of songs that cannot be named
	// (no stored metadata, not in the library or catalog).
	const plays: [number, number, boolean][] = [];
	for (let i = 0; i < 130; i++) plays.push([T - i * 60_000, i % 80, i >= 10]);
	const { h } = await seeded(plays);
	// Counter-check: the old app took the short first page (50) for the end.
	expect(h.hub.history(PAGE)).toHaveLength(50);
	expect(readAllOld(h)).toHaveLength(50);
	const first = h.hub.historyPage(PAGE);
	expect(first.entries).toHaveLength(50);
	expect(first.next).not.toBeNull();
	const { out } = readAll(h);
	expect(out).toHaveLength(120);
	expect(new Set(out.map(key)).size).toBe(120);
});

it("the same order on every read, and nothing more after the last page", async () => {
	const plays: [number, number][] = [];
	for (let i = 0; i < 120; i++) plays.push([T - Math.floor(i / 3) * 1000, i % 80]);
	const { h } = await seeded(plays);
	const a = readAll(h);
	const b = readAll(h);
	expect(a.out.map(key)).toEqual(b.out.map(key));
	expect(a.out).toHaveLength(120);
	expect(new Set(a.out.map(key)).size).toBe(120);
	// Exactly 120 = 2 full pages: the second says there is nothing older.
	expect(a.pages).toBe(2);
	expect(h.hub.historyPage(PAGE, { at: Number.MIN_SAFE_INTEGER, id: "" })).toEqual({
		entries: [],
		next: null,
	});
});

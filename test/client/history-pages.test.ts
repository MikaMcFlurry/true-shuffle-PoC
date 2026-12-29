/**
 * 1.4.4: the Verlauf list in the app. Synthetic plays only.
 */

import { describe, expect, it } from "vitest";
import {
	appendPage,
	playKey,
	readPage,
	sameCursor,
	sameMinute,
} from "../../src/client/history-pages";
import type { HistoryEntry } from "../../src/shared/api";

const T = Date.UTC(2026, 11, 1, 12, 0, 0);
const e = (id: string, playedAt: number): HistoryEntry => ({
	id,
	name: `Song ${id}`,
	artists: "Band",
	album: "A",
	imageUrl: null,
	durationMs: 180_000,
	thumb: 0,
	playedAt,
	stationName: null,
	ignored: false,
});
const page = (from: number, n: number) =>
	Array.from({ length: n }, (_, i) => e(`s${from + i}`, T - (from + i) * 60_000));

/** What 1.4.3 did with every answer for an older page: append it as it came. */
const oldAppend = (prev: HistoryEntry[], x: HistoryEntry[]) => [...prev, ...x];

describe("appending a page", () => {
	it("two answers for the same page (double tap, late answer) show its plays once", () => {
		const first = page(0, 60);
		const second = page(60, 60);
		// Counter-check: appended as it came (1.4.3), the second page showed twice.
		const old = oldAppend(oldAppend(first, second), second);
		expect(old).toHaveLength(180);
		expect(new Set(old.map(playKey)).size).toBe(120);
		const now = appendPage(appendPage(first, second), second);
		expect(now).toHaveLength(120);
		expect(now.map(playKey)).toEqual([...first, ...second].map(playKey));
	});
	it("overlapping pages keep their order and drop only the plays already shown", () => {
		const a = page(0, 60);
		const b = page(55, 60); // 5 overlap
		const now = appendPage(a, b);
		expect(now).toHaveLength(115);
		expect(now.map((x) => x.id)).toEqual(page(0, 115).map((x) => x.id));
	});
	it("real repeats of one song never merge, however close their times", () => {
		const reps = [e("x", T + 40_000), e("x", T + 20_000), e("x", T + 1), e("x", T)];
		expect(appendPage([], reps)).toHaveLength(4);
		expect(appendPage(reps.slice(0, 2), reps.slice(1))).toHaveLength(4);
	});
	it("two songs at the same millisecond are two plays", () => {
		expect(appendPage([e("a", T)], [e("b", T), e("a", T)])).toHaveLength(2);
	});
});

describe("reading an answer", () => {
	it("a v2 page is taken as it is", () => {
		const p = { entries: page(0, 3), next: { at: T, id: "s2" } };
		expect(readPage(p, 60)).toBe(p);
	});
	it("an older server's full bare list may have more, a short one ends", () => {
		const full = page(0, 60);
		expect(readPage(full, 60).next).toEqual({ at: full[59]!.playedAt, id: "s59" });
		expect(readPage(page(0, 59), 60).next).toBeNull();
		expect(readPage([], 60).next).toBeNull();
	});
	it("cursors compare by value", () => {
		expect(sameCursor({ at: 1, id: "a" }, { at: 1, id: "a" })).toBe(true);
		expect(sameCursor({ at: 1, id: "a" }, { at: 1, id: "b" })).toBe(false);
		expect(sameCursor(null, null)).toBe(true);
		expect(sameCursor(null, { at: 1, id: "a" })).toBe(false);
	});
});

describe("two plays of a song in one minute", () => {
	it("are marked for seconds; other songs and other minutes are not", () => {
		const m = T + 5 * 60_000; // a whole minute
		const list = [e("x", m + 50_000), e("y", m + 45_000), e("x", m + 10_000), e("x", m - 10_000)];
		const twins = sameMinute(list);
		expect([...twins].sort()).toEqual([playKey(list[0]!), playKey(list[2]!)].sort());
	});
});

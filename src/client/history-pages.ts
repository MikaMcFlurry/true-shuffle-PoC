/**
 * 1.4.4: the Verlauf list, page by page. A play is its time and its song
 * (the stored key): the same play arriving twice (two answers for one page,
 * an answer from before a reload) is shown once, and two plays of one song
 * are never merged, however close their times are.
 */

import type { HistoryCursor, HistoryEntry, HistoryPage } from "../shared/api";

/** The stored key of a play: the same in every answer. */
export function playKey(e: Pick<HistoryEntry, "playedAt" | "id">): string {
	return `${e.playedAt}|${e.id}`;
}

/**
 * An answer as a page. An older server answers with the bare list: then a
 * full page means there may be more, read on from its last row's time.
 */
export function readPage(answer: HistoryEntry[] | HistoryPage, size: number): HistoryPage {
	if (!Array.isArray(answer)) return answer;
	const last = answer[answer.length - 1];
	return {
		entries: answer,
		next: last && answer.length >= size ? { at: last.playedAt, id: last.id } : null,
	};
}

/** `prev` with the plays of `page` it does not hold yet, in their order. */
export function appendPage(
	prev: readonly HistoryEntry[],
	page: readonly HistoryEntry[],
): HistoryEntry[] {
	const known = new Set(prev.map(playKey));
	const out = [...prev];
	for (const e of page) {
		const k = playKey(e);
		if (known.has(k)) continue;
		known.add(k);
		out.push(e);
	}
	return out;
}

export function sameCursor(a: HistoryCursor | null, b: HistoryCursor | null): boolean {
	return a === b || (!!a && !!b && a.at === b.at && a.id === b.id);
}

/**
 * The plays that share their minute with another play of the same song in
 * `list`: shown with seconds, so two real plays never look like one twice.
 */
export function sameMinute(list: readonly HistoryEntry[]): Set<string> {
	const by = new Map<string, string[]>();
	for (const e of list) {
		const m = `${Math.floor(e.playedAt / 60_000)}|${e.id}`;
		const g = by.get(m);
		if (g) g.push(playKey(e));
		else by.set(m, [playKey(e)]);
	}
	const out = new Set<string>();
	for (const g of by.values()) if (g.length > 1) for (const k of g) out.add(k);
	return out;
}

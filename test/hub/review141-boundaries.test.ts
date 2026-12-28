/**
 * 1.4.2: the two inherited blockers the independent 1.4.1 review reproduced
 * (PR #49, docs/ai-dev/evidence/pr48-cf81500-runtime/independent-backend-review.json).
 *
 * R132B-DUE: a due „Nach diesem Song fortsetzen“ must never override a newer
 * song the listener started; a newer contradictory look cancels it.
 *
 * R132B-LIKES-UNKNOWN-RETRY: after a 429 without Retry-After on an append,
 * the explicit „Erneut abgleichen“ makes one bounded attempt of exactly that
 * write, keeps what Spotify already confirmed and ends with exactly the Likes
 * in their order (or an honest refusal); it never shrinks the playlist and
 * never leaves the job parked forever.
 *
 * Synthetic data only (test/fakes/fake-spotify.ts).
 */

import { expect, it } from "vitest";
import { LIKES_NAME } from "../../src/worker/hub/hub";
import { RequestBudget } from "../../src/worker/spotify/client";
import { onboarded } from "./harness";

const PLAY = "PUT /v1/me/player/play";

it("R132B-DUE: a newer observed listener song cancels a due automatic continuation", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	const sid = h.stationIds[0]!;
	expect(await h.hub.play(sid)).toMatchObject({ ok: true });
	await h.listen(20_000);
	await h.hub.sync(new RequestBudget(8), { force: true });
	const s = h.hub.savedSession(sid)!;
	const deck = h.fake.playlists.get(s.contextUri.split(":")[2]!)!;
	const outside = [...h.fake.tracks.keys()].filter((id) => !deck.items.includes(id));
	const b = outside[0]!;
	const c = outside[1]!;
	h.fake.playSong("mika", b);
	h.fake.user("mika").player.progressMs = 60_000;
	await h.hub.sync(new RequestBudget(8), { force: true });
	await h.hub.continueAfter(b);
	// B stops exactly at its end: the continuation becomes due.
	const p = h.fake.user("mika").player;
	p.isPlaying = false;
	p.progressMs = h.fake.tracks.get(b)!.durationMs;
	await h.hub.sync(new RequestBudget(8), { force: true });
	expect(h.hub.continueAfterView()).toMatchObject({ trackId: b, due: true });
	// Before the alarm resumes, the listener starts C themselves, and a fresh look sees it.
	h.fake.playSong("mika", c);
	await h.hub.sync(new RequestBudget(8), { force: true });
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.fake.current()).toBe(c);
	const view = h.hub.continueAfterView();
	expect(view).toMatchObject({ trackId: null, due: false, result: { ok: false } });
	expect(view?.result?.message).toMatch(/startet nichts von selbst/);
	// The saved place is untouched.
	expect(h.hub.savedSession(sid)!.sessionId).toBe(s.sessionId);
});

it("R132B-DUE: still the same song stopped at its end, the due continuation resumes once", async () => {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	const sid = h.stationIds[0]!;
	expect(await h.hub.play(sid)).toMatchObject({ ok: true });
	await h.listen(20_000);
	await h.hub.sync(new RequestBudget(8), { force: true });
	const s = h.hub.savedSession(sid)!;
	const deck = h.fake.playlists.get(s.contextUri.split(":")[2]!)!;
	const b = [...h.fake.tracks.keys()].find((id) => !deck.items.includes(id))!;
	h.fake.playSong("mika", b);
	h.fake.user("mika").player.progressMs = 60_000;
	await h.hub.sync(new RequestBudget(8), { force: true });
	await h.hub.continueAfter(b);
	const p = h.fake.user("mika").player;
	p.isPlaying = false;
	p.progressMs = h.fake.tracks.get(b)!.durationMs;
	await h.hub.sync(new RequestBudget(8), { force: true });
	// A second look still sees B stopped at its end: nothing contradicts, it goes on.
	await h.hub.sync(new RequestBudget(8), { force: true });
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toHaveLength(1);
	expect(h.fake.user("mika").player.contextUri).toBe(s.contextUri);
});

/** B outside the cassette plays, „Nach diesem Song“ is armed, and B stops at its end: due. */
async function dueAfterB() {
	const h = await onboarded({ tracks: 12, playlists: [6, 6] });
	const sid = h.stationIds[0]!;
	expect(await h.hub.play(sid)).toMatchObject({ ok: true });
	await h.listen(20_000);
	await h.hub.sync(new RequestBudget(8), { force: true });
	const s = h.hub.savedSession(sid)!;
	const deck = h.fake.playlists.get(s.contextUri.split(":")[2]!)!;
	const outside = [...h.fake.tracks.keys()].filter((id) => !deck.items.includes(id));
	const b = outside[0]!;
	h.fake.playSong("mika", b);
	h.fake.user("mika").player.progressMs = 60_000;
	await h.hub.sync(new RequestBudget(8), { force: true });
	await h.hub.continueAfter(b);
	const p = h.fake.user("mika").player;
	p.isPlaying = false;
	p.progressMs = h.fake.tracks.get(b)!.durationMs;
	await h.hub.sync(new RequestBudget(8), { force: true });
	expect(h.hub.continueAfterView()).toMatchObject({ trackId: b, due: true });
	return { h, sid, s, b, c: outside[1]! };
}

it("R132B-DUE: C starts between the alarm's look and the resume's own look: nothing is sent", async () => {
	const { h, c } = await dueAfterB();
	// The first player read after this point (the alarm's) still sees B at its end;
	// the listener starts C right before the next one (the resume's own look).
	let reads = 0;
	h.fake.failWhen = (m, path) => {
		if (m === "GET" && path === "/me/player" && ++reads === 2) h.fake.playSong("mika", c);
		return null;
	};
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(reads).toBeGreaterThanOrEqual(2);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.fake.current()).toBe(c);
	expect(h.hub.continueAfterView()?.result?.ok).toBe(false);
});

it("R132B-DUE: C starts after the resume's own look, right before the start: still nothing is sent", async () => {
	const { h, c } = await dueAfterB();
	// Alarm look and the resume's own look still see B at its end; the listener
	// starts C right before the last look ahead of the start (1.4.2 re-review).
	let reads = 0;
	h.fake.failWhen = (m, path) => {
		if (m === "GET" && path === "/me/player" && ++reads === 3) h.fake.playSong("mika", c);
		return null;
	};
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(reads).toBeGreaterThanOrEqual(3);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.fake.current()).toBe(c);
	expect(h.hub.continueAfterView()?.result?.ok).toBe(false);
});

it("R132B-DUE: C starts while true-shuffle switches Spotify-Shuffle off before the start: nothing is sent", async () => {
	const { h, c } = await dueAfterB();
	// Spotify-Shuffle on: the start first sends a mode write; the listener starts C right then.
	h.fake.user("mika").player.shuffle = true;
	await h.hub.sync(new RequestBudget(8), { force: true });
	let switched = false;
	h.fake.failWhen = (m, path) => {
		if (!switched && m === "PUT" && path === "/me/player/shuffle") {
			switched = true;
			h.fake.playSong("mika", c);
		}
		return null;
	};
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(switched).toBe(true);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.fake.current()).toBe(c);
	expect(h.hub.continueAfterView()?.result?.ok).toBe(false);
});

it("R132B-DUE: a 401 on the automatic start is not sent again after the login renewal", async () => {
	const { h, c } = await dueAfterB();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		if (m !== "PUT" || path !== "/me/player/play" || refused) return null;
		refused++;
		// While the login is renewed, the listener starts C.
		h.fake.playSong("mika", c);
		return { status: 401 };
	};
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(refused).toBe(1);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toHaveLength(1);
	expect(h.fake.current()).toBe(c);
	expect(h.hub.continueAfterView()?.result?.ok).toBe(false);
	expect((await h.hub.state()).warnings.some((w) => w.code === "auth")).toBe(false);
});

it("R132B-DUE: a slow check before the automatic start (C starts meanwhile): nothing is sent", async () => {
	const { h, c } = await dueAfterB();
	// The release check right before the play takes long (a slow shared registry);
	// meanwhile the listener starts C.
	const hub = h.hub as unknown as { operationSnapshot: (op: string) => Promise<unknown> };
	const orig = hub.operationSnapshot.bind(h.hub);
	let slowed = false;
	hub.operationSnapshot = async (op: string) => {
		if (op === "PUT /me/player/play" && !slowed) {
			slowed = true;
			h.clock.t += 10_000;
			h.fake.playSong("mika", c);
		}
		return orig(op);
	};
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(slowed).toBe(true);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.fake.current()).toBe(c);
	expect(h.hub.continueAfterView()?.result?.ok).toBe(false);
});

it("R132B-DUE: Spotify reports no player at all after the end: cancelled, nothing started", async () => {
	const { h } = await dueAfterB();
	h.fake.user("mika").player.deviceId = "weg";
	await h.hub.sync(new RequestBudget(8), { force: true });
	const calls = h.fake.calls.length;
	await h.listen(60_000);
	expect(h.fake.calls.slice(calls).filter((x) => x.startsWith(PLAY))).toEqual([]);
	expect(h.hub.continueAfterView()).toMatchObject({
		trackId: null,
		due: false,
		result: { ok: false },
	});
});

async function many() {
	const h = await onboarded({ tracks: 1800 });
	const ids = [...h.fake.tracks.keys()].slice(0, 1700);
	h.sql.run(
		`INSERT INTO kv(k,v) VALUES('likes',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v`,
		JSON.stringify({ v: 1, rev: 2, items: ids.map((id) => ({ id, at: h.clock.t })) }),
	);
	const playlist = () => [...h.fake.playlists.values()].find((p) => p.name === LIKES_NAME);
	// Writes to „TrueShuffle Likes“ only (the Likes cassette's own playlist is rewritten on its own).
	const writes = (from: number) =>
		h.fake.calls
			.slice(from)
			.filter((c) => /^(PUT|POST) \/v1\/playlists\/[^/]+\/items/.test(c))
			.filter((c) => c.includes(`/playlists/${playlist()?.id}/items`));
	// The seeded Likes carry no thumb: set one, then take it back (removes the like).
	const unlike = async (id: string) => {
		await h.hub.thumb(id, 1);
		await h.hub.thumb(id, 0);
	};
	return { h, ids, playlist, writes, unlike };
}

it("R132B-LIKES-UNKNOWN-RETRY: one explicit retry after a 429 without Retry-After keeps the confirmed 900 and ends exact", async () => {
	const { h, ids, playlist, writes } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429 }; // no Retry-After: an unknown wait
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(refused).toBe(1);
	expect(playlist()!.items).toHaveLength(900);
	const shown = (await h.hub.state()).likes?.sync;
	expect(shown).toMatchObject({ pending: true });
	expect(shown?.error).toBeTruthy();
	// The background never probes an unknown wait on its own.
	const quiet = h.fake.calls.length;
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(writes(quiet)).toEqual([]);
	// Spotify accepts again; the listener presses „Erneut abgleichen“ once.
	const before = h.fake.calls.length;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	const sent = writes(before);
	// Never shrunk back to the first hundred: no replacing write, appends from 900 on.
	expect(sent.filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(playlist()!.items).toEqual(ids);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		count: 1700,
		error: null,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: a new like while appends are held never shrinks the playlist (unknown and known wait)", async () => {
	for (const headers of [undefined, { "retry-after": "3600" }]) {
		const { h, ids, playlist, writes } = await many();
		let refused = 0;
		h.fake.failWhen = (m, path) => {
			const p = playlist();
			if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
			if (p.items.length !== 900) return null;
			refused++;
			return { status: 429, headers };
		};
		await h.hub.retryLikesSync();
		for (let i = 0; i < 5; i++) {
			await h.listen(60_000);
			await h.settle();
		}
		expect(playlist()!.items).toHaveLength(900);
		// A new like changes the Likes' revision and pulls the job forward.
		const before = h.fake.calls.length;
		await h.hub.thumb([...h.fake.tracks.keys()][1750]!, 1);
		for (let i = 0; i < 5; i++) {
			await h.listen(60_000);
			await h.settle();
		}
		expect(writes(before).filter((c) => c.startsWith("PUT"))).toEqual([]);
		expect(playlist()!.items).toEqual(ids.slice(0, 900));
		expect((await h.hub.state()).likes?.sync?.pending).toBe(true);
	}
}, 240_000);

it("R132B-LIKES-UNKNOWN-RETRY: a like added during the unknown wait, then one retry: exact, new like last, no rewrite", async () => {
	const { h, ids, playlist, writes } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429 };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	const extra = [...h.fake.tracks.keys()][1750]!;
	await h.hub.thumb(extra, 1);
	for (let i = 0; i < 3; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	const before = h.fake.calls.length;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(writes(before).filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(playlist()!.items).toEqual([...ids, extra]);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		error: null,
		count: 1701,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: a like taken back inside the confirmed part while appends are held: no replacing write", async () => {
	const { h, ids, playlist, writes, unlike } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused >= 2 || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429 };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	// The confirmed start changes: only a write from the top could make it exact again.
	const before = h.fake.calls.length;
	await unlike(ids[10]!);
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(writes(before).filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(playlist()!.items).toHaveLength(900);
	expect((await h.hub.state()).likes?.sync?.pending).toBe(true);
	// „Erneut abgleichen“ first tries one append; Spotify still refuses it, so
	// nothing is replaced (a refused append after a replace would leave a hundred).
	const pressed = h.fake.calls.length;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	// One probing append, refused: nothing replaced, all 900 kept.
	expect(writes(pressed).filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(writes(pressed).filter((c) => c.startsWith("POST"))).toHaveLength(1);
	expect(refused).toBe(2);
	expect(playlist()!.items).toHaveLength(900);
	expect((await h.hub.state()).likes?.sync?.pending).toBe(true);
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: a like taken back in the confirmed part, Spotify accepts again: one probe, then exact", async () => {
	const { h, ids, playlist, writes, unlike } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429 };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	await unlike(ids[10]!);
	for (let i = 0; i < 3; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(playlist()!.items).toHaveLength(900);
	const before = h.fake.calls.length;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	// The probing append went through, so the one replacing write follows and
	// the playlist ends as exactly the Likes (the probe's songs replaced away).
	expect(writes(before).filter((c) => c.startsWith("PUT"))).toHaveLength(1);
	const want = ids.filter((id) => id !== ids[10]);
	expect(playlist()!.items).toEqual(want);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		error: null,
		count: 1699,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: the playlist was changed in Spotify meanwhile: the retry starts from the top and ends exact", async () => {
	const { h, ids, playlist } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429, headers: { "retry-after": "3600" } };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 3; i++) {
		await h.listen(20_000);
		await h.settle();
	}
	expect(playlist()!.items).toHaveLength(900);
	// The listener removes one song from the playlist in Spotify itself; the
	// wait passes and they press „Erneut abgleichen“ (pressed: the job may run).
	playlist()!.items.splice(5, 1);
	playlist()!.snapshot++;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(600_000);
		await h.settle();
	}
	expect(playlist()!.items).toEqual(ids);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		error: null,
		count: 1700,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: a song swapped for another in Spotify (same count): the retry starts from the top and ends exact", async () => {
	const { h, ids, playlist } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429, headers: { "retry-after": "3600" } };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 3; i++) {
		await h.listen(20_000);
		await h.settle();
	}
	expect(playlist()!.items).toHaveLength(900);
	// The listener swaps one song of the playlist for another in Spotify itself; the
	// wait passes and they press „Erneut abgleichen“ (pressed: the job may run).
	const other = [...h.fake.tracks.keys()][1790]!;
	playlist()!.items[5] = other;
	playlist()!.snapshot++;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(600_000);
		await h.settle();
	}
	expect(playlist()!.items).toEqual(ids);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		error: null,
		count: 1700,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: pressing „Erneut abgleichen“ twice keeps the one explicit attempt", async () => {
	const { h, ids, playlist, writes } = await many();
	let refused = 0;
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (refused || !p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		if (p.items.length !== 900) return null;
		refused++;
		return { status: 429 };
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(playlist()!.items).toHaveLength(900);
	const before = h.fake.calls.length;
	await h.hub.retryLikesSync();
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	expect(writes(before).filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(playlist()!.items).toEqual(ids);
	expect((await h.hub.state()).likes?.sync).toMatchObject({
		pending: false,
		error: null,
		count: 1700,
	});
}, 120_000);

it("R132B-LIKES-UNKNOWN-RETRY: if Spotify still refuses, the retry is one attempt and says so", async () => {
	const { h, playlist, writes } = await many();
	h.fake.failWhen = (m, path) => {
		const p = playlist();
		if (!p || m !== "POST" || path !== `/playlists/${p.id}/items`) return null;
		return p.items.length >= 900 ? { status: 429 } : null;
	};
	await h.hub.retryLikesSync();
	for (let i = 0; i < 5; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	const before = h.fake.calls.length;
	await h.hub.retryLikesSync();
	for (let i = 0; i < 10; i++) {
		await h.listen(60_000);
		await h.settle();
	}
	const sent = writes(before);
	expect(sent.filter((c) => c.startsWith("PUT"))).toEqual([]);
	expect(sent.filter((c) => c.startsWith("POST"))).toHaveLength(1);
	expect(playlist()!.items).toHaveLength(900);
	const shown = (await h.hub.state()).likes?.sync;
	expect(shown?.pending).toBe(true);
	expect(shown?.error).toBeTruthy();
}, 120_000);

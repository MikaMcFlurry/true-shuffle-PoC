"""Sol-Review Runde 3 (STOPP) — every test reproduces its finding on 5a78eeb.

Two of the findings happen with ONE browser and ONE account, so most tests
here are plain dashboard flows: deal, start, pause, Weiter, Zurück, Neuer
Durchlauf, archive — followed by Home Assistant's „Fortsetzen".

Concurrency tests are deterministic: the "concurrent" action runs INSIDE the
hooked provider call (the poll, the queue read), i.e. exactly in the gap the
finding describes, never by timing.
"""

from __future__ import annotations

import asyncio
import contextlib
import time

import httpx
import pytest

from core.models import AdvanceReason, PlaybackState
from tests import test_ha_resume as _r2
from tests.test_api import connect, deal
from tests.test_ha_resume import (
    AUTH,
    URL,
    _active_controller_ids,
    _call,
    _fake_run,
    _started_run,
)

# The fixtures of the Runde-1/2 module, shared (assigned, not imported, so
# the test parameters of the same name do not read as redefinitions).
client = _r2.client
ha_key = _r2.ha_key
spotify = _r2.spotify

HA = {"device_name": "Fake Speaker"}


async def _row(run_id: int) -> dict:
    from app import db
    return await db.get_run(run_id)


def _run(client, run_id: int) -> dict:
    async def go():
        return await _row(run_id)
    return _call(client, go)


def _stopped_run(client) -> int:
    run_id = _started_run(client)
    assert client.post(f"/api/runs/{run_id}/stop").status_code == 200
    return run_id


# ===========================================================================
# Befund 1 (P1): a never-played run must not hold the playing slot
# ===========================================================================

def test_r3_a_fresh_unplayed_run_never_blocks_ha(client, spotify, ha_key):
    """Sol: A started + stopped, B dealt, HA called without any other click
    → HA chose A and answered 409 run_conflict because B was 'active'."""
    a = _stopped_run(client)
    b = deal(client, provider="spotify")["run_id"]
    assert _run(client, b)["status"] == "active"           # dealt ready …
    assert not _run(client, b)["slot_claimed"]              # … but not playing

    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a
    assert _call(client, _active_controller_ids) == [a]
    assert _run(client, b)["status"] == "paused"           # stepped back, resumable
    events = [e["type"] for e in client.get(f"/api/runs/{b}/events").json()["events"]]
    assert "slot_yielded" in events


def test_r3_deal_then_play_claims_the_slot_only_when_the_play_lands(client, spotify):
    """Dashboard „Anlegen → Abspielen" still works — and the slot is taken at
    the landed play, not at the deal."""
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    row = _run(client, run_id)
    assert row["status"] == "active" and not row["slot_claimed"]
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    row = _run(client, run_id)
    assert row["status"] == "active" and row["slot_claimed"]
    assert row["play_seq"] > 0


def test_r3_dashboard_resume_and_start_next_to_a_fresh_deal(client, spotify):
    """The same finding without HA: „Fortsetzen" of the stopped run A next to
    an unplayed deal B answered 409 in the dashboard too."""
    a = _stopped_run(client)
    b = deal(client, provider="spotify")["run_id"]
    r = client.post(f"/api/runs/{a}/resume")
    assert r.status_code == 200, r.text
    assert client.post(f"/api/runs/{a}/start",
                       json={"device_id": "dev1"}).status_code == 200
    assert _call(client, _active_controller_ids) == [a]
    assert _run(client, b)["status"] == "paused"


def test_r3_a_new_cycle_of_another_run_does_not_block_ha(client, spotify, ha_key):
    """„Neuer Durchlauf" makes a run 'active' without playing a note."""
    b = _stopped_run(client)
    a = _started_run(client)                 # played last
    client.post(f"/api/runs/{a}/stop")
    r = client.post(f"/api/runs/{b}/reset", json={"confirm": True})
    assert r.status_code == 200, r.text
    assert _run(client, b)["status"] == "active"
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a


def test_r3_a_resumed_but_never_started_run_does_not_block_ha(client, spotify, ha_key):
    """„Fortsetzen" without „Start" lifts stopped → active, plays nothing."""
    b = _stopped_run(client)
    a = _started_run(client)                 # played last
    client.post(f"/api/runs/{a}/stop")
    assert client.post(f"/api/runs/{b}/resume").json()["status"] == "active"
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a


def test_r3_a_refused_start_of_a_fresh_run_does_not_block_ha(client, spotify, ha_key):
    a = _stopped_run(client)
    b = deal(client, provider="spotify")["run_id"]
    spotify.fail_play = True
    assert client.post(f"/api/runs/{b}/start",
                       json={"device_id": "dev1"}).status_code >= 400
    spotify.fail_play = False
    assert not _run(client, b)["slot_claimed"]
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a


def test_r3_weiter_before_start_really_plays_and_then_holds_the_slot(
    client, spotify, ha_key,
):
    """The other direction: a fresh run whose „Weiter" sent a play IS
    driving the player now — it holds the slot, and it is the run that was
    listened to last, so HA continues exactly that one."""
    a = _stopped_run(client)
    b = deal(client, provider="spotify")["run_id"]
    assert client.post(f"/api/runs/{b}/advance",
                       json={"reason": "user_skip"}).status_code == 200
    assert _run(client, b)["slot_claimed"]
    # A sibling run of the account cannot take the player over meanwhile.
    assert client.post(f"/api/runs/{a}/resume").status_code == 409
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == b
    assert _call(client, _active_controller_ids) == [b]


def test_r3_pause_and_archive_release_the_slot_for_ha(client, spotify, ha_key):
    a = _stopped_run(client)
    b = _started_run(client)
    assert client.post(f"/api/runs/{b}/pause").status_code == 200
    assert not _run(client, b)["slot_claimed"]
    assert client.delete(f"/api/runs/{b}").status_code == 200   # archive
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a


async def test_r3_m015_backfills_the_slot_for_runs_that_played(database):
    from app import db, migrations

    uid = await db.get_or_create_user("local-m015")

    async def mk(name, *, status, played):
        rid = await db.create_run(user_id=uid, provider="spotify", playlist_id=name,
                                  playlist_name=name, mode="controller",
                                  order=["a"], status=status)
        if played:
            await db.update_run(rid, mark_played=True)
            # Teständerung Runde 4: the backfill now needs the ledger to say
            # the play landed last (see test_r4_m015_* for the other cases).
            await db.record_event(rid, "started", cursor=0)
        return rid

    playing = await mk("playing", status="active", played=True)
    fresh = await mk("fresh", status="paused", played=False)
    await database.commit()
    await database.execute("DROP TRIGGER trg_runs_play_seq")
    await database.execute("DROP TABLE play_counter")
    await database.execute("ALTER TABLE runs DROP COLUMN slot_claimed")
    await database.execute("ALTER TABLE provider_accounts DROP COLUMN link_id")
    await migrations._m015_slot_link_counter(database)
    await database.commit()
    assert (await db.get_run(playing))["slot_claimed"] == 1
    assert (await db.get_run(fresh))["slot_claimed"] == 0


# ===========================================================================
# Befund 2 (P1): a poll in flight must not undo „Zurück" (or any cursor move)
# ===========================================================================

async def _playing_run(fake_provider, *, cursor: int):
    """A v3 run (deck + plan) of the fake account, started, at *cursor*."""
    from app import accounts, db, runs
    from core.models import PlaylistRef, RunMode

    user_id = await db.get_or_create_user("local-r3")
    await db.upsert_provider_account(
        user_id=user_id, provider="fake", provider_user_id="u",
        display_name="U", market="DE", product_tier="premium",
        token={"access_token": "t"},
    )
    session = await accounts.open_session(user_id, "fake")
    created, _ = await runs.create_run_v3(
        session, PlaylistRef(provider="fake", id="pl1", name="Everything"),
        RunMode.CONTROLLER,
    )
    run_id, order = created.run_id, created.order
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
        for _ in range(cursor):
            await runs.advance(session, await runs.get_state(run_id, user_id),
                               reason=AdvanceReason.USER_SKIP)
    await runs.settle_probes()
    return run_id, user_id, order, session


async def _one_poll(fake_provider, run_id, user_id, snapshot, during_poll) -> None:
    """Run the watcher for exactly one poll; *during_poll* lands while the
    provider is still answering it (the poll's generation is already read)."""
    from app.watcher import Watcher

    calls = 0

    async def get_playback_state(token):
        nonlocal calls
        calls += 1
        if calls > 1:
            raise asyncio.CancelledError
        await during_poll()
        return snapshot

    fake_provider.get_playback_state = get_playback_state
    with contextlib.suppress(asyncio.CancelledError, TimeoutError):
        await asyncio.wait_for(Watcher()._playback_loop(run_id, user_id), 5)


async def test_r3_a_poll_in_flight_cannot_undo_zurueck(database, fake_provider):
    """Sol: `previous` did not move playback_gen; the delayed poll then
    booked „advanced" onto the old card and „Zurück" was undone."""
    from app import runs

    run_id, user_id, order, session = await _playing_run(fake_provider, cursor=1)

    async def zurueck():
        async with runs.advance_lock(run_id):
            await runs.previous(session, await runs.get_state(run_id, user_id))

    # Polled BEFORE „Zurück": card 1 is playing.
    stale = PlaybackState(is_playing=True, track_id=order[1], progress_ms=5_000,
                          duration_ms=180_000, device_id="dev1")
    await _one_poll(fake_provider, run_id, user_id, stale, zurueck)
    row = await _row(run_id)
    assert row["cursor"] == 0
    assert row["manual_state"] == "none"


async def test_r3_a_poll_in_flight_cannot_misjudge_weiter(database, fake_provider):
    """Same gap for „Weiter": the stale snapshot shows the card the listener
    just skipped away from — judged against the new cursor it looked like
    foreign music and opened a manual episode."""
    from app import runs

    run_id, user_id, order, session = await _playing_run(fake_provider, cursor=1)

    async def weiter():
        async with runs.advance_lock(run_id):
            await runs.advance(session, await runs.get_state(run_id, user_id),
                               reason=AdvanceReason.USER_SKIP)

    stale = PlaybackState(is_playing=True, track_id=order[1], progress_ms=170_000,
                          duration_ms=180_000, device_id="dev1")
    await _one_poll(fake_provider, run_id, user_id, stale, weiter)
    row = await _row(run_id)
    assert row["cursor"] == 2
    assert row["manual_state"] == "none"
    types = [e["type"] for e in await __import__("app.db").db.list_events(run_id)]
    assert "drift" not in types


@pytest.mark.parametrize("action", ["previous", "advance", "reset", "replan"])
async def test_r3_every_cursor_or_plan_change_is_a_new_generation(
    database, fake_provider, action,
):
    from app import runs

    run_id, user_id, _order, session = await _playing_run(fake_provider, cursor=1)
    before = (await _row(run_id))["playback_gen"]
    async with runs.advance_lock(run_id):
        state = await runs.get_state(run_id, user_id)
        if action == "previous":
            await runs.previous(session, state)
        elif action == "advance":
            await runs.advance(session, state, reason=AdvanceReason.USER_SKIP)
        elif action == "reset":
            await runs.reset_run(session, state)
        else:
            await runs.change_run_rules(state, {"skip_policy": "keep_open"})
        in_memory = state.playback_gen
    after = (await _row(run_id))["playback_gen"]
    assert after > before
    assert in_memory == after            # the caller's state moved with it


# ===========================================================================
# Befund 3 (P2): one time budget; no long Retry-After under the lock
# ===========================================================================

def _transport(responses):
    """httpx transport answering with *responses* in order (last one repeats)."""
    calls = {"n": 0}

    def handler(request):
        i = min(calls["n"], len(responses) - 1)
        calls["n"] += 1
        return responses[i]

    return httpx.MockTransport(handler), calls


async def test_r3_a_long_retry_after_is_not_sat_out_inside_the_budget():
    from providers import http as ph
    from providers.base import ProviderBusy

    transport, calls = _transport([httpx.Response(429, headers={"Retry-After": "30"})])
    started = time.monotonic()
    async with httpx.AsyncClient(transport=transport) as c:
        with ph.time_budget(15), pytest.raises(ProviderBusy) as info:
            await ph.request("GET", "https://api.test/x", client=c, provider="spotify")
    assert time.monotonic() - started < 2
    assert calls["n"] == 1
    assert info.value.retry_after_s == 30


async def test_r3_under_the_account_lock_a_long_retry_after_fails_fast(
    database, fake_provider,
):
    """Sol: 429 + Retry-After 30 was waited out twice UNDER the lock."""
    from app import runs
    from providers import http as ph
    from providers.base import ProviderQuotaError

    run_id, _user_id, _order = await _fake_run(fake_provider)
    transport, calls = _transport([httpx.Response(429, headers={"Retry-After": "30"})])
    started = time.monotonic()
    async with httpx.AsyncClient(transport=transport) as c, runs.advance_lock(run_id):
        with pytest.raises(ProviderQuotaError) as info:
            await asyncio.wait_for(
                ph.request("GET", "https://api.test/x", client=c, provider="spotify"),
                5,
            )
    assert time.monotonic() - started < 2
    assert calls["n"] == 1
    assert info.value.retry_after_s == 30


async def test_r3_a_short_retry_after_is_still_waited_out_without_lock():
    """Outside lock and budget nothing changes: a 1-second Retry-After is
    sat out and the retry succeeds."""
    from providers import http as ph

    transport, calls = _transport([
        httpx.Response(429, headers={"Retry-After": "1"}),
        httpx.Response(200, json={"ok": True}),
    ])
    async with httpx.AsyncClient(transport=transport) as c:
        assert await ph.request("GET", "https://api.test/x", client=c) == {"ok": True}
    assert calls["n"] == 2


@pytest.fixture
def small_budget(monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("HA_RESUME_BUDGET_SECONDS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def test_r3_ha_answers_spotify_busy_when_the_lock_stays_taken(
    client, spotify, ha_key, small_budget,
):
    """The account lock is held (a slow dashboard command) longer than the
    budget: HA gets a clear 503 in time and nothing changes."""
    from app import runs

    a = _stopped_run(client)
    taken = asyncio.Event()

    async def hold():
        async with runs.advance_lock(a):
            taken.set()
            await asyncio.sleep(3)

    client.portal.start_task_soon(hold)
    _call(client, taken.wait)
    started = time.monotonic()
    r = client.post(URL, json=HA, headers=AUTH)
    elapsed = time.monotonic() - started
    assert r.status_code == 503, r.text
    assert r.json()["error"] == "spotify_busy"
    assert elapsed < 2.5
    assert _run(client, a)["status"] == "stopped"


def _spotify_play_via_http(spotify, monkeypatch, retry_after: str):
    """Let the fake's play go through the REAL retry logic of providers.http
    against a service that keeps answering 429 with *retry_after*."""
    from providers import http as ph

    transport, calls = _transport([httpx.Response(429,
                                                  headers={"Retry-After": retry_after})])

    async def play(token, **kw):
        async with httpx.AsyncClient(transport=transport) as c:
            await ph.request("PUT", "https://api.test/me/player/play", client=c,
                             provider="spotify")

    monkeypatch.setattr(spotify, "play", play)
    return calls


def test_r3_ha_rate_limit_under_the_lock_answers_fast_and_restores(
    client, spotify, ha_key, monkeypatch,
):
    a = _stopped_run(client)
    _spotify_play_via_http(spotify, monkeypatch, "5")
    started = time.monotonic()
    r = client.post(URL, json=HA, headers=AUTH)
    assert time.monotonic() - started < 3
    assert r.status_code == 429, r.text
    assert r.json()["error"] == "spotify_rate_limited"
    assert _run(client, a)["status"] == "stopped"
    assert _call(client, _active_controller_ids) == []


def test_r3_ha_budget_exhausted_by_retries_is_spotify_busy(
    client, spotify, ha_key, small_budget, monkeypatch,
):
    a = _stopped_run(client)
    _spotify_play_via_http(spotify, monkeypatch, "1")
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 503, r.text
    body = r.json()
    assert body["error"] == "spotify_busy"
    assert "nichts wurde geändert" in body["message"]
    row = _run(client, a)
    assert row["status"] == "stopped" and row["device_id"] is None
    assert not row["slot_claimed"]


async def test_r3_the_queue_probe_runs_outside_the_lock(database, fake_provider):
    from app import accounts, runs

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    seen_locked: list[bool] = []
    real_queue = fake_provider.get_queue

    async def get_queue(token):
        binding = await __import__("app.db").db.run_binding(run_id)
        key = runs.account_key(binding["provider"], binding["account_id"],
                               binding["user_id"])
        seen_locked.append(runs._lock_for(key).locked())
        return await real_queue(token)

    fake_provider.get_queue = get_queue
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
        assert seen_locked == []             # not read under the lock
    await runs.settle_probes()
    assert seen_locked == [False]


async def test_r3_a_probe_from_an_older_generation_changes_nothing(
    database, fake_provider,
):
    """The probe read the queue, then the run was stopped: its verdict must
    not downgrade the run or send a re-assert play."""
    from app import accounts, db, execution, runs

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    fake_provider.drops_extra_uris = True            # the probe will say „no"
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
        await runs.stop_run(session, await runs.get_state(run_id, user_id))
    plays = len(fake_provider.played)
    await runs.settle_probes()
    state = await runs.get_state(run_id, user_id)
    assert state.execution_strategy == execution.URIS_WINDOW
    assert len(fake_provider.played) == plays
    assert "strategy_probe" not in [e["type"] for e in await db.list_events(run_id)]


# ===========================================================================
# Befund 4 (P2): the refresh compare-and-swap survives disconnect + reconnect
# ===========================================================================

async def test_r3_a_refresh_never_overwrites_a_reconnected_link(
    database, fake_provider, monkeypatch,
):
    """Disconnect + reconnect re-created the row with link_version 0 again —
    the refresh of the OLD link then matched and overwrote the new token."""
    import time as _time

    from app import accounts, db
    from providers.base import TokenBundle

    _, user_id, _ = await _fake_run(fake_provider)
    await db.update_account_token(user_id, "fake", {
        "access_token": "old", "refresh_token": "r1", "expires_at": 1,
    })

    async def refresh(token):
        # The listener disconnects and connects the SAME account again while
        # Spotify answers the refresh.
        await db.delete_provider_account(user_id, "fake")
        await db.upsert_provider_account(
            user_id=user_id, provider="fake", provider_user_id="u",
            display_name="U", market="DE", product_tier="premium",
            token={"access_token": "fresh-link",
                   "expires_at": int(_time.time()) + 3600},
        )
        return TokenBundle(access_token="old-refreshed", refresh_token="r2",
                           expires_at=int(_time.time()) + 3600)

    monkeypatch.setattr(fake_provider, "refresh", refresh)
    session = await accounts.open_session(user_id, "fake",
                                          expected_provider_user_id="u")
    stored = (await db.get_provider_account(user_id, "fake"))["token"]
    assert stored["access_token"] == "fresh-link"
    assert session.token.access_token == "fresh-link"


async def test_r3_every_link_gets_its_own_link_id(database):
    from app import db

    uid = await db.get_or_create_user("local-link")

    async def link():
        await db.upsert_provider_account(
            user_id=uid, provider="spotify", provider_user_id="sp",
            display_name="S", market="DE", product_tier="premium",
            token={"access_token": "t"},
        )
        return (await db.get_provider_account(uid, "spotify"))["link_id"]

    first = await link()
    relinked = await link()
    await db.delete_provider_account(uid, "spotify")
    reconnected = await link()
    assert len({first, relinked, reconnected}) == 3
    assert not await db.update_account_token(uid, "spotify", {"access_token": "x"},
                                             expect_link_id=first)


# ===========================================================================
# Befund 5 (P2): play_seq on every confirmed play, never handed out twice
# ===========================================================================

async def _paused_spotify_run(uid: int, name: str) -> int:
    from app import db
    return await db.create_run(user_id=uid, provider="spotify", playlist_id=name,
                               playlist_name=name, mode="controller",
                               order=["a", "b", "c"], status="paused")


async def test_r3_a_booked_advance_counts_as_the_latest_play(database):
    """Sol: book_advance stamped last_played_at but not play_seq, so HA kept
    choosing a run whose last play was older."""
    from app import db
    from app.routes_ha import latest_resumable_run

    uid = await db.get_or_create_user("local-book")
    x = await _paused_spotify_run(uid, "x")
    y = await _paused_spotify_run(uid, "y")
    await db.update_run(x, mark_played=True)
    await db.update_run(y, mark_played=True)
    assert (await latest_resumable_run([uid]))["id"] == y
    assert await db.book_advance(x, event_key="x:1:1:a:b", event_type="advanced",
                                 seq=1, cursor=1)
    assert (await db.get_run(x))["play_seq"] > (await db.get_run(y))["play_seq"]
    assert (await latest_resumable_run([uid]))["id"] == x


async def test_r3_a_deleted_runs_play_seq_is_never_handed_out_again(database):
    from app import db

    uid = await db.get_or_create_user("local-del")
    x = await _paused_spotify_run(uid, "x")
    y = await _paused_spotify_run(uid, "y")
    await db.update_run(x, mark_played=True)
    await db.update_run(y, mark_played=True)
    highest = (await db.get_run(y))["play_seq"]
    await db.hard_delete_run(y)
    z = await _paused_spotify_run(uid, "z")
    await db.update_run(z, mark_played=True)
    assert (await db.get_run(z))["play_seq"] > highest


async def test_r3_an_observation_also_draws_from_the_counter(database):
    from app import db

    uid = await db.get_or_create_user("local-obs")
    x = await _paused_spotify_run(uid, "x")
    y = await _paused_spotify_run(uid, "y")
    await db.update_run(y, mark_played=True)
    assert await db.record_observation(x, track_id="a", progress_ms=1_000,
                                       duration_ms=180_000, satisfied=False)
    assert (await db.get_run(x))["play_seq"] > (await db.get_run(y))["play_seq"]


# ===========================================================================
# Eigenprüfung: a never-started run is not watched either
# ===========================================================================

async def test_r3_the_supervisor_does_not_watch_a_never_started_run(
    database, fake_provider,
):
    """ensure_all re-armed EVERY 'active' run — a fresh deal nobody started
    then had its own watcher judging the listener's music (drift, manual
    episode) against a deck that never played."""
    from app import accounts, db, runs
    from app.watcher import Watcher

    fresh_id, user_id, _order = await _fake_run(fake_provider)
    # Teständerung Runde 4: the shared fixture now stands for a run whose
    # play landed — this test needs a fresh, never-started one.
    await db.update_run(fresh_id, slot_claimed=False)
    watcher = Watcher()
    try:
        assert await watcher.ensure_all() == 0
        assert not watcher.is_watching(fresh_id)
        session = await accounts.open_session(user_id, "fake")
        async with runs.advance_lock(fresh_id):
            await runs.start(session, await runs.get_state(fresh_id, user_id),
                             device_id="dev1")
        await runs.settle_probes()
        assert await watcher.ensure_all() == 1          # now it really plays
        assert watcher.is_watching(fresh_id)
    finally:
        await watcher.stop_all()

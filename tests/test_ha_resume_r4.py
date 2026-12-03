"""Sol-Review Runde 4 (STOPP) — ONE bookkeeping for every landed play.

Both P1 findings had the same root: several paths put a play on Spotify
(Start, Weiter, Zurück, Home Assistant, the watcher …) and each booked it
differently.  Since Runde 4 every one of them calls :func:`runs.on_play_landed`
— and every path is listed in :data:`runs.PLAY_PATHS` and proven here.

Each finding test fails on e95e7f8 for the reason Sol described.  Concurrency
tests are deterministic: the "concurrent" action runs INSIDE the hooked
provider call, never by timing.
"""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest

from core.models import AdvanceReason, PlaybackState
from tests import test_ha_resume as _r2
from tests import test_policies as _pol
from tests.conftest import armed_watchers
from tests.test_api import connect, deal
from tests.test_ha_resume import AUTH, URL, _call

# Fixtures of the earlier rounds, shared (assigned, not imported, so the test
# parameters of the same name do not read as redefinitions).
client = _r2.client
ha_key = _r2.ha_key
spotify = _r2.spotify
service = _pol.service

HA = {"device_name": "Fake Speaker"}


def _run(client, run_id: int) -> dict:
    from app import db

    async def go():
        return await db.get_run(run_id)
    return _call(client, go)


def _new_run(client, sibling: int, name: str) -> int:
    """A further, independent run of the same identity and playlist — what
    the dashboard's „Neuen Hörvorgang anlegen" (own name) creates.  ``deal``
    would resume the one live run instead (build_run's v2 rule)."""
    from app import accounts, db, runs
    from core.models import PlaylistRef, RunMode

    async def go():
        user_id = int((await db.get_run(sibling))["user_id"])
        session = await accounts.open_session(user_id, "spotify")
        state, _ = await runs.create_run_v3(
            session, PlaylistRef(provider="spotify", id="pl1", name="Everything"),
            RunMode.CONTROLLER, name=name,
        )
        return state.run_id
    return _call(client, go)


def _watching(client, run_id: int) -> bool:
    return bool(client.get(f"/api/runs/{run_id}").json()["watcher"]["watching"])


def _events(client, run_id: int) -> list[str]:
    return [e["type"] for e in client.get(f"/api/runs/{run_id}/events").json()["events"]]


def _play(client, run_id: int, path: str, **body):
    """Send one transport command of the player; return the JSON answer."""
    endpoint = {"start": "start", "advance": "advance", "previous": "previous",
                "device": "device"}[path]
    if path == "start":
        body.setdefault("device_id", "dev1")
    if path == "device":
        body.setdefault("device_id", "dev1")
    if path == "advance":
        body.setdefault("reason", "user_skip")
    r = client.post(f"/api/runs/{run_id}/{endpoint}", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _assert_playing(client, run_id: int, answer: dict | None = None) -> dict:
    """The state every landed play must leave behind."""
    row = _run(client, run_id)
    assert row["status"] == "active"
    assert row["slot_claimed"] == 1
    assert row["play_seq"] > 0
    assert _watching(client, run_id)
    if answer is not None:
        assert answer["status"] == "active"
        assert answer["watcher"]["watching"] is True
    return row


# ===========================================================================
# Befund 1 (P1): „Zurück" plays A, HA resumed B
# ===========================================================================

def test_r4_zurueck_on_a_paused_run_makes_it_the_run_ha_resumes(client, spotify, ha_key):
    """Sol: A to title 2 and paused, B started and paused, „Zurück" in A —
    Spotify played A, A stayed 'paused' with its old play_seq, HA started B."""
    connect(client, "spotify")
    a = deal(client, provider="spotify")["run_id"]
    _play(client, a, "start")
    _play(client, a, "advance")                       # A at title 2
    assert client.post(f"/api/runs/{a}/pause").status_code == 200
    b = _new_run(client, a, "B")
    _play(client, b, "start")
    assert client.post(f"/api/runs/{b}/pause").status_code == 200
    b_seq = _run(client, b)["play_seq"]

    answer = _play(client, a, "previous")             # Spotify plays A now
    row = _assert_playing(client, a, answer)
    assert row["play_seq"] > b_seq                    # A is the latest play
    assert spotify.state.track_id == answer["current"]["id"]

    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == a                    # … and HA continues A
    assert _run(client, b)["status"] == "paused"


def test_r4_zurueck_on_a_paused_run_pauses_the_other_ready_run(client, spotify):
    """The landed „Zurück" takes the slot: a ready (never started) run of the
    account steps back, exactly as on „Start"."""
    connect(client, "spotify")
    a = deal(client, provider="spotify")["run_id"]
    _play(client, a, "start")
    _play(client, a, "advance")
    client.post(f"/api/runs/{a}/pause")
    b = _new_run(client, a, "B")                      # ready, not started
    assert _run(client, b)["status"] == "active"
    _assert_playing(client, a, _play(client, a, "previous"))
    assert _run(client, b)["status"] == "paused"
    assert "slot_yielded" in _events(client, b)


# ===========================================================================
# Befund 2 (P1): „Weiter" before „Start" played without a watcher
# ===========================================================================

@pytest.mark.parametrize("path", ["advance", "previous"])
def test_r4_weiter_or_zurueck_before_start_runs_with_a_watcher(client, spotify, path):
    """Sol: the API answered ``watching: false``, the button stayed on
    „Hörvorgang fortsetzen" and the supervisor took over only after up to
    60 s.  Now the answer of the very command says watching."""
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    answer = _play(client, run_id, path)
    _assert_playing(client, run_id, answer)
    assert spotify.played                             # it really played


def test_r4_the_player_derives_its_running_state_from_the_server():
    """player.js: after ANY transport answer the button follows the server's
    ``status``/``watcher.watching`` (remote), not the button that was pressed.
    The browser flow itself is exercised in the self-check (PR text)."""
    from pathlib import Path

    js = (Path(__file__).resolve().parents[1] / "app/static/player.js").read_text()
    move = js[js.index("async move(endpoint, body)"):]
    move = move[:move.index("\n  }\n")]
    assert "this.adoptRemoteState()" in move
    adopt = js[js.index("adoptRemoteState() {"):]
    adopt = adopt[:adopt.index("\n  }\n")]
    assert "this.playing = this.remoteRunning(this.state)" in adopt
    running = js[js.index("remoteRunning(state) {"):]
    running = running[:running.index("\n  }\n")]
    assert 'state?.status === "active"' in running
    assert "watcher?.watching" in running


# ===========================================================================
# Befund 3 (P2): the old watcher survived „Neuer Durchlauf"
# ===========================================================================

def test_r4_a_new_cycle_ends_the_watcher_of_the_old_cycle(client, spotify):
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    _play(client, run_id, "start")
    assert _watching(client, run_id)
    r = client.post(f"/api/runs/{run_id}/reset", json={"confirm": True})
    assert r.status_code == 200, r.text
    assert not _watching(client, run_id)
    row = _run(client, run_id)
    assert row["status"] == "active" and not row["slot_claimed"]   # ready
    # … and the next start drives it again.
    _assert_playing(client, run_id, _play(client, run_id, "start"))


def test_r4_a_new_cycle_right_after_completion_is_ready_and_unwatched(client, spotify):
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    _play(client, run_id, "start")
    total = _run(client, run_id)["order"]
    for _ in range(len(total)):
        answer = client.post(f"/api/runs/{run_id}/advance",
                             json={"reason": "user_skip"}).json()
    assert answer["status"] == "completed"
    # Self-check finding: a finished deck is not reported as watched any more.
    assert answer["watcher"]["watching"] is False
    assert not _watching(client, run_id)
    assert client.post(f"/api/runs/{run_id}/reset",
                       json={"confirm": True}).status_code == 200
    row = _run(client, run_id)
    assert row["status"] == "active" and not row["slot_claimed"]
    assert not _watching(client, run_id)
    _assert_playing(client, run_id, _play(client, run_id, "start"))


async def test_r4_a_poll_is_never_judged_for_a_run_without_the_slot(
    database, fake_provider,
):
    """The second half of the finding: the watcher re-checks ``slot_claimed``
    when it judges a poll.  The slot goes away WHILE the poll is in flight
    (without a generation change, so only the new check can catch it) — the
    finished track must not be booked, nothing may be sent."""
    from app import accounts, db, runs
    from app.watcher import Watcher

    run_id, user_id, order = await _r2._fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
    await runs.settle_probes()
    plays = len(fake_provider.played)
    seen = asyncio.Event()

    async def get_playback_state(token):
        if seen.is_set():
            raise asyncio.CancelledError           # second poll: stop the test
        seen.set()
        # In flight: the slot goes away (e.g. yielded / new cycle) …
        await db.get_db().execute(
            "UPDATE runs SET slot_claimed = 0 WHERE id = ?", (run_id,))
        await db.get_db().commit()
        # … and the snapshot says: our card has ended, the next one plays.
        return PlaybackState(is_playing=True, track_id=order[1], progress_ms=500,
                             duration_ms=180_000, device_id="dev1")

    fake_provider.get_playback_state = get_playback_state
    await Watcher()._playback_loop(run_id, user_id)   # returns: not driven
    row = await db.get_run(run_id)
    assert row["cursor"] == 0
    assert len(fake_provider.played) == plays


# ===========================================================================
# Befund 4 (P2): the M015 backfill took a merely prepared run as playing
# ===========================================================================

@pytest.mark.parametrize(
    ("ledger", "claimed"),
    [
        (["started"], 1),
        (["started", "advanced"], 1),
        (["started", "paused", "resumed"], 0),          # „Fortsetzen" only
        (["started", "stopped", "resumed"], 0),
        (["started", "cycle_reset"], 0),                # „Neuer Durchlauf"
        (["started", "slot_yielded"], 0),
        (["started", "watcher_stopped"], 0),            # in doubt: no slot
        (["started", "paused", "resumed", "replayed"], 1),
        ([], 0),                                        # no evidence at all
    ],
)
async def test_r4_m015_backfill_follows_the_latest_playback_event(
    database, ledger, claimed,
):
    from app import db, migrations

    uid = await db.get_or_create_user("local-m015-r4")
    rid = await db.create_run(user_id=uid, provider="spotify", playlist_id="p",
                              playlist_name="p", mode="controller",
                              order=["a", "b"], status="active")
    await db.update_run(rid, mark_played=True)            # play_seq > 0
    for kind in ledger:
        await db.record_event(rid, kind, cursor=0)
    # An ignored, newer, non-playback event must not decide anything.
    await db.record_event(rid, "track_favorited", cursor=0)
    await database.commit()
    await database.execute("DROP TRIGGER trg_runs_play_seq")
    await database.execute("DROP TABLE play_counter")
    await database.execute("ALTER TABLE runs DROP COLUMN slot_claimed")
    await database.execute("ALTER TABLE provider_accounts DROP COLUMN link_id")
    await migrations._m015_slot_link_counter(database)
    await database.commit()
    assert (await db.get_run(rid))["slot_claimed"] == claimed


async def test_r4_m015_a_stale_advance_is_no_evidence(database):
    from app import db, migrations

    uid = await db.get_or_create_user("local-m015-r4b")
    rid = await db.create_run(user_id=uid, provider="spotify", playlist_id="p",
                              playlist_name="p", mode="controller",
                              order=["a"], status="active")
    await db.update_run(rid, mark_played=True)
    await db.record_event(rid, "paused", cursor=0)
    await db.record_event(rid, "resumed", cursor=0)
    await db.record_event(rid, "advanced", cursor=0, reason="stale", applied=False)
    await database.commit()
    await database.execute("DROP TRIGGER trg_runs_play_seq")
    await database.execute("DROP TABLE play_counter")
    await database.execute("ALTER TABLE runs DROP COLUMN slot_claimed")
    await database.execute("ALTER TABLE provider_accounts DROP COLUMN link_id")
    await migrations._m015_slot_link_counter(database)
    await database.commit()
    assert (await db.get_run(rid))["slot_claimed"] == 0


# ===========================================================================
# Befund 5 (P2): the time budget is binding — and the answer is honest
# ===========================================================================

def _slow_transport(seconds: float):
    """A service that answers only after *seconds* (a trickling response)."""
    calls = {"n": 0}

    async def handler(request):
        calls["n"] += 1
        await asyncio.sleep(seconds)
        return httpx.Response(204)

    return httpx.MockTransport(handler), calls


@pytest.mark.parametrize(("method", "maybe_sent"), [("PUT", True), ("GET", False)])
async def test_r4_a_slow_answer_never_outlasts_the_budget(method, maybe_sent):
    """Sol: a slowly arriving answer overran the budget — httpx timeouts are
    per phase, not for the whole call.  Now the call is cut at the absolute
    deadline, and a cut COMMAND is marked as possibly delivered."""
    from providers import http as ph
    from providers.base import ProviderBusy

    transport, calls = _slow_transport(5)
    started = time.monotonic()
    async with httpx.AsyncClient(transport=transport) as c:
        with ph.time_budget(1), pytest.raises(ProviderBusy) as info:
            await ph.request(method, "https://api.test/me/player/play",
                             client=c, provider="spotify", expect_json=False)
    assert time.monotonic() - started < 1.5
    assert calls["n"] == 1
    assert info.value.maybe_sent is maybe_sent


@pytest.fixture
def small_budget(monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("HA_RESUME_BUDGET_SECONDS", "1")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def _slow_spotify_play(spotify, monkeypatch, seconds: float):
    """The fake's play goes through the REAL providers.http request against a
    service that answers too late."""
    from providers import http as ph

    transport, calls = _slow_transport(seconds)

    async def play(token, **kw):
        async with httpx.AsyncClient(transport=transport) as c:
            await ph.request("PUT", "https://api.test/me/player/play", client=c,
                             provider="spotify", expect_json=False)

    monkeypatch.setattr(spotify, "play", play)
    return calls


def test_r4_a_timed_out_ha_start_leaves_every_run_as_it_was(
    client, spotify, ha_key, small_budget, monkeypatch,
):
    """Sol: on 503 spotify_busy a previously READY run stayed 'paused' while
    the answer said nothing was changed.  Now nothing is written before the
    play lands — and the answer does not claim „nichts geändert" for a
    command that may have reached Spotify."""
    connect(client, "spotify")
    a = deal(client, provider="spotify")["run_id"]
    _play(client, a, "start")
    client.post(f"/api/runs/{a}/stop")                 # A: last played, stopped
    b = _new_run(client, a, "B")                       # B: ready, never started
    before = {rid: _run(client, rid) for rid in (a, b)}

    calls = _slow_spotify_play(spotify, monkeypatch, 5)
    started = time.monotonic()
    r = client.post(URL, json=HA, headers=AUTH)
    assert time.monotonic() - started < 2.5
    assert calls["n"] == 1
    assert r.status_code == 503, r.text
    body = r.json()
    assert body["error"] == "spotify_busy"
    assert body["maybe_sent"] is True
    assert "nichts wurde geändert" not in body["message"]
    for rid in (a, b):
        now = _run(client, rid)
        for key in ("status", "slot_claimed", "play_seq", "playback_gen",
                    "device_id", "cursor"):
            assert now[key] == before[rid][key], (rid, key)
    assert "slot_yielded" not in _events(client, b)


def test_r4_a_refused_ha_start_leaves_the_ready_run_ready(client, spotify, ha_key):
    """The same with a plain refusal (device gone): B stays ready."""
    connect(client, "spotify")
    a = deal(client, provider="spotify")["run_id"]
    _play(client, a, "start")
    client.post(f"/api/runs/{a}/stop")
    b = _new_run(client, a, "B")
    spotify.fail_play = True
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code >= 400
    assert _run(client, b)["status"] == "active"
    assert _run(client, a)["status"] == "stopped"


# ===========================================================================
# Every play path calls on_play_landed — and only it books the play
# ===========================================================================

@pytest.fixture
def landed(monkeypatch):
    """Record every call of runs.on_play_landed (and still run it)."""
    from app import runs

    calls: list[tuple[int, str]] = []
    real = runs.on_play_landed

    async def spy(state, *, via, **kw):
        calls.append((state.run_id, via))
        return await real(state, via=via, **kw)

    monkeypatch.setattr(runs, "on_play_landed", spy)
    return calls


def test_r4_the_play_paths_are_exactly_the_documented_ones():
    """Guard: a new play path must be added to PLAY_PATHS (and tested here)."""
    import re
    from pathlib import Path

    from app import runs

    root = Path(__file__).resolve().parents[1]
    src = (root / "app/runs.py").read_text()
    used = set(re.findall(r'on_play_landed\(\s*state,\s*via="([a-z_]+)"', src))
    assert used == set(runs.PLAY_PATHS)
    # Nobody outside runs.py sends a play command of a run (the demo-only
    # „manual play" of routes_api simulates the LISTENER, not a run).
    for path in ("app/routes_api.py", "app/routes_ha.py", "app/watcher.py"):
        text = (root / path).read_text()
        text = text.replace(
            'await provider.play(None, track_ids=[track_id], device_id="demo-speaker")', "")
        assert "provider.play(" not in text and "_apply(" not in text, path
        assert "play_context(" not in text and "skip_next(" not in text, path


@pytest.mark.parametrize("path", ["start", "advance", "previous", "device"])
def test_r4_every_player_path_books_through_on_play_landed(
    client, spotify, landed, path,
):
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    client.post(f"/api/runs/{run_id}/pause")               # paused before the play
    ready = _new_run(client, run_id, "Bereit")             # ready, never played
    assert _run(client, ready)["status"] == "active"
    answer = _play(client, run_id, path)
    assert (run_id, "advance" if path == "advance" else
            "previous" if path == "previous" else "start") in landed
    _assert_playing(client, run_id, answer)
    assert _run(client, ready)["status"] == "paused"


def test_r4_manual_decision_resume_books_through_on_play_landed(
    client, spotify, landed,
):
    from app import db

    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    _play(client, run_id, "start")

    async def awaiting():
        await db.update_run(run_id, manual_state="awaiting_decision")
    _call(client, awaiting)
    landed.clear()
    r = client.post(f"/api/runs/{run_id}/manual-decision", json={"action": "resume"})
    assert r.status_code == 200, r.text
    assert (run_id, "start") in landed
    _assert_playing(client, run_id)


def test_r4_ha_resume_books_through_on_play_landed(client, spotify, ha_key, landed):
    connect(client, "spotify")
    a = deal(client, provider="spotify")["run_id"]
    _play(client, a, "start")
    client.post(f"/api/runs/{a}/stop")
    landed.clear()
    r = client.post(URL, json=HA, headers=AUTH)
    assert r.status_code == 200, r.text
    assert landed == [(a, "start")]
    _assert_playing(client, a)


def test_r4_reassert_after_a_rule_change_books_through_on_play_landed(
    client, spotify, landed,
):
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    _play(client, run_id, "start")
    seq = _run(client, run_id)["play_seq"]
    landed.clear()
    r = client.post(f"/api/runs/{run_id}/rules",
                    json={"rules": {"skip_policy": "keep_open"}})
    assert r.status_code == 200, r.text
    if r.json()["window"] == "reasserted":
        assert landed == [(run_id, "reassert")]
        assert _run(client, run_id)["play_seq"] > seq
    else:                                   # the audible window did not change
        assert landed == []
    _assert_playing(client, run_id)


async def test_r4_the_watcher_advance_books_through_on_play_landed(
    database, fake_provider, landed,
):
    from app import accounts, db, runs

    run_id, user_id, _order = await _r2._fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
        landed.clear()
        # A natural end inside the asserted window sends nothing (the context
        # plays on by itself) — nothing lands, nothing is booked as a play.
        await runs.advance(session, await runs.get_state(run_id, user_id),
                           reason=AdvanceReason.TRACK_ENDED)
        assert landed == []
        # The watcher's command path: the context ran out (ADR-005) — the
        # next card is asserted, and that play lands.
        await runs.advance(session, await runs.get_state(run_id, user_id),
                           reason=AdvanceReason.TRACK_ENDED, context_lost=True)
    assert landed == [(run_id, "advance")]
    row = await db.get_run(run_id)
    assert row["status"] == "active" and row["slot_claimed"] == 1
    assert run_id in armed_watchers


async def test_r4_manual_auto_resume_books_through_on_play_landed(service, landed):
    from app import db, runs

    state = await _pol._run(service, name="auto-resume-r4")
    await runs.start(service.session, state, device_id="dev1")
    await runs.manual_tick(service.session, state, drifted=True, now=1_000.0)
    landed.clear()
    assert await runs.manual_tick(
        service.session, state, drifted=False, now=1_010.0
    ) == runs.MANUAL_NONE
    assert landed == [(state.run_id, "manual_resume")]
    assert (await db.get_run(state.run_id))["slot_claimed"] == 1


async def test_r4_the_probe_reassert_books_through_on_play_landed(service, landed):
    from app import db, runs

    service.provider.drops_extra_uris = True
    state = await _pol._run(service, name="probe-r4")
    await runs.start(service.session, state, device_id="dev1")
    await runs.settle_probes()
    assert (state.run_id, "probe") in landed
    assert (await db.get_run(state.run_id))["slot_claimed"] == 1


async def test_r4_a_refused_play_books_nothing(database, fake_provider, landed):
    """No landing, no booking: status, slot, play_seq, generation unchanged."""
    from app import accounts, db, runs
    from providers.base import ProviderError

    run_id, user_id, _order = await _r2._fake_run(fake_provider)
    await db.update_run(run_id, status="paused")
    before = await db.get_run(run_id)
    session = await accounts.open_session(user_id, "fake")
    fake_provider.fail_play = True
    for action in ("start", "previous"):
        async with runs.advance_lock(run_id):
            state = await runs.get_state(run_id, user_id)
            with pytest.raises(ProviderError):
                if action == "start":
                    await runs.start(session, state, device_id="dev9")
                else:
                    await runs.previous(session, state)
    after = await db.get_run(run_id)
    for key in ("status", "slot_claimed", "play_seq", "playback_gen",
                "device_id", "cursor"):
        assert after[key] == before[key], key
    assert landed == []
    assert armed_watchers == []


# ===========================================================================
# App restart with a playing run
# ===========================================================================

def test_r4_a_restart_rearms_the_playing_run_and_not_the_ready_one(spotify):
    """The process dies while A plays and B is a ready deal; after the boot
    the supervisor watches A again (it is still the one playing) and leaves
    B alone."""
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        connect(c, "spotify")
        a = deal(c, provider="spotify")["run_id"]
        _play(c, a, "start")
        cookies = dict(c.cookies)
    with TestClient(app, cookies=cookies) as c:
        assert _watching(c, a)
        row = _run(c, a)
        assert row["status"] == "active" and row["slot_claimed"] == 1
        b = _new_run(c, a, "B")
        assert _run(c, b)["status"] == "paused"        # A still plays
        assert not _watching(c, b)

"""POST /api/integrations/ha/resume — the narrow Home Assistant entry point.

The fake connector is registered under the id ``spotify`` so the endpoint's
real path (account lookup, token, device listing, runs.resume_run, runs.start,
watcher) runs unchanged and without network access.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
import pytest
from fastapi.testclient import TestClient

from core.models import Device, PlaylistRef
from providers.base import ProviderError
from tests.conftest import FakeProvider
from tests.test_api import connect

KEY = "test-ha-key-0123456789abcdef"
URL = "/api/integrations/ha/resume"
AUTH = {"Authorization": f"Bearer {KEY}"}
GATE_REFUSAL = {"detail": "Zugangscode nötig. Lade die Seite neu."}


def _env(monkeypatch, **values):
    from app.config import get_settings

    for name, value in values.items():
        monkeypatch.setenv(name, value)
    get_settings.cache_clear()


@pytest.fixture
def spotify(monkeypatch):
    from providers import registry

    provider = FakeProvider("spotify")
    real_list = provider.list_playlists

    async def playlists(token):
        # A second readable playlist, so two runs can exist side by side.
        return [*await real_list(token),
                PlaylistRef(provider="spotify", id="pl2", name="Zweite",
                            track_count=len(provider.tracks))]

    provider.list_playlists = playlists
    monkeypatch.setitem(registry._PROVIDERS, "spotify", provider)
    return provider


@pytest.fixture
def ha_on(monkeypatch):
    from app.config import get_settings

    _env(monkeypatch, HA_RESUME_KEY=KEY, HA_RESUME_SPOTIFY_USER="fake-user")
    yield
    get_settings.cache_clear()


@pytest.fixture
def client():
    from app.main import app

    with TestClient(app) as c:
        yield c


def deal(client, playlist_id: str = "pl1") -> int:
    r = client.post("/api/runs", json={
        "provider": "spotify", "playlist_id": playlist_id, "mode": "controller",
    })
    assert r.status_code == 202, r.text
    job_id = r.json()["job_id"]
    deadline = time.time() + 10
    while time.time() < deadline:
        snap = client.get(f"/api/jobs/{job_id}").json()
        if snap["status"] == "done":
            return int(snap["result"]["run_id"])
        assert snap["status"] != "error", snap
        time.sleep(0.05)
    pytest.fail("job did not finish in time")


def played_and_stopped(client) -> int:
    """A run that really played, then was stopped in the dashboard."""
    connect(client, "spotify")
    run_id = deal(client)
    r = client.post(f"/api/runs/{run_id}/start", json={"device_id": "dev1"})
    assert r.status_code == 200, r.text
    assert client.post(f"/api/runs/{run_id}/stop").json()["status"] == "stopped"
    return run_id


def status_of(client, run_id: int) -> str:
    return client.get(f"/api/runs/{run_id}").json()["status"]


def two_devices(spotify, monkeypatch):
    async def devices(token):
        return [Device(id="dev-kitchen", name="Küche", kind="speaker"),
                Device(id="dev-living", name="Wohnzimmer Echo", kind="speaker")]

    monkeypatch.setattr(spotify, "list_devices", devices)


async def written(request):
    """What httpcore reports when it starts writing a request — the event
    ``providers.http`` counts as "sent".  A MockTransport has no connection,
    so a handler that stands for "the request went out" calls this first; a
    handler that stands for a connect failure does not."""
    trace = request.extensions.get("trace")
    if trace is not None:
        await trace("http11.send_request_headers.started", {"request": request})


def wire_play(spotify, monkeypatch, handler, *, delay_before_http: float = 0):
    """Send the fake connector's play calls through the REAL
    ``providers.http.request`` (MockTransport *handler*) before the fake books
    them — so the endpoint sees "sent" exactly where production does: on the
    HTTP level (see :func:`written`).  *delay_before_http* stands for
    connector work before the request (e.g. the per-account player lock)."""
    from providers import http as provider_http

    def wired(real):
        async def play(token, **kwargs):
            if delay_before_http:
                await asyncio.sleep(delay_before_http)
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
                await provider_http.request(
                    "PUT", "https://api.spotify.test/v1/me/player/play",
                    provider="spotify", client=c, expect_json=False,
                )
            return await real(token, **kwargs)
        return play

    monkeypatch.setattr(spotify, "play", wired(spotify.play))
    monkeypatch.setattr(spotify, "play_context", wired(spotify.play_context))


# -- protection ---------------------------------------------------------------

def test_without_key_the_endpoint_is_disabled(client, spotify, monkeypatch):
    _env(monkeypatch, HA_RESUME_SPOTIFY_USER="fake-user")
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["error"] == "disabled"


def test_without_spotify_user_the_endpoint_is_disabled(client, spotify, monkeypatch):
    _env(monkeypatch, HA_RESUME_KEY=KEY)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["error"] == "disabled"


@pytest.mark.parametrize("header", [None, "Bearer nope", f"Basic {KEY}", f"Bearer {KEY}x",
                                    "Bearer äöü".encode()])
def test_missing_or_wrong_key_is_401(client, spotify, ha_on, header):
    played_and_stopped(client)
    headers = {"Authorization": header} if header else {}
    r = client.post(URL, json={"device_name": "Fake"}, headers=headers)
    assert r.status_code == 401
    assert r.json() == {"ok": False, "error": "unauthorized",
                        "message": "Schlüssel fehlt oder ist falsch."}
    assert "available_devices" not in r.text


def test_configured_account_not_connected_is_404(client, spotify, monkeypatch):
    _env(monkeypatch, HA_RESUME_KEY=KEY, HA_RESUME_SPOTIFY_USER="someone-else")
    played_and_stopped(client)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "account_not_found"


# -- access gate ----------------------------------------------------------------

def _gated_client_with_run(monkeypatch, spotify):
    """Create the run without a gate, then switch the gate on, fresh cookies."""
    from app.main import app

    c = TestClient(app)
    c.__enter__()
    run_id = played_and_stopped(c)
    _env(monkeypatch, ACCESS_CODE="door")
    c.cookies.clear()
    return c, run_id


def test_gate_exception_reaches_the_endpoint(spotify, ha_on, monkeypatch):
    c, run_id = _gated_client_with_run(monkeypatch, spotify)
    try:
        r = c.post(URL, json={}, headers=AUTH)
        assert r.status_code == 200, r.text
        assert r.json()["run_id"] == run_id
        # Everything else under /api stays behind the gate.
        assert c.get("/api/runs").status_code == 401
    finally:
        c.__exit__(None, None, None)


@pytest.mark.parametrize("method, path", [
    ("GET", URL),
    ("PUT", URL),
    ("DELETE", URL),
    ("POST", URL + "/"),
    ("POST", URL + "x"),
    ("POST", "/api/integrations/ha/%72esume"),
    ("POST", "/api/integrations/ha%2Fresume"),
    ("POST", "/api/integrations/HA/resume"),
    ("POST", "/api/integrations/ha"),
    ("POST", "/api/runs"),
])
def test_gate_blocks_neighbouring_paths_and_methods(spotify, ha_on, monkeypatch,
                                                    method, path):
    c, _ = _gated_client_with_run(monkeypatch, spotify)
    try:
        r = c.request(method, path, json={}, headers=AUTH)
        assert r.status_code == 401
        assert r.json() == GATE_REFUSAL
    finally:
        c.__exit__(None, None, None)


@pytest.mark.parametrize("method, raw_path, allowed", [
    ("POST", b"/api/integrations/ha/resume", True),
    ("GET", b"/api/integrations/ha/resume", False),
    ("HEAD", b"/api/integrations/ha/resume", False),
    ("post", b"/api/integrations/ha/resume", False),
    ("POST", b"/api/integrations/ha/%72esume", False),
    ("POST", b"/api/integrations/ha/resume/../resume", False),
    ("POST", b"//api/integrations/ha/resume", False),
    ("POST", b"/api/integrations/ha/resume/", False),
    ("POST", b"/api/integrations/ha/./resume", False),
])
def test_gate_exception_matches_only_the_exact_raw_post(method, raw_path, allowed):
    """Variants an HTTP client would normalise away, checked on the raw scope.

    The decoded ``path`` is what a lenient proxy or router might make of the
    raw bytes; the gate must look at both and accept only the exact pair.
    """
    from urllib.parse import unquote

    from starlette.requests import Request

    from app.gate import _is_ha_resume

    for decoded in {unquote(raw_path.decode()), URL}:
        scope = {"type": "http", "method": method, "path": decoded,
                 "raw_path": raw_path, "headers": [], "query_string": b""}
        expect = allowed and decoded == URL
        assert _is_ha_resume(Request(scope)) is expect, (method, raw_path, decoded)


def test_gate_still_blocks_when_the_key_is_wrong(spotify, ha_on, monkeypatch):
    # The exception is for the path; the endpoint's own key check still holds.
    c, _ = _gated_client_with_run(monkeypatch, spotify)
    try:
        r = c.post(URL, json={}, headers={"Authorization": "Bearer nope"})
        assert r.status_code == 401
        assert r.json()["error"] == "unauthorized"
    finally:
        c.__exit__(None, None, None)


# -- choosing the run -------------------------------------------------------------

def test_no_run_at_all_is_404(client, spotify, ha_on):
    connect(client, "spotify")
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "no_run"


def test_a_never_played_run_is_not_chosen(client, spotify, ha_on):
    connect(client, "spotify")
    fresh = deal(client)                       # dealt, never started
    plays = len(spotify.played)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "no_run"
    assert len(spotify.played) == plays
    assert status_of(client, fresh) == "active"


def test_a_newer_unplayed_run_does_not_win_over_the_played_one(client, spotify, ha_on):
    connect(client, "spotify")
    played = deal(client)
    assert client.post(f"/api/runs/{played}/start",
                       json={"device_id": "dev1"}).status_code == 200
    newer = deal(client, "pl2")                # newer, created 'paused', never played
    assert newer != played
    assert status_of(client, newer) == "paused"

    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == played
    assert status_of(client, newer) == "paused"


def test_the_most_recently_played_run_wins(client, spotify, ha_on):
    connect(client, "spotify")
    first = deal(client)
    client.post(f"/api/runs/{first}/start", json={"device_id": "dev1"})
    client.post(f"/api/runs/{first}/stop")
    second = deal(client, "pl2")
    client.post(f"/api/runs/{second}/start", json={"device_id": "dev1"})
    client.post(f"/api/runs/{second}/stop")

    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == second
    assert status_of(client, first) == "stopped"


# -- device -------------------------------------------------------------------------

def test_device_by_exact_name(client, spotify, ha_on, monkeypatch):
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    r = client.post(URL, json={"device_name": "küche"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["device"] == {"id": "dev-kitchen", "name": "Küche"}
    assert client.get(f"/api/runs/{run_id}").json()["device_id"] == "dev-kitchen"


def test_device_by_unique_partial_name(client, spotify, ha_on, monkeypatch):
    played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    r = client.post(URL, json={"device_name": "wohnzimmer"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["device"] == {"id": "dev-living", "name": "Wohnzimmer Echo"}
    assert spotify.state.device_id == "dev-living"


def test_ambiguous_partial_name_is_refused(client, spotify, ha_on, monkeypatch):
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    r = client.post(URL, json={"device_name": "e"}, headers=AUTH)
    assert r.status_code == 409
    body = r.json()
    assert body["error"] == "device_ambiguous"
    assert sorted(body["available_devices"]) == ["Küche", "Wohnzimmer Echo"]
    assert status_of(client, run_id) == "stopped"


def test_device_by_spotify_id(client, spotify, ha_on, monkeypatch):
    played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    r = client.post(URL, json={"spotify_device_id": "dev-living"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["device"]["id"] == "dev-living"


def test_unknown_device_lists_the_available_ones_and_changes_nothing(
        client, spotify, ha_on, monkeypatch):
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    plays = len(spotify.played)
    for body in ({"device_name": "Keller"}, {"spotify_device_id": "nope"}):
        r = client.post(URL, json=body, headers=AUTH)
        assert r.status_code == 404
        assert r.json()["error"] == "device_not_found"
        assert r.json()["available_devices"] == ["Küche", "Wohnzimmer Echo"]
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "stopped"


def test_bad_body_is_400(client, spotify, ha_on):
    played_and_stopped(client)
    r = client.post(URL, content=b"{nope", headers={**AUTH, "Content-Type": "application/json"})
    assert r.status_code == 400
    r = client.post(URL, json={"device_name": 5}, headers=AUTH)
    assert r.status_code == 400


# -- success ----------------------------------------------------------------------------

def test_resumes_the_stopped_run_like_fortsetzen_then_start(client, spotify, ha_on,
                                                           monkeypatch):
    connect(client, "spotify")
    run_id = deal(client)
    client.post(f"/api/runs/{run_id}/start", json={"device_id": "dev1"})
    client.post(f"/api/runs/{run_id}/advance", json={"reason": "user_skip"})
    client.post(f"/api/runs/{run_id}/advance", json={"reason": "user_skip"})
    before = client.get(f"/api/runs/{run_id}").json()
    client.post(f"/api/runs/{run_id}/stop")
    two_devices(spotify, monkeypatch)
    plays = len(spotify.played)

    r = client.post(URL, json={"device_name": "Wohnzimmer Echo"}, headers=AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["status"] == "playing"
    assert body["run_id"] == run_id
    assert body["cursor"] == before["cursor"] == 2
    assert body["track"]["id"] == before["current"]["id"]
    assert body["track"]["name"] == before["current"]["name"]
    assert body["device"] == {"id": "dev-living", "name": "Wohnzimmer Echo"}

    # One play command, at the saved card, on the chosen device.
    assert len(spotify.played) == plays + 1
    assert spotify.played[-1] == before["current"]["id"]
    assert spotify.state.device_id == "dev-living"

    after = client.get(f"/api/runs/{run_id}").json()
    assert after["status"] == "active"
    assert after["device_id"] == "dev-living"
    types = [e["type"] for e in client.get(f"/api/runs/{run_id}/events").json()["events"]]
    # Same ledger as the dashboard: „Fortsetzen" (resumed), then „Start"
    # (newest first, so „started" comes before „resumed" in the list).
    assert "resumed" in types and types.index("started") < types.index("resumed")


def test_volume_is_never_touched(client, spotify, ha_on, monkeypatch):
    played_and_stopped(client)
    calls = []

    async def set_volume(*args, **kwargs):
        calls.append((args, kwargs))

    monkeypatch.setattr(spotify, "set_volume", set_volume, raising=False)
    assert client.post(URL, json={}, headers=AUTH).status_code == 200
    assert calls == []


# -- refusals by the existing logic -----------------------------------------------------------

def test_conflict_from_the_existing_slot_rule_leaves_everything_as_it_was(
        client, spotify, ha_on):
    played = played_and_stopped(client)
    fresh = deal(client, "pl2")                # takes the one playing slot ('active')
    assert status_of(client, fresh) == "active"
    plays = len(spotify.played)
    events_before = client.get(f"/api/runs/{played}/events").json()["events"]

    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "run_conflict"
    assert "Hörvorgang" in r.json()["message"]
    assert "run_state" not in r.json()          # refused before anything was written
    assert status_of(client, played) == "stopped"
    assert status_of(client, fresh) == "active"
    assert len(spotify.played) == plays
    assert client.get(f"/api/runs/{played}/events").json()["events"] == events_before


def test_invalid_grant_asks_for_a_new_login(client, spotify, ha_on, monkeypatch):
    run_id = played_and_stopped(client)
    _refresh_refused(spotify, monkeypatch,
                     '{"error":"invalid_grant","error_description":"Refresh token revoked"}')
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "spotify_reauth_required"
    assert "revoked" not in r.text and "invalid_grant" not in r.text
    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: False)
    assert status_of(client, run_id) == "stopped"


def test_provider_text_never_reaches_the_caller(client, spotify, ha_on, monkeypatch):
    played_and_stopped(client)

    async def broken(token):
        raise ProviderError("spotify: HTTP 500 — internal secret detail")

    monkeypatch.setattr(spotify, "list_devices", broken)
    r = client.post(URL, json={"device_name": "x"}, headers=AUTH)
    assert r.status_code == 502
    assert r.json()["error"] == "spotify_error"
    assert "secret" not in r.text


# -- time budget ---------------------------------------------------------------------------------

def test_budget_exceeded_before_any_command_says_nothing_was_sent(
        client, spotify, ha_on, monkeypatch):
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)

    async def slow(token):
        await asyncio.sleep(5)
        return []

    monkeypatch.setattr(spotify, "list_devices", slow)
    started = time.monotonic()
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert time.monotonic() - started < 3
    assert r.status_code == 503
    assert r.json()["error"] == "spotify_busy"
    assert r.json()["maybe_sent"] is False
    assert status_of(client, run_id) == "stopped"


def test_budget_exceeded_after_the_play_landed_admits_it_may_have_been_sent(
        client, spotify, ha_on, monkeypatch):
    """The play request went out, the answer is late: ``maybe_sent: true``,
    the run stays as runs.start left it (round 4: never taken back)."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    landed = []

    async def late_answer(request):
        await written(request)
        landed.append(request.url.path)          # Spotify took it …
        await asyncio.sleep(5)                   # … but the answer is late
        return httpx.Response(204)

    wire_play(spotify, monkeypatch, late_answer)
    started = time.monotonic()
    r = client.post(URL, json={}, headers=AUTH)
    assert time.monotonic() - started < 3
    assert r.status_code == 503
    body = r.json()
    assert body["error"] == "spotify_busy"
    assert body["maybe_sent"] is True
    assert landed == ["/v1/me/player/play"]
    assert body["run_state"]["status"] == "active"
    assert status_of(client, run_id) == "active"


# -- Round 4: preconditions first — if one fails, nothing is written -----------------------

def _run_row(client, run_id):
    return client.get(f"/api/runs/{run_id}").json()


def _everything(client, spotify, run_id):
    """Run row, its ledger and the plays sent — to prove "nothing written"."""
    return (_run_row(client, run_id),
            client.get(f"/api/runs/{run_id}/events").json()["events"],
            len(spotify.played))


def _sql(client, statement, *args):
    from app import db

    async def run():
        await db.get_db().execute(statement, args)
        await db.get_db().commit()

    client.portal.call(run)


def test_last_card_already_played_out_is_run_completed_and_unchanged(
        client, spotify, ha_on):
    """runs.start would finish the deck (and pause the device) — the
    endpoint refuses BEFORE that, nothing is written."""
    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    total = _run_row(client, run_id)["total"]
    for _ in range(total - 1):
        client.post(f"/api/runs/{run_id}/advance", json={"reason": "user_skip"})
    row = _run_row(client, run_id)
    assert row["cursor"] == total - 1 and row["status"] == "active"
    assert client.post(f"/api/runs/{run_id}/stop").json()["status"] == "stopped"
    _sql(client, "UPDATE runs SET observed_track_id = ?, card_satisfied = 1 "
                 "WHERE id = ?", row["current"]["id"], run_id)
    before = _everything(client, spotify, run_id)
    paused = []

    async def pause(*args, **kwargs):
        paused.append(True)

    spotify.pause = pause
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "run_completed"
    assert "run_state" not in r.json()
    assert _everything(client, spotify, run_id) == before
    assert paused == []


def test_stopped_run_without_an_active_device_is_refused_unchanged(
        client, spotify, ha_on, monkeypatch):
    """A stopped run has no device any more; with none given and none active
    Spotify would refuse the play — so the endpoint refuses first."""
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)           # neither is active
    before = _everything(client, spotify, run_id)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "no_active_device"
    assert _everything(client, spotify, run_id) == before


def test_paused_run_whose_device_is_gone_is_refused_unchanged(
        client, spotify, ha_on, monkeypatch):
    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    two_devices(spotify, monkeypatch)           # dev1 is not among them
    before = _everything(client, spotify, run_id)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "device_not_found"
    assert r.json()["available_devices"] == ["Küche", "Wohnzimmer Echo"]
    assert _everything(client, spotify, run_id) == before


def test_no_device_given_uses_the_active_one(client, spotify, ha_on):
    run_id = played_and_stopped(client)         # device cleared by „Stopp"
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["device"] == {"id": "dev1", "name": "Fake Speaker"}
    assert _run_row(client, run_id)["device_id"] == "dev1"


# -- Round 4: a failure after the change began is NOT taken back -----------------------------

HINT_ACTIVE = "Der Lauf steht jetzt auf aktiv. In der App pausieren oder erneut starten."


def test_a_refused_play_is_not_taken_back_and_the_answer_says_where_the_run_stands(
        client, spotify, ha_on, monkeypatch):
    """404 NO_ACTIVE_DEVICE through the real HTTP helper: like a dashboard
    click on main, the run stays as resume_run/runs.start left it."""
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    cursor = _run_row(client, run_id)["cursor"]

    async def no_device(request):
        await written(request)
        return httpx.Response(404, json={"error": {
            "status": 404, "message": "x", "reason": "NO_ACTIVE_DEVICE"}})

    wire_play(spotify, monkeypatch, no_device)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 409
    body = r.json()
    assert body["error"] == "no_active_device"
    assert body["maybe_sent"] is True           # the request was written
    assert body["run_state"] == {"status": "active", "device_id": "dev-kitchen",
                                 "cursor": cursor}
    assert body["hint"] == HINT_ACTIVE
    row = _run_row(client, run_id)
    assert (row["status"], row["device_id"]) == ("active", "dev-kitchen")


def test_a_connect_timeout_is_not_sent(client, spotify, ha_on, monkeypatch):
    """P2: a timeout while the TCP connection comes up wrote nothing →
    ``maybe_sent: false``; the run is not taken back either."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)

    def unreachable(request):
        raise httpx.ConnectTimeout("connect timed out", request=request)

    wire_play(spotify, monkeypatch, unreachable)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    body = r.json()
    assert body["error"] == "spotify_busy"
    assert body["maybe_sent"] is False
    assert body["run_state"]["status"] == "active"
    assert body["hint"] == HINT_ACTIVE
    assert status_of(client, run_id) == "active"


@pytest.mark.parametrize("how", ["in_flight", "5xx"])
def test_a_written_play_request_is_maybe_sent(client, spotify, ha_on, monkeypatch, how):
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)

    async def answer(request):
        await written(request)
        if how == "in_flight":
            await asyncio.sleep(5)
            return httpx.Response(204)
        return httpx.Response(503)

    wire_play(spotify, monkeypatch, answer)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is True
    assert r.json()["run_state"]["device_id"] == "dev-kitchen"
    row = _run_row(client, run_id)
    assert (row["status"], row["device_id"]) == ("active", "dev-kitchen")


def test_timeout_before_the_play_call_is_not_sent_and_not_taken_back(
        client, spotify, ha_on, monkeypatch):
    """Shuffle/repeat off comes before the play: a hang there sent nothing."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    plays = len(spotify.played)

    async def slow_shuffle(token, *, state, device_id=None):
        await asyncio.sleep(5)

    monkeypatch.setattr(spotify, "set_shuffle", slow_shuffle)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
    assert r.json()["run_state"]["status"] == "active"
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "active"


def test_a_browser_cancel_during_the_ha_play_waits_for_the_lock_and_wins(
        client, spotify, ha_on):
    """Round 5 / P1: „Abbrechen" takes the run lock too.  Clicked while the
    HA play is under way, it waits for that play, then cancels — the pause is
    the last command, the run ends ``cancelled``."""
    from app import runs

    run_id = played_and_stopped(client)
    ha_in_play = threading.Event()
    order: list = []
    real_play, real_pause = spotify.play, spotify.pause

    async def play(*args, **kwargs):
        ha_in_play.set()
        lock = runs.advance_lock(run_id)
        for _ in range(500):                     # until the cancel waits
            if lock._waiters:
                break
            await asyncio.sleep(0.01)
        order.append(("play", bool(lock._waiters)))
        return await real_play(*args, **kwargs)

    async def pause(*args, **kwargs):
        order.append(("pause", None))
        return await real_pause(*args, **kwargs)

    spotify.play = play
    spotify.play_context = play
    spotify.pause = pause
    with ThreadPoolExecutor(2) as pool:
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        assert ha_in_play.wait(10)
        cancel = pool.submit(client.post, f"/api/runs/{run_id}/cancel")
        ha_r, cancel_r = ha.result(30), cancel.result(30)
    assert ha_r.status_code == 200, ha_r.text
    assert cancel_r.status_code == 200, cancel_r.text
    assert order == [("play", True), ("pause", None)]
    assert status_of(client, run_id) == "cancelled"


def test_a_browser_cancel_while_ha_waits_for_the_lock_stays_cancelled(
        client, spotify, ha_on):
    """Round 5 / P1: the cancel holds the lock first; the HA request waits,
    then reads the run fresh — ``cancelled`` — and plays nothing."""
    from app import runs

    run_id = played_and_stopped(client)
    assert client.post(f"/api/runs/{run_id}/resume").status_code == 200
    assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    plays = len(spotify.played)
    in_cancel = threading.Event()
    ha_waited = []
    real_pause = spotify.pause

    async def slow_pause(*args, **kwargs):
        in_cancel.set()
        lock = runs.advance_lock(run_id)
        for _ in range(500):                     # until the HA request waits
            if lock._waiters:
                break
            await asyncio.sleep(0.01)
        ha_waited.append(bool(lock._waiters))
        return await real_pause(*args, **kwargs)

    spotify.pause = slow_pause
    with ThreadPoolExecutor(2) as pool:
        cancel = pool.submit(client.post, f"/api/runs/{run_id}/cancel")
        assert in_cancel.wait(10)
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        cancel_r, ha_r = cancel.result(30), ha.result(30)
    assert cancel_r.status_code == 200, cancel_r.text
    assert ha_waited == [True]
    # Round 6: compared with the run as it was CHOSEN (paused) → run_changed.
    assert ha_r.status_code == 409
    assert ha_r.json()["error"] == "run_changed"
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "cancelled"


@pytest.mark.parametrize("initial", ["paused", "stopped"])
def test_a_status_change_past_the_lock_is_run_changed_and_plays_nothing(
        client, spotify, ha_on, monkeypatch, initial):
    """Round 5 / P1b: should anything still write past the run lock while the
    preconditions await I/O, the fresh read before the first write sees it —
    409 ``run_changed``, nothing written by the endpoint, no play."""
    from app import db

    run_id = played_and_stopped(client)
    if initial == "paused":
        assert client.post(f"/api/runs/{run_id}/resume").status_code == 200
        assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    plays = len(spotify.played)
    real_blocker = db.active_controller_run

    async def cancel_meanwhile(user_id, provider):
        await db.update_run(run_id, status="cancelled")
        return await real_blocker(user_id, provider)

    monkeypatch.setattr(db, "active_controller_run", cancel_meanwhile)
    events = client.get(f"/api/runs/{run_id}/events").json()["events"]
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json() == {
        "ok": False, "error": "run_changed",
        "message": "Der Lauf wurde gerade in true-shuffle geändert (z. B. "
                   "pausiert, gestoppt oder abgebrochen) — nichts gestartet."}
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "cancelled"
    assert client.get(f"/api/runs/{run_id}/events").json()["events"] == events


def test_browser_actions_without_ha_work_as_before(client, spotify):
    """Round 5: the four dashboard actions behave exactly as before when no
    HA request runs — and leave the run lock free."""
    from app import runs

    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    cursor = _run_row(client, run_id)["cursor"]
    paused = spotify.paused

    r = client.post(f"/api/runs/{run_id}/pause")
    assert r.status_code == 200
    assert r.json() == {"status": "paused", "cursor": cursor}
    assert spotify.paused == paused + 1

    r = client.post(f"/api/runs/{run_id}/resume")
    assert r.json() == {"status": "active", "cursor": cursor}

    r = client.post(f"/api/runs/{run_id}/stop")
    assert r.json() == {"status": "stopped", "cursor": cursor}
    assert _run_row(client, run_id)["device_id"] is None

    r = client.post(f"/api/runs/{run_id}/resume")
    assert r.json() == {"status": "active", "cursor": cursor}

    assert client.post(f"/api/runs/{run_id}/cancel").json() == {"status": "cancelled"}
    assert status_of(client, run_id) == "cancelled"
    assert client.post(f"/api/runs/{run_id}/stop").status_code == 409
    assert client.post(f"/api/runs/{run_id}/resume").status_code == 409
    assert not runs.advance_lock(run_id).locked()
    for action in ("pause", "cancel", "stop", "resume"):
        assert client.post(f"/api/runs/999999/{action}").status_code == 404


def test_an_active_player_without_device_id_is_played_without_one(
        client, spotify, ha_on, monkeypatch):
    """Round 5 / P3: Spotify lists an active player with ``id: null`` —
    ``list_devices`` drops it.  The playback state names it as active and
    NOT restricted (round 6), so the play goes out WITHOUT a device id."""
    from core.models import PlaybackState

    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)            # neither active, none id-less
    targets = []
    real_play = spotify.play

    async def play(token, **kwargs):
        targets.append(kwargs.get("device_id"))
        return await real_play(token, **kwargs)

    async def playback(token):
        return PlaybackState(is_playing=False, device_id=None,
                             device_name="Auto-Radio", device_is_active=True,
                             device_is_restricted=False)

    monkeypatch.setattr(spotify, "play", play)
    monkeypatch.setattr(spotify, "get_playback_state", playback)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert targets == [None]
    assert r.json()["device"] == {"id": None, "name": "Auto-Radio"}
    row = _run_row(client, run_id)
    assert (row["status"], row["device_id"]) == ("active", None)


def test_a_slow_watcher_start_does_not_hold_the_answer(client, spotify, ha_on,
                                                       monkeypatch):
    from app.watcher import watcher

    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    armed = []

    async def slow_ensure(run_id_, user_id_):
        await asyncio.sleep(4)
        armed.append(run_id_)
        return True

    monkeypatch.setattr(watcher, "ensure", slow_ensure)
    started = time.monotonic()
    r = client.post(URL, json={}, headers=AUTH)
    assert time.monotonic() - started < 3
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == run_id


# -- Sol review: fresh error objects ---------------------------------------------------------------

def test_every_refusal_is_a_fresh_exception(spotify, monkeypatch):
    from starlette.requests import Request

    from app import routes_ha

    _env(monkeypatch, HA_RESUME_KEY=KEY, HA_RESUME_SPOTIFY_USER="fake-user")
    scope = {"type": "http", "method": "POST", "path": URL, "raw_path": URL.encode(),
             "headers": [(b"authorization", b"Bearer wrong")], "query_string": b""}
    seen = []
    for _ in range(2):
        with pytest.raises(routes_ha.HAError) as info:
            routes_ha._check_auth(Request(scope))
        seen.append(info.value)
    assert seen[0] is not seen[1]

    _env(monkeypatch, HA_RESUME_KEY="", HA_RESUME_SPOTIFY_USER="fake-user")
    disabled = []
    for _ in range(2):
        with pytest.raises(routes_ha.HAError) as info:
            routes_ha._check_auth(Request(scope))
        disabled.append(info.value)
    assert disabled[0] is not disabled[1]
    from app.config import get_settings
    get_settings.cache_clear()


# -- Sol review: OAuth error field and account binding -------------------------------------------

def _refresh_refused(spotify, monkeypatch, body: str, status: int = 400):
    """The token endpoint refuses — answered through the real
    ``providers.http.request`` (MockTransport), so the error object carries
    exactly what production would (Round 3: ``error_body``)."""
    from providers import http as provider_http

    def token_endpoint(request):
        return httpx.Response(status, text=body,
                              headers={"content-type": "application/json"})

    async def refuse(token):
        async with httpx.AsyncClient(transport=httpx.MockTransport(token_endpoint)) as c:
            await provider_http.request(
                "POST", "https://accounts.spotify.test/api/token",
                data={"grant_type": "refresh_token"}, provider="spotify", client=c,
            )
        raise AssertionError("the token endpoint was meant to refuse")

    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: True)
    monkeypatch.setattr(spotify, "refresh", refuse)


def test_invalid_client_is_an_app_config_error(client, spotify, ha_on, monkeypatch):
    run_id = played_and_stopped(client)
    _refresh_refused(spotify, monkeypatch,
                     '{"error":"invalid_client","error_description":"Invalid client secret"}')
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json() == {"ok": False, "error": "spotify_app_config_error",
                        "message": "App-Zugangsdaten bei Spotify prüfen."}
    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: False)
    assert status_of(client, run_id) == "stopped"


def test_only_the_oauth_error_field_decides_reauth(client, spotify, ha_on, monkeypatch):
    """invalid_grant in the free-text description is not the error code."""
    played_and_stopped(client)
    _refresh_refused(spotify, monkeypatch,
                     '{"error":"invalid_request","error_description":"not invalid_grant"}')
    r = client.post(URL, json={}, headers=AUTH)
    assert r.json()["error"] != "spotify_reauth_required"
    assert r.json()["error"] == "spotify_error"
    assert "invalid" not in r.json()["message"]


def test_binding_is_checked_on_the_token_row_before_any_refresh(
        client, spotify, ha_on, monkeypatch):
    from app import db, routes_ha

    played_and_stopped(client)
    refreshed = []

    async def refresh(token):
        refreshed.append(True)
        return token

    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: True)
    monkeypatch.setattr(spotify, "refresh", refresh)
    real_last = routes_ha.last_played_run

    async def rebind_meanwhile(user_ids):
        found = await real_last(user_ids)
        # Another Spotify account gets connected between lookup and token read.
        await db.get_db().execute(
            "UPDATE provider_accounts SET provider_user_id = 'someone-else' "
            "WHERE provider = 'spotify'")
        await db.get_db().commit()
        return found

    monkeypatch.setattr(routes_ha, "last_played_run", rebind_meanwhile)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "account_not_found"
    assert refreshed == []


# -- One lock from reading the run's state through the start ----------------------------------

def test_a_browser_start_during_the_ha_attempt_waits_and_is_not_overwritten(
        client, spotify, ha_on, monkeypatch):
    """A browser „Start" tried while the HA attempt runs must wait for the
    run lock — and the failed HA attempt writes nothing afterwards."""
    from app import runs
    from providers.base import ProviderNoActiveDevice

    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    ha_in_play = threading.Event()
    browser_waited = []

    def refuse_first(real):
        async def play(*args, **kwargs):
            if ha_in_play.is_set():
                return await real(*args, **kwargs)      # the browser's start
            ha_in_play.set()
            lock = runs.advance_lock(run_id)
            for _ in range(500):                         # until the browser waits
                if lock._waiters:
                    break
                await asyncio.sleep(0.01)
            browser_waited.append(bool(lock._waiters))
            raise ProviderNoActiveDevice("spotify: no active device")
        return play

    monkeypatch.setattr(spotify, "play", refuse_first(spotify.play))
    monkeypatch.setattr(spotify, "play_context", refuse_first(spotify.play_context))
    with ThreadPoolExecutor(2) as pool:
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        assert ha_in_play.wait(10)
        browser = pool.submit(client.post, f"/api/runs/{run_id}/start",
                              json={"device_id": "dev1"})
        ha_r, browser_r = ha.result(30), browser.result(30)
    assert browser_waited == [True]
    assert ha_r.status_code == 409
    assert ha_r.json()["error"] == "no_active_device"
    assert ha_r.json()["maybe_sent"] is False      # the fake never reached HTTP
    assert ha_r.json()["run_state"]["status"] == "active"
    assert browser_r.status_code == 200, browser_r.text
    row = _run_row(client, run_id)
    assert row["status"] == "active"
    assert row["device_id"] == "dev1"


def test_invalid_client_with_a_long_description_is_still_an_app_config_error(
        client, spotify, ha_on, monkeypatch):
    """P2: the message carries only a 300-character snippet; the ``error``
    field is read from the complete body, not from that snippet."""
    run_id = played_and_stopped(client)
    _refresh_refused(spotify, monkeypatch, json.dumps({
        "error": "invalid_client", "error_description": "x" * 600}), status=401)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["error"] == "spotify_app_config_error"
    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: False)
    assert status_of(client, run_id) == "stopped"


def test_a_failing_watcher_start_does_not_turn_success_into_an_error(
        client, spotify, ha_on, monkeypatch):
    """Hint: the play landed; watcher.ensure failing before the budget ends is
    logged, the caller still gets success."""
    from app.watcher import watcher

    run_id = played_and_stopped(client)

    async def broken_ensure(run_id_, user_id_):
        raise RuntimeError("watcher could not arm")

    monkeypatch.setattr(watcher, "ensure", broken_ensure)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["ok"] is True
    assert r.json()["run_id"] == run_id
    assert status_of(client, run_id) == "active"


# -- Round 6 (Sol review of 5e041d7) ------------------------------------------------------------

RUN_CHANGED = {
    "ok": False, "error": "run_changed",
    "message": "Der Lauf wurde gerade in true-shuffle geändert (z. B. "
               "pausiert, gestoppt oder abgebrochen) — nichts gestartet."}


def active_run(client) -> int:
    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    return run_id


def _hold_ha_at(spotify, monkeypatch, where):
    """Let the HA request stop at *where* (a network call BEFORE the run
    lock) until the test says go.  Returns (reached, go)."""
    from app import accounts

    reached, go = threading.Event(), threading.Event()
    held: list = []

    async def wait_for_go():
        reached.set()
        for _ in range(1000):
            if go.is_set():
                return
            await asyncio.sleep(0.01)

    if where == "token_refresh":
        real_open = accounts.open_session

        async def open_session(*args, **kwargs):
            # Only the HA request binds the Spotify id (dashboard routes don't).
            if kwargs.get("expect_provider_user_id") and not held:
                held.append(True)
                await wait_for_go()
            return await real_open(*args, **kwargs)

        monkeypatch.setattr(accounts, "open_session", open_session)
    else:
        real_list = spotify.list_devices

        async def list_devices(token):
            if not held:
                held.append(True)
                await wait_for_go()
            return await real_list(token)

        monkeypatch.setattr(spotify, "list_devices", list_devices)
    return reached, go


@pytest.mark.parametrize("where", ["token_refresh", "device_list"])
@pytest.mark.parametrize("action, expected", [
    ("stop", "stopped"), ("pause", "paused"), ("cancel", "cancelled"),
    ("advance", "active"),
])
def test_a_dashboard_click_during_a_network_call_before_the_lock_wins(
        client, spotify, ha_on, monkeypatch, where, action, expected):
    """Round 6 / P1: status, cursor and device are held when the run is
    CHOSEN.  A dashboard „Stopp"/„Pause"/„Abbrechen"/„Weiter" while the HA
    request still refreshes the token or loads the device list → 409
    ``run_changed``, nothing written by HA, no play — the click stays."""
    run_id = active_run(client)
    cursor = _run_row(client, run_id)["cursor"]
    reached, go = _hold_ha_at(spotify, monkeypatch, where)
    with ThreadPoolExecutor(1) as pool:
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        assert reached.wait(10)
        body = {"reason": "user_skip"} if action == "advance" else None
        click = client.post(f"/api/runs/{run_id}/{action}", json=body)
        assert click.status_code == 200, click.text
        after_click = _everything(client, spotify, run_id)
        go.set()
        ha_r = ha.result(30)
    assert ha_r.status_code == 409, ha_r.text
    assert ha_r.json() == RUN_CHANGED
    assert _everything(client, spotify, run_id) == after_click
    row = _run_row(client, run_id)
    assert row["status"] == expected
    assert row["cursor"] == (cursor + 1 if action == "advance" else cursor)


def test_a_dashboard_pause_while_ha_waits_for_the_lock_wins(client, spotify, ha_on):
    """Round 6 / P1, the lock wait: „Pause" holds the lock first; HA waits,
    then sees ``paused`` ≠ ``active`` (as chosen) → run_changed, no play."""
    from app import runs

    run_id = active_run(client)
    in_pause = threading.Event()
    ha_waited = []
    real_pause = spotify.pause

    async def slow_pause(*args, **kwargs):
        in_pause.set()
        lock = runs.advance_lock(run_id)
        for _ in range(500):
            if lock._waiters:
                break
            await asyncio.sleep(0.01)
        ha_waited.append(bool(lock._waiters))
        return await real_pause(*args, **kwargs)

    spotify.pause = slow_pause
    plays = len(spotify.played)
    with ThreadPoolExecutor(2) as pool:
        pause = pool.submit(client.post, f"/api/runs/{run_id}/pause")
        assert in_pause.wait(10)
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        pause_r, ha_r = pause.result(30), ha.result(30)
    assert pause_r.status_code == 200
    assert ha_waited == [True]
    assert ha_r.status_code == 409 and ha_r.json() == RUN_CHANGED
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "paused"


def test_a_change_during_the_playback_state_read_is_run_changed(
        client, spotify, ha_on, monkeypatch):
    """Round 6 / P1, the one network call UNDER the lock (device fallback):
    a write past the lock meanwhile is seen before the first write."""
    from app import db
    from core.models import PlaybackState

    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)            # none active → fallback

    async def playback(token):
        await db.update_run(run_id, status="paused")
        return PlaybackState(device_id=None, device_name="Auto-Radio",
                             device_is_active=True, device_is_restricted=False)

    monkeypatch.setattr(spotify, "get_playback_state", playback)
    plays = len(spotify.played)
    events = client.get(f"/api/runs/{run_id}/events").json()["events"]
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409 and r.json() == RUN_CHANGED
    assert len(spotify.played) == plays
    assert client.get(f"/api/runs/{run_id}/events").json()["events"] == events


@pytest.mark.parametrize("active, restricted", [
    (True, True), (False, False), (None, None), (True, None),
])
def test_the_id_less_fallback_needs_an_active_unrestricted_player(
        client, spotify, ha_on, monkeypatch, active, restricted):
    """Round 6 / P2: ``id: null`` plus ``is_restricted: true`` (or not
    active, or not reported) is no target — 409 ``no_active_device`` before
    the run is touched."""
    from core.models import PlaybackState

    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)

    async def playback(token):
        return PlaybackState(device_id=None, device_name="Auto-Radio",
                             device_is_active=active,
                             device_is_restricted=restricted)

    monkeypatch.setattr(spotify, "get_playback_state", playback)
    before = _everything(client, spotify, run_id)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "no_active_device"
    assert _everything(client, spotify, run_id) == before


@pytest.mark.parametrize("how", ["name", "id", "stored", "active"])
def test_a_restricted_device_is_refused_before_any_change(
        client, spotify, ha_on, monkeypatch, how):
    """Round 6 / P2: chosen by name or id, the run's own device, or the
    active one from the list — restricted → 409 ``device_restricted``."""
    if how == "stored":
        run_id = active_run(client)
        assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    else:
        run_id = played_and_stopped(client)

    async def devices(token):
        return [Device(id="dev1", name="Auto-Radio", is_active=True,
                       is_restricted=True),
                Device(id="dev-kitchen", name="Küche")]

    monkeypatch.setattr(spotify, "list_devices", devices)
    body = {"name": {"device_name": "Auto-Radio"},
            "id": {"spotify_device_id": "dev1"}}.get(how, {})
    before = _everything(client, spotify, run_id)
    r = client.post(URL, json=body, headers=AUTH)
    assert r.status_code == 409
    assert r.json() == {
        "ok": False, "error": "device_restricted",
        "message": "Dieses Spotify-Gerät lässt sich nicht fernsteuern "
                   "(eingeschränkt) — anderes Gerät angeben."}
    assert _everything(client, spotify, run_id) == before


def test_spotify_reports_is_active_and_is_restricted():
    """Round 6 / P2: the connector carries both flags through."""
    from providers.spotify import SpotifyProvider

    provider = SpotifyProvider()

    async def player(token, method, path, **kwargs):
        if path == "/me/player/devices":
            return {"devices": [
                {"id": "a", "name": "A", "is_active": True, "is_restricted": True},
                {"id": "b", "name": "B"},
                {"id": None, "name": "C", "is_restricted": True},
            ]}
        return {"device": {"id": None, "name": "C", "is_active": True,
                           "is_restricted": True}, "item": None}

    provider._player = player
    devices = asyncio.run(provider.list_devices(None))
    assert [(d.id, d.is_restricted) for d in devices] == [("a", True), ("b", False)]
    state = asyncio.run(provider.get_playback_state(None))
    assert (state.device_is_active, state.device_is_restricted) == (True, True)
    provider._player = lambda *a, **k: _async({"device": {"name": "D"}})
    state = asyncio.run(provider.get_playback_state(None))
    assert (state.device_is_active, state.device_is_restricted) == (None, None)


async def _async(value):
    return value


@pytest.mark.parametrize("action, expected", [
    ("stop", "stopped"), ("pause", "paused"), ("cancel", "cancelled"),
    ("resume", "active"),
])
def test_no_dashboard_button_waits_for_a_hanging_watcher_step(
        client, spotify, action, expected):
    """Round 6 / P3: a watcher step holding the run lock (e.g. in Spotify
    retries) is cancelled BEFORE the click waits for the lock — or, for
    „Fortsetzen" on an active run, not waited for at all."""
    from app import runs
    from app.watcher import WatchHandle, watcher

    run_id = active_run(client)
    from app import db

    async def owner():
        return (await db.get_run(run_id))["user_id"]

    user_id = client.portal.call(owner)

    async def hang_a_watcher_step():
        await watcher.stop(run_id)
        lock = runs.advance_lock(run_id)

        async def step():
            async with lock:
                await asyncio.sleep(6)

        task = asyncio.ensure_future(step())
        watcher._handles[run_id] = WatchHandle(run_id=run_id, user_id=user_id,
                                               task=task)
        while not lock.locked():
            await asyncio.sleep(0.01)

    client.portal.call(hang_a_watcher_step)
    started = time.monotonic()
    r = client.post(f"/api/runs/{run_id}/{action}")
    took = time.monotonic() - started
    client.portal.call(watcher.stop, run_id)
    assert r.status_code == 200, r.text
    assert took < 3, f"{action} waited {took:.1f} s for the watcher step"
    assert status_of(client, run_id) == expected


# -- Round 7 (Sol review of 561709f) ------------------------------------------------------------

def test_a_stop_between_choosing_and_reading_the_run_is_run_changed(
        client, spotify, ha_on, monkeypatch):
    """Round 7 / P1: the choice and the held state are ONE snapshot.  The
    dashboard stops the run exactly where the choosing statement used to be
    followed by a second read (``db.get_run``) → that read must not become the
    held state: 409 ``run_changed``, no play, the run stays stopped."""
    from app import db, routes_ha
    from app.watcher import watcher

    run_id = active_run(client)
    client.portal.call(watcher.stop, run_id)     # no reads but the request's
    real_get_run = db.get_run
    real_choose = routes_ha.last_played_run
    armed: list = []
    stopped: list = []

    async def last_played_run(user_ids):
        armed.append(True)                       # the choice begins
        return await real_choose(user_ids)

    async def get_run(rid, *args, **kwargs):
        if rid == run_id and armed and not stopped:
            # The dashboard „Stopp", landed between choice and read.
            stopped.append(True)
            await db.update_run(run_id, status="stopped", clear_device=True)
        return await real_get_run(rid, *args, **kwargs)

    monkeypatch.setattr(db, "get_run", get_run)
    monkeypatch.setattr(routes_ha, "last_played_run", last_played_run)
    plays = len(spotify.played)
    r = client.post(URL, json={}, headers=AUTH)
    monkeypatch.setattr(db, "get_run", real_get_run)
    assert stopped == [True]
    assert r.status_code == 409, r.text
    assert r.json() == RUN_CHANGED
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "stopped"


def _archived_at(client, run_id):
    from app import db

    async def read():
        return (await db.get_run(run_id))["archived_at"]

    return client.portal.call(read)


def test_archiving_while_ha_loads_the_device_list_is_run_changed(
        client, spotify, ha_on, monkeypatch):
    """Round 7 / P1: HA chose a run; while it loads the device list the
    dashboard moves the run to the bin → 409 ``run_changed``, no play, the
    run stays archived and does not become active."""
    run_id = played_and_stopped(client)
    reached, go = _hold_ha_at(spotify, monkeypatch, "device_list")
    plays = len(spotify.played)
    with ThreadPoolExecutor(1) as pool:
        ha = pool.submit(client.post, URL, json={}, headers=AUTH)
        assert reached.wait(10)
        d = client.delete(f"/api/runs/{run_id}")
        assert d.status_code == 200 and d.json()["status"] == "archived", d.text
        go.set()
        ha_r = ha.result(30)
    assert ha_r.status_code == 409, ha_r.text
    assert ha_r.json() == RUN_CHANGED
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "stopped"
    assert _archived_at(client, run_id) is not None


@pytest.mark.parametrize("confirm", [False, True])
def test_archiving_waits_for_a_start_under_way_and_stops_the_watcher_first(
        client, spotify, confirm):
    """Round 7 / P1 b: „Archivieren"/„Löschen" run under the run lock — a
    start holding it finishes first — and cancel a hanging watcher step
    BEFORE waiting (no deadlock, no long wait)."""
    from app import db, runs
    from app.watcher import WatchHandle, watcher

    run_id = active_run(client)

    async def owner():
        return (await db.get_run(run_id))["user_id"]

    user_id = client.portal.call(owner)
    lock = runs.advance_lock(run_id)

    async def hang_a_watcher_step():
        await watcher.stop(run_id)

        async def step():
            async with lock:
                await asyncio.sleep(6)

        task = asyncio.ensure_future(step())
        watcher._handles[run_id] = WatchHandle(run_id=run_id, user_id=user_id,
                                               task=task)
        while not lock.locked():
            await asyncio.sleep(0.01)

    client.portal.call(hang_a_watcher_step)
    started = time.monotonic()
    r = client.delete(f"/api/runs/{run_id}", params={"confirm": confirm})
    took = time.monotonic() - started
    assert r.status_code == 200, r.text
    assert took < 3, f"delete waited {took:.1f} s for the watcher step"
    assert not lock.locked()



@pytest.mark.parametrize("confirm", [False, True])
def test_archiving_waits_for_a_start_holding_the_run_lock(client, spotify, confirm):
    """Round 7 / P1 b: a start (browser or HA) that holds the run lock
    finishes first; „Archivieren"/„Löschen" lands only after it."""
    from app import db, runs

    run_id = active_run(client)
    lock = runs.advance_lock(run_id)
    seen: list = []
    held = threading.Event()

    async def start_holding_the_lock():
        async with lock:
            held.set()
            await asyncio.sleep(0.5)
            row = await db.get_run(run_id)
            seen.append(row is not None and row["archived_at"] is None)

    async def begin():
        return asyncio.ensure_future(start_holding_the_lock())

    task = client.portal.call(begin)
    assert held.wait(10)
    r = client.delete(f"/api/runs/{run_id}", params={"confirm": confirm})
    assert r.status_code == 200, r.text

    async def finish():
        await task

    client.portal.call(finish)
    assert seen == [True]

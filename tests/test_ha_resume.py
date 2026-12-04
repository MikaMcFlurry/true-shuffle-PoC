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


def wire_play(spotify, monkeypatch, handler, *, delay_before_http: float = 0):
    """Send the fake connector's play calls through the REAL
    ``providers.http.request`` (MockTransport *handler*) before the fake books
    them — so the endpoint sees "sent" exactly where production does: on the
    HTTP level.  *delay_before_http* stands for connector work before the
    request (e.g. the per-account player lock)."""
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
    """The play request went out and Spotify took it, the answer is late:
    unclear → nothing is taken back, ``maybe_sent: true``.

    Round 3: the play now goes through the real ``providers.http.request``
    (MockTransport), because "sent" is recorded on the HTTP level."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    landed = []

    async def late_answer(request):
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
    assert status_of(client, run_id) == "active"


# -- Sol review: failed attempts are taken back ------------------------------------------------

def _run_row(client, run_id):
    return client.get(f"/api/runs/{run_id}").json()


def test_no_active_device_takes_status_and_device_back(client, spotify, ha_on, monkeypatch):
    from providers.base import ProviderNoActiveDevice

    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)

    async def refuse(*args, **kwargs):
        raise ProviderNoActiveDevice("spotify: no active device")

    monkeypatch.setattr(spotify, "play", refuse)
    monkeypatch.setattr(spotify, "play_context", refuse)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "no_active_device"
    row = _run_row(client, run_id)
    assert row["status"] == "stopped"
    assert row["device_id"] is None


def test_no_active_device_on_a_paused_run_restores_paused_and_its_device(
        client, spotify, ha_on, monkeypatch):
    from providers.base import ProviderNoActiveDevice

    connect(client, "spotify")
    run_id = deal(client)
    assert client.post(f"/api/runs/{run_id}/start",
                       json={"device_id": "dev1"}).status_code == 200
    assert client.post(f"/api/runs/{run_id}/pause").status_code == 200
    assert _run_row(client, run_id)["status"] == "paused"
    two_devices(spotify, monkeypatch)

    async def refuse(*args, **kwargs):
        raise ProviderNoActiveDevice("spotify: no active device")

    monkeypatch.setattr(spotify, "play", refuse)
    monkeypatch.setattr(spotify, "play_context", refuse)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 409
    row = _run_row(client, run_id)
    assert row["status"] == "paused"
    assert row["device_id"] == "dev1"


def test_timeout_while_writing_resumed_takes_the_run_back(client, spotify, ha_on,
                                                          monkeypatch):
    from app import db

    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    plays = len(spotify.played)
    real_record = db.record_event

    async def slow_record(run_id_, type_, *args, **kwargs):
        if type_ == "resumed":
            await asyncio.sleep(5)
        return await real_record(run_id_, type_, *args, **kwargs)

    monkeypatch.setattr(db, "record_event", slow_record)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "stopped"


def test_timeout_before_the_play_request_left_is_taken_back(
        client, spotify, ha_on, monkeypatch):
    """The connector's play was called but its HTTP request never went out
    (e.g. still waiting for the per-account player lock): certainly not
    executed → taken back, ``maybe_sent: false``.

    Round 3 replaces the earlier version of this test ("play call under way,
    /me/player shows nothing → taken back"): a play REQUEST in flight is now
    unclear and is never taken back on a /me/player look — see
    test_a_play_request_in_flight_is_unclear_and_not_taken_back."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    sent = []

    async def answer(request):
        sent.append(request.url.path)
        return httpx.Response(204)

    wire_play(spotify, monkeypatch, answer, delay_before_http=5)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
    assert sent == []
    assert status_of(client, run_id) == "stopped"


def test_timeout_before_the_play_call_is_never_maybe_sent(client, spotify, ha_on,
                                                         monkeypatch):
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
    assert len(spotify.played) == plays
    assert status_of(client, run_id) == "stopped"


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


# -- Round 3 (Sol, STOPP on 33a5752): take-back simplified -------------------------------------
#
# One lock, held from the snapshot to the end of the take-back; take back
# only a CERTAIN failure, field by field; "sent" is recorded on the HTTP level.

def test_explicit_device_and_timeout_while_writing_resumed_is_taken_back(
        client, spotify, ha_on, monkeypatch):
    """P1: with an explicit target the run stayed ``active`` with device None
    (the old take-back skipped when the device differed from the target)."""
    from app import db

    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    plays = len(spotify.played)
    real_record = db.record_event

    async def slow_record(run_id_, type_, *args, **kwargs):
        if type_ == "resumed":
            await asyncio.sleep(5)
        return await real_record(run_id_, type_, *args, **kwargs)

    monkeypatch.setattr(db, "record_event", slow_record)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
    assert len(spotify.played) == plays
    row = _run_row(client, run_id)
    assert row["status"] == "stopped"
    assert row["device_id"] is None


def test_a_browser_start_during_the_ha_attempt_waits_and_is_not_overwritten(
        client, spotify, ha_on, monkeypatch):
    """P1: a browser „Start" tried while the HA attempt runs must wait for the
    run lock — and the HA take-back must not overwrite what it then did."""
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
    assert ha_r.json()["maybe_sent"] is False
    assert browser_r.status_code == 200, browser_r.text
    row = _run_row(client, run_id)
    assert row["status"] == "active"
    assert row["device_id"] == "dev1"


def test_a_refused_play_request_is_taken_back(client, spotify, ha_on, monkeypatch):
    """404 NO_ACTIVE_DEVICE through the real HTTP helper: sent, but certainly
    refused → status and device back, ``maybe_sent: false``."""
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)

    def no_device(request):
        return httpx.Response(404, json={"error": {
            "status": 404, "message": "x", "reason": "NO_ACTIVE_DEVICE"}})

    wire_play(spotify, monkeypatch, no_device)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "no_active_device"
    assert r.json()["maybe_sent"] is False
    row = _run_row(client, run_id)
    assert row["status"] == "stopped"
    assert row["device_id"] is None


def test_a_connect_failure_never_left_and_is_taken_back(client, spotify, ha_on,
                                                        monkeypatch):
    """A connection that never came up sent nothing → certain failure."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)

    def unreachable(request):
        raise httpx.ConnectError("connection refused", request=request)

    wire_play(spotify, monkeypatch, unreachable)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
    assert status_of(client, run_id) == "stopped"


@pytest.mark.parametrize("how", ["in_flight", "5xx"])
def test_a_play_request_in_flight_is_unclear_and_not_taken_back(
        client, spotify, ha_on, monkeypatch, how):
    """Timeout while the play request is out, or after a 5xx: unclear →
    nothing taken back, ``maybe_sent: true`` — and no /me/player look
    decides anything (the round-2 check is gone)."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    two_devices(spotify, monkeypatch)
    asked = []

    async def answer(request):
        if how == "in_flight":
            await asyncio.sleep(5)
            return httpx.Response(204)
        return httpx.Response(503)

    async def playback(token):
        asked.append(True)
        return None                      # "nothing playing" must not matter

    wire_play(spotify, monkeypatch, answer)
    monkeypatch.setattr(spotify, "get_playback_state", playback)
    r = client.post(URL, json={"device_name": "Küche"}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is True
    assert asked == []
    row = _run_row(client, run_id)
    assert row["status"] == "active"
    assert row["device_id"] == "dev-kitchen"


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

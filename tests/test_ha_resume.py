"""POST /api/integrations/ha/resume — the narrow Home Assistant entry point.

The fake connector is registered under the id ``spotify`` so the endpoint's
real path (account lookup, token, device listing, runs.resume_run, runs.start,
watcher) runs unchanged and without network access.
"""

from __future__ import annotations

import asyncio
import time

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

    async def refuse(token):
        exc = ProviderError('spotify: HTTP 400 — {"error":"invalid_grant",'
                            '"error_description":"Refresh token revoked"}')
        exc.http_status = 400
        raise exc

    monkeypatch.setattr(spotify, "needs_refresh", lambda token, now: True)
    monkeypatch.setattr(spotify, "refresh", refuse)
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
    """Timeout after the play call; /me/player shows the card → maybe_sent."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    real_play = spotify.play

    async def slow_answer(*args, **kwargs):
        await real_play(*args, **kwargs)        # Spotify took it …
        await asyncio.sleep(5)                  # … but the answer is late

    monkeypatch.setattr(spotify, "play", slow_answer)
    started = time.monotonic()
    r = client.post(URL, json={}, headers=AUTH)
    assert time.monotonic() - started < 6
    assert r.status_code == 503
    body = r.json()
    assert body["error"] == "spotify_busy"
    assert body["maybe_sent"] is True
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


def test_timeout_before_the_play_landed_is_checked_and_taken_back(
        client, spotify, ha_on, monkeypatch):
    """Timeout after the play call went out; /me/player shows nothing new."""
    _env(monkeypatch, HA_RESUME_BUDGET_SECONDS="1")
    run_id = played_and_stopped(client)
    real_play = spotify.play

    async def never_lands(*args, **kwargs):
        await asyncio.sleep(5)
        return await real_play(*args, **kwargs)

    monkeypatch.setattr(spotify, "play", never_lands)
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["maybe_sent"] is False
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
    async def refuse(token):
        exc = ProviderError(f"spotify: HTTP {status} — {body}")
        exc.http_status = status
        raise exc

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

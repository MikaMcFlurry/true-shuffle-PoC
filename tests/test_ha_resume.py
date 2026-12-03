"""POST /api/integrations/ha/resume — the Home Assistant entry point.

The fake connector is registered under the id ``spotify`` so the endpoint's
real code path (account lookup, token, device listing, runs.start, watcher)
runs unchanged without network access.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from core.models import Device
from providers.base import ProviderAuthError
from tests.conftest import FakeProvider
from tests.test_api import connect, deal

KEY = "test-ha-key-0123456789abcdef"
URL = "/api/integrations/ha/resume"
AUTH = {"Authorization": f"Bearer {KEY}"}


@pytest.fixture
def spotify(monkeypatch):
    from providers import registry

    provider = FakeProvider("spotify")
    monkeypatch.setitem(registry._PROVIDERS, "spotify", provider)
    return provider


@pytest.fixture
def ha_key(monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("HA_RESUME_KEY", KEY)
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


# The endpoint ignores the browser session entirely, so the tests call it
# through the same TestClient (one event loop for DB, locks and watcher).
@pytest.fixture
def client():
    from app.main import app

    with TestClient(app) as c:
        yield c


def _started_run(client) -> int:
    connect(client, "spotify")
    run_id = deal(client, provider="spotify")["run_id"]
    assert client.post(f"/api/runs/{run_id}/start", json={"device_id": "dev1"}).status_code == 200
    return run_id


# -- auth ------------------------------------------------------------------

def test_without_a_configured_key_the_endpoint_is_off(client, spotify):
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["error"] == "disabled"


def test_missing_key_is_401(client, spotify, ha_key):
    r = client.post(URL, json={})
    assert r.status_code == 401
    assert r.json() == {"ok": False, "error": "unauthorized",
                        "message": "Schlüssel fehlt oder ist falsch."}


def test_wrong_key_is_401(client, spotify, ha_key):
    r = client.post(URL, json={}, headers={"Authorization": "Bearer nope"})
    assert r.status_code == 401
    r = client.post(URL, json={}, headers={"Authorization": f"Basic {KEY}"})
    assert r.status_code == 401


def test_the_access_gate_does_not_block_the_keyed_endpoint(client, spotify, ha_key,
                                                           monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("ACCESS_CODE", "door")
    get_settings.cache_clear()
    # No session, no access code — but the key: reaches the endpoint (no run → 404).
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "account_not_found"
    # Everything else under /api stays behind the gate.
    assert client.get("/api/runs").status_code == 401


# -- refusals ----------------------------------------------------------------

def test_no_run_is_404(client, spotify, ha_key):
    connect(client, "spotify")
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "no_run"


def test_a_handoff_run_is_not_resumable_here(client, spotify, ha_key):
    connect(client, "spotify")
    deal(client, mode="utility", provider="spotify")
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "no_run"


def test_unknown_device_name_is_404_with_the_device_list(client, spotify, ha_key):
    _started_run(client)
    r = client.post(URL, json={"device_name": "Keller"}, headers=AUTH)
    assert r.status_code == 404
    body = r.json()
    assert body["error"] == "device_not_found"
    assert body["available_devices"] == ["Fake Speaker"]


def test_invalid_spotify_token_is_reported(client, spotify, ha_key, monkeypatch):
    _started_run(client)

    def stale(token, now):
        return True

    async def refuse(token):
        raise ProviderAuthError("spotify: invalid_grant")

    monkeypatch.setattr(spotify, "needs_refresh", stale)
    monkeypatch.setattr(spotify, "refresh", refuse)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "spotify_reauth_required"


def test_several_spotify_accounts_need_an_explicit_owner(client, spotify, ha_key,
                                                         monkeypatch):
    _started_run(client)

    async def identify_other(token):
        from providers.base import AccountIdentity
        return AccountIdentity(provider_user_id="brother", display_name="B")

    # A second browser identity (fresh cookie jar) connects another account.
    monkeypatch.setattr(spotify, "identify", identify_other)
    client.cookies.clear()
    connect(client, "spotify")
    r = client.post(URL, json={}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "account_ambiguous"

    from app.config import get_settings
    monkeypatch.setenv("HA_RESUME_SPOTIFY_USER", "fake-user")
    get_settings.cache_clear()
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 200, r.text


# -- success -------------------------------------------------------------------

def test_resumes_a_stopped_run_at_its_card_on_the_named_device(client, spotify, ha_key,
                                                               monkeypatch):
    run_id = _started_run(client)
    client.post(f"/api/runs/{run_id}/advance", json={"reason": "user_skip"})
    client.post(f"/api/runs/{run_id}/advance", json={"reason": "user_skip"})
    before = client.get(f"/api/runs/{run_id}").json()
    assert client.post(f"/api/runs/{run_id}/stop").json()["status"] == "stopped"

    async def devices(token):
        return [
            Device(id="dev-kitchen", name="Küche", kind="speaker"),
            Device(id="dev-living", name="Wohnzimmer", kind="speaker"),
        ]

    monkeypatch.setattr(spotify, "list_devices", devices)
    plays_before = len(spotify.played)

    r = client.post(URL, json={"device_name": "wohnzimmer"}, headers=AUTH)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True and body["status"] == "playing"
    assert body["run_id"] == run_id
    assert body["cursor"] == before["cursor"] == 2
    assert body["track"]["id"] == before["current"]["id"]
    assert body["device"] == {"id": "dev-living", "name": "Wohnzimmer"}

    # Exactly one new play command, on the living-room device, starting at the
    # saved card and carrying the rest of the deck (same as the player's Start).
    assert len(spotify.played) == plays_before + 1
    assert spotify.played[-1] == before["current"]["id"]
    assert spotify.state.device_id == "dev-living"
    assert spotify.queued == []

    state = client.get(f"/api/runs/{run_id}").json()
    assert state["status"] == "active"
    assert state["device_id"] == "dev-living"


def test_resume_by_device_id_and_partial_name(client, spotify, ha_key, monkeypatch):
    run_id = _started_run(client)

    async def devices(token):
        return [Device(id="dev-living", name="Wohnzimmer Sonos", kind="speaker")]

    monkeypatch.setattr(spotify, "list_devices", devices)
    r = client.post(URL, json={"spotify_device_id": "dev-living"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["device"]["name"] == "Wohnzimmer Sonos"

    r = client.post(URL, json={"device_name": "wohnzimmer"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == run_id

    r = client.post(URL, json={"spotify_device_id": "gone"}, headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error"] == "device_not_found"


async def test_picks_the_most_recently_touched_resumable_run(database):
    """Same ordering as the dashboard (updated_at DESC); finished, archived,
    Handoff and other-provider runs never count."""
    from app import db
    from app.routes_ha import latest_resumable_run

    uid = await db.get_or_create_user("local-owner")
    other = await db.get_or_create_user("local-other")

    async def mk(user, status, *, mode="controller", provider="spotify",
                 playlist="p", age_min=0, archived=False):
        rid = await db.create_run(user_id=user, provider=provider,
                                  playlist_id=f"{playlist}{status}{age_min}",
                                  playlist_name="x", mode=mode, order=["a", "b"],
                                  status="paused" if status == "stopped" else status)
        sets = [f"updated_at = datetime('now', '-{age_min} minutes')"]
        if status == "stopped":
            sets.append("status = 'stopped'")
        if archived:
            sets.append("archived_at = datetime('now')")
        await database.execute(f"UPDATE runs SET {', '.join(sets)} WHERE id = ?", (rid,))
        await database.commit()
        return rid

    old_stopped = await mk(uid, "stopped", age_min=60)
    recent_paused = await mk(uid, "paused", age_min=5)
    await mk(uid, "completed", age_min=1)
    await mk(uid, "paused", age_min=0, archived=True)
    await mk(uid, "paused", mode="utility", age_min=0)
    await mk(uid, "paused", provider="fake", age_min=0)
    await mk(other, "paused", age_min=0)

    run = await latest_resumable_run([uid])
    assert run is not None and run["id"] == recent_paused

    await database.execute(
        "UPDATE runs SET updated_at = datetime('now') WHERE id = ?", (old_stopped,))
    await database.commit()
    assert (await latest_resumable_run([uid]))["id"] == old_stopped
    assert await latest_resumable_run([12345]) is None


def test_bad_body_is_400(client, spotify, ha_key):
    r = client.post(URL, content=b"[1]", headers={**AUTH, "content-type": "application/json"})
    assert r.status_code == 400
    assert r.json()["error"] == "bad_request"

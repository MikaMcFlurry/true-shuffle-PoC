"""POST /api/integrations/ha/resume — the Home Assistant entry point.

The fake connector is registered under the id ``spotify`` so the endpoint's
real code path (account lookup, token, device listing, runs.start, watcher)
runs unchanged without network access.
"""

from __future__ import annotations

import asyncio
import contextlib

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


async def test_picks_the_most_recently_played_resumable_run(database):
    """Ordering by play order (M013 last_played_at, M014 play_seq); finished,
    archived, Handoff and other-provider runs never count.

    Teständerung 2026-12-03 (Runde 2): „gespielt" wird über den echten
    Schreibweg (``update_run(mark_played=True)``) markiert statt per
    ``last_played_at``-Zeitstempel — die Auswahl ordnet jetzt nach
    ``play_seq``, der nur dort vergeben wird.
    """
    from app import db
    from app.routes_ha import latest_resumable_run

    uid = await db.get_or_create_user("local-owner")
    other = await db.get_or_create_user("local-other")

    async def mk(user, status, *, mode="controller", provider="spotify",
                 playlist="p", tag=0, archived=False):
        rid = await db.create_run(user_id=user, provider=provider,
                                  playlist_id=f"{playlist}{status}{tag}",
                                  playlist_name="x", mode=mode, order=["a", "b"],
                                  status="paused" if status == "stopped" else status)
        sets = []
        if status == "stopped":
            sets.append("status = 'stopped'")
        if archived:
            sets.append("archived_at = datetime('now')")
        if sets:
            await database.execute(f"UPDATE runs SET {', '.join(sets)} WHERE id = ?",
                                   (rid,))
            await database.commit()
        return rid

    async def play(rid):
        await db.update_run(rid, mark_played=True)

    old_stopped = await mk(uid, "stopped", tag=60)
    recent_paused = await mk(uid, "paused", tag=5)
    await play(old_stopped)
    await play(recent_paused)
    for rid in [
        await mk(uid, "completed", tag=1),
        await mk(uid, "paused", tag=0, archived=True),
        await mk(uid, "paused", mode="utility", tag=0),
        await mk(uid, "paused", provider="fake", tag=0),
        await mk(other, "paused", tag=0),
    ]:
        await play(rid)

    run = await latest_resumable_run([uid])
    assert run is not None and run["id"] == recent_paused

    await play(old_stopped)
    assert (await latest_resumable_run([uid]))["id"] == old_stopped
    assert await latest_resumable_run([12345]) is None


def test_bad_body_is_400(client, spotify, ha_key):
    r = client.post(URL, content=b"[1]", headers={**AUTH, "content-type": "application/json"})
    assert r.status_code == 400
    assert r.json()["error"] == "bad_request"


# ===========================================================================
# Sol-Review (STOPP) — each test reproduces its finding on the pre-fix code
# ===========================================================================

def _call(client, fn):
    """Run *fn* (an async callable) on the app's own event loop."""
    return client.portal.call(fn)


async def _active_controller_ids() -> list[int]:
    from app import db
    cur = await db.get_db().execute(
        "SELECT id FROM runs WHERE status = 'active' AND mode = 'controller' ORDER BY id")
    return [int(r[0]) for r in await cur.fetchall()]


async def _fake_run(fake_provider):
    from tests.test_watcher import setup_run
    return await setup_run(fake_provider)


# -- P1: a watcher poll must never write an older device back ----------------

async def test_device_is_not_persisted_before_the_play_lands(database, fake_provider):
    """Sol P1: runs.start wrote the new device BEFORE the Spotify command; a
    watcher tick in that gap saw „our card on the OLD device" and followed it
    back.  The tick runs inside the play call here, exactly in the gap."""
    from app import accounts, db, runs
    from app.watcher import Watcher

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id), device_id="dev1")
    stale = fake_provider.state            # our card, playing on dev1
    assert stale.device_id == "dev1"

    watcher = Watcher()
    real_play = fake_provider.play
    in_gap = asyncio.Event()
    polled = asyncio.Event()

    async def get_playback_state(token):
        if in_gap.is_set():
            polled.set()
            return stale                    # Spotify has not switched yet
        return fake_provider.state

    async def play(token, **kw):
        in_gap.set()
        task = asyncio.create_task(watcher._playback_loop(run_id, user_id))
        try:
            await asyncio.wait_for(polled.wait(), 3)
            await asyncio.sleep(0.15)       # room for the old follow write
        finally:
            task.cancel()
            with contextlib.suppress(BaseException):
                await task
            in_gap.clear()
        await real_play(token, **kw)

    fake_provider.get_playback_state = get_playback_state
    fake_provider.play = play
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev-living")

    run = await db.get_run(run_id)
    assert run["device_id"] == "dev-living"
    assert "device_changed" not in [e["type"] for e in await db.list_events(run_id)]


async def test_a_poll_from_an_older_playback_generation_is_discarded(
    database, fake_provider,
):
    """Sol P1, second half: the snapshot was polled, THEN a start moved the
    run to another device.  Applying the stale snapshot afterwards wrote its
    device (and its near-finished progress) over the new start."""
    from app import accounts, db, runs
    from app.watcher import Watcher
    from core.models import PlaybackState

    run_id, user_id, order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id), device_id="dev0")

    calls = 0

    async def get_playback_state(token):
        nonlocal calls
        calls += 1
        if calls > 1:
            raise asyncio.CancelledError
        # In flight: the listener had moved our card to dev1 and it is
        # nearly over …
        snapshot = PlaybackState(is_playing=True, track_id=order[0],
                                 progress_ms=179_000, duration_ms=180_000,
                                 device_id="dev1")
        # … and before the answer is processed, HA starts it on dev-living.
        async with runs.advance_lock(run_id):
            await runs.start(session, await runs.get_state(run_id, user_id),
                             device_id="dev-living")
        return snapshot

    fake_provider.get_playback_state = get_playback_state
    with pytest.raises(asyncio.CancelledError):
        await Watcher()._playback_loop(run_id, user_id)

    run = await db.get_run(run_id)
    assert run["device_id"] == "dev-living"
    assert not run["card_satisfied"]
    assert run["cursor"] == 0


@pytest.mark.parametrize("action", ["stop", "archive"])
async def test_stop_and_archive_also_invalidate_an_inflight_poll(
    database, fake_provider, action,
):
    from app import accounts, db, runs
    from app.watcher import Watcher
    from core.models import PlaybackState

    run_id, user_id, order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id), device_id="dev0")
    gen_before = (await db.get_run(run_id))["playback_gen"]
    state = await runs.get_state(run_id, user_id)   # what the poll started from
    if action == "stop":
        await runs.stop_run(session, await runs.get_state(run_id, user_id))
        # Back to active on dev0 by hand: the generation ALONE must reject
        # the snapshot polled before the stop.
        await db.update_run(run_id, status="active", device_id="dev0")
    else:
        await runs.delete_run(user_id, run_id)
    assert (await db.get_run(run_id))["playback_gen"] > gen_before
    moved = PlaybackState(is_playing=True, track_id=order[0], progress_ms=5_000,
                          duration_ms=180_000, device_id="dev1")
    assert not await Watcher()._follow_device(run_id, user_id, state, moved)
    assert (await db.get_run(run_id))["device_id"] != "dev1"


# -- P1: account binding -----------------------------------------------------

def test_on_fly_the_spotify_user_is_mandatory(client, spotify, ha_key, monkeypatch):
    _started_run(client)
    monkeypatch.setenv("FLY_APP_NAME", "true-shuffle")
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 503
    assert r.json()["error"] == "disabled"
    assert "HA_RESUME_SPOTIFY_USER" in r.json()["message"]


def test_the_spotify_id_is_checked_on_the_credential_row(client, spotify, ha_key,
                                                          monkeypatch):
    """Between the owner lookup and the token load the identity's link was
    re-pointed to another Spotify user — the session must refuse, not play
    on the other account."""
    from app import db, routes_ha
    from app.config import get_settings

    _started_run(client)
    monkeypatch.setenv("HA_RESUME_SPOTIFY_USER", "fake-user")
    get_settings.cache_clear()
    real = routes_ha.latest_resumable_run

    async def relinked(user_ids, *args):
        run = await real(user_ids, *args)
        await db.get_db().execute(
            "UPDATE provider_accounts SET provider_user_id = 'brother'")
        await db.get_db().commit()
        return run

    monkeypatch.setattr(routes_ha, "latest_resumable_run", relinked)
    plays = len(spotify.played)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 404, r.text
    assert r.json()["error"] == "account_not_found"
    assert len(spotify.played) == plays


async def test_open_session_refuses_an_unexpected_account(database, fake_provider):
    from app import accounts
    from app.accounts import AccountMismatch

    _, user_id, _ = await _fake_run(fake_provider)
    with pytest.raises(AccountMismatch):
        await accounts.open_session(user_id, "fake", expected_provider_user_id="other")
    session = await accounts.open_session(user_id, "fake", expected_provider_user_id="u")
    assert session.user_id == user_id


def _two_identities_one_account(client):
    """Identity A plays X; identity B (same Spotify user) has a stopped Y that
    was touched last."""
    x = _started_run(client)
    client.cookies.clear()
    connect(client, "spotify")
    y = deal(client, provider="spotify")["run_id"]
    client.post(f"/api/runs/{y}/stop")

    async def touch_y_last():
        from app import db
        await db.get_db().execute(
            "UPDATE runs SET updated_at = datetime('now', '-10 minutes') WHERE id = ?", (x,))
        await db.get_db().execute(
            "UPDATE runs SET updated_at = datetime('now') WHERE id = ?", (y,))
        await db.get_db().commit()

    _call(client, touch_y_last)
    return x, y


def test_two_identities_of_one_account_never_play_two_runs(client, spotify, ha_key):
    """Sol P1: identities A and B share one Spotify account.  After the HA
    call there must not be two active runs (two watchers, one player)."""
    from app.watcher import watcher

    x, y = _two_identities_one_account(client)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code in (200, 409), r.text
    active = _call(client, _active_controller_ids)
    assert len([i for i in active if i in (x, y)]) <= 1, active
    assert not (watcher.is_watching(x) and watcher.is_watching(y))


def test_a_sibling_identitys_playing_run_is_a_run_conflict(client, spotify, ha_key):
    x, y = _two_identities_one_account(client)

    async def y_played_last():
        # Teständerung Runde 2: „zuletzt gespielt" ist play_seq (M014) —
        # über den echten Schreibweg markiert.
        from app import db
        await db.update_run(y, mark_played=True)

    _call(client, y_played_last)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 409, r.text
    assert r.json()["error"] == "run_conflict"
    assert _call(client, _active_controller_ids) == [x]


def test_a_sibling_identity_cannot_start_a_second_run_from_the_dashboard(
    client, spotify,
):
    """The slot is per Spotify account everywhere, not only in the HA path."""
    x = _started_run(client)
    client.cookies.clear()
    connect(client, "spotify")
    y = deal(client, provider="spotify")["run_id"]
    r = client.post(f"/api/runs/{y}/start", json={"device_id": "dev1"})
    assert r.status_code == 409, r.text
    assert _call(client, _active_controller_ids) == [x]


# -- P2: „zuletzt gespielt" ---------------------------------------------------

def test_a_fresh_unplayed_shuffle_does_not_win_over_the_last_played_run(
    client, spotify, ha_key,
):
    played = _started_run(client)
    client.post(f"/api/runs/{played}/advance", json={"reason": "user_skip"})
    client.post(f"/api/runs/{played}/stop")
    # Teständerung 2026-12-03 (Sol-Review Runde 3, P1): B wird NICHT mehr
    # pausiert — ein frisch gemischter, nie gespielter Lauf ist 'active',
    # darf HA aber weder gewinnen noch blockieren.
    fresh = deal(client, provider="spotify")["run_id"]
    assert fresh != played
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 200, r.text
    assert r.json()["run_id"] == played


async def test_m013_backfills_last_played_at_from_playback_evidence(database):
    from app import db, migrations

    uid = await db.get_or_create_user("local-bf")
    # A pre-M013 database has no M015 trigger (it names last_played_at).
    await database.execute("DROP TRIGGER trg_runs_play_seq")

    async def mk(name, *, cursor=0):
        rid = await db.create_run(user_id=uid, provider="spotify", playlist_id=name,
                                  playlist_name=name, mode="controller",
                                  order=["a", "b", "c"], status="paused")
        await database.execute("UPDATE runs SET cursor = ? WHERE id = ?", (cursor, rid))
        return rid

    with_event = await mk("started")
    await db.record_event(with_event, "started", cursor=0)
    stale_only = await mk("stale")
    await db.record_event(stale_only, "advanced", cursor=0, applied=False)
    moved = await mk("moved", cursor=2)
    untouched = await mk("fresh")
    await database.commit()

    for column in ("last_played_at", "playback_gen"):
        await database.execute(f"ALTER TABLE runs DROP COLUMN {column}")
    await migrations._m013_playback_generation(database)
    await database.commit()

    async def lp(rid):
        cur = await database.execute("SELECT last_played_at FROM runs WHERE id = ?", (rid,))
        return (await cur.fetchone())[0]

    assert await lp(with_event) is not None
    assert await lp(moved) is not None
    assert await lp(stale_only) is None
    assert await lp(untouched) is None


# -- P2: a refused start leaves the run as it was ----------------------------

def test_a_refused_start_restores_status_and_device(client, spotify, ha_key, monkeypatch):
    from providers.base import ProviderNoActiveDevice

    run_id = _started_run(client)
    client.post(f"/api/runs/{run_id}/stop")
    before = client.get(f"/api/runs/{run_id}").json()
    assert before["status"] == "stopped" and before["device_id"] is None

    async def devices(token):
        return [Device(id="dev-living", name="Wohnzimmer", kind="speaker")]

    async def refuse(token, **kw):
        raise ProviderNoActiveDevice("spotify: no active device — {raw body}")

    monkeypatch.setattr(spotify, "list_devices", devices)
    monkeypatch.setattr(spotify, "play", refuse)
    r = client.post(URL, json={"device_name": "Wohnzimmer"}, headers=AUTH)
    assert r.status_code == 409
    assert r.json()["error"] == "no_active_device"
    after = client.get(f"/api/runs/{run_id}").json()
    assert after["status"] == "stopped"
    assert after["device_id"] is None
    assert _call(client, _active_controller_ids) == []


def test_a_refused_player_start_keeps_a_paused_run_paused(client, spotify, monkeypatch):
    from providers.base import ProviderNoActiveDevice

    run_id = _started_run(client)
    client.post(f"/api/runs/{run_id}/pause")
    assert client.get(f"/api/runs/{run_id}").json()["status"] == "paused"

    async def refuse(token, **kw):
        raise ProviderNoActiveDevice("spotify: no active device")

    monkeypatch.setattr(spotify, "play", refuse)
    r = client.post(f"/api/runs/{run_id}/start", json={"device_id": "dev-other"})
    assert r.status_code >= 400
    after = client.get(f"/api/runs/{run_id}").json()
    assert after["status"] == "paused"
    assert after["device_id"] == "dev1"


# -- P2: token refresh -------------------------------------------------------

def test_invalid_grant_from_the_real_spotify_refresh_is_reauth(client, spotify, ha_key,
                                                               monkeypatch):
    """Through providers.spotify.SpotifyProvider.refresh and providers.http —
    only the HTTP transport is faked, nothing raises ProviderAuthError by hand."""
    import httpx

    from providers import http as provider_http
    from providers import registry
    from providers.base import TokenBundle
    from providers.spotify import SpotifyProvider

    async def with_refresh(*, code, redirect_uri, session_data):
        return TokenBundle(access_token="a", refresh_token="r-old")

    monkeypatch.setattr(spotify, "complete_auth", with_refresh)
    _started_run(client)

    from app.config import get_settings
    monkeypatch.setenv("SPOTIFY_CLIENT_ID", "test-client-id")
    get_settings.cache_clear()
    real = SpotifyProvider()
    monkeypatch.setattr(real, "needs_refresh", lambda token, now, skew=60: True)
    monkeypatch.setitem(registry._PROVIDERS, "spotify", real)
    seen: list[str] = []

    class _Client:
        def __init__(self, *a, **k):
            pass

        async def request(self, method, url, **kw):
            seen.append(url)
            return httpx.Response(400, json={"error": "invalid_grant",
                                             "error_description": "Refresh token revoked"})

        async def aclose(self):
            pass

    monkeypatch.setattr(provider_http.httpx, "AsyncClient", _Client)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert seen and seen[0].endswith("/api/token"), r.text
    assert r.status_code == 409, r.text
    assert r.json()["error"] == "spotify_reauth_required"
    assert "invalid_grant" not in r.text and "revoked" not in r.text


def test_provider_text_never_reaches_the_ha_response(client, spotify, ha_key, monkeypatch):
    from providers.base import ProviderError

    _started_run(client)

    async def broken(token):
        raise ProviderError('spotify: HTTP 500 — {"secret":"token-xyz","error":"boom"}')

    monkeypatch.setattr(spotify, "list_devices", broken)
    r = client.post(URL, json={"device_name": "Fake Speaker"}, headers=AUTH)
    assert r.status_code == 502
    assert r.json()["error"] == "spotify_error"
    assert "token-xyz" not in r.text and "HTTP 500" not in r.text


async def test_parallel_refreshes_of_one_link_are_serialised(database, fake_provider,
                                                             monkeypatch):
    import time as _time

    from app import accounts, db
    from providers.base import TokenBundle

    _, user_id, _ = await _fake_run(fake_provider)
    await db.update_account_token(user_id, "fake", {
        "access_token": "old", "refresh_token": "r1", "expires_at": 1,
    })
    calls: list[str] = []

    async def refresh(token):
        calls.append(token.refresh_token)
        await asyncio.sleep(0.05)
        if token.refresh_token != "r1":
            raise AssertionError("second refresh with a spent token")
        return TokenBundle(access_token="new", refresh_token="r2",
                           expires_at=int(_time.time()) + 3600)

    monkeypatch.setattr(fake_provider, "refresh", refresh)
    a, b = await asyncio.gather(accounts.open_session(user_id, "fake"),
                                accounts.open_session(user_id, "fake"))
    assert calls == ["r1"]
    assert a.token.access_token == b.token.access_token == "new"


# -- Gate: exactly one method on exactly one path ------------------------------

@pytest.fixture
def gated(client, spotify, ha_key, monkeypatch):
    from app.config import get_settings

    monkeypatch.setenv("ACCESS_CODE", "door")
    get_settings.cache_clear()
    return client


def _is_gate_refusal(r) -> bool:
    """The gate's JSON refusal under /api/, or its code page elsewhere."""
    if r.headers.get("content-type", "").startswith("application/json"):
        return r.status_code == 401 and "detail" in r.json()
    return 'action="/zugang"' in r.text


def test_gate_lets_exactly_post_on_the_canonical_path_through(gated):
    r = gated.post(URL, json={}, headers=AUTH)
    assert not _is_gate_refusal(r)
    assert r.json()["error"] == "account_not_found"


@pytest.mark.parametrize(("method", "path"), [
    ("GET", URL),
    ("PUT", URL),
    ("DELETE", URL),
    ("PATCH", URL),
    ("POST", URL + "/"),
    ("POST", URL + "x"),
    ("POST", URL + "/extra"),
    ("POST", "/api/integrations/ha/"),
    ("POST", "/api/integrations/ha/other"),
    ("POST", "/api/integrations/hax/resume"),
    ("POST", "/api/integrations/ha/%72esume"),
    ("POST", "/api/integrations/ha%2Fresume"),
    ("POST", "/API/integrations/ha/resume"),
])
def test_gate_keeps_every_neighbour_behind_the_code(gated, method, path):
    r = gated.request(method, path, json={}, headers=AUTH)
    assert _is_gate_refusal(r), (method, path, r.status_code, r.text)


@pytest.mark.parametrize("raw", [
    b"/api/integrations/ha/x/../resume",
    b"/api/integrations/ha/./resume",
    b"/api/integrations//ha/resume",
    b"/api/integrations/ha/resume%2F",
    b"/api/integrations/ha/resume;x",
])
def test_gate_matcher_rejects_normalised_variants(raw):
    from starlette.requests import Request

    from app.gate import _keyed_endpoint

    def req(path: str, raw_path: bytes, method: str = "POST") -> Request:
        return Request({"type": "http", "method": method, "path": path,
                        "raw_path": raw_path, "headers": [], "query_string": b""})

    # A server or proxy that normalises the path must not turn a variant into
    # the canonical one behind the matcher's back: the raw target decides.
    assert not _keyed_endpoint(req(URL, raw))
    assert _keyed_endpoint(req(URL, URL.encode()))
    assert not _keyed_endpoint(req(URL, URL.encode(), method="GET"))


# ===========================================================================
# Sol-Review Runde 2 (STOPP) — one coordination point per Spotify account.
# Every test below fails on 22cd43b.  Concurrency is driven by events and
# barriers, never by sleeping until a race "probably" happened; where a
# bound appears it only limits how long we watch for something the fixed
# code provably cannot do (the outcome never depends on it).
# ===========================================================================

#: Upper bound for watching a party that must stay blocked (see above).
_BLOCKED_BOUND = 0.5


def _as(client, cookie: str) -> None:
    """Switch the TestClient to another browser identity (session cookie)."""
    client.cookies.clear()
    client.cookies.set("session", cookie)


def _identities_a_plays_b_waits(client):
    """Identity A plays X; identity B — same Spotify user, other browser —
    has a run Y that was dealt paused next to it.  Returns the cookies too."""
    x = _started_run(client)
    cookie_a = client.cookies.get("session")
    client.cookies.clear()
    connect(client, "spotify")
    y = deal(client, provider="spotify")["run_id"]
    cookie_b = client.cookies.get("session")
    return x, y, cookie_a, cookie_b


async def _relink(user_id: int, provider: str, account: str, token: str) -> None:
    from app import db
    await db.upsert_provider_account(
        user_id=user_id, provider=provider, provider_user_id=account,
        display_name=account, market="DE", product_tier="premium",
        token={"access_token": token},
    )


# -- Befund 1 (P1): the account binding outlives the first play --------------

async def test_r2_watcher_never_steers_with_a_newly_linked_account(
    database, fake_provider,
):
    """The same browser connected ANOTHER Spotify account while the run
    played.  The watcher used to open a fresh session per poll — with the
    new account's token — and kept driving that account's player."""
    from app import accounts, db, runs
    from app.watcher import Watcher

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev1")
    await _relink(user_id, "fake", "brother", "brother-token")

    tokens: list[str] = []
    real_poll = fake_provider.get_playback_state

    async def get_playback_state(token):
        tokens.append(token.access_token)
        if len(tokens) > 1:
            raise asyncio.CancelledError
        return await real_poll(token)

    fake_provider.get_playback_state = get_playback_state
    with contextlib.suppress(asyncio.CancelledError):
        await Watcher()._playback_loop(run_id, user_id)

    assert "brother-token" not in tokens
    run = await db.get_run(run_id)
    assert run["status"] == "paused"
    assert run["provider_account_id"] == "u"
    reasons = [(e.get("detail") or {}).get("reason")
               for e in await db.list_events(run_id)]
    assert "account changed" in reasons


def test_r2_a_dashboard_command_refuses_a_relinked_browser(client, spotify,
                                                          monkeypatch):
    """Commands for the old run must not go out with the new account."""
    from providers.base import AccountIdentity

    x = _started_run(client)

    async def identify_other(token):
        return AccountIdentity(provider_user_id="brother", display_name="B")

    monkeypatch.setattr(spotify, "identify", identify_other)
    connect(client, "spotify")                     # same browser, other account
    plays, skips = len(spotify.played), spotify.skips
    r = client.post(f"/api/runs/{x}/advance", json={"reason": "user_skip"})
    assert r.status_code == 409, r.text
    assert "anderen Konto" in r.json()["detail"]
    assert (len(spotify.played), spotify.skips) == (plays, skips)


async def test_r2_a_refresh_never_overwrites_a_relink(database, fake_provider,
                                                      monkeypatch):
    """OAuth relinked the identity to another account while a refresh of the
    OLD link was in flight; the refresh then stored the refreshed old token
    over the new account's one."""
    import time as _time

    from app import accounts, db
    from app.accounts import AccountMismatch
    from providers.base import TokenBundle

    _, user_id, _ = await _fake_run(fake_provider)
    await db.update_account_token(user_id, "fake", {
        "access_token": "old", "refresh_token": "r1", "expires_at": 1,
    })

    async def refresh(token):
        # The relink lands while Spotify answers the refresh.
        await db.upsert_provider_account(
            user_id=user_id, provider="fake", provider_user_id="brother",
            display_name="B", market="DE", product_tier="premium",
            token={"access_token": "brother-token",
                   "expires_at": int(_time.time()) + 3600},
        )
        return TokenBundle(access_token="old-refreshed", refresh_token="r2",
                           expires_at=int(_time.time()) + 3600)

    monkeypatch.setattr(fake_provider, "refresh", refresh)
    session = await accounts.open_session(user_id, "fake")
    stored = (await db.get_provider_account(user_id, "fake"))["token"]
    assert stored["access_token"] == "brother-token"
    assert session.token.access_token == "brother-token"

    # Bound to the old account, the same race is a refusal — never the
    # other account's token, never a write.
    await db.update_account_token(user_id, "fake", {
        "access_token": "b-old", "refresh_token": "r3", "expires_at": 1,
    })
    await db.get_db().execute(
        "UPDATE provider_accounts SET provider_user_id = 'u' WHERE user_id = ?",
        (user_id,))
    await db.get_db().commit()
    with pytest.raises(AccountMismatch):
        await accounts.open_session(user_id, "fake", expected_provider_user_id="u")
    stored = (await db.get_provider_account(user_id, "fake"))["token"]
    assert stored["access_token"] == "brother-token"


# -- Befund 2 (P1): two browsers, one account, one player ---------------------

def test_r2_previous_on_a_blocked_run_sends_nothing(client, spotify):
    x, y, _a, _b = _identities_a_plays_b_waits(client)
    assert client.post(f"/api/runs/{y}/start",
                       json={"device_id": "dev1"}).status_code == 409
    plays = len(spotify.played)
    r = client.post(f"/api/runs/{y}/previous")
    assert r.status_code == 409, r.text
    assert len(spotify.played) == plays
    assert _call(client, _active_controller_ids) == [x]


def test_r2_a_new_cycle_does_not_take_the_player(client, spotify):
    x, y, _a, _b = _identities_a_plays_b_waits(client)
    r = client.post(f"/api/runs/{y}/reset", json={"confirm": True})
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "paused"
    assert _call(client, _active_controller_ids) == [x]


def test_r2_archiving_gives_the_slot_back(client, spotify):
    x, y, cookie_a, cookie_b = _identities_a_plays_b_waits(client)
    _as(client, cookie_a)
    assert client.delete(f"/api/runs/{x}").json()["status"] == "archived"
    _as(client, cookie_b)
    r = client.post(f"/api/runs/{y}/start", json={"device_id": "dev1"})
    assert r.status_code == 200, r.text
    assert _call(client, _active_controller_ids) == [y]


def test_r2_the_dashboard_names_the_run_playing_elsewhere(client, spotify):
    x, _y, _a, _b = _identities_a_plays_b_waits(client)
    body = client.get("/api/runs").json()
    names = [r["name"] for r in body["elsewhere"]]
    assert len(names) == 1 and names[0]
    # A sentence, not a colour: the page renders it as text.
    page = client.get("/runs").text
    assert "Läuft gerade in einer anderen Sitzung" in page
    assert 'id="elsewhereNote"' in page
    # The identity that IS playing gets no such note about itself.
    assert x not in [r.get("id") for r in body["elsewhere"]]


async def test_r2_parallel_creations_never_both_play(database, fake_provider,
                                                     monkeypatch):
    """Two identities of one account deal a run at the same moment.  Both
    used to pass the "is something playing?" check before either insert."""
    from app import accounts, db, runs
    from core.models import PlaylistRef, RunMode

    users = []
    for handle in ("ident-a", "ident-b"):
        uid = await db.get_or_create_user(handle)
        await db.upsert_provider_account(
            user_id=uid, provider="fake", provider_user_id="same",
            display_name="S", market="DE", product_tier="premium",
            token={"access_token": "t"},
        )
        users.append(uid)
    sessions = [await accounts.open_session(uid, "fake") for uid in users]

    # Barrier at the insert: each creation waits for the other to have
    # checked as well.  Under the account lock the partner cannot arrive —
    # the bound only ends that wait.
    real_create = db.create_run
    arrived = [asyncio.Event(), asyncio.Event()]

    async def create_run(**kw):
        me = users.index(kw["user_id"])
        arrived[me].set()
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(arrived[1 - me].wait(), _BLOCKED_BOUND)
        return await real_create(**kw)

    monkeypatch.setattr(db, "create_run", create_run)
    # Two different playlists (disjoint tracks): the race under test is the
    # playing slot, not the shared track catalogue.
    halves = [fake_provider.tracks[:6], fake_provider.tracks[6:]]
    results = await asyncio.gather(*[
        runs.create_run_v3(s, PlaylistRef(provider="fake", id=f"pl{i}", name=f"P{i}"),
                           RunMode.CONTROLLER, tracks=list(halves[i]))
        for i, s in enumerate(sessions)
    ])
    # Teständerung Runde 3 (M015): neither run has played, so the later one
    # is dealt 'active' and the earlier one steps back — read the DB, the
    # returned states are snapshots of the moment each was dealt.
    statuses = sorted([(await db.get_run(state.run_id))["status"]
                       for state, _ in results])
    assert statuses == ["active", "paused"]


# -- Befund 3 (P1): watcher write paths and start/stop -------------------------

async def test_r2_a_judged_poll_cannot_open_a_manual_episode_after_a_start(
    database, fake_provider, monkeypatch,
):
    """The poll had passed the generation check, then HA started the run on
    another device, then the poll's drift verdict set manual_detected and
    forgot the window the start had just asserted."""
    from app import accounts, db, runs
    from app.watcher import Watcher
    from core.models import PlaybackState

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev0")

    polls = 0

    async def get_playback_state(token):
        nonlocal polls
        polls += 1
        if polls > 1:
            raise asyncio.CancelledError
        # The listener plays something else: a drift verdict.
        return PlaybackState(is_playing=True, track_id="foreign",
                             progress_ms=1_000, duration_ms=200_000,
                             device_id="dev0")

    fake_provider.get_playback_state = get_playback_state
    real_tick = runs.manual_tick

    async def tick_after_a_start(session_, state, **kw):
        # HA's start lands between the generation check and the tick.
        async with runs.advance_lock(run_id):
            await runs.start(session, await runs.get_state(run_id, user_id),
                             device_id="dev-living")
        return await real_tick(session_, state, **kw)

    monkeypatch.setattr(runs, "manual_tick", tick_after_a_start)
    with contextlib.suppress(asyncio.CancelledError):
        await Watcher()._playback_loop(run_id, user_id)

    run = await db.get_run(run_id)
    assert run["manual_state"] == "none"
    assert run["manual_since"] is None
    assert run["window_anchor"] is not None
    assert run["device_id"] == "dev-living"


async def test_r2_a_stop_racing_a_start_really_pauses(database, fake_provider):
    """HA start and dashboard stop at the same time: both answered 200, the
    run said 'stopped' and Spotify played on — the stop's pause went out
    before the start's play landed."""
    from app import accounts, db, runs

    run_id, user_id, _order = await _fake_run(fake_provider)
    session = await accounts.open_session(user_id, "fake")
    async with runs.advance_lock(run_id):
        await runs.start(session, await runs.get_state(run_id, user_id),
                         device_id="dev0")
    await runs.stop_run(session, await runs.get_state(run_id, user_id))

    in_play = asyncio.Event()
    release = asyncio.Event()
    real_play = fake_provider.play

    async def play(token, **kw):
        in_play.set()
        await release.wait()
        await real_play(token, **kw)

    fake_provider.play = play

    async def ha_start():
        async with runs.advance_lock(run_id):
            await runs.resume_run(session, run_id)
            await runs.start(session, await runs.get_state(run_id, user_id),
                             device_id="dev-living")

    start_task = asyncio.create_task(ha_start())
    await in_play.wait()
    stop_task = asyncio.create_task(
        runs.stop_run(session, await runs.get_state(run_id, user_id))
    )
    # While the start holds the account, the stop must not get through.
    done, _ = await asyncio.wait({stop_task}, timeout=_BLOCKED_BOUND)
    assert not done
    release.set()
    await asyncio.gather(start_task, stop_task)

    run = await db.get_run(run_id)
    assert run["status"] == "stopped"
    assert fake_provider.state.is_playing is False   # the stop paused for real


# -- Befund 4 (P2): two starts in the same second ------------------------------

async def test_r2_play_seq_orders_two_plays_in_the_same_second(database):
    from app import db
    from app.routes_ha import latest_resumable_run

    uid = await db.get_or_create_user("local-seq")

    async def mk(name):
        return await db.create_run(user_id=uid, provider="spotify",
                                   playlist_id=name, playlist_name=name,
                                   mode="controller", order=["a"], status="paused")

    first_dealt = await mk("one")
    second_dealt = await mk("two")
    await db.update_run(second_dealt, mark_played=True)
    await db.update_run(first_dealt, mark_played=True)       # played LAST
    # Both stamps in the same second — last_played_at alone cannot decide.
    # (Teständerung Runde 3: the M015 trigger would count this artificial
    # write as a play, so it is set with the trigger out of the way.)
    conn = db.get_db()
    await conn.execute("DROP TRIGGER trg_runs_play_seq")
    await conn.execute("UPDATE runs SET last_played_at = '2026-12-03 18:00:00'")
    from app.migrations import PLAY_SEQ_TRIGGER_SQL
    await conn.execute(PLAY_SEQ_TRIGGER_SQL)
    await conn.commit()
    assert (await latest_resumable_run([uid]))["id"] == first_dealt


async def test_r2_m014_backfills_play_seq_binding_and_releases_archived(database):
    from app import db, migrations

    uid = await db.get_or_create_user("local-m014")
    # A pre-M014 database has no M015 trigger (it names play_seq).
    await database.execute("DROP TRIGGER trg_runs_play_seq")
    await db.upsert_provider_account(
        user_id=uid, provider="spotify", provider_user_id="sp-1",
        display_name="S", market="DE", product_tier="premium",
        token={"access_token": "t"},
    )

    async def mk(name, played_at=None, *, status="paused", archived=False):
        rid = await db.create_run(user_id=uid, provider="spotify",
                                  playlist_id=name, playlist_name=name,
                                  mode="controller", order=["a"], status=status)
        await database.execute(
            "UPDATE runs SET last_played_at = ?, archived_at = ? WHERE id = ?",
            (played_at, "2026-12-01 10:00:00" if archived else None, rid))
        return rid

    late = await mk("late", "2026-12-02 10:00:00")
    early = await mk("early", "2026-12-01 10:00:00")
    never = await mk("never")
    archived = await mk("arch", "2026-11-30 10:00:00", status="active",
                        archived=True)
    await database.commit()

    await database.execute("DROP INDEX idx_runs_account_slot")
    for column in ("provider_account_id", "play_seq"):
        await database.execute(f"ALTER TABLE runs DROP COLUMN {column}")
    await database.execute("ALTER TABLE provider_accounts DROP COLUMN link_version")
    await migrations._m014_account_binding(database)
    await database.commit()

    async def row(rid):
        cur = await database.execute(
            "SELECT play_seq, provider_account_id, status FROM runs WHERE id = ?",
            (rid,))
        return tuple(await cur.fetchone())

    assert (await row(never))[0] == 0
    assert 0 < (await row(archived))[0] < (await row(early))[0] < (await row(late))[0]
    assert (await row(late))[1] == "sp-1"
    assert (await row(archived))[2] == "paused"


# -- Befund 5 (P2): a refused start keeps the open question --------------------

@pytest.mark.parametrize("path", ["start", "manual_decision"])
async def test_r2_a_refused_start_keeps_awaiting_decision(database, fake_provider,
                                                          path):
    from app import accounts, db, runs
    from providers.base import ProviderError

    run_id, user_id, _order = await _fake_run(fake_provider)
    await db.update_run(run_id, manual_state="awaiting_decision",
                        manual_since="2026-12-03T17:00:00Z")
    session = await accounts.open_session(user_id, "fake")
    fake_provider.fail_play = True
    with pytest.raises(ProviderError):
        async with runs.advance_lock(run_id):
            if path == "start":
                await runs.start(session, await runs.get_state(run_id, user_id))
            else:
                await runs.manual_decision(session, run_id, user_id, "resume")
    run = await db.get_run(run_id)
    assert run["manual_state"] == "awaiting_decision"
    assert run["manual_since"] == "2026-12-03T17:00:00Z"
    assert "manual_resumed" not in [e["type"] for e in await db.list_events(run_id)]


# -- Befund 6 (P3): no raw target, no exception ---------------------------------

def test_r2_gate_without_raw_path_keeps_the_lock():
    from starlette.requests import Request

    from app.gate import _keyed_endpoint

    scope = {"type": "http", "method": "POST", "path": URL,
             "headers": [], "query_string": b""}
    assert not _keyed_endpoint(Request(scope))
    assert not _keyed_endpoint(Request({**scope, "raw_path": b""}))
    assert _keyed_endpoint(Request({**scope, "raw_path": URL.encode()}))

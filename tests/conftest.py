"""Shared fixtures.

Every test gets its own temporary database and a settings cache that has been
cleared, so tests never see each other's state.
"""

from __future__ import annotations

import os
from typing import AsyncIterator, Dict, List, Optional

TEST_SECRET = "test-secret-key-not-a-default-value"

# Set before anything imports app.main: FastAPI's SessionMiddleware captures
# the signing secret when the module is imported, so a fixture that runs later
# would leave the middleware signing with the "change-me" default.
os.environ["SECRET_KEY"] = TEST_SECRET

import pytest
import pytest_asyncio

from core.models import (
    UNKNOWN_TRACK_COUNT,
    Device,
    PlaybackState,
    PlayedTrack,
    PlaylistRef,
    Track,
    TrackKind,
)

#: What a connector says when a service lists a playlist but withholds its
#: contents — Spotify's rule for everything the listener does not own.
FOREIGN_PLAYLIST_REASON = (
    "Dieser Dienst gibt die Titel dieser Playlist nicht heraus — nur eigene "
    "Playlists lassen sich lesen."
)
from providers.base import (
    AccountIdentity,
    AuthKind,
    AuthStart,
    MusicProvider,
    PlaybackControl,
    ProviderCapabilities,
    TokenBundle,
)


@pytest.fixture(autouse=True)
def _isolated_settings(monkeypatch, tmp_path):
    """Point every test at a throwaway database and a real secret key."""
    from app.config import get_settings

    monkeypatch.setenv("DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("SECRET_KEY", TEST_SECRET)
    monkeypatch.setenv("BASE_URL", "http://testserver")
    monkeypatch.setenv("WATCHER_POLL_SECONDS", "0.01")
    # The poll schedule sleeps until just after a track is due to end,
    # capped here.  Production caps at 30 s; a test that waits for the
    # watcher must not.
    monkeypatch.setenv("WATCHER_MAX_POLL_SECONDS", "0.02")
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


@pytest.fixture(autouse=True)
def _fresh_window_registry():
    """Clear the process-global advance locks between tests.

    ADR-005 removed the sibling window-anchor registry: the asserted context
    now lives in the ``runs`` row (M012), so it is torn down with the per-test
    database and needs no fixture at all.

    Phase 4 (§B5): the ADVANCE LOCKS still leak, and worse than the anchors
    ever did — an ``asyncio.Lock`` created inside one test's event loop raises
    ``RuntimeError`` when the next test's loop awaits it for the same recycled
    run id.  That was the sporadic full-module "fixture flakiness" RUN_STATE
    recorded during D1.  Production has one loop per process, so clearing per
    test is the correct, honest fix."""
    from app import accounts, runs

    runs._account_locks.clear()
    accounts._refresh_locks.clear()
    yield
    runs._account_locks.clear()
    accounts._refresh_locks.clear()


#: Run ids whose play landed in a ``database`` test (see the fixture).
armed_watchers: list = []


@pytest_asyncio.fixture
async def database():
    """An initialised database, torn down afterwards."""
    from app.db import close_db, init_db

    db = await init_db()
    # Runde 4: a landed play arms the PROCESS watcher (runs.on_play_landed).
    # These direct service tests drive the provider deterministically and
    # run their own ``Watcher()`` where they need one — a second, global
    # watcher polling the same fake in the background would race them.  The
    # arming is recorded instead (``armed_watchers``); the API tests (app
    # lifespan, no ``database`` fixture) arm the real one.
    from app.watcher import watcher as process_watcher

    armed_watchers.clear()

    async def _record_arming(run_id: int, user_id: int) -> bool:
        armed_watchers.append(run_id)
        return False

    process_watcher.ensure = _record_arming
    try:
        yield db
    finally:
        from app import runs

        del process_watcher.ensure

        # Queue probes run after a start, outside the lock (Runde 3) —
        # none may outlive the database it writes to.
        await runs.cancel_probes()
        # Runde 4: a landed play arms the process watcher (runs.on_play_landed)
        # — none may outlive the database it reads.
        from app.watcher import watcher
        await watcher.stop_all()
        await close_db()


# ---------------------------------------------------------------------------
# The asserted playback context (M012) — persisted, so tests read it from the row
# ---------------------------------------------------------------------------

async def window_anchor(run_id: int):
    """Which cursor the run's currently asserted context starts at.

    Replaces the old ``runs._window_anchors`` dict: since M012 this is a
    column, which is the whole point — an anchor that dies with the process
    silently disabled the end-of-context detection after every restart.
    """
    from app import db

    run = await db.get_run(run_id)
    return None if run is None else run.get("window_anchor")


async def forget_window(run_id: int) -> None:
    """Put a run into the "nothing is known to be set" state, as a plan change
    or a lost context would."""
    from app import db

    await db.update_run(run_id, clear_window=True)


# ---------------------------------------------------------------------------
# A fake connector, so API tests never touch the network
# ---------------------------------------------------------------------------

class FakeProvider(MusicProvider):
    """In-memory provider standing in for a real streaming service."""

    def __init__(
        self,
        provider_id: str = "fake",
        playback: PlaybackControl = PlaybackControl.REMOTE_DEVICE,
        *,
        history_sync: bool = False,
        reports_account_tier: bool = True,
    ) -> None:
        self.capabilities = ProviderCapabilities(
            id=provider_id,
            display_name=f"Fake {provider_id}",
            auth=AuthKind.OAUTH2_PKCE,
            playback=playback,
            write_batch_size=10,
            read_page_size=4,
            # ADR-002: remote providers take the whole uris window in one play
            # call (supports_queue_prefetch was retired with the queue path).
            supports_context_window=playback is PlaybackControl.REMOTE_DEVICE,
            supports_history_sync=history_sync,
            reports_account_tier=reports_account_tier,
            # ADR-005: a remote service can be handed a playlist context and
            # told to stop shuffling on its own.
            supports_queue_read=playback is PlaybackControl.REMOTE_DEVICE,
            supports_context_playlist=playback is PlaybackControl.REMOTE_DEVICE,
            supports_playback_modes=playback is PlaybackControl.REMOTE_DEVICE,
        )
        self.reports_account_tier = reports_account_tier
        self.tracks: List[Track] = [
            Track(provider=provider_id, id=f"t{i}", name=f"Track {i}",
                  artist="Artist", duration_ms=180_000)
            for i in range(12)
        ]
        self.played: List[str] = []
        #: ADR-002: every play call's full uris window, newest last.
        self.play_windows: List[List[str]] = []
        #: ADR-004: the ``position_ms`` each play call carried — a seamless
        #: re-assert preserves the listening position instead of restarting.
        self.play_positions: List[int] = []
        #: How often the lightweight skip command was used (TS-skip in window).
        self.skips: int = 0
        #: Still recorded so tests can PROVE the app never enqueues (ADR-002).
        self.queued: List[str] = []
        self.created: Dict[str, List[str]] = {}
        self.state = PlaybackState(is_idle=True)
        #: Makes the next play command fail, the way a vanished device does.
        self.fail_play = False
        #: What ``get_recently_played`` will report, newest first.
        self.history: List[str] = []
        # -- ADR-005: what a real client may or may not honour ---------------
        #: The failure mode the live report described: only ``uris[0]`` is
        #: played, everything after it is discarded.
        self.drops_extra_uris = False
        #: ``(context_uri, offset)`` of every playlist-context play command.
        self.context_plays: List[tuple] = []
        #: The context the fake service believes it is playing from.
        self.playing_context: Optional[str] = None
        #: What ``get_queue`` will report as coming up.
        self.queue_after_play: List[str] = []
        #: Player modes, as the service reports and accepts them.
        self.shuffle_state: Optional[bool] = None
        self.repeat_state: Optional[str] = None
        self.smart_shuffle: Optional[bool] = None
        #: Every ``set_shuffle``/``set_repeat`` command, in order.
        self.mode_commands: List[tuple] = []
        #: Helper playlists the app removed again.
        self.deleted_playlists: List[str] = []
        #: How often the app pressed pause.
        self.paused = 0

    # -- config / auth --
    def is_configured(self) -> bool:
        return True

    async def begin_auth(self, *, redirect_uri: str, state: str) -> AuthStart:
        return AuthStart(redirect_url=f"https://fake/authorize?state={state}",
                         session_data={"code_verifier": "v"})

    async def complete_auth(self, *, code, redirect_uri, session_data) -> TokenBundle:
        return TokenBundle(access_token=f"token-{code}")

    async def identify(self, token: TokenBundle) -> AccountIdentity:
        # A connector that cannot read the tier leaves both blank, exactly as
        # Spotify's does since country/product left GET /me.
        if not self.reports_account_tier:
            return AccountIdentity(
                provider_user_id="fake-user", display_name="Fake User",
            )
        return AccountIdentity(
            provider_user_id="fake-user", display_name="Fake User",
            market="DE", product_tier="premium",
        )

    # -- library --
    async def list_playlists(self, token) -> List[PlaylistRef]:
        return [
            PlaylistRef(provider=self.capabilities.id, id="pl1",
                        name="Everything", track_count=len(self.tracks)),
            # The Spotify shape since February 2026: listed, sized unknown, and
            # its contents withheld because the listener does not own it.
            PlaylistRef(provider=self.capabilities.id, id="pl-foreign",
                        name="Radio Someone Else",
                        track_count=UNKNOWN_TRACK_COUNT, owner="someone-else",
                        readable=False, editable=False,
                        unreadable_reason=FOREIGN_PLAYLIST_REASON),
        ]

    async def get_playlist(self, token, playlist_id) -> PlaylistRef:
        for playlist in await self.list_playlists(token):
            if playlist.id == playlist_id:
                return playlist
        from providers.base import ProviderError
        raise ProviderError(f"fake: no playlist {playlist_id}")

    async def iter_playlist_tracks(self, token, playlist_id) -> AsyncIterator[List[Track]]:
        if playlist_id == "pl-foreign":
            from providers.base import ProviderContentUnavailable
            raise ProviderContentUnavailable(FOREIGN_PLAYLIST_REASON)
        size = self.capabilities.read_page_size
        for i in range(0, len(self.tracks), size):
            yield self.tracks[i : i + size]

    async def create_playlist(self, token, *, name, description="") -> PlaylistRef:
        pid = f"copy-{len(self.created)}"
        self.created[pid] = []
        return PlaylistRef(provider=self.capabilities.id, id=pid, name=name)

    async def add_tracks(self, token, playlist_id, track_ids) -> None:
        self.created.setdefault(playlist_id, []).extend(track_ids)

    async def resolve_tracks(self, token, track_ids) -> Dict[str, Track]:
        known = {t.id: t for t in self.tracks}
        return {tid: known[tid] for tid in track_ids if tid in known}

    # -- playback --
    async def list_devices(self, token) -> List[Device]:
        return [Device(id="dev1", name="Fake Speaker", kind="speaker", is_active=True)]

    async def delete_playlist(self, token, playlist_id) -> None:
        self.created.pop(playlist_id, None)
        self.deleted_playlists.append(playlist_id)

    async def play(
        self, token, *, track_ids, offset_position=0, device_id=None, position_ms=0
    ) -> None:
        # ADR-002 signature: one call carries the whole uris window.
        if self.fail_play:
            from providers.base import ProviderError
            raise ProviderError("fake: no active device")
        current = track_ids[offset_position]
        # ADR-005: some real clients honour only the FIRST uri of a list and
        # then play their own recommendations.  ``drops_extra_uris`` models
        # exactly that, so a test can prove the app copes.
        honoured = [current] if self.drops_extra_uris else list(track_ids)
        self.play_windows.append(list(track_ids))
        self.play_positions.append(position_ms)
        self.played.append(current)
        self.queue_after_play = honoured[1:]
        self.playing_context = None
        self.state = PlaybackState(
            is_playing=True, track_id=current, progress_ms=position_ms,
            duration_ms=180_000, device_id=device_id,
            shuffle_state=self.shuffle_state, repeat_state=self.repeat_state,
            smart_shuffle=self.smart_shuffle,
        )

    async def play_context(
        self, token, *, context_uri, offset_position=0, device_id=None, position_ms=0
    ) -> None:
        if self.fail_play:
            from providers.base import ProviderError
            raise ProviderError("fake: no active device")
        items = self.created.get(context_uri, [])
        if not items:
            from providers.base import ProviderError
            raise ProviderError(f"fake: unknown context {context_uri}")
        current = items[offset_position]
        self.context_plays.append((context_uri, offset_position))
        self.play_positions.append(position_ms)
        self.played.append(current)
        self.playing_context = context_uri
        self.queue_after_play = items[offset_position + 1:]
        self.state = PlaybackState(
            is_playing=True, track_id=current, progress_ms=position_ms,
            duration_ms=180_000, device_id=device_id, context_uri=context_uri,
            shuffle_state=self.shuffle_state, repeat_state=self.repeat_state,
            smart_shuffle=self.smart_shuffle,
        )

    async def set_shuffle(self, token, *, state, device_id=None) -> None:
        self.shuffle_state = bool(state)
        self.mode_commands.append(("shuffle", bool(state)))

    async def set_repeat(self, token, *, state, device_id=None) -> None:
        self.repeat_state = state
        self.mode_commands.append(("repeat", state))

    async def skip_next(self, token, *, device_id=None) -> None:
        # ADR-002: the lightweight TS-skip inside an asserted window.
        self.skips += 1

    async def enqueue(self, token, *, track_id, device_id=None) -> None:
        # Deprecated (ADR-002): the app must never call this — tests assert
        # ``queued == []`` to pin exactly that.
        self.queued.append(track_id)

    async def pause(self, token, *, device_id=None) -> None:
        self.paused += 1
        self.state = PlaybackState(is_playing=False, track_id=self.state.track_id)

    async def get_playback_state(self, token) -> Optional[PlaybackState]:
        return self.state

    async def get_queue(self, token) -> Optional[Dict[str, object]]:
        if self.state.is_idle:
            return None
        return {
            "currently_playing_id": self.state.track_id,
            "queue_ids": list(self.queue_after_play),
        }

    async def get_recently_played(self, token, limit: int = 50) -> List[PlayedTrack]:
        return [PlayedTrack(track_id=tid) for tid in self.history[:limit]]


@pytest.fixture
def fake_provider(monkeypatch):
    """Register a fake connector under the id ``fake``."""
    from providers import registry

    provider = FakeProvider()
    monkeypatch.setitem(registry._PROVIDERS, "fake", provider)
    return provider


@pytest.fixture
def fake_tierless_provider(monkeypatch):
    """A connector whose service stopped reporting market and subscription tier.

    That is Spotify since February 2026, and the connect page has to stay
    correct without those two rows.
    """
    from providers import registry

    provider = FakeProvider("faketier", reports_account_tier=False)
    monkeypatch.setitem(registry._PROVIDERS, "faketier", provider)
    return provider


@pytest.fixture
def fake_web_provider(monkeypatch):
    """A browser-player connector (Apple/YouTube shaped)."""
    from providers import registry

    provider = FakeProvider("fakeweb", PlaybackControl.WEB_PLAYER)
    monkeypatch.setitem(registry._PROVIDERS, "fakeweb", provider)
    return provider


@pytest.fixture
def fake_history_provider(monkeypatch):
    """A connector that cannot be remote-controlled but exposes a history.

    This is the Apple-Music shape, and the one that makes Handoff Mode work
    with no browser tab open.
    """
    from providers import registry

    provider = FakeProvider("fakehist", PlaybackControl.WEB_PLAYER, history_sync=True)
    monkeypatch.setitem(registry._PROVIDERS, "fakehist", provider)
    return provider


@pytest.fixture
def track_factory():
    def make(track_id: str, **kwargs) -> Track:
        kwargs.setdefault("provider", "fake")
        kwargs.setdefault("name", track_id)
        kwargs.setdefault("kind", TrackKind.TRACK)
        return Track(id=track_id, **kwargs)

    return make

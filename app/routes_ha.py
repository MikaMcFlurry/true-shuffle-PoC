"""Home Assistant: continue the last played Live-Modus run — the narrow way.

``POST /api/integrations/ha/resume`` does exactly what a listener does in the
dashboard today, with the functions and locks those clicks already use:

1. open the run this Spotify account played last,
2. „Fortsetzen" — :func:`app.runs.resume_run` (only for a stopped run, like
   the dashboard button, which only exists for stopped runs),
3. „Start" on the wanted device — :func:`app.runs.start` under
   :func:`app.runs.advance_lock`, then :meth:`watcher.ensure`, exactly as
   ``POST /api/runs/{id}/start`` does.

Nothing in runs, watcher, locks, migrations or player logic changes for this
endpoint.  An earlier, much larger attempt (PR #46) also handled
rare multi-session cases (several local identities driving the same Spotify
account at once); those are deliberately out of scope here and documented
there.

Protection:

* **Off unless ``HA_RESUME_KEY`` AND ``HA_RESUME_SPOTIFY_USER`` are set** —
  otherwise 503 ``disabled``.
* ``Authorization: Bearer <key>``, compared in constant time.
* The run must belong to a local identity whose connected Spotify account is
  ``HA_RESUME_SPOTIFY_USER``; the binding is checked on the account row the
  token is read from, before a token refresh and before any player command.
* The access-code gate (app/gate.py) lets exactly ``POST`` on this one raw path
  through; nothing else under ``/api`` changes.

„Zuletzt gespielt" uses the run ledger as it exists today: the run whose
NEWEST applied ``started`` / ``advanced`` / ``replayed`` event is the most
recent one.  Those three are written only after a play command went out
(``started``, ``replayed``) or a card was booked as played (``advanced``).
A freshly dealt run has only ``run_created`` and is never chosen.  Boundary:
``started`` is written once the play command was accepted by Spotify, not
once audio was confirmed — the same meaning the dashboard's history has.

One time budget (``HA_RESUME_BUDGET_SECONDS``, default 15 s) covers the token
refresh, the device lookup, the wait for the run lock and the start; arming
the watcher waits at most until the budget ends, then continues in the
background.  When it runs out, the answer is 503 ``spotify_busy``.

Order of a request (round 4 — there is NO take-back of a failed start):

1. **Preconditions, nothing written.**  Key and account binding, run choice
   — status, cursor, device and ``archived_at`` are held HERE, read in the
   choosing statement itself, before any network call (rounds 6/7) —, token
   refresh, device list; then, under :func:`app.runs.advance_lock`, the run
   read fresh: differs from the held state or is archived (a dashboard
   „Stopp", „Pause", „Abbrechen", „Weiter", device change or
   „Archivieren"/„Löschen" during the refresh, the device list or the lock
   wait) → 409 ``run_changed``.  Then ``run_completed`` (no card left, or the last card
   already played out), ``run_conflict`` (another run holds the one playing
   slot), device (``device_not_found`` / ``device_ambiguous`` /
   ``device_restricted`` / ``no_active_device``; with no device given and
   none stored, a player Spotify lists without an id is used only if the
   playback state reports it active AND not restricted — then played
   WITHOUT a device id).  Right before the first write the run is compared
   with the held state once more (covers the playback-state read).  If any
   of them fails, the run is not touched.
2. **The change** — „Fortsetzen" (:func:`app.runs.resume_run`, stopped runs
   only) and „Start" (:func:`app.runs.start`), still under the same lock, so
   a browser „Start", „Weiter", device change or the watcher cannot fall into
   the middle of it.
3. **A failure from here on is not undone** — exactly like the dashboard's
   own „Fortsetzen"/„Start" clicks on main: the run stays as ``resume_run`` /
   ``runs.start`` left it (often ``active``).  The answer says so: it carries
   ``run_state`` (status, device, cursor read after the attempt) and a fixed
   ``hint`` („Der Lauf steht jetzt auf … In der App pausieren oder erneut
   starten.").  ``maybe_sent`` is informative only: ``true`` once the
   transport started writing the play request itself — ``PUT`` on
   ``/me/player/play`` (:func:`providers.http.watch_wire`; a connect failure,
   a connect timeout or an HTTPS proxy's ``CONNECT`` is ``false``).

The browser's „Pause", „Abbrechen", „Stopp" and „Fortsetzen" take the same
run lock (round 5) and read the run fresh under it: clicked during an HA
start they wait for it and then win; clicked first, the HA request waits and
then sees the new status.  „Pause", „Abbrechen" and „Stopp" cancel the
watcher BEFORE waiting for the lock, and „Fortsetzen" on an already active
run answers without it (round 6) — no button waits for a watcher step that
hangs in Spotify retries.

Errors are ``{"ok": false, "error": <code>, "message": <fixed German text>}``;
the provider's own text never reaches the caller (it is logged by type only).
"""

from __future__ import annotations

import asyncio
import logging
import secrets
from dataclasses import dataclass, replace
from typing import Any, Dict, List, Optional, Set, Tuple

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import accounts, db, runs
from app.accounts import AccountMismatch, AccountNotConnected, Session
from app.config import get_settings
from app.watcher import watcher
from core.engine import RunError
from core.models import Device, RunState, RunStatus
from providers import http
from providers.base import (
    ProviderAuthError,
    ProviderError,
    ProviderNoActiveDevice,
    ProviderPaidTierRequired,
    ProviderQuotaError,
)

logger = logging.getLogger(__name__)

#: The one raw path the access gate lets through (app/gate.py).
PATH = "/api/integrations/ha/resume"

router = APIRouter(tags=["home-assistant"])

#: The connector this endpoint drives.  A constant so tests can register an
#: in-memory fake under this id.
PROVIDER_ID = "spotify"

#: Runs the dashboard can pick up again.  completed/cancelled are history.
_RESUMABLE = ("active", "paused", "stopped")

#: Ledger entries that mean "this run actually played".
_PLAY_EVENTS = ("started", "advanced", "replayed")


class HAError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra

    def response(self) -> JSONResponse:
        body: Dict[str, Any] = {"ok": False, "error": self.code, "message": self.message}
        body.update(self.extra)
        return JSONResponse(body, status_code=self.status)


# One NEW instance per refusal: a shared exception object would collect every
# request's traceback (and ``__cause__``) for the lifetime of the process.

def _disabled() -> HAError:
    return HAError(503, "disabled",
                   "Die Home-Assistant-Anbindung ist auf diesem Server nicht "
                   "eingerichtet.")


def _unauthorized() -> HAError:
    return HAError(401, "unauthorized", "Schlüssel fehlt oder ist falsch.")


def _account_not_found() -> HAError:
    return HAError(404, "account_not_found",
                   "Das eingestellte Spotify-Konto ist auf true-shuffle "
                   "nicht (mehr) verbunden.")


def _reauth() -> HAError:
    return HAError(409, "spotify_reauth_required",
                   "Die Spotify-Anmeldung ist abgelaufen oder ungültig — bitte in "
                   "true-shuffle neu verbinden.")


def _app_config_error() -> HAError:
    return HAError(503, "spotify_app_config_error",
                   "App-Zugangsdaten bei Spotify prüfen.")


def _no_run() -> HAError:
    return HAError(404, "no_run",
                   "Kein fortsetzbarer True-Shuffle-Lauf (Live-Modus), der schon "
                   "einmal gespielt hat.")


def _run_changed() -> HAError:
    return HAError(409, "run_changed",
                   "Der Lauf wurde gerade in true-shuffle geändert (z. B. "
                   "pausiert, gestoppt oder abgebrochen) — nichts gestartet.")


def _run_conflict() -> HAError:
    return HAError(409, "run_conflict",
                   "Der Lauf lässt sich gerade nicht starten — ein anderer "
                   "Hörvorgang steuert die Wiedergabe oder der Lauf ist "
                   "beendet. Bitte in true-shuffle nachsehen.")


def _run_completed() -> HAError:
    return HAError(409, "run_completed",
                   "Dieser Lauf ist zu Ende — in true-shuffle neu mischen.")


# ---------------------------------------------------------------------------
# Building blocks
# ---------------------------------------------------------------------------

def _check_auth(request: Request) -> str:
    """Return the configured Spotify user id once the caller is authorised."""
    settings = get_settings()
    key = (settings.ha_resume_key or "").strip()
    spotify_user = (settings.ha_resume_spotify_user or "").strip()
    if not key or not spotify_user:
        raise _disabled()
    scheme, _, given = request.headers.get("authorization", "").partition(" ")
    # Bytes: constant time, and no TypeError on non-ASCII input.
    if scheme.lower() != "bearer" or not secrets.compare_digest(
        given.strip().encode("utf-8"), key.encode("utf-8")
    ):
        raise _unauthorized()
    return spotify_user


async def _body(request: Request) -> Tuple[Optional[str], Optional[str]]:
    raw = await request.body()
    if not raw.strip():
        return None, None
    try:
        body = await request.json()
    except Exception as exc:
        raise HAError(400, "bad_request", "Body ist kein gültiges JSON.") from exc
    if not isinstance(body, dict):
        raise HAError(400, "bad_request", "Body muss ein JSON-Objekt sein.")
    out: List[Optional[str]] = []
    for field in ("spotify_device_id", "device_name"):
        value = body.get(field)
        if value is not None and not isinstance(value, str):
            raise HAError(400, "bad_request", f"{field} muss ein Text sein.")
        out.append((value or "").strip() or None)
    return out[0], out[1]


async def _owner_ids(spotify_user: str) -> List[int]:
    """Local identities whose connected Spotify account is *spotify_user*."""
    cur = await db.get_db().execute(
        "SELECT user_id FROM provider_accounts WHERE provider = ? "
        "AND provider_user_id = ?",
        (PROVIDER_ID, spotify_user),
    )
    return [int(r[0]) for r in await cur.fetchall()]


async def last_played_run(user_ids: List[int]) -> Optional[Dict[str, Any]]:
    """The resumable Live-Modus run with the most recent play in its ledger.

    ``run_events.id`` is an AUTOINCREMENT key, so the newest play event is
    ordered exactly, also within the same second.  Runs without any play event
    (freshly dealt decks) never qualify.

    Round 7: status, cursor, device and ``archived_at`` come from the SAME
    statement as the choice — one atomic snapshot (see :class:`_Picked`).  A
    second read after the choice would let a dashboard „Stopp" in between
    become the held state, and the HA request would resume it.
    """
    if not user_ids:
        return None
    marks = ",".join("?" * len(user_ids))
    cur = await db.get_db().execute(
        f"""
        SELECT r.id, r.user_id, r.status, r.cursor, r.device_id, r.archived_at,
               r.name, r.playlist_name, MAX(e.id) AS last_play
        FROM runs r JOIN run_events e ON e.run_id = r.id
        WHERE r.user_id IN ({marks}) AND r.provider = ? AND r.mode = 'controller'
          AND r.status IN ({",".join("?" * len(_RESUMABLE))})
          AND r.archived_at IS NULL
          AND e.type IN ({",".join("?" * len(_PLAY_EVENTS))}) AND e.applied = 1
        GROUP BY r.id
        ORDER BY last_play DESC
        LIMIT 1
        """,
        (*user_ids, PROVIDER_ID, *_RESUMABLE, *_PLAY_EVENTS),
    )
    row = await cur.fetchone()
    return dict(row) if row is not None else None


def match_device(devices: List[Device], *, device_id: Optional[str],
                 device_name: Optional[str]) -> Device:
    names = [d.name for d in devices]
    if device_id:
        for d in devices:
            if d.id == device_id:
                return d
        raise HAError(404, "device_not_found",
                      "Dieses Spotify-Gerät ist gerade nicht erreichbar.",
                      available_devices=names)
    wanted = (device_name or "").casefold()
    exact = [d for d in devices if d.name.strip().casefold() == wanted]
    candidates = exact or [d for d in devices if wanted in d.name.casefold()]
    if len(candidates) == 1:
        return candidates[0]
    if not candidates:
        raise HAError(404, "device_not_found",
                      "Kein passendes Spotify-Gerät gefunden (ausgeschaltet "
                      "oder im Ruhezustand?).",
                      available_devices=names)
    raise HAError(409, "device_ambiguous",
                  "Mehrere Spotify-Geräte passen zu diesem Namen.",
                  available_devices=[d.name for d in candidates])


def _oauth_error(exc: ProviderError) -> str:
    """The OAuth ``error`` field of a refused token refresh, or ``""``.

    Read from ``exc.error_body`` — the token endpoint's COMPLETE answer, parsed
    by ``providers.http`` (RFC 6749 §5.2 JSON object).  Never from the
    message: that carries only a shortened snippet, and a long
    ``error_description`` would cut the object open.  Only ``error`` is read —
    never ``error_description`` or any other free text.
    """
    body = getattr(exc, "error_body", None)
    if not isinstance(body, dict):
        return ""
    error = body.get("error")
    return error if isinstance(error, str) else ""


def _session_error(exc: ProviderError) -> HAError:
    """Map a failure of :func:`accounts.open_session` (read row, refresh)."""
    if isinstance(exc, AccountMismatch):
        return _account_not_found()
    oauth = _oauth_error(exc)
    if oauth == "invalid_grant":
        return _reauth()
    if oauth in ("invalid_client", "unauthorized_client"):
        logger.warning("ha resume: spotify refused the app credentials (%s)", oauth)
        return _app_config_error()
    # Our own connector's sentence (providers/spotify.py), not provider text.
    if isinstance(exc, (AccountNotConnected, ProviderAuthError)) \
            or "no refresh token" in str(exc):
        return _reauth()
    return _provider_error(exc)


def _no_active_device() -> HAError:
    return HAError(409, "no_active_device",
                   "Kein aktives Spotify-Gerät — Gerät angeben oder Spotify "
                   "dort einmal öffnen.")


def _device_restricted() -> HAError:
    return HAError(409, "device_restricted",
                   "Dieses Spotify-Gerät lässt sich nicht fernsteuern "
                   "(eingeschränkt) — anderes Gerät angeben.")


def _steerable(device: Device) -> Device:
    """*device*, unless Spotify reports it as restricted (no Web API commands)."""
    if device.is_restricted:
        raise _device_restricted()
    return device


def _provider_error(exc: ProviderError) -> HAError:
    if isinstance(exc, (AccountNotConnected, ProviderAuthError)):
        return _reauth()
    if isinstance(exc, ProviderNoActiveDevice):
        return _no_active_device()
    if isinstance(exc, ProviderPaidTierRequired):
        return HAError(402, "spotify_premium_required",
                       "Fernsteuern braucht Spotify Premium.")
    if isinstance(exc, ProviderQuotaError):
        return HAError(429, "spotify_rate_limited",
                       "Spotify nimmt gerade keine Anfragen an — später erneut "
                       "versuchen.")
    # Never relay the provider's own text; the log has type and status only.
    logger.warning("ha resume: spotify error %s (%s)", type(exc).__name__,
                   getattr(exc, "http_status", None))
    return HAError(502, "spotify_error",
                   "Spotify hat den Befehl abgelehnt — bitte später erneut "
                   "versuchen oder in true-shuffle nachsehen.")


def _busy(maybe_sent: bool) -> HAError:
    if maybe_sent:
        return HAError(503, "spotify_busy",
                       "Spotify hat nicht rechtzeitig geantwortet. Der Startbefehl "
                       "könnte trotzdem angekommen sein — bitte in der App "
                       "nachsehen.", maybe_sent=True)
    return HAError(503, "spotify_busy",
                   "Spotify antwortet gerade zu langsam — bitte gleich noch "
                   "einmal versuchen.", maybe_sent=False)


# ---------------------------------------------------------------------------
# Preconditions (nothing written) and the change itself
# ---------------------------------------------------------------------------

#: Upper bound for reading the run's state after a failed attempt.
_STATE_READ_SECONDS = 2.0

#: The one request that counts for ``maybe_sent`` (PUT, see providers.http).
_PLAY_PATH = "/me/player/play"

_STATUS_DE = {
    RunStatus.ACTIVE: "aktiv",
    RunStatus.PAUSED: "pausiert",
    RunStatus.STOPPED: "gestoppt",
    RunStatus.COMPLETED: "abgeschlossen",
    RunStatus.CANCELLED: "abgebrochen",
}


class _PlayWatch:
    """The session's connector, unchanged, except that its play calls are
    watched on the wire (:func:`providers.http.watch_wire`).

    Only the play request itself can start music; shuffle/repeat off and the
    helper playlist before it cannot, so they are not recorded.
    """

    def __init__(self, inner: Any, wire: http.WireLog) -> None:
        self._inner = inner
        self._wire = wire

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def play(self, *args: Any, **kwargs: Any) -> Any:
        with http.watch_wire(self._wire):
            return await self._inner.play(*args, **kwargs)

    async def play_context(self, *args: Any, **kwargs: Any) -> Any:
        with http.watch_wire(self._wire):
            return await self._inner.play_context(*args, **kwargs)


def _last_card_played_out(state: RunState) -> bool:
    """Would :func:`runs.start` finish the run instead of playing?

    Mirrors ``runs._settle_satisfied_card`` + ``engine.start``: no card left,
    or the card under the cursor is the last one and already played out (it
    is settled as soon as the run is live, i.e. also after „Fortsetzen").
    """
    if state.cursor >= state.total:
        return True
    return (state.cursor + 1 >= state.total and bool(state.card_satisfied)
            and state.observed_track_id == state.current_track_id)


async def _check_preconditions(
    session: Session, state: RunState, devices: List[Device], *,
    device_id: Optional[str], device_name: Optional[str],
) -> Optional[Device]:
    """Everything that can be refused BEFORE the run is touched.

    Returns the device the start drives — with ``id == ""`` when Spotify
    reports an active player whose id it withholds (then the play goes out
    WITHOUT a device id and Spotify picks that active player).  Raises
    :class:`HAError` — and then nothing has been written.
    """
    if state.status is RunStatus.COMPLETED or _last_card_played_out(state):
        raise _run_completed()
    if state.status not in (RunStatus.ACTIVE, RunStatus.PAUSED, RunStatus.STOPPED):
        raise _no_run()
    if state.status is not RunStatus.ACTIVE:
        # „Fortsetzen"/„Start" would set it active: the one playing slot
        # (idx_runs_one_playing) must be free or already this run's.
        blocker = await db.active_controller_run(state.user_id, PROVIDER_ID)
        if blocker is not None and int(blocker["id"]) != state.run_id:
            raise _run_conflict()
    if device_id or device_name:
        return _steerable(match_device(devices, device_id=device_id,
                                       device_name=device_name))
    if state.device_id:
        for d in devices:
            if d.id == state.device_id:
                return _steerable(d)
        raise HAError(404, "device_not_found",
                      "Das zuletzt genutzte Spotify-Gerät ist gerade nicht "
                      "erreichbar — Gerät angeben.",
                      available_devices=[d.name for d in devices])
    for d in devices:
        if d.is_active:
            return _steerable(d)
    # ``list_devices`` drops devices without an id (Spotify sends ``id: null``
    # for some players).  A play without ``device_id`` goes to Spotify's
    # active player — allowed only when the playback state says that player
    # is active AND not restricted (a restricted one takes no commands).
    playback = await session.provider.get_playback_state(session.token)
    if (playback is not None and playback.device_is_active is True
            and playback.device_is_restricted is False
            and (playback.device_id or playback.device_name)):
        return Device(id="", name=playback.device_name or "", is_active=True)
    raise _no_active_device()


async def _run_state(run_id: int, user_id: int) -> Optional[Dict[str, Any]]:
    """Status, device and cursor as they are now (best effort, bounded)."""
    try:
        async with asyncio.timeout(_STATE_READ_SECONDS):
            state = await runs.get_state(run_id, user_id)
    except Exception:
        logger.warning("ha resume: could not read run %s after a failed start",
                       run_id, exc_info=True)
        return None
    if state is None:
        return None
    return {"status": state.status.value, "device_id": state.device_id,
            "cursor": state.cursor}


async def _after_change(err: HAError, run_id: int, user_id: int,
                        wire: http.WireLog) -> HAError:
    """A failure after the change began: say honestly where the run stands."""
    run_state = await _run_state(run_id, user_id)
    err.extra["maybe_sent"] = wire.sent
    err.extra["run_state"] = run_state
    if run_state is None:
        err.extra["hint"] = ("Der Stand des Laufs ließ sich nicht lesen. In der "
                             "App nachsehen.")
    else:
        label = _STATUS_DE.get(RunStatus(run_state["status"]), run_state["status"])
        err.extra["hint"] = (f"Der Lauf steht jetzt auf {label}. In der App "
                             "pausieren oder erneut starten.")
    return err


@dataclass(frozen=True)
class _Picked:
    """Status, cursor, device and archive mark of the run as it was when it
    was CHOSEN — read in the choosing statement itself, before the first
    network call (token refresh, device list, lock wait).

    A dashboard click in between (Stopp, Pause, Abbrechen, Weiter, device
    change, Archivieren/Löschen) changes one of them; the HA request then
    starts nothing.
    """

    status: RunStatus
    cursor: int
    device_id: Optional[str]
    archived_at: Optional[str]

    @classmethod
    def of(cls, run: Dict[str, Any]) -> _Picked:
        return cls(RunStatus(run["status"]), int(run["cursor"]),
                   run.get("device_id"), run.get("archived_at"))


def _same(picked: _Picked, state: Optional[RunState], archived_at: Optional[str],
          status: Optional[RunStatus] = None) -> RunState:
    """*state*, unless it differs from *picked* → :func:`_run_changed`.

    *archived_at* is the run row's archive mark read with (or after) *state*;
    an archived run is never started.  *status* overrides the expected status
    (after „Fortsetzen": active).
    """
    if (state is None or state.status is not (status or picked.status)
            or state.cursor != picked.cursor
            or state.device_id != picked.device_id
            or archived_at != picked.archived_at or archived_at is not None):
        raise _run_changed()
    return state


async def _unchanged(picked: _Picked, run_id: int, user_id: int,
                     status: Optional[RunStatus] = None) -> RunState:
    """The run read fresh (one row: state + archive mark) and compared with
    the state it was chosen in."""
    row = await db.get_run(run_id, user_id=user_id)
    if row is None:                              # hard-deleted meanwhile
        raise _run_changed()
    return _same(picked, runs._to_state(row), row.get("archived_at"), status)


async def _start_locked(run_id: int, user_id: int, picked: _Picked,
                        session: Session, devices: List[Device],
                        device_id: Optional[str], device_name: Optional[str],
                        deadline: float) -> Tuple[Any, Optional[Device]]:
    """Preconditions → „Fortsetzen" → „Start"; no take-back on failure.

    The CALLER holds ``runs.advance_lock(run_id)`` for the whole call.  None
    of runs.get_state / resume_run / start takes that lock itself (it is an
    ``asyncio.Lock`` and not re-entrant), exactly like ``POST
    /api/runs/{id}/start`` calls runs.start under it.
    """
    wire = http.WireLog(path=_PLAY_PATH)
    changing = False
    try:
        async with asyncio.timeout_at(deadline):
            # Token refresh, device list and the lock wait lie behind us: a
            # dashboard click during any of them shows up here.
            state = await _unchanged(picked, run_id, user_id)
            device = await _check_preconditions(
                session, state, devices,
                device_id=device_id, device_name=device_name)
            # The checks awaited I/O (playback state): once more, right before
            # the first write.
            state = await _unchanged(picked, run_id, user_id)

            changing = True                      # from here on: no take-back
            if state.status is RunStatus.STOPPED:
                # The dashboard's „Fortsetzen" (POST /api/runs/{id}/resume).
                resumed = await runs.resume_run(session, run_id)
                if resumed is None:
                    raise _no_run()
                # Third comparison: the resumed state, with the row's
                # archive mark read again (archiving takes the run lock, so it
                # cannot land here — checked anyway, it is one cheap read).
                row = await db.get_run(run_id, user_id=user_id)
                state = _same(picked, resumed,
                              row.get("archived_at") if row else "deleted",
                              RunStatus.ACTIVE)
            # The player's „Start" on the resolved device.  Same session; its
            # connector's play calls watched on the wire.
            decision = await runs.start(
                replace(session, provider=_PlayWatch(session.provider, wire)),
                state, device_id=(device.id or None) if device else None,
            )
            if decision.completed:
                raise _run_completed()
            return decision, device
    except HAError as err:
        if not changing:
            raise
        raise await _after_change(err, run_id, user_id, wire)  # noqa: B904
    except TimeoutError as exc:
        err, cause = _busy(maybe_sent=wire.sent), exc
    except RunError as exc:
        err, cause = _run_conflict(), exc
    except ProviderError as exc:
        err, cause = _provider_error(exc), exc
    if not changing:
        raise err from cause
    raise await _after_change(err, run_id, user_id, wire) from cause


#: Watcher starts still running after the answer went out (kept referenced).
_BACKGROUND: Set[asyncio.Task[Any]] = set()


def _forget(task: asyncio.Task[Any]) -> None:
    _BACKGROUND.discard(task)
    if not task.cancelled() and task.exception() is not None:
        logger.warning("ha resume: watcher start failed",
                       exc_info=task.exception())


# ---------------------------------------------------------------------------
# The endpoint
# ---------------------------------------------------------------------------

@router.post(PATH)
async def ha_resume(request: Request):
    try:
        return await _resume(request)
    except HAError as err:
        if err.code not in ("unauthorized", "disabled"):
            logger.info("ha resume refused: %s (%s)", err.code, err.status)
        return err.response()


async def _resume(request: Request) -> JSONResponse:
    spotify_user = _check_auth(request)
    device_id, device_name = await _body(request)

    owner_ids = await _owner_ids(spotify_user)
    if not owner_ids:
        raise _account_not_found()
    run = await last_played_run(owner_ids)
    if run is None:
        raise _no_run()
    run_id, user_id = int(run["id"]), int(run["user_id"])
    # Held from here, BEFORE any network call — see _Picked.
    picked = _Picked.of(run)

    loop = asyncio.get_running_loop()
    budget = max(1.0, float(get_settings().ha_resume_budget_seconds))
    deadline = loop.time() + budget
    lock = runs.advance_lock(run_id)
    try:
        async with asyncio.timeout_at(deadline):
            try:
                # The Spotify id is checked on the account row the token is
                # read from, before any refresh or player command.
                session = await accounts.open_session(
                    user_id, PROVIDER_ID, expect_provider_user_id=spotify_user,
                )
            except ProviderError as exc:
                raise _session_error(exc) from exc

            # Always read: resolving the device (chosen, the run's own, or the
            # active one) is a precondition — see _check_preconditions.
            try:
                devices = await session.provider.list_devices(session.token)
            except ProviderError as exc:
                raise _provider_error(exc) from exc
            if device_id or device_name:
                # Pure; refused here already, before waiting for the lock.
                _steerable(match_device(devices, device_id=device_id,
                                        device_name=device_name))

            # Same lock as the player's „Start" (POST /api/runs/{id}/start),
            # „Weiter", device change and the watcher — held from reading the
            # run's state through the start (see _start_locked).
            await lock.acquire()
    except TimeoutError as exc:
        raise _busy(maybe_sent=False) from exc
    try:
        _decision, device = await _start_locked(
            run_id, user_id, picked, session, devices, device_id, device_name,
            deadline)
    finally:
        lock.release()

    # As POST /api/runs/{id}/start does after the lock — but the answer does
    # not wait past the budget: arming may open its own session (a refresh).
    task = asyncio.ensure_future(watcher.ensure(run_id, user_id))
    _BACKGROUND.add(task)
    task.add_done_callback(_forget)
    try:
        await asyncio.wait_for(asyncio.shield(task), max(0.1, deadline - loop.time()))
    except TimeoutError:
        pass                                     # keeps arming in the background
    except Exception:
        # The play has landed: a watcher that fails to arm is logged (by
        # _forget), not turned into an error for the caller.
        pass

    state = await runs.get_state(run_id, user_id)
    payload: Dict[str, Any] = {}
    if state is not None:
        # Track names are a courtesy: the play has landed already, so a slow
        # metadata read must not turn success into an error.
        try:
            payload = await asyncio.wait_for(
                runs.describe(session, state),
                min(3.0, max(0.5, deadline - loop.time())),
            )
        except (TimeoutError, ProviderError):
            payload = await runs.describe(None, state)
    current = payload.get("current") or {}
    return JSONResponse({
        "ok": True,
        "status": "playing",
        "run_id": run_id,
        "run_name": run.get("name") or "",
        "playlist_name": run.get("playlist_name") or "",
        "cursor": payload.get("cursor"),
        "total": payload.get("total"),
        "track": {
            "id": current.get("id"),
            "name": current.get("name"),
            "artist": current.get("artist"),
        },
        "device": {
            "id": (device.id or None) if device else (state.device_id if state else None),
            "name": device.name if device else None,
        },
    })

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

A failed attempt does not leave the run ``active`` behind: status and device
are remembered under the lock before anything runs and put back (under the
same lock) when the start certainly failed.  ``maybe_sent: true`` only when
the play call itself was under way and its outcome is unclear — and then one
``GET /me/player`` decides: the expected card playing on the target keeps the
run, anything else is taken back too.  All of this lives here; runs.start,
the watcher and the locks are unchanged.

Errors are ``{"ok": false, "error": <code>, "message": <fixed German text>}``;
the provider's own text never reaches the caller (it is logged by type only).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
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
    """
    if not user_ids:
        return None
    marks = ",".join("?" * len(user_ids))
    cur = await db.get_db().execute(
        f"""
        SELECT r.id, r.user_id, MAX(e.id) AS last_play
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
    if row is None:
        return None
    return await db.get_run(int(row[0]), user_id=int(row[1]))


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

    ``providers.http`` carries the token endpoint's body as
    ``"<provider>: HTTP 400 — <body>"`` (401 as ``credentials rejected —``);
    that body is the RFC 6749 §5.2 JSON object.  Only its ``error`` field is
    read — never ``error_description`` or any other free text.
    """
    text = str(exc)
    start = text.find("{")
    if start < 0:
        return ""
    try:
        body, _ = json.JSONDecoder().raw_decode(text, start)
    except ValueError:
        return ""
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
    return _provider_error(exc, maybe_sent=False)


def _provider_error(exc: ProviderError, *, maybe_sent: bool) -> HAError:
    if isinstance(exc, (AccountNotConnected, ProviderAuthError)):
        return _reauth()
    if isinstance(exc, ProviderNoActiveDevice):
        return HAError(409, "no_active_device",
                       "Kein aktives Spotify-Gerät — Gerät angeben oder Spotify "
                       "dort einmal öffnen.")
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
    extra = {"maybe_sent": True} if maybe_sent else {}
    return HAError(502, "spotify_error",
                   "Spotify hat den Befehl abgelehnt — bitte später erneut "
                   "versuchen oder in true-shuffle nachsehen.", **extra)


def _busy(maybe_sent: bool) -> HAError:
    if maybe_sent:
        return HAError(503, "spotify_busy",
                       "Spotify hat nicht rechtzeitig geantwortet. Der Startbefehl "
                       "könnte trotzdem angekommen sein — bitte in der App "
                       "nachsehen.", maybe_sent=True)
    return HAError(503, "spotify_busy",
                   "Spotify antwortet gerade zu langsam — es wurde nichts "
                   "gestartet, bitte gleich noch einmal versuchen.",
                   maybe_sent=False)


# ---------------------------------------------------------------------------
# A failed attempt: take it back, or find out whether it landed
# ---------------------------------------------------------------------------

#: Extra time after the budget for the one /me/player check and the
#: take-back under the run lock.
_SETTLE_SECONDS = 4.0


@dataclass
class _Attempt:
    """What one request is about to change, and how far it got."""

    run_id: int
    user_id: int
    session: Optional[Session] = None
    #: (status, device_id) of the run read under the lock, BEFORE anything ran.
    snapshot: Optional[Tuple[RunStatus, Optional[str]]] = None
    #: The device the start drives (chosen one, else the run's own).
    target: Optional[str] = None
    #: True from the moment the play command itself is being sent.
    play_sent: bool = False


class _PlayWatch:
    """The session's connector, unchanged, except that it notes the play call.

    Everything before the play (shuffle/repeat off, helper playlist) cannot
    have started any music, so only a failure from here on is "maybe sent".
    """

    def __init__(self, inner: Any, attempt: _Attempt) -> None:
        self._inner = inner
        self._attempt = attempt

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    async def play(self, *args: Any, **kwargs: Any) -> Any:
        self._attempt.play_sent = True
        return await self._inner.play(*args, **kwargs)

    async def play_context(self, *args: Any, **kwargs: Any) -> Any:
        self._attempt.play_sent = True
        return await self._inner.play_context(*args, **kwargs)


#: Refusals Spotify answers definitively: nothing started.
_REFUSALS = (ProviderNoActiveDevice, ProviderPaidTierRequired, ProviderQuotaError,
             ProviderAuthError)


def _unclear(attempt: _Attempt, exc: Optional[BaseException]) -> bool:
    """Could the play command have reached Spotify despite the failure?"""
    if not attempt.play_sent:
        return False
    if exc is None:                              # timeout after the play call
        return True
    if isinstance(exc, _REFUSALS):
        return False
    status = getattr(exc, "http_status", None)
    return not (status is not None and 400 <= int(status) < 500)


async def _is_playing(attempt: _Attempt, state: RunState) -> bool:
    """One look at /me/player: the expected card, playing, on the target."""
    session = attempt.session
    if session is None:
        return True
    try:
        now = await session.provider.get_playback_state(session.token)
    except ProviderError:
        return True                              # cannot tell → stays "maybe"
    return bool(
        now is not None and now.is_playing
        and now.track_id == state.current_track_id
        and (attempt.target is None or now.device_id == attempt.target)
    )


async def _settle_failure(attempt: _Attempt, *, unclear: bool) -> bool:
    """Undo what a failed attempt left on the run; return ``maybe_sent``.

    Under the run lock (the same one the start used): when the attempt
    certainly failed — or Spotify, asked once, is not playing the expected
    card on the device — status and device go back to the snapshot.  Only the
    run row is touched, with ``db.update_run`` (the function every status
    change uses); a card that :func:`runs.start` already booked as played
    stays booked (it had played).  A run somebody else moved since (other
    status or device) is left alone.
    """
    if attempt.snapshot is None:
        return False                             # nothing was changed yet
    try:
        async with asyncio.timeout(_SETTLE_SECONDS):
            async with runs.advance_lock(attempt.run_id):
                state = await runs.get_state(attempt.run_id, attempt.user_id)
                if state is None:
                    return unclear
                if unclear and await _is_playing(attempt, state):
                    return True
                await _revert(attempt, state)
                return False
    except Exception:
        logger.warning("ha resume: could not settle run %s after a failed start",
                       attempt.run_id, exc_info=True)
        return unclear


async def _revert(attempt: _Attempt, state: RunState) -> None:
    assert attempt.snapshot is not None
    old_status, old_device = attempt.snapshot
    if state.status is not RunStatus.ACTIVE or state.device_id != attempt.target:
        return                                   # not (only) ours any more
    if old_status is RunStatus.ACTIVE and old_device == state.device_id:
        return                                   # nothing to take back
    if old_device is None:
        await db.update_run(attempt.run_id, status=old_status.value, clear_device=True)
    else:
        await db.update_run(attempt.run_id, status=old_status.value,
                            device_id=old_device)
    logger.info("ha resume: run %s back to %s after a failed start",
                attempt.run_id, old_status.value)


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
    attempt = _Attempt(run_id=run_id, user_id=user_id)

    loop = asyncio.get_running_loop()
    budget = max(1.0, float(get_settings().ha_resume_budget_seconds))
    deadline = loop.time() + budget
    try:
        async with asyncio.timeout(budget):
            try:
                # The Spotify id is checked on the account row the token is
                # read from, before any refresh or player command.
                session = await accounts.open_session(
                    user_id, PROVIDER_ID, expect_provider_user_id=spotify_user,
                )
            except ProviderError as exc:
                raise _session_error(exc) from exc
            attempt.session = session

            device: Optional[Device] = None
            if device_id or device_name:
                device = match_device(
                    await session.provider.list_devices(session.token),
                    device_id=device_id, device_name=device_name,
                )

            # Same lock as the player's „Start" (POST /api/runs/{id}/start);
            # „Fortsetzen" runs inside it too so the state is read once.
            async with runs.advance_lock(run_id):
                state = await runs.get_state(run_id, user_id)
                if state is None:
                    raise _no_run()
                attempt.snapshot = (state.status, state.device_id)
                attempt.target = device.id if device else state.device_id
                if state.status is RunStatus.STOPPED:
                    # The dashboard's „Fortsetzen" (POST /api/runs/{id}/resume).
                    resumed = await runs.resume_run(session, run_id)
                    if resumed is None:
                        raise _no_run()
                    state = resumed
                # The player's „Start": the chosen device, else the run's own.
                # Same session, its connector only noting the play call.
                decision = await runs.start(
                    replace(session, provider=_PlayWatch(session.provider, attempt)),
                    state, device_id=attempt.target,
                )
    except TimeoutError as exc:
        sent = await _settle_failure(attempt, unclear=_unclear(attempt, None))
        raise _busy(maybe_sent=sent) from exc
    except RunError as exc:
        await _settle_failure(attempt, unclear=False)
        raise _run_conflict() from exc
    except ProviderError as exc:
        sent = await _settle_failure(attempt, unclear=_unclear(attempt, exc))
        raise _provider_error(exc, maybe_sent=sent) from exc

    if decision.completed:
        raise _run_completed()

    # As POST /api/runs/{id}/start does after the lock — but the answer does
    # not wait past the budget: arming may open its own session (a refresh).
    task = asyncio.ensure_future(watcher.ensure(run_id, user_id))
    _BACKGROUND.add(task)
    task.add_done_callback(_forget)
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(asyncio.shield(task), max(0.1, deadline - loop.time()))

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
            "id": device.id if device else (state.device_id if state else None),
            "name": device.name if device else None,
        },
    })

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
  ``HA_RESUME_SPOTIFY_USER``; the binding is re-checked on the account row the
  token comes from before any player command is sent.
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
refresh, the device lookup, the wait for the run lock and the start.  When it
runs out, the answer is 503 ``spotify_busy``; ``maybe_sent: true`` when the
play command may already have reached Spotify.

Errors are ``{"ok": false, "error": <code>, "message": <fixed German text>}``;
the provider's own text never reaches the caller (it is logged by type only).
"""

from __future__ import annotations

import asyncio
import logging
import secrets
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import accounts, db, runs
from app.accounts import AccountNotConnected
from app.config import get_settings
from app.watcher import watcher
from core.engine import RunError
from core.models import Device, RunStatus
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


_DISABLED = HAError(503, "disabled",
                    "Die Home-Assistant-Anbindung ist auf diesem Server nicht "
                    "eingerichtet.")
_UNAUTHORIZED = HAError(401, "unauthorized", "Schlüssel fehlt oder ist falsch.")
_ACCOUNT_NOT_FOUND = HAError(404, "account_not_found",
                             "Das eingestellte Spotify-Konto ist auf true-shuffle "
                             "nicht (mehr) verbunden.")
_REAUTH = HAError(409, "spotify_reauth_required",
                  "Die Spotify-Anmeldung ist abgelaufen oder ungültig — bitte in "
                  "true-shuffle neu verbinden.")
_NO_RUN = HAError(404, "no_run",
                  "Kein fortsetzbarer True-Shuffle-Lauf (Live-Modus), der schon "
                  "einmal gespielt hat.")
_RUN_CONFLICT = HAError(409, "run_conflict",
                        "Der Lauf lässt sich gerade nicht starten — ein anderer "
                        "Hörvorgang steuert die Wiedergabe oder der Lauf ist "
                        "beendet. Bitte in true-shuffle nachsehen.")
_RUN_COMPLETED = HAError(409, "run_completed",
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
        raise _DISABLED
    scheme, _, given = request.headers.get("authorization", "").partition(" ")
    # Bytes: constant time, and no TypeError on non-ASCII input.
    if scheme.lower() != "bearer" or not secrets.compare_digest(
        given.strip().encode("utf-8"), key.encode("utf-8")
    ):
        raise _UNAUTHORIZED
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


async def _still_bound(user_id: int, spotify_user: str) -> bool:
    cur = await db.get_db().execute(
        "SELECT provider_user_id FROM provider_accounts WHERE user_id = ? "
        "AND provider = ?",
        (user_id, PROVIDER_ID),
    )
    row = await cur.fetchone()
    return row is not None and str(row[0]) == spotify_user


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


def _is_invalid_grant(exc: ProviderError) -> bool:
    """The token endpoint refused the refresh token (revoked, expired).

    ``providers.http`` maps that 400 to a plain ProviderError whose text holds
    the body snippet; the error code is the documented OAuth one.
    """
    return "invalid_grant" in str(exc) or "no refresh token" in str(exc)


def _provider_error(exc: ProviderError, *, maybe_sent: bool) -> HAError:
    if isinstance(exc, (AccountNotConnected, ProviderAuthError)):
        return _REAUTH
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
        raise _ACCOUNT_NOT_FOUND
    run = await last_played_run(owner_ids)
    if run is None:
        raise _NO_RUN
    run_id, user_id = int(run["id"]), int(run["user_id"])

    # Where we are when the budget runs out decides whether the play command
    # may already have gone out.
    phase = "session"
    budget = max(1.0, float(get_settings().ha_resume_budget_seconds))
    try:
        async with asyncio.timeout(budget):
            try:
                session = await accounts.open_session(user_id, PROVIDER_ID)
            except ProviderError as exc:
                if isinstance(exc, (AccountNotConnected, ProviderAuthError)) \
                        or _is_invalid_grant(exc):
                    raise _REAUTH from exc
                raise
            # The id is checked on the account row the token was just read
            # from, before any player command.
            if not await _still_bound(user_id, spotify_user):
                raise _ACCOUNT_NOT_FOUND

            device: Optional[Device] = None
            if device_id or device_name:
                phase = "devices"
                device = match_device(
                    await session.provider.list_devices(session.token),
                    device_id=device_id, device_name=device_name,
                )

            phase = "lock"
            # Same lock as the player's „Start" (POST /api/runs/{id}/start);
            # „Fortsetzen" runs inside it too so the state is read once.
            async with runs.advance_lock(run_id):
                state = await runs.get_state(run_id, user_id)
                if state is None:
                    raise _NO_RUN
                if state.status is RunStatus.STOPPED:
                    # The dashboard's „Fortsetzen" (POST /api/runs/{id}/resume).
                    resumed = await runs.resume_run(session, run_id)
                    if resumed is None:
                        raise _NO_RUN
                    state = resumed
                phase = "start"
                # The player's „Start": the chosen device, else the run's own.
                decision = await runs.start(
                    session, state,
                    device_id=device.id if device else state.device_id,
                )
    except TimeoutError as exc:
        raise _busy(maybe_sent=phase == "start") from exc
    except RunError as exc:
        raise _RUN_CONFLICT from exc
    except ProviderError as exc:
        raise _provider_error(exc, maybe_sent=phase == "start") from exc

    if decision.completed:
        raise _RUN_COMPLETED

    # As POST /api/runs/{id}/start does after the lock.
    await watcher.ensure(run_id, user_id)

    state = await runs.get_state(run_id, user_id)
    payload: Dict[str, Any] = {}
    if state is not None:
        # Track names are a courtesy: the play has landed already, so a slow
        # metadata read must not turn success into an error.
        try:
            payload = await asyncio.wait_for(runs.describe(session, state), 3.0)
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

"""Home Assistant: resume the owner's most recent Spotify run on a device.

One narrow machine endpoint, ``POST /api/integrations/ha/resume``, so a
button or an automation in Home Assistant can say "play my last true-shuffle
run in the living room".  It reuses exactly what the dashboard's
„Fortsetzen" + player „Start" do (:func:`runs.resume_run`, then
:func:`runs.start` under the advance lock, then the watcher) — no second
playback path.

Security model:

* **Off unless ``HA_RESUME_KEY`` is set** — then it answers 503 ``disabled``.
* ``Authorization: Bearer <key>``, compared in constant time.
* It acts for ONE Spotify account: ``HA_RESUME_SPOTIFY_USER`` (the Spotify
  user id).  Unset is tolerated only while exactly one Spotify account is
  connected on the server; with several it refuses instead of guessing.
* The browser access gate (app/gate.py) lets the path through because this
  key replaces it; nothing else under ``/api`` changes.

Errors are JSON ``{"ok": false, "error": <code>, "message": <German text>}``
with a stable ``error`` code, so Home Assistant can build a push message
without parsing prose.
"""

from __future__ import annotations

import logging
import secrets
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import accounts, db, runs
from app.accounts import AccountNotConnected
from app.config import get_settings
from app.watcher import watcher
from core.engine import RunError
from core.models import Device
from providers.base import (
    ProviderAuthError,
    ProviderError,
    ProviderNoActiveDevice,
    ProviderPaidTierRequired,
    ProviderQuotaError,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/integrations/ha", tags=["home-assistant"])

#: The connector this endpoint drives.  A module constant so tests can point
#: it at the in-memory fake without touching the real Spotify connector.
PROVIDER_ID = "spotify"

#: Runs that can be picked up again.  completed/cancelled are history.
_RESUMABLE = ("active", "paused", "stopped")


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


# ---------------------------------------------------------------------------
# Building blocks
# ---------------------------------------------------------------------------

def _check_auth(request: Request) -> None:
    key = (get_settings().ha_resume_key or "").strip()
    if not key:
        raise HAError(503, "disabled",
                      "Die Home-Assistant-Anbindung ist auf diesem Server aus "
                      "(HA_RESUME_KEY nicht gesetzt).")
    header = request.headers.get("authorization", "")
    scheme, _, given = header.partition(" ")
    # compare_digest on bytes: constant time, and no TypeError on non-ASCII.
    if scheme.lower() != "bearer" or not secrets.compare_digest(
        given.strip().encode("utf-8"), key.encode("utf-8")
    ):
        raise HAError(401, "unauthorized", "Schlüssel fehlt oder ist falsch.")


async def _owner_user_ids() -> List[int]:
    """Local user ids holding the configured Spotify account.

    One person can have several local identities (one per browser session),
    all linked to the same Spotify user — all of them count.
    """
    conn = db.get_db()
    wanted = (get_settings().ha_resume_spotify_user or "").strip()
    if wanted:
        cur = await conn.execute(
            "SELECT user_id FROM provider_accounts "
            "WHERE provider = ? AND provider_user_id = ?",
            (PROVIDER_ID, wanted),
        )
        ids = [int(r[0]) for r in await cur.fetchall()]
        if not ids:
            raise HAError(404, "account_not_found",
                          "Das eingestellte Spotify-Konto ist auf true-shuffle "
                          "nicht (mehr) verbunden.")
        return ids

    cur = await conn.execute(
        "SELECT DISTINCT provider_user_id FROM provider_accounts WHERE provider = ?",
        (PROVIDER_ID,),
    )
    distinct = [str(r[0]) for r in await cur.fetchall()]
    if not distinct:
        raise HAError(404, "account_not_found",
                      "Auf true-shuffle ist kein Spotify-Konto verbunden.")
    if len(distinct) > 1:
        raise HAError(409, "account_ambiguous",
                      "Mehrere Spotify-Konten verbunden — HA_RESUME_SPOTIFY_USER "
                      "muss festlegen, wessen Lauf fortgesetzt wird.")
    cur = await conn.execute(
        "SELECT user_id FROM provider_accounts WHERE provider = ?", (PROVIDER_ID,)
    )
    return [int(r[0]) for r in await cur.fetchall()]


async def latest_resumable_run(user_ids: List[int]) -> Optional[Dict[str, Any]]:
    """The run the owner touched last — same ordering as the dashboard.

    ``GET /api/runs`` (db.list_runs) sorts by ``updated_at DESC``; every
    cursor move, start, pause, stop and resume stamps it.  Only Live-Modus
    (controller) Spotify runs that are still resumable and not archived.
    """
    conn = db.get_db()
    marks = ",".join("?" * len(user_ids))
    cur = await conn.execute(
        f"""
        SELECT id, user_id FROM runs
        WHERE user_id IN ({marks}) AND provider = ? AND mode = 'controller'
          AND status IN ({','.join('?' * len(_RESUMABLE))})
          AND archived_at IS NULL
        ORDER BY updated_at DESC, id DESC
        LIMIT 1
        """,
        (*user_ids, PROVIDER_ID, *_RESUMABLE),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    return await db.get_run(int(row[0]), user_id=int(row[1]))


def _match_device(devices: List[Device], *, device_id: Optional[str],
                  device_name: Optional[str]) -> Device:
    names = [d.name for d in devices]
    if device_id:
        for d in devices:
            if d.id == device_id:
                return d
        raise HAError(404, "device_not_found",
                      "Dieses Spotify-Gerät ist gerade nicht erreichbar.",
                      available_devices=names)
    wanted = (device_name or "").strip().casefold()
    exact = [d for d in devices if d.name.strip().casefold() == wanted]
    if len(exact) == 1:
        return exact[0]
    partial = exact or [d for d in devices if wanted in d.name.casefold()]
    if len(partial) == 1:
        return partial[0]
    if not partial:
        raise HAError(404, "device_not_found",
                      f"Kein Spotify-Gerät namens „{device_name}“ gefunden "
                      "(ausgeschaltet oder schläft?).",
                      available_devices=names)
    raise HAError(409, "device_ambiguous",
                  f"Mehrere Spotify-Geräte passen zu „{device_name}“.",
                  available_devices=[d.name for d in partial])


def _provider_error(exc: ProviderError) -> HAError:
    if isinstance(exc, AccountNotConnected):
        return HAError(409, "spotify_reauth_required",
                       "Spotify ist auf true-shuffle nicht (mehr) verbunden — "
                       "bitte in der App neu verbinden.")
    if isinstance(exc, ProviderAuthError):
        return HAError(409, "spotify_reauth_required",
                       "Die Spotify-Anmeldung ist abgelaufen oder ungültig — "
                       "bitte in true-shuffle neu verbinden.")
    if isinstance(exc, ProviderNoActiveDevice):
        return HAError(409, "no_active_device",
                       "Kein aktives Spotify-Gerät — Gerät angeben oder "
                       "Spotify dort einmal öffnen.")
    if isinstance(exc, ProviderPaidTierRequired):
        return HAError(402, "spotify_premium_required",
                       "Fernsteuern braucht Spotify Premium.")
    if isinstance(exc, ProviderQuotaError):
        return HAError(429, "spotify_rate_limited",
                       "Spotify nimmt gerade keine Anfragen an — später erneut.")
    return HAError(502, "spotify_error", f"Spotify-Fehler: {exc}")


async def _json(request: Request) -> Dict[str, Any]:
    raw = await request.body()
    if not raw.strip():
        return {}
    try:
        body = await request.json()
    except Exception as exc:
        raise HAError(400, "bad_request", "Body ist kein gültiges JSON.") from exc
    if not isinstance(body, dict):
        raise HAError(400, "bad_request", "Body muss ein JSON-Objekt sein.")
    for field in ("spotify_device_id", "device_name"):
        if body.get(field) is not None and not isinstance(body[field], str):
            raise HAError(400, "bad_request", f"{field} muss ein Text sein.")
    return body


# ---------------------------------------------------------------------------
# The endpoint
# ---------------------------------------------------------------------------

@router.post("/resume")
async def ha_resume(request: Request):
    try:
        return await _resume(request)
    except HAError as err:
        if err.status >= 500 or err.code not in ("unauthorized", "disabled"):
            logger.info("ha resume refused: %s (%s)", err.code, err.status)
        return err.response()


async def _resume(request: Request) -> JSONResponse:
    _check_auth(request)
    body = await _json(request)
    device_id = (body.get("spotify_device_id") or "").strip() or None
    device_name = (body.get("device_name") or "").strip() or None

    run = await latest_resumable_run(await _owner_user_ids())
    if run is None:
        raise HAError(404, "no_run",
                      "Kein fortsetzbarer True-Shuffle-Lauf (Live-Modus) gefunden.")
    run_id, user_id = int(run["id"]), int(run["user_id"])

    try:
        session = await accounts.open_session(user_id, PROVIDER_ID)
    except ProviderError as exc:
        raise _provider_error(exc) from exc

    device: Optional[Device] = None
    if device_id or device_name:
        try:
            devices = await session.provider.list_devices(session.token)
        except ProviderError as exc:
            raise _provider_error(exc) from exc
        device = _match_device(devices, device_id=device_id, device_name=device_name)

    # Same two steps as „Fortsetzen" on the dashboard and „Start" in the
    # player: lift stopped/paused → active, then take over the device at the
    # saved card (runs.start also picks a fresh mid-track position up).
    try:
        if await runs.resume_run(session, run_id) is None:
            raise HAError(404, "no_run", "Der Lauf ist verschwunden.")
        async with runs.advance_lock(run_id):
            state = await runs.get_state(run_id, user_id)
            if state is None:
                raise HAError(404, "no_run", "Der Lauf ist verschwunden.")
            decision = await runs.start(
                session, state, device_id=device.id if device else None
            )
    except RunError as exc:
        raise HAError(409, "run_conflict", str(exc)) from exc
    except ProviderError as exc:
        raise _provider_error(exc) from exc

    if decision.completed:
        raise HAError(409, "run_completed",
                      "Dieser Lauf ist gerade zu Ende gegangen — in der App "
                      "neu mischen.", run_id=run_id)

    await watcher.ensure(run_id, user_id)

    state = await runs.get_state(run_id, user_id)
    payload = await runs.describe(session, state) if state else {}
    # The ledger is newest first; runs.start just wrote its "started" entry
    # with the position it actually sent to Spotify.
    events = await db.list_events(run_id, limit=10)
    started = next((e for e in events if e.get("type") == "started"), None)
    position_ms = 0
    if started:
        detail = started.get("detail") or {}
        position_ms = int(detail.get("position_ms") or 0)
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
        "position_ms": position_ms,
        "device": {
            "id": device.id if device else (state.device_id if state else None),
            "name": device.name if device else None,
        },
    })

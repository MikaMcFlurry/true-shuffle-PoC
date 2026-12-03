"""Home Assistant: resume the owner's most recent Spotify run on a device.

One narrow machine endpoint, ``POST /api/integrations/ha/resume``, so a
button or an automation in Home Assistant can say "play my last true-shuffle
run in the living room".  It reuses exactly what the dashboard's
„Fortsetzen" + player „Start" do (:func:`runs.start` under the advance
lock; a landed play is booked by :func:`runs.on_play_landed`, like every
other play) — no second playback path.

Security model:

* **Off unless ``HA_RESUME_KEY`` is set** — then it answers 503 ``disabled``.
* ``Authorization: Bearer <key>``, compared in constant time.
* It acts for ONE Spotify account: ``HA_RESUME_SPOTIFY_USER`` (the Spotify
  user id).  **Required on Fly** (``FLY_APP_NAME`` set) — without it the
  endpoint answers 503 ``disabled``.  Locally, unset is tolerated only while
  exactly one Spotify account is connected; with several it refuses instead
  of guessing.  The id is re-checked on the very credential row the session
  is built from (:func:`app.accounts.open_session`).
* „Zuletzt gespielt" means the highest ``play_seq`` (M014: a global counter
  assigned atomically with ``last_played_at`` on confirmed playback or a
  booked advance) — not ``updated_at``, which every fresh shuffle touches,
  and not ``last_played_at`` alone, whose one-second resolution left two
  starts in the same second unordered.
* Only runs BOUND to that Spotify account (``runs.provider_account_id``)
  qualify, and the whole call — choosing the run, the conflict check,
  resume and start — runs under that account's lock
  (:func:`app.runs.advance_lock`), like every other command.
* One player per Spotify account: another identity's run that is playing on
  the same account blocks with 409 ``run_conflict`` instead of a second
  watcher fighting over the device.
* The browser access gate (app/gate.py) lets exactly ``POST`` on this one
  path through because this key replaces it; nothing else under ``/api``
  changes.
* Sol-Review Runde 3: a never-started run (freshly dealt, new cycle) does
  not hold the playing slot (``runs.slot_claimed``, M015) and so never
  blocks this endpoint; it steps back to 'paused' when the chosen run starts.
* ONE time budget (``HA_RESUME_BUDGET_SECONDS``, default 15 s) covers the
  wait for the account lock and every Spotify call.  What does not fit is
  not started; the answer is 503 ``spotify_busy`` and the run is left as it
  was found.  Home Assistant's ``rest_command`` timeout must be larger
  (DEPLOY.md: 25 s).

Errors are JSON ``{"ok": false, "error": <code>, "message": <German text>}``
with a stable ``error`` code, so Home Assistant can build a push message
without parsing prose.
"""

from __future__ import annotations

import logging
import os
import secrets
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app import accounts, db, runs
from app.accounts import AccountMismatch, AccountNotConnected
from app.config import get_settings
from app.watcher import watcher
from core.engine import RunError
from core.models import Device
from providers import http as provider_http
from providers.base import (
    ProviderAuthError,
    ProviderBusy,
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

def _on_fly() -> bool:
    return bool(os.environ.get("FLY_APP_NAME", "").strip())


def _check_auth(request: Request) -> None:
    settings = get_settings()
    key = (settings.ha_resume_key or "").strip()
    if not key:
        raise HAError(503, "disabled",
                      "Die Home-Assistant-Anbindung ist auf diesem Server aus "
                      "(HA_RESUME_KEY nicht gesetzt).")
    if _on_fly() and not (settings.ha_resume_spotify_user or "").strip():
        # A deployed server with several testers must never guess whose
        # account HA drives — the binding is mandatory there.
        raise HAError(503, "disabled",
                      "Die Home-Assistant-Anbindung ist auf diesem Server aus "
                      "(HA_RESUME_SPOTIFY_USER nicht gesetzt).")
    header = request.headers.get("authorization", "")
    scheme, _, given = header.partition(" ")
    # compare_digest on bytes: constant time, and no TypeError on non-ASCII.
    if scheme.lower() != "bearer" or not secrets.compare_digest(
        given.strip().encode("utf-8"), key.encode("utf-8")
    ):
        raise HAError(401, "unauthorized", "Schlüssel fehlt oder ist falsch.")


async def _owner() -> Tuple[str, List[int]]:
    """The Spotify user id HA acts for, and the local identities holding it.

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
        return wanted, ids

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
        "SELECT user_id FROM provider_accounts WHERE provider = ? "
        "AND provider_user_id = ?", (PROVIDER_ID, distinct[0])
    )
    return distinct[0], [int(r[0]) for r in await cur.fetchall()]


async def latest_resumable_run(
    user_ids: List[int], account_id: Optional[str] = None
) -> Optional[Dict[str, Any]]:
    """The run the owner last actually LISTENED to.

    Sol-Review: ``updated_at`` is stamped by every write, including dealing a
    fresh shuffle nobody has heard yet — „letzten Lauf fortsetzen" then
    started a brand-new deck.  ``last_played_at`` (M013) moves only on
    confirmed playback (a play that landed, our card observed on the device,
    a booked advance).  Sol-Review Runde 2: ordered by ``play_seq`` (M014),
    the counter assigned in the same statement — two starts within one
    second are still ordered.  Never-played runs (``play_seq`` 0) come last,
    newest first, so a server with only fresh decks still has an answer.
    Only Live-Modus (controller) Spotify runs that are still resumable, not
    archived and — with ``account_id`` — bound to that Spotify account.
    """
    conn = db.get_db()
    marks = ",".join("?" * len(user_ids))
    account_sql = " AND provider_account_id = ?" if account_id is not None else ""
    cur = await conn.execute(
        f"""
        SELECT id, user_id FROM runs
        WHERE user_id IN ({marks}) AND provider = ? AND mode = 'controller'
          AND status IN ({','.join('?' * len(_RESUMABLE))})
          AND archived_at IS NULL{account_sql}
        ORDER BY play_seq DESC, id DESC
        LIMIT 1
        """,
        (*user_ids, PROVIDER_ID, *_RESUMABLE,
         *((account_id,) if account_id is not None else ())),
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
    if isinstance(exc, ProviderBusy):
        retry = getattr(exc, "retry_after_s", None)
        extra = {"retry_after_s": int(retry)} if retry else {}
        if getattr(exc, "maybe_sent", False):
            # Sol-Review Runde 4: the deadline cut a command that had already
            # gone out.  true-shuffle booked nothing — but Spotify may have
            # obeyed, so "nichts wurde geändert" would be a lie.
            return HAError(503, "spotify_busy",
                           "Spotify hat nicht rechtzeitig geantwortet — "
                           "true-shuffle hat den Lauf nicht verändert, aber "
                           "Spotify könnte den Befehl trotzdem ausgeführt "
                           "haben. Bitte in der App nachsehen.",
                           maybe_sent=True, **extra)
        return HAError(503, "spotify_busy",
                       "Spotify antwortet gerade zu langsam oder bremst — "
                       "nichts wurde geändert, bitte gleich noch einmal "
                       "versuchen.", **extra)
    if isinstance(exc, AccountMismatch):
        return HAError(404, "account_not_found",
                       "Das eingestellte Spotify-Konto ist auf true-shuffle "
                       "nicht (mehr) verbunden.")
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
    # Never relay the provider's own text: it can carry response bodies,
    # ids and English internals.  The log has the detail.
    logger.warning("ha resume: spotify error %s (%s)", type(exc).__name__,
                   getattr(exc, "http_status", None))
    return HAError(502, "spotify_error",
                   "Spotify hat den Befehl abgelehnt — bitte später erneut "
                   "versuchen oder in true-shuffle nachsehen.")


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


async def _resume_locked(
    spotify_user: str,
    owner_ids: List[int],
    *,
    device_id: Optional[str],
    device_name: Optional[str],
):
    """Pick the run and start it — the caller holds the account lock."""
    run = await latest_resumable_run(owner_ids, spotify_user)
    if run is None:
        raise HAError(404, "no_run",
                      "Kein fortsetzbarer True-Shuffle-Lauf (Live-Modus) gefunden.")
    run_id, user_id = int(run["id"]), int(run["user_id"])

    # The Spotify id is checked on the same row the token comes from.
    session = await accounts.open_session(
        user_id, PROVIDER_ID, expected_provider_user_id=spotify_user
    )

    device: Optional[Device] = None
    if device_id or device_name:
        devices = await session.provider.list_devices(session.token)
        device = _match_device(devices, device_id=device_id, device_name=device_name)

    # The same start as „Start" in the player (runs.start also picks a fresh
    # mid-track position up), here directly from 'stopped' too.  Sol-Review
    # Runde 4: runs.start changes NOTHING before the play has landed — no
    # status lift, no other run stepping back — and books a landed play in
    # the one place every play path uses (runs.on_play_landed: active, slot,
    # play_seq, other runs paused, watcher).  A refused or timed-out start
    # therefore leaves every run of the account exactly as it was found.
    async with runs.advance_lock(run_id):          # re-entrant: same account
        before = await runs.get_state(run_id, user_id)
        if before is None:
            raise HAError(404, "no_run", "Der Lauf ist verschwunden.")
        blocker = await db.blocking_run(PROVIDER_ID, spotify_user,
                                        user_id=user_id, exclude_run_id=run_id)
        if blocker is not None:
            # Another run of the same Spotify account is playing — one
            # player, one run (SP-003 per account).
            name = blocker.get("name") or blocker.get("playlist_name") or ""
            raise HAError(409, "run_conflict",
                          "Ein anderer Hörvorgang"
                          + (f" („{name}“)" if name else "")
                          + " steuert gerade die Wiedergabe — stoppe oder "
                          "pausiere ihn zuerst.")
        decision = await runs.start(
            session, before, device_id=device.id if device else None,
            from_stopped=True,
        )
    return run, session, decision, device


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

    spotify_user, owner_ids = await _owner()

    # Sol-Review Runde 2: ONE coordination point per Spotify account.  The
    # choice of the run, the conflict check, resume and start all happen
    # under the account's lock — the same lock the dashboard, the player and
    # the watcher take — and read the state fresh inside it.
    #
    # Runde 3: lock wait and Spotify calls share ONE time budget.  A refused
    # start (ProviderBusy included) is rolled back inside _resume_locked.
    budget = max(1.0, float(get_settings().ha_resume_budget_seconds))
    with provider_http.time_budget(budget):
        try:
            async with runs.account_lock(PROVIDER_ID, spotify_user, 0):
                run, session, decision, device = await _resume_locked(
                    spotify_user, owner_ids, device_id=device_id,
                    device_name=device_name,
                )
        except RunError as exc:
            raise HAError(409, "run_conflict", str(exc)) from exc
        except ProviderError as exc:
            raise _provider_error(exc) from exc
        run_id, user_id = int(run["id"]), int(run["user_id"])

        if decision.completed:
            raise HAError(409, "run_completed",
                          "Dieser Lauf ist gerade zu Ende gegangen — in der App "
                          "neu mischen.", run_id=run_id)

        state = await runs.get_state(run_id, user_id)
        # Track names for the answer: best effort within what is left of the
        # budget (describe() tolerates a refused metadata read).  The play has
        # landed already — nothing here may turn that into an error answer.
        try:
            payload = await runs.describe(session, state) if state else {}
        except ProviderError:
            payload = {"cursor": state.cursor if state else None,
                       "total": state.total if state else None}

    # runs.on_play_landed armed the watcher (in its own context, without this
    # deadline); ensure() is a no-op then and stays as a safety net.
    await watcher.ensure(run_id, user_id)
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

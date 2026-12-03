"""Playback watcher — automatic advance and native-skip detection.

This is the piece the previous PoC was missing.  It had ``/controller/next``
and nothing else, which meant the listener had to press a button in a browser
tab for every single track — not a product, a demo.

For providers that expose a remote player (today: Spotify), a background task
polls the playback state and moves the deck forward on its own:

* the track finished → the cursor advances and the next card is asserted;
* the listener pressed *next* inside the Spotify app → the cursor advances
  once, so their skip consumes exactly one card instead of desynchronising us;
* the listener started playing something else entirely → we notice the drift,
  stop fighting for control, and keep the deck exactly where it was so it can
  be resumed later.

Web-player providers (Apple Music, YouTube Music) do not need this: their
browser SDK reports the same events directly to ``POST /api/runs/{id}/event``.

The poll interval is adaptive — it sleeps until just after the current track is
due to end rather than hammering the API on a fixed timer.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import logging
import time
from dataclasses import dataclass, field
from typing import Dict, Optional

from app import db, execution, runs
from app.accounts import (
    AccountMismatch,
    AccountNotConnected,
    Session,
    open_run_session,
)
from app.config import get_settings
from core import engine
from core.models import PlaybackState, RunMode, RunState, RunStatus
from providers.base import PlaybackControl, ProviderError

logger = logging.getLogger(__name__)

#: Never poll faster than this, whatever the maths says.
MIN_SLEEP = 1.0
#: Wake up this long after a track is predicted to end.
END_MARGIN = 0.75
#: Consecutive provider failures before a watcher gives up visibly instead of
#: retrying into an exhausted quota for ever.
MAX_CONSECUTIVE_ERRORS = 10
#: How often we try to put the service's own shuffle/repeat back to off before
#: accepting that this device will not have it.  A correction that never takes
#: would otherwise cost two writes and a ledger row per poll, indefinitely.
MAX_MODE_CORRECTIONS = 3


@dataclass
class _Step:
    """What the playback loop does after judging one snapshot."""

    stop: bool = False
    repoll: bool = False
    keep_previous: bool = False
    delay: float = 0.0


@dataclass
class WatchHandle:
    run_id: int
    user_id: int
    task: asyncio.Task
    started_at: float = field(default_factory=time.time)
    drifted: bool = False
    last_state: Optional[PlaybackState] = None
    #: How often we have tried to switch the service's own shuffle/repeat off
    #: on this device without it sticking (see MAX_MODE_CORRECTIONS).
    mode_fixes: int = 0


class Watcher:
    """Owns one background task per actively-watched run."""

    def __init__(self) -> None:
        self._handles: Dict[int, WatchHandle] = {}

    # -- lifecycle --------------------------------------------------------

    def is_watching(self, run_id: int) -> bool:
        handle = self._handles.get(run_id)
        return handle is not None and not handle.task.done()

    async def ensure(self, run_id: int, user_id: int) -> bool:
        """Start watching *run_id*, if this run is one the server can follow.

        Two kinds of run qualify, and they use different loops:

        * **Live Mode on a remote-control service** — poll playback and drive it.
        * **Handoff Mode on a service with a history API** — poll the
          recently-played list and move the cursor to match. Nothing of ours
          needs to be open for this one.

        Live Mode on a browser-player service qualifies for neither: that page
        owns the audio and reports its own events.

        Returns True when a watcher is running for this run afterwards.
        """
        if self.is_watching(run_id):
            return True

        run = await db.get_run(run_id, user_id=user_id)
        if run is None or run["status"] != RunStatus.ACTIVE.value:
            return False

        try:
            # Bound to the run's account (Sol-Review Runde 2): a run whose
            # identity now links ANOTHER account is not re-armed with it.
            session = await open_run_session(run_id)
        except AccountMismatch:
            await self._account_changed(run_id, user_id)
            return False
        except (AccountNotConnected, ProviderError):
            return False

        caps = session.provider.capabilities
        mode = run["mode"]

        if mode == RunMode.CONTROLLER.value:
            if caps.playback is not PlaybackControl.REMOTE_DEVICE:
                return False  # the browser reports these itself
            if not run.get("slot_claimed"):
                # Runde 4: only a run whose play landed is driven — a fresh
                # deal or new cycle gets its watcher from on_play_landed.
                return False
            loop = self._playback_loop
        elif caps.supports_history_sync:
            loop = self._history_loop
        else:
            return False

        # A fresh context: the watcher outlives the request that armed it and
        # must inherit neither its provider time budget (HA) nor its "account
        # lock held" marker (Sol-Review Runde 4).
        task = asyncio.get_running_loop().create_task(
            loop(run_id, user_id), name=f"ts-watch-{run_id}",
            context=contextvars.Context(),
        )
        self._handles[run_id] = WatchHandle(run_id=run_id, user_id=user_id, task=task)
        logger.info("watching run %s via %s", run_id, loop.__name__)
        return True

    async def ensure_all(self) -> int:
        """Re-arm every ACTIVE run that nobody is watching.

        A watcher used to be started only from three request handlers, never at
        boot.  A redeploy, a crash or a task that died silently therefore left
        an ACTIVE run with nothing driving it — the deck simply stopped, and
        the only way back was pressing start, which (before ADR-005) replayed
        the current card.  This is called once at startup and periodically by
        the supervisor, so "active" and "watched" cannot drift apart.

        Returns how many watchers were started.
        """
        started = 0
        try:
            rows = await db.list_all_active_runs()
        except Exception:  # pragma: no cover — never break startup
            logger.exception("watcher: could not list active runs")
            return 0
        for row in rows:
            run_id = int(row["id"])
            if self.is_watching(run_id):
                continue
            try:
                if await self.ensure(run_id, int(row["user_id"])):
                    started += 1
            except Exception:  # pragma: no cover — one bad run, not all of them
                logger.exception("watcher: could not re-arm run %s", run_id)
        if started:
            logger.info("watcher: re-armed %s run(s)", started)
        return started

    async def stop(self, run_id: int) -> None:
        handle = self._handles.pop(run_id, None)
        if handle and not handle.task.done():
            handle.task.cancel()
            # Whatever the watcher was doing, stopping it has to succeed.
            with contextlib.suppress(BaseException):
                await handle.task

    async def release(self, run_id: int) -> None:
        """Stop the run's watcher — unless the caller IS that watcher.

        A deck can finish from a request (the last „Weiter") or from the
        watcher's own advance.  The request stops the watcher right away, so
        the API stops reporting ``watching`` for a finished run (Runde 4);
        the watcher's own loop simply ends at its next status check.
        """
        handle = self._handles.get(run_id)
        if handle is None or handle.task is asyncio.current_task():
            return
        await self.stop(run_id)

    async def stop_all(self) -> None:
        for run_id in list(self._handles):
            await self.stop(run_id)

    def status(self, run_id: int) -> Dict[str, object]:
        handle = self._handles.get(run_id)
        if handle is None or handle.task.done():
            return {"watching": False, "drifted": False}
        return {"watching": True, "drifted": handle.drifted}

    # -- history loop (Handoff Mode — nothing of ours is open) ------------

    async def _history_loop(self, run_id: int, user_id: int) -> None:
        """Reconcile a deck against the service's recently-played list.

        The listener is playing the shuffled playlist in their own app. We are
        not driving anything — we are only reading back how far they got, so
        the deck resumes correctly and finishes exactly once.
        """
        settings = get_settings()
        quiet_rounds = 0
        #: Give up after roughly this long with no deck activity at all.
        max_quiet = max(
            1, int(settings.watcher_idle_timeout_seconds / settings.history_poll_seconds)
        )

        try:
            while True:
                state = await runs.get_state(run_id, user_id)
                if state is None or state.status is not RunStatus.ACTIVE:
                    return

                try:
                    session = await open_run_session(run_id)
                    async with runs.advance_lock(run_id):
                        fresh = await runs.get_state(run_id, user_id)
                        if fresh is None or fresh.status is not RunStatus.ACTIVE:
                            return
                        verdict = await runs.sync_from_history(session, fresh)
                except AccountMismatch:
                    await self._account_changed(run_id, user_id)
                    return
                except AccountNotConnected:
                    # SEC-06: the account is gone — endless retries would
                    # never succeed.  Say so once and stop.
                    await db.record_event(
                        run_id, "watcher_stopped", cursor=state.cursor,
                        detail={"reason": "account disconnected"},
                    )
                    logger.info("run %s: account disconnected — stopping "
                                "history watcher", run_id)
                    return
                except ProviderError as exc:
                    logger.warning("history watcher %s: %s", run_id, exc)
                    await asyncio.sleep(_backoff(exc, settings.history_poll_seconds))
                    continue

                if verdict is not None and verdict.advanced:
                    quiet_rounds = 0
                    if verdict.completed:
                        logger.info("run %s completed from history", run_id)
                        return
                else:
                    quiet_rounds += 1
                    if quiet_rounds >= max_quiet:
                        await db.record_event(
                            run_id, "watcher_stopped", cursor=state.cursor,
                            detail={"reason": "no deck activity in history"},
                        )
                        return

                await asyncio.sleep(settings.history_poll_seconds)
        except asyncio.CancelledError:  # pragma: no cover - shutdown path
            raise
        except Exception:
            logger.exception("history watcher for run %s crashed", run_id)
        finally:
            self._handles.pop(run_id, None)

    # -- playback loop (Live Mode on a remote-control service) ------------

    async def _playback_loop(self, run_id: int, user_id: int) -> None:
        settings = get_settings()
        idle_since: Optional[float] = None
        previous_state: Optional[PlaybackState] = None
        consecutive_errors = 0

        try:
            while True:
                state = await runs.get_state(run_id, user_id)
                if state is None or state.status is not RunStatus.ACTIVE:
                    logger.info("run %s no longer active — stopping watcher", run_id)
                    return
                if not await _drives(state):
                    logger.info("run %s does not hold the playing slot — "
                                "stopping watcher", run_id)
                    return

                # The very first tick after a start has no previous poll, which
                # used to make a natural track end look like a native skip —
                # and a native skip is not a consuming reason, so under a
                # non-default skip policy the card quietly stayed open.  The
                # persisted observation is that missing previous poll.
                if previous_state is None and state.observed_track_id:
                    previous_state = PlaybackState(
                        is_playing=True,
                        track_id=state.observed_track_id,
                        progress_ms=state.observed_progress_ms,
                        duration_ms=state.observed_duration_ms,
                    )

                try:
                    # Sol-Review Runde 2: the session is bound to the run's
                    # Spotify account.  Connecting another account in the
                    # same browser must stop this watcher, not hand it the
                    # new account's token.
                    session = await open_run_session(run_id)
                    playback = await session.provider.get_playback_state(session.token)
                except AccountMismatch:
                    await self._account_changed(run_id, user_id)
                    return
                except AccountNotConnected:
                    # SEC-06: no account, no polling — a disconnect must not
                    # leave an orphaned loop warning every few seconds.
                    await db.record_event(
                        run_id, "watcher_stopped", cursor=state.cursor,
                        detail={"reason": "account disconnected"},
                    )
                    logger.info("run %s: account disconnected — stopping "
                                "watcher", run_id)
                    return
                except ProviderError as exc:
                    consecutive_errors += 1
                    logger.warning("watcher %s: %s (%s in a row)",
                                   run_id, exc, consecutive_errors)
                    if consecutive_errors >= MAX_CONSECUTIVE_ERRORS:
                        # Retrying forever against a broken connection is not
                        # resilience, it is quota burnt in silence.  Say so and
                        # stop; the supervisor will not re-arm a run whose
                        # provider keeps refusing, but a start will.
                        await db.record_event(
                            run_id, "watcher_stopped", cursor=state.cursor,
                            detail={"reason": "provider keeps failing",
                                    "error": str(exc)[:200],
                                    "attempts": consecutive_errors},
                        )
                        return
                    await asyncio.sleep(_backoff(exc, settings.watcher_poll_seconds))
                    continue

                consecutive_errors = 0

                # Sol-Review (Runden 1 + 2): the poll took time, and a start,
                # stop, pause or archive may have landed meanwhile.  The whole
                # judgement of this snapshot — observation, manual-use state
                # machine, device follow, refills, advance — happens under the
                # ACCOUNT lock, on a freshly read row that must still be ACTIVE
                # and at the playback generation the poll started from.
                # Nothing else can change the run while we hold the lock, so a
                # snapshot that passes here cannot be overtaken half-way.
                # Sleeps happen after the lock is released.
                step = _Step()
                async with runs.advance_lock(run_id):
                    fresh = await runs.get_state(run_id, user_id)
                    if fresh is None or fresh.status is not RunStatus.ACTIVE:
                        logger.info("run %s no longer active — stopping watcher",
                                    run_id)
                        return
                    if fresh.playback_gen != state.playback_gen:
                        previous_state = None
                        continue
                    # Sol-Review Runde 4: a run that no longer holds the
                    # playing slot („Neuer Durchlauf", yielded to another
                    # run) is not driven — a poll is never judged for it.
                    if not await _drives(fresh):
                        logger.info("run %s does not hold the playing slot — "
                                    "stopping watcher", run_id)
                        return
                    state = fresh
                    idle_since = await self._judge(
                        run_id, user_id, state, session, playback,
                        previous_state, idle_since, step,
                    )
                if step.stop:
                    return
                if step.repoll:
                    previous_state = None
                if step.keep_previous:
                    previous_state = playback
                    handle = self._handles.get(run_id)
                    if handle is not None:
                        handle.last_state = playback
                await asyncio.sleep(step.delay)
        except asyncio.CancelledError:  # pragma: no cover - shutdown path
            raise
        except Exception:
            logger.exception("watcher for run %s crashed", run_id)
            with contextlib.suppress(Exception):
                await db.record_event(
                    run_id, "watcher_crashed", cursor=0,
                    detail={"note": "watcher task ended unexpectedly"},
                )
        finally:
            self._handles.pop(run_id, None)

    async def _judge(
        self,
        run_id: int,
        user_id: int,
        state: RunState,
        session: Session,
        playback: Optional[PlaybackState],
        previous_state: Optional[PlaybackState],
        idle_since: Optional[float],
        step: _Step,
    ) -> Optional[float]:
        """Judge one snapshot and act on it.  The caller holds the account
        lock and has checked status and generation on a fresh row.

        Fills *step* with what the loop does next (stop / sleep how long /
        keep this snapshot as the previous one) and returns ``idle_since``.
        """
        settings = get_settings()
        base = settings.watcher_poll_seconds
        max_poll = settings.watcher_max_poll_seconds

        # Everything the engine needs to judge this snapshot has to be
        # written down BEFORE it judges: how far the card got, and whether
        # the service is still inside the context we set.
        await self._observe(state, playback)

        # window_size lets reconcile recognise the AN-2 window-end patterns
        # (ADR-002 Auflage 2); state.window_anchor carries which context was
        # last asserted (persisted since M012).
        verdict = engine.reconcile(
            state, playback, previous_state=previous_state,
            window_size=settings.context_window_size,
        )
        handle = self._handles.get(run_id)

        # Player modes are checked every poll, not just at start: the
        # listener can flip Spotify's own shuffle back on mid-run, and from
        # then on our order means nothing.  Not while they are playing their
        # own music, though — F8 is "beobachten statt kämpfen", and their
        # shuffle is theirs then.
        if not verdict.drifted:
            await self._check_playback_modes(state, session, playback, handle)

        if verdict.idle:
            idle_since = idle_since or time.time()
            if time.time() - idle_since > settings.watcher_idle_timeout_seconds:
                await db.record_event(
                    run_id, "watcher_stopped", cursor=state.cursor,
                    detail={"reason": "idle timeout"},
                )
                logger.info("run %s idle too long — stopping watcher", run_id)
                step.stop = True
                return idle_since
        else:
            idle_since = None

        # ADR-005: a context that ran out is NOT the listener taking over.
        # Book the card, assert the next one, and let the F8 machine stay out
        # of it — that misclassification is what made every second track
        # need a manual confirmation.
        if verdict.context_lost and verdict.should_advance:
            try:
                if await self._advance_context_lost(
                    session, run_id, user_id, state, verdict
                ):
                    step.repoll = True
                    step.delay = MIN_SLEEP
                    return idle_since
            except ProviderError as exc:
                logger.warning("watcher %s: context recovery failed: %s",
                               run_id, exc)
                step.delay = _backoff(exc, base)
                return idle_since

        if verdict.drifted:
            if handle and not handle.drifted:
                handle.drifted = True
                await db.record_event(
                    run_id, "drift", cursor=state.cursor,
                    detail={"note": verdict.note,
                            "playing": playback.track_id if playback else None},
                )
                logger.info("run %s drifted: %s", run_id, verdict.note)
        elif handle and handle.drifted and not verdict.idle:
            handle.drifted = False
            await db.record_event(run_id, "drift_resolved", cursor=state.cursor)

        # F8 (WP3-D3): every observation feeds the manual-use state machine.
        # While an episode is open (detected / awaiting / suspended) True
        # Shuffle only observes — no advance, no commands; the machine itself
        # decides resume/pause/suspend per manual_use_policy.  A pure idle
        # poll outside an episode is NOT a manual observation (Zustand D
        # handling above).  manual_tick re-checks status and generation on
        # its own fresh read and answers MANUAL_STALE instead of writing.
        try:
            manual_state = await runs.manual_tick(
                session, state,
                drifted=verdict.drifted,
                idle=verdict.idle,
                advancing=verdict.should_advance,
                playback=playback,
            )
        except ProviderError as exc:
            # The auto_resume window assert can fail like any other command
            # (device gone) — observe on, next poll retries.
            logger.warning("watcher %s: manual resume failed: %s", run_id, exc)
            step.delay = _backoff(exc, base)
            return idle_since
        if manual_state == runs.MANUAL_STALE:
            step.repoll = True
            step.delay = 0.0
            return idle_since
        if manual_state != runs.MANUAL_NONE:
            if manual_state == runs.MANUAL_SUSPENDED:
                # The run was paused in a controlled way — the top of the
                # next loop iteration ends this watcher.
                logger.info("run %s suspended after manual use", run_id)
            step.keep_previous = True
            step.delay = _next_delay(playback, base, paused=True,
                                     max_poll=max_poll)
            return idle_since

        # MAN-05 (Phase 4): the listener moved OUR playback to another device
        # — same title, new device_id.  That is deliberate use, not a
        # takeover: follow the playback so later commands reach the device
        # the listener is actually hearing.  Ledger says so once.
        if not verdict.drifted:
            await self._follow_device(run_id, user_id, state, playback)

        # ADR-005: the running context is about to run out of OUR cards.
        # Letting it reach the end is exactly how Autoplay gets the device, so
        # the next chunk is asserted while there is still runway — position
        # preserved, one command.
        if (
            not verdict.should_advance
            and not verdict.drifted
            and not verdict.idle
            and execution.needs_refill(state)
            and playback is not None
            and playback.is_playing
            and playback.track_id == state.current_track_id
        ):
            await db.record_event(
                run_id, "context_refill", cursor=state.cursor,
                detail={"anchor": state.window_anchor, "size": state.window_size},
            )
            await runs.reassert_window(
                session, state, cause="refill",
                playback=playback, previous_window=None,
            )

        # ADR-004 self-healing: the expected title demonstrably plays but no
        # window is known to be set (process restart, or a failed immediate
        # re-assert after a replan).  Assert the fresh window now, position
        # preserved — instead of waiting for the next boundary and
        # hard-restarting a title there (the old SP-006 residue).
        if (
            not verdict.should_advance
            and not verdict.drifted
            and not verdict.idle
            and state.window_anchor is None
            and playback is not None
            and playback.is_playing
            and playback.track_id == state.current_track_id
        ):
            outcome = await runs.reassert_window(
                session, state, cause="watcher", playback=playback,
            )
            if outcome == "failed":
                # Like any failed command: back off, re-poll.
                step.delay = max(base * 2, MIN_SLEEP)
                return idle_since

        if verdict.should_advance:
            try:
                assert verdict.reason is not None
                await runs.advance(
                    session, state, reason=verdict.reason,
                    device_id=state.device_id,
                )
            except ProviderError as exc:
                # ADR-002 Auflagen 1 + 5: a command that failed (device gone →
                # 404, quota → 429) consumed nothing — runs.advance persists
                # the cursor only after the command landed.  Back off
                # (respecting Retry-After when the provider sent one) and
                # re-poll instead of doubling commands.
                logger.warning("watcher %s: advance failed: %s", run_id, exc)
                step.delay = _backoff(exc, base)
                return idle_since

        step.keep_previous = True
        step.delay = _next_delay(playback, base, paused=verdict.drifted,
                                 max_poll=max_poll)
        return idle_since

    async def _account_changed(self, run_id: int, user_id: int) -> None:
        """The run's identity now links ANOTHER provider account.

        Stop driving instead of steering a stranger's player: the run is
        paused (no command is sent — the token we could send it with belongs
        to the other account) and the ledger says why.
        """
        async with runs.advance_lock(run_id):
            run = await db.get_run(run_id, user_id=user_id)
            if run is None:
                return
            if run["status"] == RunStatus.ACTIVE.value:
                await db.update_run(run_id, status=RunStatus.PAUSED.value,
                                    bump_gen=True)
            await db.record_event(
                run_id, "watcher_stopped", cursor=run["cursor"],
                detail={"reason": "account changed",
                        "note": "In dieser Sitzung ist jetzt ein anderes "
                                "Konto verbunden — der Hörvorgang pausiert, "
                                "statt das andere Konto zu steuern."},
            )
        logger.info("run %s: linked account changed — paused, watcher stopped",
                    run_id)

    # -- observation helpers ---------------------------------------------

    async def _observe(
        self, state: RunState, playback: Optional[PlaybackState]
    ) -> None:
        """Write down what the player just told us about the current card.

        ADR-003 F4 finally implemented: a card counts as played when its end is
        reached OR the configured threshold of *observed progress* is passed.
        Never a wall clock — Spotify policy II.2 forbids advancing on a timer,
        and a card that plays itself would be exactly that.

        Also the moment we learn whether the service is really inside the
        context we asserted, which is what licenses the engine to stay silent
        instead of sending a command.
        """
        if playback is None or playback.is_idle or not playback.track_id:
            return
        if playback.track_id != state.current_track_id:
            return

        rules = await runs.rules_for_state(state)
        satisfied = engine.is_played(
            rules.played_threshold, rules.played_threshold_seconds,
            progress_ms=playback.progress_ms, duration_ms=playback.duration_ms,
        )
        moved = abs(playback.progress_ms - state.observed_progress_ms) > 10_000
        changed = (
            state.observed_track_id != playback.track_id
            or (satisfied and not state.card_satisfied)
            or moved
        )
        if not changed:
            return
        written = await db.record_observation(
            state.run_id,
            track_id=playback.track_id,
            progress_ms=playback.progress_ms,
            duration_ms=playback.duration_ms,
            satisfied=satisfied,
            expect_gen=state.playback_gen,
        )
        if not written:
            return  # a newer start/stop owns the row — this poll is stale
        if state.observed_track_id != playback.track_id:
            state.observed_progress_ms = playback.progress_ms
        else:
            state.observed_progress_ms = max(
                state.observed_progress_ms, playback.progress_ms
            )
        state.observed_track_id = playback.track_id
        state.observed_duration_ms = playback.duration_ms
        state.card_satisfied = state.card_satisfied or satisfied

    async def _follow_device(
        self,
        run_id: int,
        user_id: int,
        state: RunState,
        playback: Optional[PlaybackState],
    ) -> bool:
        """MAN-05: follow OUR playback to the device the listener moved it to.

        Sol-Review: the snapshot may predate a deliberate device change (HA
        or the player's „Start" on another device).  Under the advance lock —
        which every start holds — the row is re-read and must still be at the
        generation and on the device this poll started from; the write itself
        is a compare-and-set on the generation.  A stale observation is
        dropped, never written back.
        """
        if not (
            playback is not None
            and playback.is_playing
            and playback.track_id == state.current_track_id
            and playback.device_id
            and state.device_id
            and playback.device_id != state.device_id
        ):
            return False
        async with runs.advance_lock(run_id):
            fresh = await runs.get_state(run_id, user_id)
            if (
                fresh is None
                or fresh.status is not RunStatus.ACTIVE
                or fresh.playback_gen != state.playback_gen
                or fresh.device_id != state.device_id
            ):
                return False
            if not await db.update_run(run_id, device_id=playback.device_id,
                                       expect_gen=state.playback_gen):
                return False
        state.device_id = playback.device_id
        await db.record_event(
            run_id, "device_changed", cursor=state.cursor,
            detail={"note": "playback moved to another device — following it"},
        )
        logger.info("run %s followed playback to a new device", run_id)
        return True

    async def _check_playback_modes(
        self,
        state: RunState,
        session: Session,
        playback: Optional[PlaybackState],
        handle: Optional[WatchHandle] = None,
    ) -> None:
        """Keep the service's own shuffle off, and be honest about Smart Shuffle.

        Shuffle we can fix — one request, and only when it is actually wrong.
        Smart Shuffle we cannot: it is undocumented in the Web API and there is
        no endpoint to switch it off, so all we can do is record that it is on
        and let the interface say what that means for the promise.

        Correcting is bounded.  A device that accepts the command and keeps
        reporting shuffle on would otherwise cost two writes and a ledger row
        on *every* poll, for ever — a correction that does not converge is not
        a correction, it is a loop.  After a few tries we say so once and leave
        it alone; the player page already tells the listener what a service-side
        shuffle does to the order.
        """
        if playback is None or playback.is_idle:
            return
        if playback.smart_shuffle and not state.smart_shuffle_seen:
            state.smart_shuffle_seen = True
            await db.update_run(state.run_id, smart_shuffle_seen=True)
            await db.record_event(
                state.run_id, "smart_shuffle_detected", cursor=state.cursor,
                detail={
                    "note": "Spotify Smart Shuffle mixes recommendations into "
                            "playback and cannot be switched off through the "
                            "Web API — the listener has to do it in the app.",
                },
            )
        if not session.provider.capabilities.supports_playback_modes:
            return
        wrong_shuffle = playback.shuffle_state is True
        wrong_repeat = playback.repeat_state not in (None, "off")
        if not (wrong_shuffle or wrong_repeat):
            if handle is not None:
                handle.mode_fixes = 0     # it took — start counting afresh
            return
        if handle is not None:
            if handle.mode_fixes >= MAX_MODE_CORRECTIONS:
                return
            handle.mode_fixes += 1
        detail = await runs.force_playback_modes(session, state)
        await db.record_event(
            state.run_id, "playback_mode_drift", cursor=state.cursor,
            detail={
                "shuffle_was": playback.shuffle_state,
                "repeat_was": playback.repeat_state,
                "attempt": handle.mode_fixes if handle else None,
                "giving_up": bool(
                    handle and handle.mode_fixes >= MAX_MODE_CORRECTIONS
                ),
                **detail,
            },
        )

    async def _advance_context_lost(
        self,
        session: Session,
        run_id: int,
        user_id: int,
        state: RunState,
        verdict: engine.Reconciliation,
    ) -> bool:
        """Book the finished card and take the playback back, in one step."""
        async with runs.advance_lock(run_id):
            fresh = await runs.get_state(run_id, user_id)
            if (
                fresh is None
                or fresh.status is not RunStatus.ACTIVE
                or fresh.playback_gen != state.playback_gen
                or fresh.cursor != state.cursor
            ):
                return False
            await db.record_event(
                run_id, "context_lost", cursor=fresh.cursor,
                detail={"note": verdict.note,
                        "foreign_playing": verdict.foreign_playing,
                        "strategy": fresh.execution_strategy},
            )
            # Only a foreign title audibly playing is evidence that the service
            # did not keep our order.  Silence is not — the listener may simply
            # have closed the app — and neither is our own card starting over.
            # Downgrading on those would write a playlist into the account of
            # someone whose client was fine all along, and it is one-way.
            if verdict.foreign_playing:
                await runs.downgrade_strategy(fresh, cause=verdict.note)
            assert verdict.reason is not None
            await runs.advance(
                session, fresh, reason=verdict.reason,
                device_id=fresh.device_id, context_lost=True,
            )
        return True


async def _drives(state: RunState) -> bool:
    """Whether the playback loop may judge polls for *state*: an ACTIVE
    Live-Modus run whose play landed (``slot_claimed``, M015)."""
    if state.status is not RunStatus.ACTIVE:
        return False
    if state.mode is not RunMode.CONTROLLER:
        return True
    return await db.slot_claimed(state.run_id)


def _backoff(exc: BaseException, base: float) -> float:
    """How long to sleep after a provider failure.

    ADR-002 Auflage 5: a 429 carries ``Retry-After`` — respect it instead of
    hammering.  ``providers.http`` already waits Retry-After out for transient
    429s inside one request; what surfaces here is the give-up case (or a
    simulator-injected 429 whose ``retry_after_s`` rides on the exception).
    """
    retry_after = getattr(exc, "retry_after_s", None)
    try:
        retry_after = float(retry_after) if retry_after is not None else 0.0
    except (TypeError, ValueError):
        retry_after = 0.0
    return max(retry_after, base * 2, MIN_SLEEP)


def _next_delay(
    playback: Optional[PlaybackState],
    base: float,
    *,
    paused: bool = False,
    max_poll: Optional[float] = None,
) -> float:
    """Sleep until just after the current track should end.

    The cap used to be ``min(base, …)``, which inverted this docstring: the
    sleep could only ever be SHORTER than the base interval, so a five-minute
    song cost seventy-five polls of nothing happening (~900 ``GET /me/player``
    per hour and run) while still reacting no faster than the fixed tick.

    With ``min(max_poll, …)`` the schedule does what it always claimed: it
    sleeps through the middle of a track and wakes just after its end.  The cap
    is what still bounds how long a pause or a takeover can go unnoticed —
    that is the trade, and it is set in ``WATCHER_MAX_POLL_SECONDS``.
    """
    # Backing off during drift deliberately polls LESS often, so the ceiling —
    # which exists to bound how long we may sleep while DRIVING — does not
    # apply to it.
    if paused:
        return max(base * 2, MIN_SLEEP)
    # A configured 0 is how an operator writes "no cap"; taken literally it
    # would collapse the sleep to MIN_SLEEP and poll 3 600 times an hour.
    ceiling = float("inf") if not max_poll else max(max_poll, base)
    if playback is None or not playback.is_playing:
        return max(min(base, ceiling), MIN_SLEEP)
    remaining = playback.remaining_ms / 1000.0
    if remaining <= 0:
        return MIN_SLEEP
    return max(MIN_SLEEP, min(ceiling, remaining + END_MARGIN))


#: Process-wide singleton; the app wires shutdown to :meth:`Watcher.stop_all`.
watcher = Watcher()

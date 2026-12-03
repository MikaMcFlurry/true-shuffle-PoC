"""Shared HTTP plumbing for connectors: retries, rate limits, sequencing.

Every streaming API rate-limits differently but fails the same way, so the
retry policy lives here once instead of in each connector.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import time
from collections.abc import AsyncIterator, Iterator
from typing import Any, Dict, Optional

import httpx

from providers.base import (
    ProviderAuthError,
    ProviderBusy,
    ProviderError,
    ProviderNoActiveDevice,
    ProviderPaidTierRequired,
    ProviderQuotaError,
)

logger = logging.getLogger(__name__)

DEFAULT_TIMEOUT = httpx.Timeout(20.0, connect=10.0)
MAX_RETRIES = 3
_RETRY_STATUS = (500, 502, 503, 504)

#: Longest Retry-After a request waits out while its task holds an account
#: lock (Sol-Review Runde 3).  Under the lock every other command of the
#: account — the dashboard, the watcher, Home Assistant — waits with it, so a
#: 30-second Retry-After is not sat out there: the call fails with
#: ProviderQuotaError (``retry_after_s`` set) and the caller backs off with
#: the lock released.
LOCKED_MAX_RETRY_WAIT = 2.0

# ---------------------------------------------------------------------------
# Time budget (Sol-Review Runde 3)
# ---------------------------------------------------------------------------

#: Monotonic deadline of the current task's provider work, or None.
_deadline: contextvars.ContextVar[Optional[float]] = contextvars.ContextVar(
    "provider_deadline", default=None
)
#: Longest Retry-After this task may sit out (None = the usual 30 s cap).
_max_retry_wait: contextvars.ContextVar[Optional[float]] = contextvars.ContextVar(
    "provider_max_retry_wait", default=None
)

#: Below this many seconds a new request is not even sent.
_MIN_REQUEST_SECONDS = 0.5


@contextlib.contextmanager
def time_budget(seconds: float) -> Iterator[None]:
    """Give every provider call in this block ONE shared deadline.

    Waiting for the account lock (``app.runs._AccountLock``), each request's
    timeout, retries and Retry-After pauses all draw from the same budget.
    When the rest cannot cover the next step, :class:`ProviderBusy` is raised
    BEFORE it starts — never a half-sent command because a timer ran out.
    Nested budgets keep the tighter deadline.
    """
    deadline = time.monotonic() + max(0.0, seconds)
    outer = _deadline.get()
    if outer is not None:
        deadline = min(deadline, outer)
    token = _deadline.set(deadline)
    try:
        yield
    finally:
        _deadline.reset(token)


def remaining_budget() -> Optional[float]:
    """Seconds left in the current budget, or None when there is none."""
    deadline = _deadline.get()
    if deadline is None:
        return None
    return deadline - time.monotonic()


@contextlib.contextmanager
def lock_held() -> Iterator[None]:
    """Mark the current task as holding an account lock: no long
    Retry-After is sat out inside (see :data:`LOCKED_MAX_RETRY_WAIT`)."""
    token = _max_retry_wait.set(LOCKED_MAX_RETRY_WAIT)
    try:
        yield
    finally:
        _max_retry_wait.reset(token)


@contextlib.asynccontextmanager
async def budgeted_lock(lock: asyncio.Lock, what: str) -> AsyncIterator[None]:
    """``async with`` *lock*, waiting at most what is left of the budget."""
    left = remaining_budget()
    if left is None:
        await lock.acquire()
    else:
        try:
            async with asyncio.timeout(max(0.0, left)):
                await lock.acquire()
        except TimeoutError as exc:
            raise busy(what) from exc
    try:
        yield
    finally:
        lock.release()


def busy(what: str, retry_after: Optional[float] = None, *,
         maybe_sent: bool = False) -> ProviderBusy:
    prefix = "time budget exhausted while" if maybe_sent else \
        "time budget exhausted before"
    return ProviderBusy(f"{prefix} {what}", retry_after_s=retry_after,
                        maybe_sent=maybe_sent)


#: Methods that change nothing at the provider — cutting them off mid-way
#: leaves nothing half-done.
_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})


def _check_wait(seconds: float, what: str) -> None:
    """Refuse a pause the budget cannot cover."""
    left = remaining_budget()
    if left is not None and seconds >= left - _MIN_REQUEST_SECONDS:
        raise busy(what, seconds)

#: Spotify's July 2026 body for "you are out of quota", as opposed to "you are
#: going too fast".  The distinction matters: the second is worth waiting out,
#: the first is not, and burning three retries on it only makes the hole deeper.
QUOTA_REASONS = frozenset({"QUOTA_EXCEEDED"})

#: Player APIs must not be called concurrently for the same account or the
#: provider's queue ends up in a state nobody can predict.  Keyed by
#: ``f"{provider}:{account}"``.
_locks: Dict[str, asyncio.Lock] = {}


def sequential_lock(key: str) -> asyncio.Lock:
    """Return (creating if needed) the per-account serialisation lock."""
    lock = _locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _locks[key] = lock
    return lock


# ---------------------------------------------------------------------------
# Throttling
# ---------------------------------------------------------------------------

#: Minimum seconds between two requests on the same throttle key, and the time
#: the last one went out.  A plain spacer, not a token bucket: the point is to
#: stop a burst of single-item lookups from arriving as a burst, and a bucket
#: would happily let the whole burst through and only then start refusing.
_throttle_interval: Dict[str, float] = {}
_throttle_last: Dict[str, float] = {}
_throttle_locks: Dict[str, asyncio.Lock] = {}


def set_throttle(key: str, min_interval: float) -> None:
    """Space requests on *key* at least *min_interval* seconds apart."""
    _throttle_interval[key] = max(0.0, min_interval)


async def throttle(key: str) -> None:
    """Wait until the next request on *key* is due.

    Spotify removed every batch read in February 2026, so work that used to be
    one request for fifty tracks is now fifty requests — against a quota that
    since July counts per *developer account* rather than per client id.  The
    spacing is what keeps a large deck from spending the whole account's quota
    in one burst.
    """
    interval = _throttle_interval.get(key, 0.0)
    if interval <= 0:
        return

    lock = _throttle_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _throttle_locks[key] = lock

    async with lock:
        due = _throttle_last.get(key, 0.0) + interval
        now = time.monotonic()
        if now < due:
            _check_wait(due - now, "the throttle pause")
            await asyncio.sleep(due - now)
        _throttle_last[key] = time.monotonic()


async def request(
    method: str,
    url: str,
    *,
    headers: Optional[Dict[str, str]] = None,
    params: Optional[Dict[str, Any]] = None,
    json_body: Optional[Any] = None,
    data: Optional[Dict[str, Any]] = None,
    expect_json: bool = True,
    provider: str = "provider",
    client: Optional[httpx.AsyncClient] = None,
    throttle_key: Optional[str] = None,
) -> Any:
    """Send a request with retry/backoff and normalised error mapping.

    Returns parsed JSON (or ``None`` for empty bodies) when *expect_json*,
    otherwise the raw :class:`httpx.Response`.

    *throttle_key* opts the call into the shared spacer (see :func:`throttle`),
    which connectors use for the request storms that batch removals created.
    """
    last_error: Optional[str] = None

    for attempt in range(1, MAX_RETRIES + 1):
        if throttle_key:
            await throttle(throttle_key)
        # Runde 3: inside a time budget the request gets only what is left —
        # and is not sent at all when that is too little to be worth it.
        timeout = DEFAULT_TIMEOUT
        left = remaining_budget()
        if left is not None:
            if left < _MIN_REQUEST_SECONDS:
                raise busy(f"{provider} {method}")
            timeout = httpx.Timeout(min(20.0, left), connect=min(10.0, left))
        owns_client = client is None
        active = client or httpx.AsyncClient(timeout=DEFAULT_TIMEOUT)
        # Sol-Review Runde 4: httpx timeouts are per phase (connect, each
        # read, …) — a response trickling in byte by byte never trips them
        # and overran the budget.  Inside a budget the WHOLE call (connect,
        # send, every read) is bounded by the absolute deadline.
        deadline = _deadline.get()
        try:
            if deadline is None:
                resp = await active.request(
                    method, url, headers=headers, params=params,
                    json=json_body, data=data, timeout=timeout,
                )
            else:
                loop_deadline = asyncio.get_running_loop().time() + (
                    deadline - time.monotonic()
                )
                async with asyncio.timeout_at(loop_deadline):
                    resp = await active.request(
                        method, url, headers=headers, params=params,
                        json=json_body, data=data, timeout=timeout,
                    )
        except TimeoutError as exc:
            # The deadline cut the call.  A command may already have reached
            # the service — say so instead of "nothing was changed".
            raise busy(f"{provider} {method} answered",
                       maybe_sent=method.upper() not in _SAFE_METHODS) from exc
        except httpx.HTTPError as exc:
            last_error = str(exc)
            if remaining_budget() is not None and isinstance(
                exc, httpx.TimeoutException
            ):
                raise busy(
                    f"{provider} {method} answered",
                    maybe_sent=(method.upper() not in _SAFE_METHODS
                                and not isinstance(exc, httpx.ConnectTimeout)),
                ) from exc
            if attempt == MAX_RETRIES:
                raise ProviderError(f"{provider}: network error — {exc}") from exc
            _check_wait(2 ** (attempt - 1), "a network retry")
            await asyncio.sleep(2 ** (attempt - 1))
            continue
        finally:
            if owns_client:
                await active.aclose()

        if resp.status_code == 429:
            reason = error_reason(resp)
            if reason in QUOTA_REASONS:
                # Not a speed problem — the account's allowance is gone, and
                # since July 2026 Spotify counts it per developer account, so
                # every client id of ours is out at the same time.  Waiting a
                # few seconds cannot fix that; say so instead of retrying.
                logger.warning("%s quota exhausted (%s)", provider, reason)
                raise ProviderQuotaError(
                    f"{provider}: quota exhausted ({reason}) — the developer "
                    f"account's API allowance is used up, not just this request"
                )
            retry_after = _retry_after(resp)
            logger.warning(
                "%s rate-limited (attempt %d/%d), waiting %ss",
                provider, attempt, MAX_RETRIES, retry_after,
            )
            cap = _max_retry_wait.get()
            if attempt == MAX_RETRIES or (cap is not None and retry_after > cap):
                # Runde 3: under an account lock a long Retry-After is not sat
                # out — everyone else on the account would wait with us.
                exc_q = ProviderQuotaError(
                    f"{provider}: rate limited, retry after {retry_after}s"
                )
                exc_q.retry_after_s = retry_after
                raise _tagged(exc_q, 429)
            _check_wait(min(retry_after, 30), "the Retry-After pause")
            await asyncio.sleep(min(retry_after, 30))
            continue

        if resp.status_code in _RETRY_STATUS and attempt < MAX_RETRIES:
            logger.warning(
                "%s returned %d (attempt %d), retrying",
                provider, resp.status_code, attempt,
            )
            _check_wait(2 ** (attempt - 1), "a server-error retry")
            await asyncio.sleep(2 ** (attempt - 1))
            continue

        if resp.status_code in (401, 403):
            raise _tagged(_auth_error(provider, resp), resp.status_code)

        if resp.status_code == 400 and oauth_error(resp) == "invalid_grant":
            # RFC 6749 §5.2: the refresh token (or code) is revoked, expired
            # or was rotated away.  Nothing but a reconnect fixes that, so it
            # is an auth error — not a generic HTTP 400 whose raw body would
            # travel up to the caller (Sol-Review, HA endpoint).
            raise _tagged(
                ProviderAuthError(
                    f"{provider}: grant rejected (invalid_grant) — reconnect required"
                ),
                resp.status_code,
            )

        if resp.status_code >= 400:
            # ERR-01: the one 4xx the listener can fix in seconds — say so
            # with its own class instead of a raw relayed 404 (AN-7 shape:
            # player commands without any active device).
            if resp.status_code == 404 and error_reason(resp) == "NO_ACTIVE_DEVICE":
                raise _tagged(
                    ProviderNoActiveDevice(
                        f"{provider}: no active device — {_snippet(resp)}"
                    ),
                    resp.status_code,
                )
            raise _tagged(
                ProviderError(f"{provider}: HTTP {resp.status_code} — {_snippet(resp)}"),
                resp.status_code,
            )

        if not expect_json:
            return resp
        if resp.status_code == 204 or not resp.content:
            return None
        try:
            return resp.json()
        except ValueError as exc:
            raise ProviderError(f"{provider}: response was not JSON") from exc

    raise ProviderError(f"{provider}: request failed after {MAX_RETRIES} attempts "
                        f"({last_error or 'unknown error'})")


def _tagged(exc: ProviderError, status: int) -> ProviderError:
    """Record the service's own status code on the error before it travels.

    Connectors need to tell "you may not read this" from "this is broken", and
    grepping the message for a number is the kind of check that survives right
    up until someone rewords the message.
    """
    exc.http_status = status
    return exc


def _retry_after(resp: httpx.Response) -> int:
    raw = resp.headers.get("Retry-After", "2")
    try:
        return max(1, int(float(raw)))
    except ValueError:
        return 2


def error_reason(resp: httpx.Response) -> str:
    """The machine-readable ``reason`` from a provider error body, if any.

    Spotify's July 2026 shape is
    ``{"error": {"status": 429, "message": "...", "reason": "QUOTA_EXCEEDED"}}``.
    Anything that is not that shape yields ``""`` rather than an exception —
    an error path is the worst place to add a new way to fail.
    """
    try:
        body = json.loads(resp.text or "")
    except (ValueError, TypeError):
        return ""
    if not isinstance(body, dict):
        return ""
    error = body.get("error")
    if not isinstance(error, dict):
        return ""
    reason = error.get("reason")
    return reason if isinstance(reason, str) else ""


def oauth_error(resp: httpx.Response) -> str:
    """The RFC 6749 ``error`` code of a token-endpoint reply, or ``""``.

    Token endpoints answer ``{"error": "invalid_grant", ...}`` — a string,
    unlike the Web API's nested ``{"error": {"reason": ...}}`` shape that
    :func:`error_reason` reads.
    """
    try:
        body = json.loads(resp.text or "")
    except (ValueError, TypeError):
        return ""
    if not isinstance(body, dict):
        return ""
    error = body.get("error")
    return error if isinstance(error, str) else ""


def _auth_error(provider: str, resp: httpx.Response) -> ProviderError:
    body = _snippet(resp)
    if resp.status_code == 401:
        return ProviderAuthError(f"{provider}: credentials rejected — {body}")
    # 403 on a music API is usually "wrong tier" or "missing scope", and the
    # difference matters a lot to the user, so keep the provider's own words.
    reason = error_reason(resp)
    lowered = body.lower()
    if reason in QUOTA_REASONS or "quota" in lowered or "rate" in lowered:
        return ProviderQuotaError(f"{provider}: quota exceeded — {body}")
    # Since Spotify removed ``product`` from GET /me, a refusal like this is
    # the *first* moment we can know the listener has no Premium — so it has to
    # carry that meaning rather than read as a generic failure.
    if reason == "PREMIUM_REQUIRED" or "premium" in lowered:
        return ProviderPaidTierRequired(
            f"{provider}: this account has no Premium subscription — {body}"
        )
    return ProviderError(f"{provider}: refused (403) — {body}")


def _snippet(resp: httpx.Response, limit: int = 300) -> str:
    text = (resp.text or "").strip().replace("\n", " ")
    return text[:limit] or "(empty body)"

"""Bridge between stored provider accounts and live connectors.

Every call site wants the same thing: "give me a usable token for this user on
this service, refreshing it if necessary".  That belongs in one place.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

from app import db
from app.crypto import VaultError
from providers import http as provider_http
from providers.base import (
    MusicProvider,
    ProviderAuthError,
    TokenBundle,
)
from providers.registry import get_provider

logger = logging.getLogger(__name__)


class AccountNotConnected(ProviderAuthError):
    """The user has not connected this service (or the link was removed)."""


class AccountMismatch(AccountNotConnected):
    """The stored link now belongs to a different provider account than the
    caller expected (relinked to another Spotify user)."""


#: One lock per connected account link (``user_id:provider``).  A refresh
#: spends the refresh token; Spotify may rotate it, so two parallel refreshes
#: of one link can invalidate each other (the loser gets ``invalid_grant``).
_refresh_locks: Dict[str, asyncio.Lock] = {}


def _refresh_lock(key: str) -> asyncio.Lock:
    lock = _refresh_locks.get(key)
    if lock is None:
        lock = _refresh_locks[key] = asyncio.Lock()
    return lock


async def _load_account(user_id: int, provider_id: str, display: str) -> Dict[str, Any]:
    try:
        account = await db.get_provider_account(user_id, provider_id)
    except VaultError as exc:
        # SEC-07: an unreadable token blob (SECRET_KEY rotation with a
        # surviving session, restored backup under another key, bit rot)
        # must be a "reconnect please", never an unhandled 500.
        raise AccountNotConnected(
            "Die gespeicherten Zugangsdaten sind nicht mehr lesbar "
            "(Schlüssel geändert?) — bitte den Dienst neu verbinden."
        ) from exc
    if account is None:
        raise AccountNotConnected(f"{display} is not connected for this user")
    return account


@dataclass
class Session:
    """A connector plus a currently-valid token for one user."""

    user_id: int
    provider: MusicProvider
    token: TokenBundle
    display_name: str = ""
    market: str = ""
    product_tier: str = ""
    #: The provider account (Spotify user id) the token belongs to, and the
    #: random id of the very link it was read from (M015) — a token store is
    #: a compare-and-swap on both.
    provider_user_id: str = ""
    link_id: Optional[str] = None

    @property
    def provider_id(self) -> str:
        return self.provider.capabilities.id


async def open_session(
    user_id: int,
    provider_id: str,
    *,
    expected_provider_user_id: Optional[str] = None,
) -> Session:
    """Load credentials for *user_id* on *provider_id*, refreshing if stale.

    ``expected_provider_user_id`` binds the session to one provider account:
    the id is checked on the very row the credentials come from (and again on
    the re-read under the refresh lock), so a link that was re-pointed to
    another Spotify user between lookup and use is refused, never used.

    Refreshes of one account link are serialised: the second caller waits and
    then finds the token the first one stored.  The refreshed token is stored
    only while the link is unchanged since it was read (same provider account,
    same ``link_id`` — Sol-Review Runden 2 + 3): an OAuth relink to another
    account that lands during the refresh wins, and the refresh result is
    dropped instead of overwriting the new account's token.
    """
    provider = get_provider(provider_id)
    display = provider.capabilities.display_name

    def _checked(account: Dict[str, Any]) -> TokenBundle:
        if (
            expected_provider_user_id is not None
            and str(account.get("provider_user_id") or "") != expected_provider_user_id
        ):
            raise AccountMismatch(
                f"{display}: this link now belongs to another account"
            )
        token = TokenBundle.from_dict(account["token"])
        if not token.access_token:
            raise AccountNotConnected(f"{display} credentials are empty — reconnect")
        return token

    account = await _load_account(user_id, provider_id, display)
    token = _checked(account)

    if provider.needs_refresh(token, now=time.time()):
        # Runde 3: waiting for a parallel refresh counts against the
        # caller's time budget (Home Assistant), like every Spotify call.
        async with provider_http.budgeted_lock(
            _refresh_lock(f"{user_id}:{provider_id}"), "the token refresh was free"
        ):
            # Re-read under the lock: a parallel caller may have refreshed
            # (and rotated the refresh token) while we waited.
            account = await _load_account(user_id, provider_id, display)
            token = _checked(account)
            if provider.needs_refresh(token, now=time.time()):
                logger.info("Refreshing %s credentials for user %s",
                            provider_id, user_id)
                token = await provider.refresh(token)
                stored = await db.update_account_token(
                    user_id, provider_id, token.to_dict(),
                    expect_provider_user_id=str(account.get("provider_user_id") or ""),
                    expect_link_id=account.get("link_id"),
                )
                if not stored:
                    # Relinked meanwhile.  The refreshed token belongs to the
                    # OLD link: never store it.  Re-read and use whatever the
                    # link holds now — if it is still the expected account.
                    account = await _load_account(user_id, provider_id, display)
                    token = _checked(account)

    # Serialise player calls per connected account, not per access token.
    token.extra.setdefault("account_key", f"{user_id}:{provider_id}")

    return Session(
        user_id=user_id,
        provider=provider,
        token=token,
        display_name=account.get("display_name", ""),
        market=account.get("market", ""),
        product_tier=account.get("product_tier", ""),
        provider_user_id=str(account.get("provider_user_id") or ""),
        link_id=account.get("link_id"),
    )


async def connected_provider_ids(user_id: int) -> List[str]:
    return [a["provider"] for a in await db.list_provider_accounts(user_id)]


async def store_session_token(session: Session) -> bool:
    """Persist a token that a connector rotated mid-flight — only onto the
    very link (account + link id) the session was opened from."""
    return await db.update_account_token(
        session.user_id, session.provider_id, session.token.to_dict(),
        expect_provider_user_id=session.provider_user_id or None,
        expect_link_id=session.link_id,
    )


async def try_open_session(user_id: int, provider_id: str) -> Optional[Session]:
    try:
        return await open_session(user_id, provider_id)
    except (AccountNotConnected, KeyError):
        return None


async def open_run_session(run_id: int) -> Session:
    """A session for acting ON a run: bound to the run's provider account.

    Sol-Review Runde 2: a run belongs to the account it was created under
    (``runs.provider_account_id``, M014).  When the same identity connects
    another account later, :class:`AccountMismatch` is raised instead of
    handing out the new account's token for the old run.
    """
    binding = await db.run_binding(run_id)
    if binding is None:
        raise AccountNotConnected("run not found")
    return await open_session(
        binding["user_id"], binding["provider"],
        expected_provider_user_id=binding["account_id"],
    )


async def try_open_run_session(run_id: int) -> Optional[Session]:
    """:func:`open_run_session`, or ``None`` when there is no usable link."""
    try:
        return await open_run_session(run_id)
    except (AccountNotConnected, KeyError):
        return None

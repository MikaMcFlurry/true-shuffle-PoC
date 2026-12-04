"""Bridge between stored provider accounts and live connectors.

Every call site wants the same thing: "give me a usable token for this user on
this service, refreshing it if necessary".  That belongs in one place.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from typing import List, Optional

from app import db
from app.crypto import VaultError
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
    """The stored account is not the one the caller expected (see open_session)."""


@dataclass
class Session:
    """A connector plus a currently-valid token for one user."""

    user_id: int
    provider: MusicProvider
    token: TokenBundle
    display_name: str = ""
    market: str = ""
    product_tier: str = ""

    @property
    def provider_id(self) -> str:
        return self.provider.capabilities.id


async def open_session(
    user_id: int, provider_id: str, *, expect_provider_user_id: Optional[str] = None,
) -> Session:
    """Load credentials for *user_id* on *provider_id*, refreshing if stale.

    ``expect_provider_user_id`` (optional, used by the Home Assistant entry
    point only): the service account id must match the one stored on the very
    row the token is read from, checked BEFORE any refresh — otherwise
    :class:`AccountMismatch` and no request leaves.  Every other caller passes
    nothing and behaves exactly as before.
    """
    provider = get_provider(provider_id)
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
        raise AccountNotConnected(
            f"{provider.capabilities.display_name} is not connected for this user"
        )

    if expect_provider_user_id is not None and \
            str(account.get("provider_user_id") or "") != expect_provider_user_id:
        raise AccountMismatch(
            f"{provider.capabilities.display_name}: a different account is connected"
        )

    token = TokenBundle.from_dict(account["token"])
    if not token.access_token:
        raise AccountNotConnected(
            f"{provider.capabilities.display_name} credentials are empty — reconnect"
        )

    if provider.needs_refresh(token, now=time.time()):
        logger.info("Refreshing %s credentials for user %s", provider_id, user_id)
        token = await provider.refresh(token)
        await db.update_account_token(user_id, provider_id, token.to_dict())

    # Serialise player calls per connected account, not per access token.
    token.extra.setdefault("account_key", f"{user_id}:{provider_id}")

    return Session(
        user_id=user_id,
        provider=provider,
        token=token,
        display_name=account.get("display_name", ""),
        market=account.get("market", ""),
        product_tier=account.get("product_tier", ""),
    )


async def connected_provider_ids(user_id: int) -> List[str]:
    return [a["provider"] for a in await db.list_provider_accounts(user_id)]


async def store_session_token(session: Session) -> None:
    """Persist a token that a connector rotated mid-flight."""
    await db.update_account_token(
        session.user_id, session.provider_id, session.token.to_dict()
    )


async def try_open_session(user_id: int, provider_id: str) -> Optional[Session]:
    try:
        return await open_session(user_id, provider_id)
    except (AccountNotConnected, KeyError):
        return None

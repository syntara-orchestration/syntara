"""Unit tests for the service-account deny inheritance in the authz resolver.

Covers the ownership walk (``_service_account_owner_user_ids``) and the deny
merge (``_inherit_owner_step_type_denies``) against a scripted session, so
the chain walking, the cycle guard and the early return for plain users are
exercised without a database.
"""

from typing import Any
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz import resolver
from syntara.core.models.principal import Principal, PrincipalType
from syntara.service_accounts.models.service_account import ServiceAccount


class _FakeExecResult:
    """Single-row stand-in for a ``Session.exec`` result."""

    def __init__(self, value: ServiceAccount | None) -> None:
        self._value = value

    def first(self) -> ServiceAccount | None:
        return self._value


def _service_account(created_by: UUID, updated_by: UUID | None = None) -> ServiceAccount:
    """Build an in-memory service account acting for *created_by*."""
    return ServiceAccount(
        id=uuid4(),
        name=f"sa-{uuid4().hex[:8]}",
        created_by=created_by,
        updated_by=updated_by,
    )


def _user_principal() -> Principal:
    """Build a user principal row."""
    return Principal(id=uuid4(), principal_type=PrincipalType.USER)


def _service_account_principal() -> Principal:
    """Build a service-account principal row."""
    return Principal(id=uuid4(), principal_type=PrincipalType.SERVICE_ACCOUNT)


def _fake_session(
    service_accounts: list[ServiceAccount | None],
    principals: list[Principal | None],
) -> AsyncMock:
    """Build an ``AsyncSession`` mock serving the given rows in call order.

    ``service_accounts`` is consumed one row per ownership-walk step (the
    service account being expanded); ``principals`` one row per owner lookup.
    """
    session = AsyncMock(spec=AsyncSession)
    session.exec = AsyncMock(side_effect=[_FakeExecResult(sa) for sa in service_accounts])
    session.get = AsyncMock(side_effect=principals)
    return session


_PolicyList = list[dict[str, Any]]


def _step_type_write_deny(name: str) -> dict[str, Any]:
    """Build a ``step_type:write`` deny statement like the ones the resolver merges."""
    return {"name": name, "effect": "deny", "actions": ["step_type:write"], "scope": "any"}


# ============================================================================
# _service_account_owner_user_ids — the ownership walk
# ============================================================================


@pytest.mark.asyncio
async def test_owner_walk_reaches_user_through_service_account_chain() -> None:
    """A service account owned by another service account still finds the user."""
    user_principal = _user_principal()
    parent_principal = _service_account_principal()
    parent = _service_account(created_by=user_principal.id)
    child = _service_account(created_by=parent.id)
    session = _fake_session(
        service_accounts=[child, parent],
        principals=[parent_principal, user_principal],
    )

    owners = await resolver._service_account_owner_user_ids(session, child.id)

    assert owners == [user_principal.id]


@pytest.mark.asyncio
async def test_owner_walk_ignores_missing_principal_row() -> None:
    """An owner whose principal row is gone is skipped, not an error."""
    user_principal = _user_principal()
    sa = _service_account(created_by=uuid4(), updated_by=user_principal.id)
    session = _fake_session(
        service_accounts=[sa],
        principals=[None, user_principal],
    )

    owners = await resolver._service_account_owner_user_ids(session, sa.id)

    assert owners == [user_principal.id]


@pytest.mark.asyncio
async def test_owner_walk_with_no_service_account_row_returns_empty() -> None:
    """A principal id with no service-account row owns nobody."""
    session = _fake_session(service_accounts=[None], principals=[])

    assert await resolver._service_account_owner_user_ids(session, uuid4()) == []


@pytest.mark.asyncio
async def test_owner_walk_skips_unset_and_repeated_owners() -> None:
    """An unset updated_by adds nothing; the same owner is collected once."""
    user_principal = _user_principal()
    sa = _service_account(created_by=user_principal.id, updated_by=None)
    session = _fake_session(
        service_accounts=[sa],
        principals=[user_principal],
    )

    owners = await resolver._service_account_owner_user_ids(session, sa.id)

    assert owners == [user_principal.id]
    session.get.assert_awaited_once()


@pytest.mark.asyncio
async def test_owner_walk_terminates_on_ownership_cycle() -> None:
    """Backward updated_by links cannot loop the walk: the visited set ends it."""
    user_principal = _user_principal()
    sa_a = _service_account(created_by=user_principal.id)
    sa_b = _service_account(created_by=sa_a.id, updated_by=sa_a.id)
    # Close the loop: each account's updated_by points back at the other.
    sa_a.updated_by = sa_b.id
    session = _fake_session(
        service_accounts=[sa_b, sa_a],
        principals=[
            Principal(id=sa_a.id, principal_type=PrincipalType.SERVICE_ACCOUNT),
            user_principal,
        ],
    )

    owners = await resolver._service_account_owner_user_ids(session, sa_b.id)

    assert owners == [user_principal.id]
    # Exactly the two rows were expanded, not an endless ping-pong.
    assert session.exec.await_count == 2


# ============================================================================
# _inherit_owner_step_type_denies — who inherits at all
# ============================================================================


@pytest.mark.asyncio
async def test_user_principal_skips_the_inheritance_lookup() -> None:
    """A plain user principal runs no service-account query."""
    user_principal = _user_principal()
    session = AsyncMock(spec=AsyncSession)
    session.get = AsyncMock(return_value=user_principal)
    session.exec = AsyncMock()

    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, user_principal.id, set(), result)

    assert result == []
    session.get.assert_awaited_once()
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
async def test_missing_principal_row_skips_the_inheritance_lookup() -> None:
    """A principal id with no row inherits nothing."""
    session = AsyncMock(spec=AsyncSession)
    session.get = AsyncMock(return_value=None)
    session.exec = AsyncMock()

    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, uuid4(), set(), result)

    assert result == []
    session.exec.assert_not_awaited()


@pytest.mark.asyncio
async def test_service_account_with_no_user_owners_inherits_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    """A service account whose owners are not users inherits no denies."""
    service_principal = Principal(id=uuid4(), principal_type=PrincipalType.SERVICE)
    sa = _service_account(created_by=service_principal.id)
    session = _fake_session(
        service_accounts=[sa],
        principals=[Principal(id=sa.id, principal_type=PrincipalType.SERVICE_ACCOUNT), service_principal],
    )

    resolved_ids: list[UUID] = []

    async def _no_policies(db: AsyncSession, principal_id: UUID, *, action_filter: str | None = None) -> _PolicyList:
        resolved_ids.append(principal_id)
        return []

    monkeypatch.setattr(resolver, "resolve_effective_policies", _no_policies)

    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, sa.id, set(), result)

    assert result == []
    assert resolved_ids == []


# ============================================================================
# _inherit_owner_step_type_denies — what gets inherited
# ============================================================================


def _session_for_sa_with_owner(sa: ServiceAccount, owner_principal: Principal) -> AsyncMock:
    """Session mock serving *sa* and its single owner *owner_principal*."""
    return _fake_session(
        service_accounts=[sa],
        principals=[Principal(id=sa.id, principal_type=PrincipalType.SERVICE_ACCOUNT), owner_principal],
    )


@pytest.mark.asyncio
async def test_only_step_type_write_denies_are_inherited(monkeypatch: pytest.MonkeyPatch) -> None:
    """Denies for other actions, allows and unnamed statements stay the owner's."""
    owner_principal = _user_principal()
    sa = _service_account(created_by=owner_principal.id)
    session = _session_for_sa_with_owner(sa, owner_principal)

    async def _owner_policies(db: AsyncSession, principal_id: UUID, *, action_filter: str | None = None) -> _PolicyList:
        return [
            _step_type_write_deny("step_type:write:any:deny:script_python"),
            {"name": "workflow:write:deny", "effect": "deny", "actions": ["workflow:write"], "scope": "any"},
            {"name": "step_type:write:any", "effect": "allow", "actions": ["step_type:write"], "scope": "any"},
            _step_type_write_deny(""),
        ]

    monkeypatch.setattr(resolver, "resolve_effective_policies", _owner_policies)
    seen: set[str] = set()
    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, sa.id, seen, result)

    assert [p["name"] for p in result] == ["step_type:write:any:deny:script_python"]
    assert seen == {"step_type:write:any:deny:script_python"}


@pytest.mark.asyncio
async def test_denies_from_every_owner_are_inherited(monkeypatch: pytest.MonkeyPatch) -> None:
    """Both the creator and the last administrator contribute their denies."""
    creator = _user_principal()
    admin = _user_principal()
    sa = _service_account(created_by=creator.id, updated_by=admin.id)
    session = _fake_session(
        service_accounts=[sa],
        principals=[
            Principal(id=sa.id, principal_type=PrincipalType.SERVICE_ACCOUNT),
            creator,
            admin,
        ],
    )

    async def _owner_policies(db: AsyncSession, principal_id: UUID, *, action_filter: str | None = None) -> _PolicyList:
        return [_step_type_write_deny(f"deny:{principal_id}")]

    monkeypatch.setattr(resolver, "resolve_effective_policies", _owner_policies)
    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, sa.id, set(), result)

    assert {p["name"] for p in result} == {f"deny:{creator.id}", f"deny:{admin.id}"}


@pytest.mark.asyncio
async def test_seen_deny_names_are_not_inherited_twice(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deny the service account already has is not merged again."""
    owner_principal = _user_principal()
    sa = _service_account(created_by=owner_principal.id)
    session = _session_for_sa_with_owner(sa, owner_principal)

    async def _owner_policies(db: AsyncSession, principal_id: UUID, *, action_filter: str | None = None) -> _PolicyList:
        return [_step_type_write_deny("step_type:write:any:deny:script_python")]

    monkeypatch.setattr(resolver, "resolve_effective_policies", _owner_policies)
    seen: set[str] = {"step_type:write:any:deny:script_python"}
    result: list[dict[str, Any]] = []
    await resolver._inherit_owner_step_type_denies(session, sa.id, seen, result)

    assert result == []

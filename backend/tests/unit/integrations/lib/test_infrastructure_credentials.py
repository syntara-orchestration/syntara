"""Tests for detecting credentials reserved for platform infrastructure."""

from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest

from syntara.integrations.lib.infrastructure_credentials import (
    INFRASTRUCTURE_INTEGRATION_TYPES,
    find_infrastructure_credential_ids,
    is_infrastructure_credential,
)
from syntara.integrations.models.integration import IntegrationType


def _session_returning(rows: list[object]) -> AsyncMock:
    session = AsyncMock()
    result = MagicMock()
    result.all.return_value = rows
    session.exec = AsyncMock(return_value=result)
    return session


def test_only_openshift_integrations_are_infrastructure() -> None:
    assert frozenset({IntegrationType.OPENSHIFT}) == INFRASTRUCTURE_INTEGRATION_TYPES


@pytest.mark.asyncio
async def test_find_returns_credentials_referenced_by_an_infrastructure_integration() -> None:
    reserved, ordinary = uuid4(), uuid4()
    session = _session_returning([reserved])

    assert await find_infrastructure_credential_ids(session, [reserved, ordinary]) == {reserved}


@pytest.mark.asyncio
async def test_find_ignores_null_management_credentials() -> None:
    session = _session_returning([None])

    assert await find_infrastructure_credential_ids(session, [uuid4()]) == set()


@pytest.mark.asyncio
async def test_find_skips_the_query_when_no_credentials_are_given() -> None:
    session = _session_returning([])

    assert await find_infrastructure_credential_ids(session, []) == set()
    session.exec.assert_not_called()


@pytest.mark.asyncio
async def test_is_infrastructure_credential_reflects_the_lookup() -> None:
    reserved = uuid4()

    assert await is_infrastructure_credential(_session_returning([reserved]), reserved) is True
    assert await is_infrastructure_credential(_session_returning([]), reserved) is False

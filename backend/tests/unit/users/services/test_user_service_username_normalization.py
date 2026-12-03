"""Username normalization in UsersService write paths.

create_user and _build_update_fields are the write choke points for local
usernames: both must normalize (trim + drop invisible characters +
lowercase) so the unique constraint is enforced on the rendered form and a
padded or zero-width lookalike of an existing name cannot be stored.
"""

from typing import Any
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.exceptions import SafeValueError
from syntara.core.models import User
from syntara.core.models.group import Group
from syntara.users.services.user_service import UNSET, UsersService


@pytest.fixture
def test_user() -> User:
    """Lightweight mock User for unit tests — no DB required."""
    return User(
        id=uuid4(),
        username="fixture-actor",
        email="actor@example.com",
        first_name="Fixture",
        password_hash="fake-pw-hash-for-tests",  # noqa: S106
        is_enabled=True,
    )


class _AsyncNoopContextManager:
    async def __aenter__(self) -> None:
        return None

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> bool:
        return False


def _mock_session() -> AsyncMock:
    """Build the mock session shape used by create_user happy-path tests."""
    mock_session = AsyncMock(spec=AsyncSession)
    mock_session.add = Mock()
    mock_session.flush = AsyncMock()
    mock_session.commit = AsyncMock()
    mock_session.refresh = AsyncMock()
    mock_session.begin_nested = Mock(return_value=_AsyncNoopContextManager())

    auth_group = Group(id=uuid4(), name="authenticated", description="auth", is_builtin=True, labels={})
    users_group = Group(id=uuid4(), name="users", description="users", is_builtin=True, labels={})
    groups_result = Mock()
    groups_result.all.return_value = [auth_group, users_group]
    mock_session.exec = AsyncMock(return_value=groups_result)
    return mock_session


class TestCreateUserNormalizesUsername:
    """create_user stores the normalized username."""

    @pytest.mark.asyncio
    @patch("syntara.users.services.user_service.hash_password", return_value="hashed")
    async def test_padded_name_trimmed_and_lowercased(self, mock_hash: Mock, test_user: User) -> None:
        assert mock_hash.return_value == "hashed"
        mock_session = _mock_session()

        service = UsersService(session=mock_session, user=test_user)
        await service.create_user(username=" Bob ", first_name="Bob", password="whatever-password")  # noqa: S106

        added_user = mock_session.add.call_args[0][0]
        assert added_user.username == "bob"

    @pytest.mark.asyncio
    @patch("syntara.users.services.user_service.hash_password", return_value="hashed")
    async def test_zero_width_name_collapses_to_plain(self, mock_hash: Mock, test_user: User) -> None:
        assert mock_hash.return_value == "hashed"
        mock_session = _mock_session()

        service = UsersService(session=mock_session, user=test_user)
        await service.create_user(username="bo" + "\u200b" + "b", first_name="Bob", password="whatever-password")  # noqa: S106

        added_user = mock_session.add.call_args[0][0]
        assert added_user.username == "bob"

    @pytest.mark.asyncio
    @patch("syntara.users.services.user_service.hash_password", return_value="hashed")
    async def test_fullwidth_name_folds_and_lowercases(self, mock_hash: Mock, test_user: User) -> None:
        assert mock_hash.return_value == "hashed"
        mock_session = _mock_session()

        service = UsersService(session=mock_session, user=test_user)
        await service.create_user(username="\uff42\uff4f\uff42", first_name="Bob", password="whatever-password")  # noqa: S106

        added_user = mock_session.add.call_args[0][0]
        assert added_user.username == "bob"

    @pytest.mark.asyncio
    @patch("syntara.users.services.user_service.hash_password", return_value="hashed")
    async def test_whitespace_only_name_rejected(self, mock_hash: Mock, test_user: User) -> None:
        assert mock_hash.return_value == "hashed"
        service = UsersService(session=_mock_session(), user=test_user)

        with pytest.raises(SafeValueError, match="visible"):
            await service.create_user(username="   ", first_name="Bob", password="whatever-password")  # noqa: S106

    @pytest.mark.asyncio
    @patch("syntara.users.services.user_service.hash_password", return_value="hashed")
    async def test_invisible_only_name_rejected(self, mock_hash: Mock, test_user: User) -> None:
        assert mock_hash.return_value == "hashed"
        service = UsersService(session=_mock_session(), user=test_user)

        with pytest.raises(SafeValueError, match="visible"):
            await service.create_user(username="\u200b", first_name="Bob", password="whatever-password")  # noqa: S106


class TestBuildUpdateFieldsNormalizesUsername:
    """_build_update_fields normalizes the username before it is stored."""

    @staticmethod
    def _build(username: str) -> dict[str, Any]:
        return UsersService._build_update_fields(
            username=username,
            first_name=None,
            last_name=UNSET,
            email=None,
            password=None,
            is_enabled=None,
        )

    def test_padded_name_trimmed_and_lowercased(self) -> None:
        assert self._build(" Admin ")["username"] == "admin"

    def test_zero_width_name_collapses_to_plain(self) -> None:
        assert self._build("ad" + "\u200b" + "min")["username"] == "admin"

    def test_bom_padded_name_collapses_to_plain(self) -> None:
        assert self._build("\ufeffadmin")["username"] == "admin"

    def test_whitespace_only_name_rejected(self) -> None:
        with pytest.raises(SafeValueError, match="visible"):
            self._build(" ")

    def test_invisible_only_name_rejected(self) -> None:
        with pytest.raises(SafeValueError, match="visible"):
            self._build("\u200b")

    def test_omitted_username_leaves_updates_empty(self) -> None:
        updates = UsersService._build_update_fields(
            username=None,
            first_name=None,
            last_name=UNSET,
            email=None,
            password=None,
            is_enabled=None,
        )
        assert "username" not in updates

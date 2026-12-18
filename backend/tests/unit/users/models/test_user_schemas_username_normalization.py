"""Username normalization validators on UserCreate/UserUpdate schemas.

A username that renders as an existing name (padded with whitespace or
sprinkled with invisible characters) must be normalized before it reaches
the service, and a name that is empty after normalization must be rejected.
"""

import pytest
from pydantic import ValidationError

from syntara.core.models.user_schemas import UserCreate, UserUpdate

_PASSWORD = "SecurePassword123!"  # noqa: S105


class TestUserCreateUsernameNormalization:
    """UserCreate.username is trimmed and stripped of invisible characters."""

    def test_trims_outer_whitespace(self) -> None:
        user = UserCreate(username=" bob ", password=_PASSWORD)
        assert user.username == "bob"

    def test_removes_zero_width_space(self) -> None:
        user = UserCreate(username="bob" + "\u200b", password=_PASSWORD)
        assert user.username == "bob"

    def test_removes_inner_invisible_characters(self) -> None:
        user = UserCreate(username="bo" + "\u200b" + "b", password=_PASSWORD)
        assert user.username == "bob"

    def test_mixed_padding_and_invisible(self) -> None:
        user = UserCreate(username=" " + "\u2060" + "bob ", password=_PASSWORD)
        assert user.username == "bob"

    def test_rejects_whitespace_only(self) -> None:
        with pytest.raises(ValidationError, match="visible"):
            UserCreate(username="   ", password=_PASSWORD)

    def test_rejects_invisible_only(self) -> None:
        with pytest.raises(ValidationError, match="visible"):
            UserCreate(username="\u200b", password=_PASSWORD)

    def test_rejects_soft_hyphen_only(self) -> None:
        with pytest.raises(ValidationError, match="visible"):
            UserCreate(username="\u00ad", password=_PASSWORD)

    def test_lowercases(self) -> None:
        user = UserCreate(username=" Bob ", password=_PASSWORD)
        assert user.username == "bob"

    def test_folds_compatibility_forms(self) -> None:
        user = UserCreate(username="\uff41\uff44\uff4d\uff49\uff4e", password=_PASSWORD)
        assert user.username == "admin"

    def test_rejects_name_that_grows_past_max_length_when_lowercased(self) -> None:
        # U+0130 lowercases to two code points: 200 characters pass the raw
        # max_length check but the stored value would be 400
        with pytest.raises(ValidationError, match="at most"):
            UserCreate(username="\u0130" * 200, password=_PASSWORD)


class TestUserUpdateUsernameNormalization:
    """UserUpdate.username is trimmed and stripped of invisible characters."""

    def test_trims_outer_whitespace(self) -> None:
        update = UserUpdate(username=" admin ")
        assert update.username == "admin"

    def test_removes_zero_width_space(self) -> None:
        update = UserUpdate(username="admin" + "\u200b")
        assert update.username == "admin"

    def test_null_username_passes_through(self) -> None:
        """An explicit null means "no change" and must not crash the validator."""
        update = UserUpdate(username=None)
        assert update.username is None

    def test_rejects_whitespace_only(self) -> None:
        with pytest.raises(ValidationError, match="visible"):
            UserUpdate(username=" ")

    def test_rejects_invisible_only(self) -> None:
        with pytest.raises(ValidationError, match="visible"):
            UserUpdate(username="\ufeff")

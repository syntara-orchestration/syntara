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

    def test_nfkc_folds_lookalike_forms(self) -> None:
        # Fullwidth and mathematical sans-serif letters fold to plain ASCII,
        # so a name that renders as "admin" normalizes to "admin"
        user = UserCreate(username="\uff41\uff44\uff4d\uff49\uff4e", password=_PASSWORD)
        assert user.username == "admin"

    def test_rejects_name_that_expands_past_max_length(self) -> None:
        # 255 ligatures pass the raw max_length check but NFKC expands
        # each one to two characters, so the normalized value must be rejected
        with pytest.raises(ValidationError, match="at most"):
            UserCreate(username="\ufb01" * 255, password=_PASSWORD)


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

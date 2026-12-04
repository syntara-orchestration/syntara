"""Username normalization: lookalikes of existing names must not be creatable.

Regression tests for a built-in admin impersonation vector: username
uniqueness only case-folds, so any user could rename themselves to
``admin `` (trailing space), `` admin`` or ``admin<zero-width space>``,
store it verbatim, log in with it, and render as ``admin`` in the user
directory, role assignments and audit trails.

These tests mirror the reported reproduction: rename a non-admin account to
padded/invisible variants of the built-in ``admin`` name, then check the
directory and the login path.
"""

from collections.abc import Awaitable, Callable

import pytest
from httpx import AsyncClient
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.auth import get_current_user
from syntara.core.models import User

USERS_URL = "/api/v1/users"
DIRECTORY_URL = "/api/v1/users/directory"
LOGIN_URL = "/api/v1/auth/login"

# Lookalikes of the built-in "admin": whitespace, zero-width characters,
# symbols that draw as blank, compatibility forms that NFKC folds, and the
# case-variant control that was already rejected before this change.
ADMIN_LOOKALIKES = [
    "admin ",
    " admin",
    "admin\u200b",
    "admin\ufeff",
    "ad" + "\u00ad" + "min",
    "admin\u3164",  # hangul filler, default-ignorable
    "ad" + "\u2065" + "min",  # reserved default-ignorable
    "ad" + "\U000e0080" + "min",  # tag block, default-ignorable
    "admin\u2800",  # braille pattern blank
    "\U0001d5ba\U0001d5bd\U0001d5c6\U0001d5c2\U0001d5c7",  # mathematical sans-serif
    "\uff41\uff44\uff4d\uff49\uff4e",  # fullwidth
    "Admin",
]

_PASSWORD = "password123"  # noqa: S105


class TestRenameToLookalikeRejected:
    """Renaming yourself to a lookalike of an existing name must 409."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lookalike", ADMIN_LOOKALIKES)
    async def test_non_admin_cannot_rename_to_admin_lookalike(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
        lookalike: str,
    ) -> None:
        """PATCHing own username to any lookalike of admin returns 409."""
        from syntara.api.main import app

        attacker = await user_factory(username="lookalike-attacker", email="attacker@example.com")

        async def override() -> User:
            return attacker

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{attacker.id}", json={"username": lookalike})

        assert response.status_code == 409, (
            f"Renaming to {lookalike!r} must conflict with the built-in admin, "
            f"got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("lookalike", ADMIN_LOOKALIKES)
    async def test_admin_cannot_create_admin_lookalike(
        self,
        admin_client: AsyncClient,
        lookalike: str,
    ) -> None:
        """POSTing a new user named like admin returns 409."""
        response = await admin_client.post(
            USERS_URL,
            json={
                "username": lookalike,
                "password": "SecurePassword123!",
                "first_name": "Spoof",
            },
        )

        assert response.status_code == 409, (
            f"Creating {lookalike!r} must conflict with the built-in admin, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_directory_shows_no_lookalike_after_rename_attempt(
        self,
        base_client: AsyncClient,
        admin_user: User,
        user_factory: Callable[..., Awaitable[User]],
        test_db_session: AsyncSession,
    ) -> None:
        """After a rename attempt, the directory lists exactly one admin.

        Mirrors the reported observation where the directory listed both
        ``admin`` and ``admin `` (trailing space).
        """
        from syntara.api.main import app

        attacker = await user_factory(username="directory-attacker", email="dir-attacker@example.com")

        async def override() -> User:
            return attacker

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{attacker.id}", json={"username": "admin "})
        assert response.status_code == 409, f"Expected 409, got {response.status_code}: {response.text}"

        # Switch to the admin to read the directory. The 409 above rolled the
        # shared session back, which expires ORM instances, so reload the
        # admin before handing it to the auth override.
        await test_db_session.refresh(admin_user)

        async def override_as_admin() -> User:
            return admin_user

        app.dependency_overrides[get_current_user] = override_as_admin

        directory = await base_client.get(DIRECTORY_URL)
        assert directory.status_code == 200, directory.text
        usernames = [entry["username"] for entry in directory.json()["resources"]]
        assert usernames.count("admin") == 1
        lookalikes = [name for name in usernames if name != "admin" and name.strip() == "admin"]
        assert not lookalikes, f"Directory contains admin lookalikes: {lookalikes!r}"


class TestRenameStoresNormalizedUsername:
    """Valid renames store the normalized form."""

    @pytest.mark.asyncio
    async def test_padded_rename_stores_trimmed_username(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """A padded but otherwise free username is stored trimmed."""
        from syntara.api.main import app

        user = await user_factory(username="trim-rename-user", email="trim-rename@example.com")

        async def override() -> User:
            return user

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(
            f"{USERS_URL}/{user.id}",
            json={"username": " padded" + "\u200b" + "name "},
        )

        assert response.status_code == 200, response.text
        assert response.json()["username"] == "paddedname"

    @pytest.mark.asyncio
    @pytest.mark.parametrize("blank", ["   ", "\u200b", "\u200b \ufeff"])
    async def test_rename_to_blank_rejected(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
        blank: str,
    ) -> None:
        """A username that is empty once normalized is rejected with 422."""
        from syntara.api.main import app

        user = await user_factory(username="blank-rename-user", email="blank-rename@example.com")

        async def override() -> User:
            return user

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{user.id}", json={"username": blank})

        assert response.status_code == 422, (
            f"Blank username {blank!r} must be rejected, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    @pytest.mark.parametrize("blank", [" ", "\u200b"])
    async def test_create_blank_username_rejected(self, admin_client: AsyncClient, blank: str) -> None:
        """Creating a username that is empty once normalized is rejected with 422."""
        response = await admin_client.post(
            USERS_URL,
            json={"username": blank, "password": "SecurePassword123!", "first_name": "Blank"},
        )

        assert response.status_code == 422, (
            f"Blank username {blank!r} must be rejected, got {response.status_code}: {response.text}"
        )


class TestSpaceLookalikeRejected:
    """Renames that render like an existing space-containing name must 409.

    HTML collapses whitespace runs and draws no-break spaces like plain
    spaces, so these variants look the same as the stored name in the UI.
    """

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "lookalike",
        [
            "john\u00a0smith",  # no-break space
            "john  smith",  # doubled space
            "john\u3000smith",  # ideographic space
        ],
    )
    async def test_rename_to_space_lookalike_rejected(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
        lookalike: str,
    ) -> None:
        """Renaming to a whitespace variant of an existing name returns 409."""
        from syntara.api.main import app

        await user_factory(username="john smith", email="john-smith@example.com")
        attacker = await user_factory(username="space-lookalike-attacker", email="space-attacker@example.com")

        async def override() -> User:
            return attacker

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{attacker.id}", json={"username": lookalike})

        assert response.status_code == 409, (
            f"Renaming to {lookalike!r} must conflict with 'john smith', got {response.status_code}: {response.text}"
        )


class TestPatchNullUsernameIsNoop:
    """PATCH {"username": null} means "no change" and must not fail."""

    @pytest.mark.asyncio
    async def test_null_username_returns_200_and_keeps_name(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        from syntara.api.main import app

        user = await user_factory(username="null-patch-user", email="null-patch@example.com")

        async def override() -> User:
            return user

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{user.id}", json={"username": None})

        assert response.status_code == 200, response.text
        assert response.json()["username"] == "null-patch-user"


class TestNormalizationExpansionBounded:
    """Names that grow past the field limit when lowercased are rejected."""

    @pytest.mark.asyncio
    async def test_rename_that_expands_past_max_length_rejected(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """U+0130 lowercases to two code points: 200 pass the raw check, 400 would be stored."""
        from syntara.api.main import app

        user = await user_factory(username="ligature-user", email="ligature@example.com")

        async def override() -> User:
            return user

        app.dependency_overrides[get_current_user] = override

        response = await base_client.patch(f"{USERS_URL}/{user.id}", json={"username": "\u0130" * 200})

        assert response.status_code == 422, (
            f"Expanded username must be rejected, got {response.status_code}: {response.text}"
        )


class TestPaddedLoginCannotUseSpoofedName:
    """Login resolves the normalized name, so a spoofed row is unreachable.

    Simulates a pre-fix deployment where a ``admin `` (trailing space) row
    already exists: logging in with the padded name must resolve to the
    real ``admin`` account and fail its password check, not mint a token
    for the spoofed row.
    """

    @pytest.mark.asyncio
    async def test_login_with_padded_spoofed_name_fails(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """Planting an 'admin ' row does not make it login-able."""
        await user_factory(username="admin ", email="padded-admin@example.com")

        response = await base_client.post(LOGIN_URL, json={"username": "admin ", "password": _PASSWORD})

        assert response.status_code == 401, (
            f"Login as 'admin ' must not authenticate the spoofed row, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_login_with_zero_width_spoofed_name_fails(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """Planting an 'admin<ZWSP>' row does not make it login-able."""
        await user_factory(username="admin" + "\u200b", email="zwsp-admin@example.com")

        response = await base_client.post(
            LOGIN_URL,
            json={"username": "admin" + "\u200b", "password": _PASSWORD},
        )

        assert response.status_code == 401, (
            f"Login as 'admin<ZWSP>' must not authenticate the spoofed row, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_login_trims_padded_but_valid_username(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """A user can log in with their name typed with stray padding."""
        await user_factory(username="padlogin-user", email="padlogin@example.com")

        response = await base_client.post(LOGIN_URL, json={"username": " padlogin-user ", "password": _PASSWORD})

        assert response.status_code == 200, (
            f"Login with a padded but valid username should succeed, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_login_with_oversized_username_rejected(self, base_client: AsyncClient) -> None:
        """An oversized login username gets 401, not a slow normalization pass."""
        response = await base_client.post(
            LOGIN_URL,
            json={"username": "a" * 100_000, "password": _PASSWORD},
        )

        assert response.status_code == 401, (
            f"Oversized login username must fail fast, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_login_for_user_stored_in_decomposed_form(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """A username stored in decomposed form (NFD) cannot sign in until renamed.

        Login composes accents with NFKC, so a row still stored as "jose" +
        combining acute no longer matches. The normalize_stored_usernames
        migration rewrites such rows on upgrade, so this only applies to a row
        written in that form after the migration ran.
        """
        await user_factory(username="jose\u0301", email="nfd-user@example.com")

        response = await base_client.post(LOGIN_URL, json={"username": "jose\u0301", "password": _PASSWORD})

        assert response.status_code == 401, (
            f"NFD-stored user is expected to need a rename, got {response.status_code}: {response.text}"
        )

    @pytest.mark.asyncio
    async def test_login_after_rename_to_composed_form(
        self,
        base_client: AsyncClient,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """Once stored in composed form, both typed forms of the name sign in."""
        await user_factory(username="jos\u00e9", email="nfc-user@example.com")

        for typed in ("jos\u00e9", "jose\u0301"):
            response = await base_client.post(LOGIN_URL, json={"username": typed, "password": _PASSWORD})
            assert response.status_code == 200, f"{typed!r} got {response.status_code}: {response.text}"

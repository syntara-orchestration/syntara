"""Seed built-in authz data (groups, default project, admin user).

Built-in roles and policies are no longer stored in the database — they
live in ``role_conventions.py`` and are resolved at runtime.  This seeder
only creates groups, the default project, the admin user, and role
assignments (which reference roles by name).
"""

import hashlib
import hmac
import os
import stat
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import structlog
from sqlalchemy import insert
from sqlalchemy.exc import IntegrityError
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models import RoleAssignment
from syntara.authz.models.project import Project
from syntara.core.config.base import get_settings
from syntara.core.models import User
from syntara.core.models.group import Group, user_groups
from syntara.core.seed_context import current_seeder_context_var

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

logger = structlog.stdlib.get_logger(__name__)

BOOTSTRAP_ADMIN_USERNAME = "admin"
BOOTSTRAP_ADMIN_FIRST_NAME = "Administrator"
# Placeholder only — operators should change this after install (self email update is allowed).
BOOTSTRAP_ADMIN_EMAIL = "admin@example.com"
BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME = "bootstrap_admin_sync"
_BOOTSTRAP_SECRET_FINGERPRINT_PREF = "bootstrap_admin_secret_fingerprint"  # noqa: S105
_BOOTSTRAP_SECRET_MARKERS_HISTORY_PREF = "bootstrap_admin_secret_markers_history"  # noqa: S105
_BOOTSTRAP_SECRET_FINGERPRINT_PURPOSE = b"syntara-bootstrap-admin-secret-v1"
_MAX_BOOTSTRAP_SECRET_MARKERS_HISTORY = 10
_SEED_RESET_ACTOR_USERNAME = "bootstrap-seed"
_SEED_RESET_ACTOR_SOURCE = "seed"
_ARGON2_MARKER_PREFIX = "$argon2"
_KEYED_FINGERPRINT_HEX_LEN = 64
_ADMIN_PASSWORD_FILE_NOT_READABLE_LOG = "Admin password file is not readable"  # noqa: S105


def _is_duplicate_email_error(exc: IntegrityError) -> bool:
    """Return True when IntegrityError is the users.email unique constraint."""
    error_str = str(exc)
    return "ix_users_email_unique" in error_str or "Key (email)" in error_str


async def try_set_bootstrap_admin_email(session: AsyncSession, admin_user: User) -> bool:
    """Set ``BOOTSTRAP_ADMIN_EMAIL`` on the admin user when the address is free.

    Uses a savepoint so a unique-constraint conflict does not abort the outer
    seed / password-sync transaction. On conflict, leaves ``admin_user.email``
    unchanged and logs a warning.

    Returns:
        True if the placeholder email was assigned, False if it was left alone.

    """
    previous = admin_user.email
    admin_user.email = BOOTSTRAP_ADMIN_EMAIL
    try:
        async with session.begin_nested():
            await session.flush()
    except IntegrityError as exc:
        if not _is_duplicate_email_error(exc):
            raise
        admin_user.email = previous
        logger.warning(
            "Bootstrap admin placeholder email already in use; leaving admin email unchanged",
            email=BOOTSTRAP_ADMIN_EMAIL,
            user_id=str(admin_user.id),
        )
        return False
    return True


async def seed_groups_project_admin(session: AsyncSession) -> None:
    """Seed built-in groups, default project, and admin user.

    Role assignments reference roles by name — no role rows need to
    exist in the database.
    """
    (
        auth_group,
        admin_group,
        auditors_group,
        users_group,
        default_project,
        _system_project,
    ) = await _seed_groups_and_project(session)
    await session.flush()
    await _seed_assignments_and_admin(session, auth_group, admin_group, auditors_group, users_group, default_project)
    await session.commit()


async def seed_bootstrap_admin_password_sync(session: AsyncSession) -> None:
    """Align the bootstrap admin password with the mounted deployment secret when enabled."""
    existing_admin_user = await session.exec(select(User).where(User.username == BOOTSTRAP_ADMIN_USERNAME))
    admin_user = existing_admin_user.one_or_none()
    if admin_user is None:
        logger.warning(
            "Bootstrap admin password sync skipped — admin user does not exist yet",
        )
        return
    await _maybe_resync_bootstrap_admin_password_from_secret(session, admin_user)
    await session.commit()


async def seed_authz_data(session: AsyncSession) -> None:
    """Seed all built-in authz data into the database.

    This is the entry point used by tests after table truncation.
    """
    (
        auth_group,
        admin_group,
        auditors_group,
        users_group,
        default_project,
        _system_project,
    ) = await _seed_groups_and_project(session)
    await session.flush()
    await _seed_assignments_and_admin(session, auth_group, admin_group, auditors_group, users_group, default_project)
    await session.commit()


async def _seed_groups_and_project(
    session: AsyncSession,
) -> tuple[Group, Group, Group, Group, Project, Project]:
    """Seed default project, system project, and all built-in groups.

    Returns (auth_group, admin_group, auditors_group, users_group, default_project, system_project).
    """
    existing_proj = await session.exec(
        select(Project).where(
            Project.name == "default",
        )
    )
    default_project = existing_proj.one_or_none()
    if not default_project:
        default_project = Project(id=uuid4(), name="default", description="Default project", is_default=True, labels={})
        session.add(default_project)

    from syntara.workflows.constants import BUILTIN_PROJECT_NAME  # noqa: PLC0415

    existing_system = await session.exec(
        select(Project).where(
            Project.name == BUILTIN_PROJECT_NAME,
        )
    )
    system_project = existing_system.one_or_none()
    if not system_project:
        system_project = Project(
            id=uuid4(),
            name=BUILTIN_PROJECT_NAME,
            description="Default project for built-in workflows",
            is_builtin=True,
            labels={},
        )
        session.add(system_project)

    existing_auth = await session.exec(select(Group).where(Group.name == "authenticated"))
    auth_group = existing_auth.one_or_none()
    if not auth_group:
        auth_group = Group(
            id=uuid4(),
            name="authenticated",
            description="Implicit group for all authenticated users.",
            is_builtin=True,
            labels={},
        )
        session.add(auth_group)

    existing_admins = await session.exec(select(Group).where(Group.name == "admins"))
    admin_group = existing_admins.one_or_none()
    if not admin_group:
        admin_group = Group(
            id=uuid4(),
            name="admins",
            description="System administrators.",
            is_builtin=True,
            labels={},
        )
        session.add(admin_group)

    existing_auditors = await session.exec(select(Group).where(Group.name == "auditors"))
    auditors_group = existing_auditors.one_or_none()
    if not auditors_group:
        auditors_group = Group(
            id=uuid4(),
            name="auditors",
            description="Read-only access with audit log visibility.",
            is_builtin=True,
            labels={},
        )
        session.add(auditors_group)

    existing_users = await session.exec(select(Group).where(Group.name == "users"))
    users_group = existing_users.one_or_none()
    if not users_group:
        users_group = Group(
            id=uuid4(),
            name="users",
            description="Default group for local users.",
            is_builtin=True,
            labels={},
        )
        session.add(users_group)

    return auth_group, admin_group, auditors_group, users_group, default_project, system_project


async def _ensure_role_assignment(
    session: AsyncSession,
    group: Group,
    role_name: str,
    *,
    is_builtin: bool = True,
    project_id: UUID | None = None,
) -> None:
    """Create a group role assignment if it doesn't already exist."""
    where_clauses = [
        RoleAssignment.group_id == group.id,
        RoleAssignment.role_name == role_name,
    ]
    if project_id is None:
        where_clauses.append(RoleAssignment.project_id.is_(None))  # type: ignore[union-attr]
    else:
        where_clauses.append(RoleAssignment.project_id == project_id)

    existing = await session.exec(select(RoleAssignment).where(*where_clauses))
    if not existing.one_or_none():
        session.add(
            RoleAssignment(
                id=uuid4(),
                group_id=group.id,
                role_name=role_name,
                project_id=project_id,
                is_builtin=is_builtin,
                labels={},
            )
        )


async def _ensure_group_membership(session: AsyncSession, user: User, group: Group) -> None:
    """Add a user to a group if not already a member."""
    existing = await session.exec(
        select(user_groups.c.user_id).where(
            user_groups.c.user_id == user.id,
            user_groups.c.group_id == group.id,
        )
    )
    if not existing.one_or_none():
        await session.exec(insert(user_groups).values(user_id=user.id, group_id=group.id))


async def _ensure_service_role_assignment(session: AsyncSession, principal_id: UUID, role_name: str) -> None:
    """Create a global service-principal role assignment if it does not exist."""
    existing = await session.exec(
        select(RoleAssignment).where(
            RoleAssignment.principal_id == principal_id,
            RoleAssignment.role_name == role_name,
            RoleAssignment.project_id.is_(None),  # type: ignore[union-attr]
        )
    )
    if not existing.one_or_none():
        session.add(
            RoleAssignment(
                id=uuid4(),
                principal_id=principal_id,
                role_name=role_name,
                project_id=None,
                is_builtin=True,
                labels={},
            )
        )


async def _seed_assignments_and_admin(
    session: AsyncSession,
    auth_group: Group,
    admin_group: Group,
    auditors_group: Group,
    users_group: Group,
    default_project: Project,
) -> None:
    """Seed group-role assignments and bootstrap admin user."""
    await _ensure_role_assignment(session, auth_group, "authenticated")
    await _ensure_role_assignment(session, users_group, "user")
    await _ensure_role_assignment(session, admin_group, "admin")
    await _ensure_role_assignment(session, auditors_group, "auditor")
    await _ensure_role_assignment(session, users_group, "project-user", is_builtin=False, project_id=default_project.id)

    # Seed service principals for internal mTLS-authenticated services
    from syntara.core.models.principal import Principal, configured_service_cns, service_principal_id  # noqa: PLC0415

    for cn in configured_service_cns():
        sp_id = service_principal_id(cn)
        existing = await session.get(Principal, sp_id)
        if not existing:
            session.add(Principal.for_service(cn))
            await session.flush()
            logger.info("Service principal created", cn=cn, principal_id=str(sp_id))

    ep_principal_id = service_principal_id(get_settings().ep_callback_service_cn)
    await _ensure_service_role_assignment(session, ep_principal_id, "execution-plane-callback")

    # Bootstrap admin user
    existing_admin_user = await session.exec(select(User).where(User.username == BOOTSTRAP_ADMIN_USERNAME))
    admin_user = existing_admin_user.one_or_none()
    if not admin_user:
        secret_password = _read_admin_password_plain()
        password_hash = None
        if secret_password is not None:
            from syntara.auth.passwords import hash_password  # noqa: PLC0415

            password_hash = hash_password(secret_password)
        # Assign placeholder email after insert so a taken address cannot fail create.
        admin_user = User(
            id=uuid4(),
            username=BOOTSTRAP_ADMIN_USERNAME,
            first_name=BOOTSTRAP_ADMIN_FIRST_NAME,
            email=None,
            is_enabled=True,
            is_builtin=True,
            password_hash=password_hash,
        )
        session.add(admin_user)
        await session.flush()
        if secret_password is not None:
            await _persist_bootstrap_secret_marker(session, admin_user, secret_password)
        await try_set_bootstrap_admin_email(session, admin_user)
        logger.info("Bootstrap admin user created", user_id=str(admin_user.id), email=admin_user.email)
    # Existing installs seeded before the placeholder email had email=NULL in JWTs.
    elif admin_user.email is None and await try_set_bootstrap_admin_email(session, admin_user):
        logger.info(
            "Backfilled bootstrap admin email placeholder",
            user_id=str(admin_user.id),
            email=BOOTSTRAP_ADMIN_EMAIL,
        )

    await _ensure_group_membership(session, admin_user, auth_group)
    await _ensure_group_membership(session, admin_user, admin_group)
    await _ensure_group_membership(session, admin_user, users_group)

    await session.commit()


async def _install_bootstrap_password_from_mounted_secret(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
    *,
    reason: str,
) -> None:
    """Write the mounted deployment secret to the bootstrap admin (with reset side effects)."""
    if not _bootstrap_admin_secret_complexity_ok(secret_password):
        logger.warning(
            "Bootstrap admin password resync skipped — mounted secret does not meet complexity "
            "requirements. Update the secret file or run 'automation-orchestrator-admin reset-password'.",
            user_id=str(admin_user.id),
        )
        return
    await _record_bootstrap_password_resync_security_effects(session, admin_user, secret_password)
    logger.info(
        "Resynced bootstrap admin password from current secret",
        user_id=str(admin_user.id),
        reason=reason,
    )


def _bootstrap_admin_sync_seeder_active() -> bool:
    return current_seeder_context_var.get() == BOOTSTRAP_ADMIN_SYNC_SEEDER_NAME


def _deployment_secret_resync_writes_enabled() -> bool:
    settings = get_settings()
    return settings.bootstrap_admin_auto_resync and _bootstrap_admin_sync_seeder_active()


def _realign_from_mounted_secret_writes_enabled() -> bool:
    settings = get_settings()
    return settings.bootstrap_admin_realign_from_mounted_secret and _bootstrap_admin_sync_seeder_active()


async def _maybe_install_bootstrap_password_from_mounted_secret(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
    *,
    write_enabled: bool,
    reason: str,
) -> None:
    if write_enabled:
        await _install_bootstrap_password_from_mounted_secret(
            session,
            admin_user,
            secret_password,
            reason=reason,
        )


async def _resync_bootstrap_admin_without_marker(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
    *,
    deployment_writes_enabled: bool,
    realign_writes_enabled: bool,
    bootstrap_sync_active: bool,
) -> None:
    """Handle bootstrap admin alignment when no deployment marker is stored yet."""
    if _bootstrap_admin_password_verifies(secret_password, admin_user.password_hash):
        await _persist_bootstrap_secret_marker(session, admin_user, secret_password)
        return
    # No API path sets password_hash to NULL; treat it as never seeded (e.g. secret absent
    # on first deploy) rather than a deliberate operator password.
    if admin_user.password_hash is None:
        await _maybe_install_bootstrap_password_from_mounted_secret(
            session,
            admin_user,
            secret_password,
            write_enabled=bootstrap_sync_active,
            reason="never_seeded",
        )
        return
    if not _bootstrap_admin_password_hash_is_usable(admin_user.password_hash):
        await _maybe_install_bootstrap_password_from_mounted_secret(
            session,
            admin_user,
            secret_password,
            write_enabled=deployment_writes_enabled,
            reason="malformed_password_hash",
        )
        return
    if realign_writes_enabled:
        await _install_bootstrap_password_from_mounted_secret(
            session,
            admin_user,
            secret_password,
            reason="pre_marker_realign",
        )
        return
    settings = get_settings()
    blocked_by = None
    if settings.bootstrap_admin_realign_from_mounted_secret and not bootstrap_sync_active:
        blocked_by = "bootstrap_admin_sync seeder was not run"
    elif settings.bootstrap_admin_realign_from_mounted_secret and not realign_writes_enabled:
        blocked_by = "APP_BOOTSTRAP_ADMIN_REALIGN_FROM_MOUNTED_SECRET is set but sync did not run"
    elif not settings.bootstrap_admin_auto_resync and not settings.bootstrap_admin_realign_from_mounted_secret:
        blocked_by = "APP_BOOTSTRAP_ADMIN_AUTO_RESYNC and realign are both disabled"
    blocked_detail = f" ({blocked_by})" if blocked_by else ""
    warning_message = (
        "Bootstrap admin password does not match the mounted secret and no deployment "
        "marker is stored; leaving the password unchanged."
        f"{blocked_detail} For one-time realignment after upgrade set "
        "APP_BOOTSTRAP_ADMIN_REALIGN_FROM_MOUNTED_SECRET=true and run "
        "`python -m syntara.seed --only bootstrap_admin_sync`, or use tools/set_admin_password.py "
        "or automation-orchestrator-admin reset-password."
    )
    logger.warning(warning_message, user_id=str(admin_user.id))


async def _resync_bootstrap_admin_with_marker(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
    stored_marker: str,
    *,
    deployment_writes_enabled: bool,
) -> None:
    """Handle bootstrap admin alignment when a deployment marker is already stored."""
    if _bootstrap_secret_marker_matches(secret_password, stored_marker):
        if not stored_marker.startswith(_ARGON2_MARKER_PREFIX):
            await _persist_bootstrap_secret_marker(session, admin_user, secret_password)
        return

    # Legacy HMAC markers become invalid when APP_SECRET_ENCRYPTION_KEY rotates, but the
    # mounted secret (and login hash) may be unchanged — refresh the marker only.
    if _bootstrap_admin_password_verifies(secret_password, admin_user.password_hash):
        await _persist_bootstrap_secret_marker(session, admin_user, secret_password)
        return

    if _mounted_secret_matches_marker_history(secret_password, admin_user):
        if _bootstrap_admin_password_verifies(secret_password, admin_user.password_hash):
            return
        if deployment_writes_enabled:
            await _install_bootstrap_password_from_mounted_secret(
                session,
                admin_user,
                secret_password,
                reason="deployment_secret_rollback",
            )
            return
        logger.warning(
            "Mounted bootstrap secret matches a previously recorded deployment secret but "
            "the stored password does not verify; automatic resync is disabled. Realign with "
            "`python -m syntara.seed --only bootstrap_admin_sync` when APP_BOOTSTRAP_ADMIN_AUTO_RESYNC "
            "is true, or use tools/set_admin_password.py or automation-orchestrator-admin "
            "reset-password.",
            user_id=str(admin_user.id),
        )
        return

    if not deployment_writes_enabled:
        logger.debug(
            "Bootstrap admin password resync skipped — bootstrap_admin_sync was not run "
            "or automatic resync is disabled",
            user_id=str(admin_user.id),
        )
        return

    await _install_bootstrap_password_from_mounted_secret(
        session,
        admin_user,
        secret_password,
        reason="deployment_secret_changed",
    )


async def _maybe_resync_bootstrap_admin_password_from_secret(
    session: AsyncSession,
    admin_user: User,
) -> None:
    """Align bootstrap admin password when the deployment secret changes."""
    secret_password = _read_admin_password_plain()
    if secret_password is None:
        return

    deployment_writes_enabled = _deployment_secret_resync_writes_enabled()
    realign_writes_enabled = _realign_from_mounted_secret_writes_enabled()
    bootstrap_sync_active = _bootstrap_admin_sync_seeder_active()
    stored_marker = _get_bootstrap_secret_fingerprint(admin_user)

    if stored_marker is None:
        await _resync_bootstrap_admin_without_marker(
            session,
            admin_user,
            secret_password,
            deployment_writes_enabled=deployment_writes_enabled,
            realign_writes_enabled=realign_writes_enabled,
            bootstrap_sync_active=bootstrap_sync_active,
        )
        return

    await _resync_bootstrap_admin_with_marker(
        session,
        admin_user,
        secret_password,
        stored_marker,
        deployment_writes_enabled=deployment_writes_enabled,
    )


async def _record_bootstrap_password_resync_security_effects(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
) -> None:
    """Mirror reset-password side effects: revoke sessions, bump token_version, audit."""
    from syntara.audit.context_managers import actor_context  # noqa: PLC0415
    from syntara.audit.dispatcher import AuditEventDispatcher  # noqa: PLC0415
    from syntara.audit.emitter import AuditActorContext  # noqa: PLC0415
    from syntara.auth.audit.account_management import PasswordResetEvent  # noqa: PLC0415
    from syntara.auth.passwords import hash_password  # noqa: PLC0415
    from syntara.auth.session import create_session_store  # noqa: PLC0415
    from syntara.core.models.principal import PrincipalType  # noqa: PLC0415

    store = create_session_store(session)
    revoked_count = await store.revoke_all_for_user(admin_user.id)

    audit_event = PasswordResetEvent(
        actor_username=_SEED_RESET_ACTOR_USERNAME,
        actor_source=_SEED_RESET_ACTOR_SOURCE,
        target_username=admin_user.username,
        sessions_revoked=revoked_count,
    )

    previous_marker = _get_bootstrap_secret_fingerprint(admin_user)
    if previous_marker is not None:
        _append_marker_to_history(admin_user, previous_marker)

    with actor_context(
        actor=AuditActorContext(
            actor_id=None,
            actor_username=_SEED_RESET_ACTOR_USERNAME,
            actor_type=PrincipalType.USER,
        )
    ):
        admin_user.password_hash = hash_password(secret_password)
        _set_bootstrap_secret_fingerprint(admin_user, secret_password)
        await session.flush()
        await store.increment_token_version(admin_user.id)
        try:
            AuditEventDispatcher.dispatch(audit_event, cast("Session", session))
        except Exception:
            logger.exception(
                "Audit dispatch failed for bootstrap admin password resync",
                user_id=str(admin_user.id),
            )


def _keyed_bootstrap_secret_fingerprint(plain: str) -> str:
    """Keyed deployment fingerprint (not an Argon2 password verifier)."""
    from syntara.core.config.base import get_encryption_key  # noqa: PLC0415

    key_material = get_encryption_key().get_secret_value().encode() + _BOOTSTRAP_SECRET_FINGERPRINT_PURPOSE
    return hmac.new(key_material, plain.encode("utf-8"), hashlib.sha256).hexdigest()


def _legacy_bootstrap_secret_fingerprint(plain: str) -> str:
    """Alias for upgrades from earlier keyed-fingerprint naming."""
    return _keyed_bootstrap_secret_fingerprint(plain)


def _is_keyed_bootstrap_secret_fingerprint(stored: str) -> bool:
    if stored.startswith(_ARGON2_MARKER_PREFIX):
        return False
    return len(stored) == _KEYED_FINGERPRINT_HEX_LEN and all(ch in "0123456789abcdef" for ch in stored)


def _is_stored_deployment_marker(entry: str) -> bool:
    return entry.startswith(_ARGON2_MARKER_PREFIX) or _is_keyed_bootstrap_secret_fingerprint(entry)


def _bootstrap_secret_marker(plain: str) -> str:
    """Return the canonical Argon2id marker for the mounted bootstrap secret."""
    from syntara.auth.passwords import hash_password  # noqa: PLC0415

    return hash_password(plain)


def _bootstrap_secret_marker_matches(plain: str, stored: str) -> bool:
    """Return whether *stored* matches the current mounted bootstrap secret."""
    if stored.startswith(_ARGON2_MARKER_PREFIX):
        return _bootstrap_admin_password_verifies(plain, stored)
    if _is_keyed_bootstrap_secret_fingerprint(stored):
        return hmac.compare_digest(stored, _keyed_bootstrap_secret_fingerprint(plain))
    return False


def _get_bootstrap_secret_fingerprint(admin_user: User) -> str | None:
    """Read the fingerprint of the secret that last seeded the bootstrap admin."""
    value = admin_user.preferences.get(_BOOTSTRAP_SECRET_FINGERPRINT_PREF)
    return value if isinstance(value, str) else None


def _set_bootstrap_secret_fingerprint(admin_user: User, secret_password: str) -> None:
    """Persist which deployment secret last aligned the bootstrap admin password."""
    admin_user.preferences = {
        **admin_user.preferences,
        _BOOTSTRAP_SECRET_FINGERPRINT_PREF: _bootstrap_secret_marker(secret_password),
    }


async def _persist_bootstrap_secret_marker(
    session: AsyncSession,
    admin_user: User,
    secret_password: str,
) -> None:
    """Write the deployment-secret marker under the bootstrap-seed audit actor."""
    from syntara.audit.context_managers import actor_context  # noqa: PLC0415
    from syntara.audit.emitter import AuditActorContext  # noqa: PLC0415
    from syntara.core.models.principal import PrincipalType  # noqa: PLC0415

    with actor_context(
        actor=AuditActorContext(
            actor_id=None,
            actor_username=_SEED_RESET_ACTOR_USERNAME,
            actor_type=PrincipalType.USER,
        )
    ):
        _set_bootstrap_secret_fingerprint(admin_user, secret_password)
        await session.flush()


def _get_bootstrap_secret_markers_history(admin_user: User) -> list[str]:
    """Return prior deployment fingerprints retained for rollback detection."""
    raw = admin_user.preferences.get(_BOOTSTRAP_SECRET_MARKERS_HISTORY_PREF)
    if not isinstance(raw, list):
        return []
    return [entry for entry in raw if isinstance(entry, str) and _is_stored_deployment_marker(entry)]


def _append_marker_to_history(admin_user: User, marker: str) -> None:
    """Remember a superseded deployment-secret marker (bounded list)."""
    if not _is_stored_deployment_marker(marker):
        return
    history = _get_bootstrap_secret_markers_history(admin_user)
    if marker in history:
        return
    trimmed = [*history, marker][-_MAX_BOOTSTRAP_SECRET_MARKERS_HISTORY:]
    admin_user.preferences = {
        **admin_user.preferences,
        _BOOTSTRAP_SECRET_MARKERS_HISTORY_PREF: trimmed,
    }


def _mounted_secret_matches_marker_history(secret_password: str, admin_user: User) -> bool:
    """Return True when the mounted secret reverts to a previously recorded deployment."""
    return any(
        _bootstrap_secret_marker_matches(secret_password, marker)
        for marker in _get_bootstrap_secret_markers_history(admin_user)
    )


def _bootstrap_admin_secret_complexity_ok(password: str) -> bool:
    from syntara.auth.passwords import validate_password_complexity  # noqa: PLC0415

    try:
        validate_password_complexity(password)
    except ValueError:
        return False
    return True


def _bootstrap_admin_password_verifies(plain: str, stored_hash: str | None) -> bool:
    """Return whether *stored_hash* matches the bootstrap secret plaintext."""
    if stored_hash is None:
        return False
    from argon2.exceptions import InvalidHashError, VerificationError  # noqa: PLC0415

    from syntara.auth.passwords import verify_password  # noqa: PLC0415

    try:
        return verify_password(plain, stored_hash)
    except (InvalidHashError, VerificationError):
        return False


def _bootstrap_admin_password_hash_is_usable(stored_hash: str | None) -> bool:
    """Return whether *stored_hash* is a well-formed Argon2 digest suitable for login."""
    if stored_hash is None:
        return False
    from argon2 import PasswordHasher  # noqa: PLC0415
    from argon2.exceptions import InvalidHashError  # noqa: PLC0415

    try:
        PasswordHasher().check_needs_rehash(stored_hash)
    except InvalidHashError:
        return False
    return True


def _admin_password_file_for_read(path: Path, configured_path: str) -> Path | None:  # noqa: PLR0911
    """Return the regular file to read for the configured admin password path.

    Kubernetes and similar secret mounts expose each key as a symlink into a
    ``..data`` directory. Resolve when the configured path is a symlink,
    but reject targets that escape the mount directory (path traversal).
    """
    if not path.exists():
        logger.warning("Admin password file not found", path=configured_path)
        return None
    try:
        file_stat = os.lstat(path)
    except OSError:
        logger.warning(_ADMIN_PASSWORD_FILE_NOT_READABLE_LOG, path=configured_path)
        return None

    read_path = path
    if stat.S_ISLNK(file_stat.st_mode):
        try:
            read_path = path.resolve(strict=True)
        except OSError:
            logger.warning("Admin password symlink target is not readable", path=configured_path)
            return None
        anchor = path.parent.resolve()
        if not read_path.is_relative_to(anchor):
            logger.warning(
                "Admin password symlink resolves outside the mount directory",
                path=configured_path,
            )
            return None
        try:
            target_stat = os.lstat(read_path)
        except OSError:
            logger.warning(_ADMIN_PASSWORD_FILE_NOT_READABLE_LOG, path=configured_path)
            return None
        if not stat.S_ISREG(target_stat.st_mode):
            logger.warning(
                "Admin password path must resolve to a regular file",
                path=configured_path,
            )
            return None
    elif not stat.S_ISREG(file_stat.st_mode):
        logger.warning(
            "Admin password path must be a regular file",
            path=configured_path,
        )
        return None

    return read_path


def _read_admin_password_plain() -> str | None:
    """Read the bootstrap admin password from the configured file.

    Returns ``None`` (with a warning) if the path is not configured or the
    file is empty, so that the application can still start without a
    password file — the admin user just won't be able to log in locally.
    """
    settings = get_settings()
    password_path = settings.admin_password_path
    if not password_path:
        logger.warning(
            "APP_ADMIN_PASSWORD_PATH not set — admin user will have no password. "
            "Run 'make secrets-generate' to create one."
        )
        return None

    path = Path(password_path)
    read_path = _admin_password_file_for_read(path, password_path)
    if read_path is None:
        return None

    try:
        password = read_path.read_text().strip()
    except (OSError, UnicodeDecodeError):
        logger.warning(_ADMIN_PASSWORD_FILE_NOT_READABLE_LOG, path=password_path)
        return None
    if not password:
        logger.warning("Admin password file is empty", path=password_path)
        return None

    from syntara.auth.passwords import validate_password_complexity  # noqa: PLC0415

    try:
        validate_password_complexity(password)
    except ValueError:
        logger.warning(
            "Admin password does not meet complexity requirements"
            " — consider updating it via 'orchestrator-admin reset-password'",
            path=password_path,
        )

    return password


def _read_admin_password_hash() -> str | None:
    """Return an Argon2 hash of the configured bootstrap admin password."""
    from syntara.auth.passwords import hash_password  # noqa: PLC0415

    password = _read_admin_password_plain()
    if password is None:
        return None
    return hash_password(password)

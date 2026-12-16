"""normalize stored usernames

Revision ID: fc4105c655ef
Revises: 51b91cffe64c
Create Date: 2026-12-04 00:00:00.000000

Login and the user write paths compare usernames in normalized form (NFKC,
invisible characters removed, lowercased, NFKC again, surrounding whitespace
trimmed and inner whitespace collapsed). A row stored in any other form before
that change could no longer sign in with a password, so this migration
rewrites every stored username into normalized form.

When the normalized name is already taken, by a row that was already
normalized or by an older row rewritten here, the row is renamed to
"<name>-<first 8 hex digits of its id>". It stays reachable, and a planted
lookalike such as "admin<zero-width space>" no longer renders as the real
account. Rows are processed oldest first, so the oldest one keeps the plain
name. A name with nothing visible left becomes "user-<id prefix>".

The normalization below is a frozen copy of
syntara.core.lib.sanitization.normalize_username as of this revision, so
later changes to that function cannot change what this migration does.

Downgrade does nothing: the original values are not kept. Normalized names
are lowercase, so releases that only lowercase on lookup still find them.
"""

import unicodedata
from collections.abc import Sequence
from uuid import UUID

import sqlalchemy as sa
import structlog
from alembic import op

revision: str = "fc4105c655ef"
down_revision: str | Sequence[str] | None = "51b91cffe64c"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

logger = structlog.stdlib.get_logger(__name__)

_NAME_MAX_LENGTH = 255

# Frozen copy of the removal set in syntara.core.lib.sanitization: categories
# Cc and Cf, the other Unicode default-ignorable code points, and symbols that
# draw as blank space.
_INVISIBLE_CODE_POINT_RANGES: tuple[tuple[int, int], ...] = (
    (0x034F, 0x034F),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x2065, 0x2065),
    (0x2800, 0x2800),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFF8),
    (0x1D159, 0x1D159),
    (0xE0000, 0xE0FFF),
)


def _is_invisible(ch: str) -> bool:
    if unicodedata.category(ch) in {"Cc", "Cf"}:
        return True
    code_point = ord(ch)
    return any(lo <= code_point <= hi for lo, hi in _INVISIBLE_CODE_POINT_RANGES)


def _normalize(value: str) -> str:
    composed = unicodedata.normalize("NFKC", value)
    visible = "".join(ch for ch in composed if not _is_invisible(ch))
    recomposed = unicodedata.normalize("NFKC", visible.lower())
    return " ".join(recomposed.split())


def _with_id_suffix(base: str, user_id: UUID) -> str:
    """Return a normalized "<base>-<id prefix>" name that fits the column."""
    suffix = f"-{user_id.hex[:8]}"
    if not base:
        return f"user{suffix}"
    # Shortening can leave trailing whitespace or a split pair, so normalize
    # the stem again after cutting it.
    stem = _normalize(base[: _NAME_MAX_LENGTH - len(suffix)])
    return f"{stem}{suffix}" if stem else f"user{suffix}"


def normalize_stored_usernames(bind: sa.Connection) -> list[tuple[UUID, str]]:
    """Rewrite every stored username into normalized form.

    Returns the ``(user id, new username)`` pairs that were changed. Running it
    again changes nothing.
    """
    rows = bind.execute(sa.text("SELECT id, username FROM users ORDER BY created_at, id")).all()

    # Names that stay as they are can never be handed to another row.
    taken = {username for _, username in rows if _normalize(username) == username}

    renamed: list[tuple[UUID, str]] = []
    for user_id, username in rows:
        normalized = _normalize(username)
        if normalized == username:
            continue
        target = normalized
        if not target or target in taken or len(target) > _NAME_MAX_LENGTH:
            target = _with_id_suffix(normalized, user_id)
        if target in taken:
            # The id prefix is already in use by another row: fall back to the
            # full id, which is unique.
            target = f"user-{user_id.hex}"
        taken.add(target)
        renamed.append((user_id, target))

    # CUSTOM: Data rewrite, no schema change. Every target is in normalized
    # form and every current value being replaced is not, so no update can
    # collide with a value still held by a row that is rewritten later.
    for user_id, target in renamed:
        bind.execute(
            sa.text("UPDATE users SET username = :username, updated_at = now() WHERE id = :id"),
            {"username": target, "id": user_id},
        )
    # END CUSTOM

    if renamed:
        logger.warning(
            "Normalized %d stored username(s); accounts renamed (id -> new username): %s",
            len(renamed),
            ", ".join(f"{user_id} -> {target!r}" for user_id, target in renamed),
        )
    return renamed


def upgrade() -> None:
    """Rewrite stored usernames into the normalized form login compares against."""
    normalize_stored_usernames(op.get_bind())


def downgrade() -> None:
    """Leave usernames as they are: the original values are not kept."""

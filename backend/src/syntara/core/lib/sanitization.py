"""Shared string sanitization utilities."""

from __future__ import annotations

import re
import unicodedata

_CONTROL_CHAR_TABLE = str.maketrans("", "", "".join(chr(c) for c in (*range(0x20), 0x7F)))
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

# Patterns that allow specific whitespace characters through.
# Used by credential field validation where tabs and newlines are acceptable.
# Single-line: allow horizontal tab (0x09) only.
CONTROL_CHAR_SINGLELINE_RE = re.compile(r"[\x00-\x08\x0a-\x1f\x7f]")
# Multiline: allow horizontal tab (0x09), line feed (0x0a), carriage return (0x0d).
CONTROL_CHAR_MULTILINE_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def strip_control_chars(value: str) -> str:
    """Remove ASCII control characters (0x00-0x1F, 0x7F) from a string."""
    return value.translate(_CONTROL_CHAR_TABLE)


def has_control_chars(value: str) -> bool:
    """Return True if the string contains any ASCII control characters."""
    return _CONTROL_CHAR_RE.search(value) is not None


_NAMED_ESCAPES: dict[int, str] = {
    0x09: "\\t",
    0x0A: "\\n",
    0x0D: "\\r",
}


def escape_control_chars(value: str) -> str:
    r"""Replace ASCII control characters with their Unicode escape representation.

    For example, a newline becomes ``\n``, a null byte becomes ``\x00``.
    This preserves information for logging and diagnostics rather than
    silently discarding characters.
    """

    def _replace(m: re.Match[str]) -> str:
        cp = ord(m.group())
        return _NAMED_ESCAPES.get(cp, f"\\x{cp:02x}")

    return _CONTROL_CHAR_RE.sub(_replace, value)


# Code points that render as nothing (or as blank space) and can be abused to
# forge lookalike identifiers (e.g. "admin<zero-width space>" rendering as
# "admin" while comparing as a distinct value). The Unicode general categories
# Cc (control) and Cf (format: zero-width space, bidi marks, soft hyphen, tag
# characters) are handled by category in _is_invisible. These ranges cover
# the remaining Unicode default-ignorable code points, which belong to other
# categories (variation selectors, Hangul fillers, reserved ignorable code
# points), plus symbols that are not default-ignorable but draw as blank
# space (Braille pattern blank, musical null notehead).
_INVISIBLE_CODE_POINT_RANGES: tuple[tuple[int, int], ...] = (
    (0x034F, 0x034F),  # combining grapheme joiner
    (0x115F, 0x1160),  # Hangul choseong/jungseong fillers
    (0x17B4, 0x17B5),  # Khmer vowel inherent AQ/AA
    (0x180B, 0x180F),  # Mongolian free variation selectors 1-4
    (0x2065, 0x2065),  # reserved, default-ignorable
    (0x2800, 0x2800),  # Braille pattern blank
    (0x3164, 0x3164),  # Hangul filler
    (0xFE00, 0xFE0F),  # variation selectors 1-16
    (0xFFA0, 0xFFA0),  # halfwidth Hangul filler
    (0xFFF0, 0xFFF8),  # reserved, default-ignorable
    (0x1D159, 0x1D159),  # musical null notehead
    (0xE0000, 0xE0FFF),  # tag characters, variation selectors supplement, reserved
)


def _is_invisible(ch: str) -> bool:
    """Return True for control, format, default-ignorable, and blank-drawing characters."""
    if unicodedata.category(ch) in {"Cc", "Cf"}:
        return True
    code_point = ord(ch)
    return any(lo <= code_point <= hi for lo, hi in _INVISIBLE_CODE_POINT_RANGES)


def normalize_username(value: str) -> str:
    """Return the form a username is stored and compared in.

    Steps, in order:

    1. Unicode NFKC, so compatibility forms fold to their plain letters
       (fullwidth and mathematical letters, ligatures, no-break spaces) and
       decomposed accents compose.
    2. Remove invisible characters (controls, zero-width characters, bidi
       marks, soft hyphens, variation selectors, the other Unicode
       default-ignorable code points, and symbols that draw as blank space).
    3. Lowercase.
    4. NFKC again, because removal and lowercasing can leave a base letter
       and a combining mark next to each other that the first pass could not
       compose.
    5. Trim the ends and collapse inner whitespace runs to one space.

    A username padded with whitespace or invisible characters, or written in
    compatibility forms, therefore compares equal to the plain name and cannot
    be stored as a separate account. Homoglyphs from other scripts (e.g.
    Cyrillic letters shaped like Latin ones) are not folded.

    Applying it again changes nothing, so the write path (which normalizes in
    the request validator and again in the service) and login (which
    normalizes once) agree on the value.

    May return an empty string when nothing visible remains, and lowercasing
    or NFKC can make the value longer than the input. Callers that store the
    result must check both. Callers must also bound the input length: the
    scan is per character.
    """
    composed = unicodedata.normalize("NFKC", value)
    visible = "".join(ch for ch in composed if not _is_invisible(ch))
    recomposed = unicodedata.normalize("NFKC", visible.lower())
    return " ".join(recomposed.split())

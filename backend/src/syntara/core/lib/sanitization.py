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


# Code points that render as nothing (or as blank space) in common fonts and
# can be abused to forge lookalike identifiers (e.g. a username that renders
# as "admin" while sorting as a distinct value). The Unicode general
# categories Cc (control) and Cf (format: zero-width space, bidi marks, soft
# hyphen, tag characters) are handled by category in _is_invisible; these
# ranges cover the remaining Unicode default-ignorable code points that
# belong to other categories (variation selectors, Hangul fillers, reserved
# ignorable code points) plus blank-glyph characters that are not
# default-ignorable at all (Braille pattern blank, musical null notehead).
_INVISIBLE_CODE_POINT_RANGES: tuple[tuple[int, int], ...] = (
    (0x034F, 0x034F),  # combining grapheme joiner
    (0x115F, 0x1160),  # Hangul choseong/jungseong fillers
    (0x17B4, 0x17B5),  # Khmer vowel inherent AQ/AA
    (0x180B, 0x180F),  # Mongolian free variation selectors 1-4
    (0x2065, 0x2065),  # reserved, default-ignorable
    (0x3164, 0x3164),  # Hangul filler (blank glyph in CJK fonts)
    (0x2800, 0x2800),  # Braille pattern blank
    (0xFE00, 0xFE0F),  # variation selectors 1-16
    (0xFFA0, 0xFFA0),  # halfwidth Hangul filler
    (0xFFF0, 0xFFF8),  # reserved, default-ignorable
    (0x1D159, 0x1D159),  # musical null notehead (blank glyph)
    (0xE0000, 0xE0FFF),  # tag characters, variation selectors supplement, reserved
)


def _is_invisible(ch: str) -> bool:
    """Return True for control, format, default-ignorable, and blank-glyph characters."""
    if unicodedata.category(ch) in {"Cc", "Cf"}:
        return True
    code_point = ord(ch)
    return any(lo <= code_point <= hi for lo, hi in _INVISIBLE_CODE_POINT_RANGES)


def normalize_username(value: str) -> str:
    """Normalize a username so its rendered form is what gets stored.

    Applies Unicode NFKC first, so compatibility look-alikes fold to their
    plain forms: fullwidth and mathematical alphanumerics become ASCII,
    ligatures split, decomposed accents compose, and no-break and
    compatibility spaces become plain spaces. Then removes invisible
    characters (ASCII and C1 controls, zero-width characters, bidi marks,
    soft hyphens, variation selectors, Hangul fillers, reserved ignorable
    and blank-glyph code points) and collapses whitespace runs to single
    spaces, trimming the ends. Two usernames that render the same therefore
    normalize to the same value, so uniqueness checks cannot be bypassed
    with padding, invisible characters, or compatibility forms.
    Case-folding is left to callers.

    May return an empty string when nothing visible remains; callers that
    require a non-empty username must reject that result. Callers must also
    bound the input length: the scan is per character.
    """
    composed = unicodedata.normalize("NFKC", value)
    stripped = "".join(ch for ch in composed if not _is_invisible(ch))
    return " ".join(stripped.split())

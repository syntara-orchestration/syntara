"""Unit tests for shared sanitization utilities."""

import unicodedata

from syntara.core.lib.sanitization import (
    _INVISIBLE_CODE_POINT_RANGES,
    escape_control_chars,
    has_control_chars,
    normalize_username,
    strip_control_chars,
)


class TestStripControlChars:
    """Tests for strip_control_chars function."""

    def test_normal_string_unchanged(self) -> None:
        assert strip_control_chars("hello world") == "hello world"

    def test_strips_newline(self) -> None:
        assert strip_control_chars("user\n@example.com") == "user@example.com"

    def test_strips_carriage_return(self) -> None:
        assert strip_control_chars("user\r@example.com") == "user@example.com"

    def test_strips_crlf(self) -> None:
        assert strip_control_chars("user\r\n@example.com") == "user@example.com"

    def test_strips_null_byte(self) -> None:
        assert strip_control_chars("user\x00name") == "username"

    def test_strips_tab(self) -> None:
        assert strip_control_chars("user\tname") == "username"

    def test_strips_del_character(self) -> None:
        assert strip_control_chars("user\x7fname") == "username"

    def test_strips_mixed_control_chars(self) -> None:
        assert strip_control_chars("a\nb\rc\td\x00e") == "abcde"

    def test_empty_string(self) -> None:
        assert strip_control_chars("") == ""

    def test_only_control_chars_returns_empty(self) -> None:
        assert strip_control_chars("\n\r\t\x00") == ""

    def test_preserves_non_ascii_unicode(self) -> None:
        assert strip_control_chars("José García") == "José García"

    def test_preserves_cjk_characters(self) -> None:
        assert strip_control_chars("用户名") == "用户名"

    def test_strips_trailing_newline(self) -> None:
        assert strip_control_chars("user17\n") == "user17"

    def test_preserves_space(self) -> None:
        assert strip_control_chars("Test User") == "Test User"


class TestHasControlChars:
    """Tests for has_control_chars function."""

    def test_clean_string(self) -> None:
        assert has_control_chars("hello world") is False

    def test_empty_string(self) -> None:
        assert has_control_chars("") is False

    def test_detects_newline(self) -> None:
        assert has_control_chars("user\n") is True

    def test_detects_null_byte(self) -> None:
        assert has_control_chars("user\x00name") is True

    def test_detects_tab(self) -> None:
        assert has_control_chars("user\tname") is True

    def test_detects_del(self) -> None:
        assert has_control_chars("user\x7fname") is True

    def test_preserves_non_ascii_unicode(self) -> None:
        assert has_control_chars("José García") is False

    def test_space_is_not_control(self) -> None:
        assert has_control_chars("Test User") is False


class TestEscapeControlChars:
    """Tests for escape_control_chars function."""

    def test_normal_string_unchanged(self) -> None:
        assert escape_control_chars("hello world") == "hello world"

    def test_escapes_newline(self) -> None:
        assert escape_control_chars("user\n@example.com") == "user\\n@example.com"

    def test_escapes_carriage_return(self) -> None:
        assert escape_control_chars("user\r@example.com") == "user\\r@example.com"

    def test_escapes_tab(self) -> None:
        assert escape_control_chars("user\tname") == "user\\tname"

    def test_escapes_null_byte(self) -> None:
        assert escape_control_chars("user\x00name") == "user\\x00name"

    def test_escapes_del_character(self) -> None:
        assert escape_control_chars("user\x7fname") == "user\\x7fname"

    def test_escapes_mixed_control_chars(self) -> None:
        assert escape_control_chars("a\nb\rc\td\x00e") == "a\\nb\\rc\\td\\x00e"

    def test_empty_string(self) -> None:
        assert escape_control_chars("") == ""

    def test_only_control_chars(self) -> None:
        assert escape_control_chars("\n\r\t\x00") == "\\n\\r\\t\\x00"

    def test_preserves_non_ascii_unicode(self) -> None:
        assert escape_control_chars("José García") == "José García"

    def test_preserves_cjk_characters(self) -> None:
        assert escape_control_chars("用户名") == "用户名"

    def test_preserves_space(self) -> None:
        assert escape_control_chars("Test User") == "Test User"

    def test_escapes_low_control_chars(self) -> None:
        assert escape_control_chars("a\x01b\x02c") == "a\\x01b\\x02c"


class TestNormalizeUsername:
    """Tests for normalize_username (NFKC + invisible-character removal + lowercase + trim).

    Guards against lookalike usernames: a name that renders as ``admin``
    must normalize to ``admin`` so uniqueness checks catch it.
    """

    def test_plain_username_unchanged(self) -> None:
        assert normalize_username("hello.world-1_2") == "hello.world-1_2"

    def test_trims_leading_and_trailing_spaces(self) -> None:
        assert normalize_username("  admin ") == "admin"

    def test_trims_unicode_whitespace(self) -> None:
        # NBSP (U+00A0), em space (U+2003), ideographic space (U+3000)
        assert normalize_username("\u00a0admin\u2003") == "admin"
        assert normalize_username("\u3000admin") == "admin"

    def test_removes_trailing_zero_width_space(self) -> None:
        assert normalize_username("admin\u200b") == "admin"

    def test_removes_inner_zero_width_space(self) -> None:
        assert normalize_username("ad" + "\u200b" + "min") == "admin"

    def test_removes_zero_width_non_joiner_and_joiner(self) -> None:
        assert normalize_username("a\u200cb\u200dc") == "abc"

    def test_removes_word_joiner_and_bom(self) -> None:
        assert normalize_username("\u2060admin\ufeff") == "admin"

    def test_removes_soft_hyphen(self) -> None:
        assert normalize_username("admin" + "\u00ad") == "admin"
        assert normalize_username("ad" + "\u00ad" + "min") == "admin"

    def test_removes_variation_selectors(self) -> None:
        assert normalize_username("admin\ufe0f") == "admin"
        assert normalize_username("ad" + "\U000e0100" + "min") == "admin"

    def test_removes_bidi_controls(self) -> None:
        # LRM (U+200E), left-to-right embedding (U+202A), RLM (U+200F)
        assert normalize_username("\u200eadmin\u202a") == "admin"
        assert normalize_username("ad" + "\u200f" + "min") == "admin"

    def test_removes_ascii_control_characters(self) -> None:
        assert normalize_username("ad\x01min\t") == "admin"
        assert normalize_username("admin\n") == "admin"

    def test_removes_mongolian_free_variation_selectors(self) -> None:
        # FVS1 (U+180B) through FVS4 (U+180F)
        assert normalize_username("ad" + "\u180b" + "min") == "admin"
        assert normalize_username("ad" + "\u180f" + "min") == "admin"

    def test_removes_hangul_filler(self) -> None:
        # U+3164 renders as a blank in CJK fonts, a classic invisible-name trick
        assert normalize_username("admin\u3164") == "admin"
        assert normalize_username("ad" + "\u3164" + "min") == "admin"

    def test_removes_reserved_ignorable_code_points(self) -> None:
        # U+2065 and the U+E0000..U+E0FFF tag block are unassigned but
        # default-ignorable, and shaping engines hide them entirely
        assert normalize_username("ad" + "\u2065" + "min") == "admin"
        assert normalize_username("ad" + "\U000e0080" + "min") == "admin"
        assert normalize_username("ad" + "\U000e01f0" + "min") == "admin"
        assert normalize_username("ad" + "\U000e0041" + "min") == "admin"

    def test_preserves_inner_spaces(self) -> None:
        assert normalize_username("john doe") == "john doe"

    def test_preserves_visible_combining_marks(self) -> None:
        # x + combining tilde overlay has no precomposed form and renders
        # visibly, so it must survive normalization unchanged
        assert normalize_username("x\u0334") == "x\u0334"

    def test_whitespace_only_returns_empty(self) -> None:
        assert normalize_username("   ") == ""

    def test_invisible_only_returns_empty(self) -> None:
        assert normalize_username("\u200b\u200b") == ""
        assert normalize_username("\u200b \ufeff") == ""
        assert normalize_username("\u3164\u3164") == ""

    def test_mixed_padding_and_invisible(self) -> None:
        assert normalize_username(" " + "\u200b" + " admin " + "\u2060") == "admin"

    def test_empty_string_returns_empty(self) -> None:
        assert normalize_username("") == ""

    def test_lowercases(self) -> None:
        assert normalize_username(" Admin ") == "admin"

    def test_preserves_letters_digits_and_unicode(self) -> None:
        assert normalize_username("jos\u00e9_garc\u00eda-\u7528\u623742") == "jos\u00e9_garc\u00eda-\u7528\u623742"

    def test_removes_blank_drawing_symbols(self) -> None:
        # Braille pattern blank (U+2800) and musical null notehead (U+1D159)
        # draw as blank space but are not default-ignorable
        assert normalize_username("admin\u2800") == "admin"
        assert normalize_username("admin\U0001d159") == "admin"

    def test_nfkc_folds_mathematical_letters(self) -> None:
        assert normalize_username("\U0001d5ba\U0001d5bd\U0001d5c6\U0001d5c2\U0001d5c7") == "admin"

    def test_nfkc_folds_fullwidth_letters(self) -> None:
        assert normalize_username("\uff21\uff44\uff4d\uff49\uff4e") == "admin"

    def test_nfkc_folds_ligatures(self) -> None:
        assert normalize_username("\ufb01le") == "file"

    def test_nfkc_composes_decomposed_accents(self) -> None:
        assert normalize_username("jose\u0301") == "jos\u00e9"

    def test_recomposes_across_removed_invisible_character(self) -> None:
        # A zero-width character between a letter and a combining mark keeps
        # the first NFKC pass from composing them, so a second pass is needed
        assert normalize_username("e\u200b\u0301") == "\u00e9"

    def test_nfkc_folds_inner_no_break_space(self) -> None:
        assert normalize_username("john\u00a0smith") == "john smith"

    def test_collapses_inner_whitespace_runs(self) -> None:
        assert normalize_username("john  smith") == "john smith"

    def test_second_pass_changes_nothing(self) -> None:
        """normalize(normalize(x)) == normalize(x) for every assigned code point.

        Login normalizes once and the write path normalizes in the validator
        and again in the service, so both must agree on the stored value.
        """
        in_ranges = {cp for lo, hi in _INVISIBLE_CODE_POINT_RANGES for cp in range(lo, hi + 1)}
        for cp in range(0x110000):
            ch = chr(cp)
            # Unassigned code points are left alone by NFKC and lowercasing, so
            # only the ones in the removal ranges can affect the result
            if unicodedata.category(ch) == "Cn" and cp not in in_ranges:
                continue
            # The last three shapes put a zero-width character or a case change
            # between a letter and a combining mark, which is where removal and
            # lowercasing can leave a pair that a second pass would compose
            for value in (
                "a" + ch + "b",
                ch + " A",
                " " + ch,
                "e\u200b" + ch,
                ch + "\u200b\u0301",
                ch.upper() + "\u0301",
            ):
                once = normalize_username(value)
                assert normalize_username(once) == once, f"U+{cp:04X}"

    def test_removes_all_control_and_format_code_points(self) -> None:
        """Every Cc/Cf code point in this Python's Unicode data is removed.

        Doubles as a drift canary: if a future Unicode version adds a new
        format character, this fails until the removal set is updated.
        """
        for cp in range(0x110000):
            ch = chr(cp)
            if unicodedata.category(ch) in {"Cc", "Cf"}:
                assert normalize_username("a" + ch + "b") == "ab", f"U+{cp:04X}"

    def test_removes_all_declared_range_code_points(self) -> None:
        """Every code point in the declared invisible ranges is removed."""
        for lo, hi in _INVISIBLE_CODE_POINT_RANGES:
            for cp in range(lo, hi + 1):
                assert normalize_username("a" + chr(cp) + "b") == "ab", f"U+{cp:04X}"

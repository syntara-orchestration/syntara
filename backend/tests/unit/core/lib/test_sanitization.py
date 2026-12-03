"""Unit tests for shared sanitization utilities."""

from syntara.core.lib.sanitization import (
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
    """Tests for normalize_username (invisible-character removal + trim).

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
        assert normalize_username("admin️") == "admin"
        assert normalize_username("ad" + "\U000e0100" + "min") == "admin"

    def test_removes_bidi_controls(self) -> None:
        # LRM (U+200E), left-to-right embedding (U+202A), RLM (U+200F)
        assert normalize_username("\u200eadmin\u202a") == "admin"
        assert normalize_username("ad" + "\u200f" + "min") == "admin"

    def test_removes_ascii_control_characters(self) -> None:
        assert normalize_username("ad\x01min\t") == "admin"
        assert normalize_username("admin\n") == "admin"

    def test_removes_mongolian_free_variation_selectors(self) -> None:
        assert normalize_username("ad" + "᠋" + "min") == "admin"

    def test_preserves_inner_spaces(self) -> None:
        assert normalize_username("john doe") == "john doe"

    def test_preserves_letters_digits_and_unicode(self) -> None:
        assert normalize_username("José_García-用户42") == "José_García-用户42"

    def test_preserves_visible_combining_marks(self) -> None:
        # e + combining acute accent renders visibly and must be kept
        assert normalize_username("josé") == "josé"

    def test_whitespace_only_returns_empty(self) -> None:
        assert normalize_username("   ") == ""

    def test_invisible_only_returns_empty(self) -> None:
        assert normalize_username("\u200b\u200b") == ""
        assert normalize_username("\u200b \ufeff") == ""

    def test_mixed_padding_and_invisible(self) -> None:
        assert normalize_username(" " + "\u200b" + " admin " + "\u2060") == "admin"

    def test_empty_string_returns_empty(self) -> None:
        assert normalize_username("") == ""

    def test_idempotent(self) -> None:
        once = normalize_username(" ad" + "\u200b" + "min ")
        assert normalize_username(once) == once

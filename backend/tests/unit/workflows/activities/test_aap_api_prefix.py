"""Tests for the configurable AAP controller API prefix.

Controller calls are built as ``{base_url}{prefix}/{resource}/``. The default
prefix is the path a platform gateway serves the controller under. A
deployment that exposes the controller API directly publishes the same
resources under a different prefix, so the prefix has to be configurable.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from syntara.core.config.base import get_settings
from syntara.workflow_runtime.engines.temporal.activities.aap_common import aap_api_prefix

if TYPE_CHECKING:
    from collections.abc import Generator


@pytest.fixture(autouse=True)
def clear_settings_cache() -> Generator[None, None, None]:
    """Settings are cached, so an env change must not leak between tests."""
    get_settings.cache_clear()
    yield
    get_settings.cache_clear()


def test_default_prefix_is_the_gateway_path() -> None:
    """With nothing configured, the prefix is unchanged from before."""
    assert aap_api_prefix() == "/api/controller/v2"


def test_configured_prefix_is_used(monkeypatch: pytest.MonkeyPatch) -> None:
    """APP_AAP_API_PREFIX replaces the default."""
    monkeypatch.setenv("APP_AAP_API_PREFIX", "/api/v2")

    assert aap_api_prefix() == "/api/v2"


def test_trailing_slash_is_stripped(monkeypatch: pytest.MonkeyPatch) -> None:
    """Callers append '/resource/', so a trailing slash would double up."""
    monkeypatch.setenv("APP_AAP_API_PREFIX", "/api/v2/")

    assert aap_api_prefix() == "/api/v2"

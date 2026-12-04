"""Shared Execution Plane Settings patch for unit and integration tests."""

from __future__ import annotations

from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, Protocol, cast
from unittest.mock import patch

from pydantic import AnyUrl

if TYPE_CHECKING:
    from syntara.core.config.base import Settings

_patch_stack: list[ExitStack] = []


class _CachedSettings(Protocol):
    def __call__(self) -> Settings: ...

    def cache_clear(self) -> None: ...

    def cache_info(self) -> object: ...


class _PatchedGetSettings:
    """Callable ``get_settings`` replacement with cache-control methods."""

    def __init__(
        self,
        original_get_settings: _CachedSettings,
        tls_path: Path,
        cert_path: Path,
        key_path: Path,
    ) -> None:
        self._original_get_settings = original_get_settings
        self._tls_path = tls_path
        self._cert_path = cert_path
        self._key_path = key_path

    def __call__(self) -> Settings:
        settings = self._original_get_settings()
        settings.ep_api_url = AnyUrl("https://execution-plane-api:8443")
        settings.s2s_tls_enabled = True
        settings.s2s_tls_ca_cert_path = str(self._tls_path / "ca.pem")
        settings.s2s_tls_cert_path = str(self._cert_path)
        settings.s2s_tls_key_path = str(self._key_path)
        return settings

    def cache_clear(self) -> None:
        self._original_get_settings.cache_clear()

    def cache_info(self) -> object:
        return self._original_get_settings.cache_info()


def start_execution_plane_settings_patch() -> None:
    """Patch ``get_settings`` without leaking TLS values into the environment."""
    if _patch_stack:
        return

    from syntara.core.config.base import get_settings
    from syntara.core.tls.certs import generate_ca, generate_service_cert

    stack = ExitStack()
    tls_directory = stack.enter_context(TemporaryDirectory(prefix="syntara-test-tls-"))
    tls_path = Path(tls_directory)
    ca_key, ca_cert = generate_ca(tls_path)
    cert_path, key_path = generate_service_cert(tls_path, ca_key, ca_cert)
    patched_get_settings = _PatchedGetSettings(
        original_get_settings=cast("_CachedSettings", get_settings),
        tls_path=tls_path,
        cert_path=cert_path,
        key_path=key_path,
    )
    stack.callback(patched_get_settings.cache_clear)
    stack.enter_context(patch("syntara.core.config.base.get_settings", new=patched_get_settings))
    _patch_stack.append(stack)


def stop_execution_plane_settings_patch() -> None:
    """Remove the Settings patch and temporary TLS material."""
    if _patch_stack:
        _patch_stack.pop().close()

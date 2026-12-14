"""Tests for response size limits."""

import pytest

from syntara.agent_orchestrator.utils import response_size


@pytest.mark.asyncio
async def test_max_response_bytes_uses_default_without_runtime_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def get_uninitialized_settings() -> object:
        raise RuntimeError

    monkeypatch.setattr(response_size, "get_runtime_settings", get_uninitialized_settings)

    assert await response_size.get_max_agent_response_bytes() == response_size.DEFAULT_MAX_AGENT_RESPONSE_BYTES

"""Loopback HTTP policy tests for integration configuration models."""

import pytest
from pydantic import ValidationError

from syntara.integrations.models.integration_configuration import (
    AAPConfiguration,
    LLMProviderConfiguration,
    MCPServerConfigurationInput,
    OpenShiftConfiguration,
)


def test_mcp_configuration_allows_loopback_http_without_global_http() -> None:
    assert MCPServerConfigurationInput(base_url="http://localhost:8765/mcp").base_url == ("http://localhost:8765/mcp")


def test_aap_configuration_rejects_loopback_http_without_global_http() -> None:
    with pytest.raises(ValidationError, match="scheme must be https"):
        AAPConfiguration(base_url="http://localhost:8080")


def test_llm_configuration_rejects_loopback_http_without_global_http() -> None:
    with pytest.raises(ValidationError, match="scheme must be https"):
        LLMProviderConfiguration(provider_hint="openai", base_url="http://localhost:11434")


def test_openshift_configuration_rejects_loopback_http_without_global_http() -> None:
    with pytest.raises(ValidationError, match="scheme must be https"):
        OpenShiftConfiguration(base_url="http://localhost:6443")

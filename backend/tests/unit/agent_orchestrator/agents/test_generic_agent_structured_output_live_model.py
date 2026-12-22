"""Live-model verification for GenericAgent structured-output recovery.

A green run of the mocked suite in ``test_generic_agent_structured_output.py``
is not sufficient evidence that structured-output recovery actually works: the
mocks only produce response shapes the test author thought to construct. This
module makes real calls to a live, OpenAI-compatible LLM endpoint, so it is
skipped by default — set the environment variables below to opt in.

Kept outside ``tests/integration/`` on purpose: that tree's conftest wires an
autouse database-backed fixture chain (testcontainers) into every test, which
this module does not need and should not pay for just to reach a live model
over the network.
"""

from __future__ import annotations

import os
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import jsonschema
import pytest
from langchain_core.messages import HumanMessage
from langchain_core.tools import tool

from syntara.agent_orchestrator.agents.generic_agent import GenericAgent
from syntara.agent_orchestrator.clients.openrouter_config import get_openrouter_llm
from syntara.agent_orchestrator.models.agent_state import AgentState
from syntara.audit.emitter import AuditActorContext

if TYPE_CHECKING:
    from collections.abc import Callable
    from contextlib import AbstractContextManager

    from tests.fixtures.settings import FakeSettingsCache

# Defaults to the confirmed reproducer for the structured-output recovery bug
# (a hybrid reasoning model that emits an inline, unrequested reasoning
# preamble ahead of its answer unless the caller suppresses it) so that
# setting only the key and base URL verifies that specific case; override to
# point the same checks at a different model or gateway.
_DEFAULT_LIVE_MODEL = "qwen.qwen3-235b-a22b-2507-v1:0"

_API_KEY_ENV = "AO_LIVE_MODEL_API_KEY"
_BASE_URL_ENV = "AO_LIVE_MODEL_BASE_URL"
_MODEL_ENV = "AO_LIVE_MODEL_NAME"

_RESPONSE_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "route": {"type": "string", "enum": ["auto_patch", "manual_review"]},
        "severity": {"type": "string"},
        "reasoning": {"type": "string"},
    },
    "required": ["route", "severity", "reasoning"],
}

_PROMPT = (
    "A host is affected by CVE-2024-7532, a Critical severity vulnerability "
    "(CVSS 9.6) with no known exploit in the wild. A vendor remediation "
    "advisory is available, and the host is in a dev environment. Decide "
    "whether to auto-patch or send this for manual review, and report the "
    "severity you used to make that call. Think it through before you answer."
)


def _skip_unless_configured() -> tuple[str, str, str]:
    api_key = os.environ.get(_API_KEY_ENV)
    base_url = os.environ.get(_BASE_URL_ENV)
    if not api_key or not base_url:
        pytest.skip(
            f"{_API_KEY_ENV} and {_BASE_URL_ENV} are not set — set them (and optionally "
            f"{_MODEL_ENV}) to verify structured-output recovery against a live model"
        )
    return api_key, base_url, os.environ.get(_MODEL_ENV, _DEFAULT_LIVE_MODEL)


def _sample_state(prompt: str) -> AgentState:
    return AgentState(
        prompt=prompt,
        original_prompt=prompt,
        session_id="live-model-verification",
        invocation_id=uuid4(),
        actor_context=AuditActorContext(),
        context_package=None,
        current_agent="generic_agent",
        metadata=None,
        messages=[HumanMessage(content=prompt)],
        result=None,
        llm_token_usage_log=[],
    )


def _assert_recovered_content(content: object) -> None:
    """Assert the recovered content is real — schema-valid and not a degenerate stand-in.

    Schema validity alone would also accept the gateway's stray empty object,
    which is exactly what the bug this module guards against produces — the
    non-degenerate check is what actually proves recovery worked.
    """
    jsonschema.Draft7Validator(_RESPONSE_SCHEMA).validate(content)
    assert not GenericAgent._is_degenerate(content, _RESPONSE_SCHEMA), (
        f"recovered content shares none of the schema's declared properties: {content!r}"
    )


@pytest.mark.asyncio
async def test_live_structured_output_recovers_without_tools(
    override_runtime_settings: Callable[..., AbstractContextManager[FakeSettingsCache]],
) -> None:
    """The toolless structured-output path recovers a real answer from the live model."""
    api_key, base_url, model = _skip_unless_configured()
    llm, http_client = await get_openrouter_llm(api_key=api_key, model=model, base_url=base_url, max_tokens=4096)
    try:
        state = _sample_state(_PROMPT)
        state["response_schema"] = _RESPONSE_SCHEMA

        agent = GenericAgent(llm=llm, available_tools=[])
        with override_runtime_settings():
            result_state = await agent.execute_as_node(state)

        result = result_state["result"]
        assert result is not None, "structured output fell all the way back to standard execution"
        _assert_recovered_content(result["content"])
    finally:
        if http_client is not None:
            await http_client.aclose()


@pytest.mark.asyncio
async def test_live_structured_output_recovers_after_tool_loop(
    override_runtime_settings: Callable[..., AbstractContextManager[FakeSettingsCache]],
) -> None:
    """The post-tool-loop extraction path recovers a real answer from the live model."""
    api_key, base_url, model = _skip_unless_configured()
    llm, http_client = await get_openrouter_llm(api_key=api_key, model=model, base_url=base_url, max_tokens=4096)
    try:

        @tool
        def lookup_remediation_advisory(cve_id: str) -> str:
            """Look up whether a vendor remediation advisory exists for a CVE."""
            return f"A remediation advisory is available for {cve_id}."

        state = _sample_state(_PROMPT)
        state["response_schema"] = _RESPONSE_SCHEMA

        agent = GenericAgent(llm=llm, available_tools=[lookup_remediation_advisory])
        with override_runtime_settings():
            result_state = await agent.execute_as_node(state)

        result = result_state["result"]
        assert result is not None, "structured output fell all the way back to standard execution"
        _assert_recovered_content(result["content"])
    finally:
        if http_client is not None:
            await http_client.aclose()

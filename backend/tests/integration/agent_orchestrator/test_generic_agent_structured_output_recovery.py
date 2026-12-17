"""Integration tests for GenericAgent structured-output candidate recovery.

The unit tests in ``tests/unit/agent_orchestrator/agents/`` exercise candidate
resolution in isolation. These tests run the same scenarios through
``GenericAgent._execute`` directly — the retry-decorated entry point used by
``execute_as_node`` — so the recovery is proven against the real retry
decorator and the DB-backed runtime settings lookup (agentic system prompt),
not just the isolated resolution method.
"""

import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage

from syntara.agent_orchestrator.agents.generic_agent import GenericAgent
from syntara.agent_orchestrator.models.agent_state import AgentState
from syntara.audit.emitter import AuditActorContext


@pytest.fixture
def sample_agent_state() -> AgentState:
    """Create a sample agent state for testing."""
    return {
        "prompt": "Triage this CVE",
        "original_prompt": "Triage this CVE",
        "session_id": "test-session",
        "invocation_id": uuid4(),
        "actor_context": AuditActorContext(),
        "context_package": None,
        "current_agent": "generic_agent",
        "metadata": None,
        "messages": [HumanMessage("Triage this CVE")],
        "result": None,
        "llm_token_usage_log": [],
    }


@pytest.fixture
def schema_without_required() -> dict[str, Any]:
    """JSON Schema with no ``required`` array, so ``{}`` satisfies it."""
    return {
        "type": "object",
        "properties": {
            "route": {"type": "string"},
            "confidence": {"type": "number"},
        },
    }


@pytest.fixture
def server_info_schema() -> dict[str, Any]:
    """JSON Schema that requires properties, so ``{}`` fails validation."""
    return {
        "type": "object",
        "properties": {
            "hostname": {"type": "string"},
            "ip": {"type": "string"},
        },
        "required": ["hostname", "ip"],
    }


def _record_llm_call_passthrough() -> AsyncMock:
    async def _side_effect(_recorder: object, fn: Any, *, model: object = None) -> Any:  # noqa: ANN401
        return await fn()

    mock = AsyncMock()
    mock.side_effect = _side_effect
    return mock


class TestStructuredOutputRecoveryNoTools:
    """Toolless path (``_execute_structured``): text recovery must be reachable when json_mode parses empty."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_recovers_via_text_when_json_mode_parse_is_empty(
        self, sample_agent_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A gateway that leads the real answer with a stray empty object must recover.

        ``json.loads`` on the whole string fails, but the leading object is
        complete, and ``JsonOutputParser`` — like the real ``json_mode``
        wrapper — resolves the string to that leading object. Before the fix,
        the toolless path always passed ``current_answer=None`` into candidate
        resolution, so the text candidate was unreachable and this raised
        ``StructuredOutputValidationError`` despite the real answer being
        intact later in the raw message text.
        """
        sample_agent_state["response_schema"] = server_info_schema

        answer_payload = {"hostname": "server-01", "ip": "192.168.1.10"}
        raw_message = AIMessage(
            content=f"{{}}{json.dumps(answer_payload)}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})

        mock_llm = MagicMock()
        mock_llm.model_name = "test-model"
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch(
            "syntara.agent_orchestrator.agents.generic_agent.record_llm_call",
            new=_record_llm_call_passthrough(),
        ):
            result_state = await agent._execute(sample_agent_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_degenerate_json_mode_does_not_outrank_text(
        self, sample_agent_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """A schema without ``required`` must not let a degenerate ``{}`` win over text.

        With no ``required`` array, ``{}`` is schema-valid, so before the fix
        it won at ``json_mode`` and the step completed green with
        ``result.content: {}`` while the real, populated answer sat unused
        later in the message text. The leading empty object is what a real
        ``JsonOutputParser`` parse of this content actually resolves to.
        """
        sample_agent_state["response_schema"] = schema_without_required

        answer_payload = {"route": "auto_patch", "confidence": 0.95}
        raw_message = AIMessage(
            content=f"{{}}{json.dumps(answer_payload)}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})

        mock_llm = MagicMock()
        mock_llm.model_name = "test-model"
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch(
            "syntara.agent_orchestrator.agents.generic_agent.record_llm_call",
            new=_record_llm_call_passthrough(),
        ):
            result_state = await agent._execute(sample_agent_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"


class TestStructuredOutputRecoveryWithTools:
    """Post-tool-loop extraction path: a degenerate reformat must not outrank the tool loop's real answer."""

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_degenerate_extraction_does_not_outrank_tool_loop_answer(
        self, sample_agent_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """The tool loop's real answer must survive an empty reformat call.

        With no ``required`` array, ``{}`` is schema-valid, so before the fix
        it won at ``json_mode`` and the tool loop's populated answer (only
        reachable via ``text_parse``) was discarded.
        """
        sample_agent_state["response_schema"] = schema_without_required

        answer_payload = {"route": "auto_patch", "confidence": 0.95}
        standard_message = AIMessage(
            content=f"{json.dumps(answer_payload)}{{}}",
            response_metadata={"model": "test-model"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm_with_tools = AsyncMock()
        mock_llm_with_tools.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )

        mock_llm = MagicMock()
        mock_llm.model_name = "test-model"
        mock_llm.bind_tools.return_value = mock_llm_with_tools
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch(
            "syntara.agent_orchestrator.agents.generic_agent.record_llm_call",
            new=_record_llm_call_passthrough(),
        ):
            result_state = await agent._execute(sample_agent_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

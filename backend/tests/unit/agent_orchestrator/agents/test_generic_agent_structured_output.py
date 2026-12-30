"""Unit tests for GenericAgent structured output support."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any
from unittest.mock import AsyncMock, MagicMock, patch

from langgraph.graph import END

from syntara.agent_orchestrator.services.orchestration_service import OrchestrationService
from syntara.audit.emitter import AuditActorContext

if TYPE_CHECKING:
    from collections.abc import Callable, Coroutine
    from contextlib import AbstractContextManager

    from tests.fixtures.settings import FakeSettingsCache
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langchain_openai import ChatOpenAI

from syntara.agent_orchestrator.agents.generic_agent import GenericAgent
from syntara.agent_orchestrator.exceptions import AgentOrchestratorError
from syntara.agent_orchestrator.models.agent_state import AgentState


@pytest.fixture
def mock_llm() -> MagicMock:
    """Create a mock ChatOpenAI instance."""
    llm: MagicMock = MagicMock(spec=ChatOpenAI)
    llm.model_name = "gpt-4"
    return llm


@pytest.fixture
def sample_state() -> AgentState:
    """Create a sample agent state for testing."""
    return AgentState(
        prompt="Extract server information",
        original_prompt="Extract server information",
        session_id="test-session",
        invocation_id=uuid4(),
        actor_context=AuditActorContext(),
        context_package=None,
        current_agent="generic_agent",
        metadata=None,
        messages=[HumanMessage(content="Extract server information")],
        result=None,
        llm_token_usage_log=[],
    )


@pytest.fixture
def server_info_schema() -> dict[str, Any]:
    """JSON Schema for server information."""
    return {
        "type": "object",
        "properties": {
            "hostname": {"type": "string"},
            "ip": {"type": "string"},
            "status": {"type": "string"},
        },
        "required": ["hostname", "ip"],
    }


@pytest.fixture
def schema_without_required() -> dict[str, Any]:
    """JSON Schema with no ``required`` array, so ``{}`` satisfies it.

    Mirrors real-world ``response_schema`` configs (the field is optional),
    where an empty object is schema-valid but still a degenerate answer.
    """
    return {
        "type": "object",
        "properties": {
            "route": {"type": "string"},
            "confidence": {"type": "number"},
        },
    }


def _make_record_side_effect() -> Callable[..., Coroutine[Any, Any, Any]]:
    async def _side_effect(_recorder: object, fn: Callable[..., Any], *, model: object = None) -> Any:  # noqa: ANN401
        return await fn()

    return _side_effect


class TestGenericAgentStructuredOutputNoTools:
    """Test GenericAgent structured output with no tools (Case B)."""

    @pytest.mark.asyncio
    async def test_execute_structured_output_no_tools_success(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Test structured output execution with no tools succeeds."""
        sample_state["response_schema"] = server_info_schema

        parsed_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        raw_message = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )

        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(
            return_value={"raw": raw_message, "parsed": parsed_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == parsed_output
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "json_mode"
        mock_llm.with_structured_output.assert_called_with(server_info_schema, method="json_mode", include_raw=True)

    @pytest.mark.asyncio
    async def test_execute_structured_collapses_doubled_finish_reason(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Structured output path also collapses chunk-merged scalars (AAP-87759)."""
        sample_state["response_schema"] = server_info_schema
        parsed_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        raw_message = AIMessage(
            content='{"hostname":"server-01"}',
            response_metadata={"finish_reason": "stopstop", "model_name": "gpt-4gpt-4"},
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(
            return_value={"raw": raw_message, "parsed": parsed_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_structured_llm
        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        result = result_state["result"]
        assert result is not None
        meta = result.get("response_metadata") or result.get("metadata")
        assert meta is not None
        assert meta["finish_reason"] == "stop"
        assert meta["model_name"] == "gpt-4"
        assert meta["token_usage"] == {
            "prompt_tokens": 80,
            "completion_tokens": 20,
            "total_tokens": 100,
        }

    @pytest.mark.asyncio
    async def test_execute_structured_output_no_tools_fallback(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Test structured output falls back to standard execution on error."""
        sample_state["response_schema"] = server_info_schema

        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(side_effect=Exception("Structured output not supported"))
        mock_llm.with_structured_output.return_value = mock_structured_llm

        standard_message = AIMessage(
            content="hostname: server-01, ip: 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)
        mock_llm.ainvoke = mock_llm.bind_tools.return_value.ainvoke

        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert isinstance(result_state["result"]["content"], str)
        assert "server-01" in result_state["result"]["content"]

    @pytest.mark.asyncio
    async def test_execute_structured_parse_none_falls_back_and_keeps_tokens(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """include_raw parse failures degrade to standard and keep both calls' tokens."""
        sample_state["response_schema"] = server_info_schema

        structured_raw = AIMessage(
            content="not-valid-json-for-schema",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(
            return_value={"raw": structured_raw, "parsed": None, "parsing_error": "parse failed"}
        )
        mock_llm.with_structured_output.return_value = mock_structured_llm

        standard_message = AIMessage(
            content="hostname: server-01, ip: 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)
        mock_llm.ainvoke = mock_llm.bind_tools.return_value.ainvoke

        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert isinstance(result_state["result"]["content"], str)
        assert "server-01" in result_state["result"]["content"]
        # Structured billed call (80+20) then standard fallback (100+50)
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 80,
                "output_tokens": 20,
                "usage_details": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
            },
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
        ]

    @pytest.mark.asyncio
    async def test_execute_structured_uses_tool_call_arguments_when_parsed_content_is_empty(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A tool-call response can carry the structured output for a toolless agent."""
        sample_state["response_schema"] = server_info_schema

        tool_call_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        raw_message = AIMessage(
            content="{}",
            tool_calls=[{"id": "structured-output", "name": "json_schema", "args": tool_call_output}],
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == tool_call_output
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "tool_call_args"
        # The stored message must not keep the gateway's tool calls: routing
        # sends any such message to the ToolNode, which has no matching tool
        # for a toolless agent and would re-enter the agent in a dispatch loop.
        final_messages = result_state["messages"]
        assert len(final_messages) == 1
        final_message = final_messages[0]
        assert isinstance(final_message, AIMessage)
        assert not final_message.tool_calls
        assert isinstance(final_message.content, str)
        assert json.loads(final_message.content) == tool_call_output

    @pytest.mark.asyncio
    async def test_execute_structured_recovered_state_routes_to_end(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """The graph's routing predicate sends the recovered state to END, not TOOLS.

        Regression test for the tool-dispatch loop: the toolless structured
        path used to store the gateway's tool-call message, and
        ``_should_call_tools`` routed it to the ToolNode, re-entering the agent
        with no matching tool registered.
        """
        sample_state["response_schema"] = server_info_schema

        tool_call_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        raw_message = AIMessage(
            content="{}",
            tool_calls=[{"id": "structured-output", "name": "json_schema", "args": tool_call_output}],
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        service = OrchestrationService(llm=MagicMock(spec=ChatOpenAI), context_manager_planner=MagicMock())
        assert service._should_call_tools(result_state) == END

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_execute_structured_rejects_invalid_tool_call_arguments(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A schema-empty tool-call response must fail instead of completing."""
        sample_state["response_schema"] = server_info_schema

        raw_message = AIMessage(
            content="{}",
            tool_calls=[{"id": "structured-output", "name": "json_schema", "args": {}}],
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_execute_structured_rejects_empty_parsed_content_without_tool_calls(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A schema-violating parse without any tool call must also fail the step.

        Covers gateways that return an empty object as message content directly,
        with no structured-output tool call to recover arguments from.
        """
        sample_state["response_schema"] = server_info_schema

        raw_message = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_execute_structured_recovers_on_retry_after_validation_failure(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A schema-violating parse is retried — the gateway quirk is intermittent."""
        sample_state["response_schema"] = server_info_schema

        valid_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        invalid_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        valid_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 90, "output_tokens": 30, "total_tokens": 120},
        )
        responses = [
            {"raw": invalid_raw, "parsed": {}, "parsing_error": None},
            {"raw": valid_raw, "parsed": valid_output, "parsing_error": None},
        ]
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(side_effect=responses)
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == valid_output
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "json_mode"
        assert mock_structured_llm.ainvoke.await_count == 2
        # Both attempts billed the provider — one token entry per attempt.
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 80,
                "output_tokens": 20,
                "usage_details": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
            },
            {
                "input_tokens": 90,
                "output_tokens": 30,
                "usage_details": {"input_tokens": 90, "output_tokens": 30, "total_tokens": 120},
            },
        ]

    @pytest.mark.asyncio
    async def test_execute_structured_recovers_via_text_when_json_mode_parse_is_empty(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """The toolless path must try text recovery when json_mode parses to {}.

        A gateway can return a stray empty object ahead of the real answer in
        the message content (``json.loads`` on the whole string fails, but the
        leading object is complete, and ``JsonOutputParser`` — like the real
        ``json_mode`` wrapper — resolves the string to that leading object).
        ``json_mode`` parses to ``{}``, which fails ``server_info_schema`` (it
        has ``required``) — before the fix, ``_execute_structured`` passed
        ``current_answer=None``, so the text candidate was never attempted and
        the step raised ``StructuredOutputValidationError`` despite the real
        answer being intact later in ``raw_message.text``.
        """
        sample_state["response_schema"] = server_info_schema

        answer_payload = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        raw_message = AIMessage(
            content=f"{{}}{json.dumps(answer_payload)}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    async def test_execute_structured_degenerate_json_mode_does_not_outrank_text(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """Degenerate json_mode output must not outrank a populated text answer (toolless path).

        With no ``required`` array, ``{}`` is schema-valid, so before the fix it
        wins at ``json_mode`` and the step completes green with
        ``result.content: {}`` while the real answer sits unused later in the
        message text. The leading empty object is what a real ``JsonOutputParser``
        parse of this content actually resolves to — see
        ``test_execute_structured_recovers_via_text_when_json_mode_parse_is_empty``.
        """
        sample_state["response_schema"] = schema_without_required

        answer_payload = {"route": "auto_patch", "confidence": 0.95}
        raw_message = AIMessage(
            content=f"{{}}{json.dumps(answer_payload)}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    async def test_execute_structured_degenerate_tool_call_args_does_not_outrank_text(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """A degenerate sole tool call must not outrank a populated text answer.

        ``_tool_call_output_matching_schema`` used to run before the degenerate
        guard, so a forced tool call with ``args: {}`` won the candidate race
        on a schema with no ``required`` fields, even though the json_mode
        parse was equally degenerate and the real answer was recoverable from
        the message text.
        """
        sample_state["response_schema"] = schema_without_required

        answer_payload = {"route": "auto_patch", "confidence": 0.95}
        raw_message = AIMessage(
            content=f"{{}}{json.dumps(answer_payload)}",
            tool_calls=[{"id": "structured-output", "name": "json_schema", "args": {}}],
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    async def test_execute_structured_ignores_draft_json_inside_reasoning_preamble(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """A draft answer written out loud inside a reasoning preamble must not win over the real one.

        Reasoning models can format their output with the chain-of-thought left
        inline in the answer text, wrapped in ``<think>`` tags, rather than in a
        separate field. If a gateway doesn't split that out, a JSON-shaped draft
        the model writes while thinking through the answer is schema-valid on
        its own and would be recovered ahead of the real, final answer unless
        the reasoning block is stripped first.
        """
        sample_state["response_schema"] = schema_without_required

        final_answer = {"route": "auto_patch", "confidence": 0.95}
        raw_message = AIMessage(
            content=(
                '<think>Maybe {"route": "manual_review"}? No — the CVE has a '
                "remediation advisory, auto-patch fits better.</think>"
                f"{json.dumps(final_answer)}"
            ),
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == final_answer
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_execute_structured_rejects_draft_json_from_truncated_reasoning(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """A truncated, unclosed reasoning block must not surface its draft as the answer.

        If the output token budget runs out mid-reasoning, the ``<think>`` tag
        is never closed and the real answer never arrives. A JSON-shaped draft
        left inside that unterminated block is not the model's answer and must
        not be returned — the step must fail rather than complete with stale
        reasoning content.
        """
        sample_state["response_schema"] = schema_without_required

        raw_message = AIMessage(
            content='<think>Maybe {"route": "manual_review"}? Actually, thinking further',
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_execute_structured_rejects_degenerate_content_with_no_recoverable_text(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """An exactly-empty response on a schema with no ``required`` fields still fails the step.

        ``{}`` is schema-valid for ``schema_without_required``, but with
        declared properties present it is still degenerate (see
        ``_is_degenerate``) and there is no other candidate to recover from —
        the step must fail rather than complete with empty content.
        """
        sample_state["response_schema"] = schema_without_required

        raw_message = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(return_value={"raw": raw_message, "parsed": {}, "parsing_error": None})
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)


class TestStructuredOutputSystemPrompt:
    """Test that structured output uses the configurable system prompt."""

    @pytest.mark.asyncio
    async def test_structured_output_uses_runtime_system_prompt(
        self,
        mock_llm: MagicMock,
        sample_state: AgentState,
        server_info_schema: dict[str, Any],
        override_runtime_settings: Callable[..., AbstractContextManager[FakeSettingsCache]],
    ) -> None:
        """Test structured output prepends the runtime system prompt before JSON instructions."""
        from langchain_core.messages import SystemMessage

        sample_state["response_schema"] = server_info_schema

        custom_prompt = "You are a task agent. Execute actions."

        parsed_output = {"hostname": "server-01", "ip": "10.0.0.1"}
        raw_message = AIMessage(
            content='{"hostname":"server-01","ip":"10.0.0.1"}',
            usage_metadata={"input_tokens": 80, "output_tokens": 20, "total_tokens": 100},
        )
        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(
            return_value={"raw": raw_message, "parsed": parsed_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with (
            patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record,
            override_runtime_settings({"agentic.task_agent_system_prompt": custom_prompt}),
        ):
            mock_record.side_effect = _make_record_side_effect()
            await agent.execute_as_node(sample_state)

        mock_structured_llm.ainvoke.assert_called_once()
        messages_sent = mock_structured_llm.ainvoke.call_args[0][0]
        system_messages = [m for m in messages_sent if isinstance(m, SystemMessage)]
        assert len(system_messages) == 1
        content = system_messages[0].content
        assert isinstance(content, str)
        assert content.startswith(custom_prompt)
        assert "JSON object" in content


class TestGenericAgentStructuredOutputWithTools:
    """Test GenericAgent structured output with tools (Case A)."""

    @pytest.mark.asyncio
    async def test_execute_structured_output_with_tools_extraction(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Test structured output extraction after tool loop."""
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extracted_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "unknown"}
        extraction_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": extracted_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == extracted_output
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "json_mode"
        # Case A: tools present → standard tool-loop path (bind_tools), then extraction.
        mock_llm.bind_tools.assert_called()
        # Standard tool-loop call (100+50) + extraction call (40+15)
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
            {
                "input_tokens": 40,
                "output_tokens": 15,
                "usage_details": {"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
            },
        ]

    @pytest.mark.asyncio
    async def test_execute_structured_output_with_tools_extraction_failure(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Test structured output extraction failure keeps raw text."""
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="The server hostname is server-01",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(side_effect=Exception("Extraction failed"))
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert isinstance(result_state["result"]["content"], str)
        assert "server-01" in result_state["result"]["content"]
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "none"

    @pytest.mark.asyncio
    async def test_extraction_logs_tokens_when_parsed_output_is_none(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Provider billed the extraction call even if parsing returns None — still count it."""
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="The server hostname is server-01",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="not-valid-for-schema",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": None, "parsing_error": "parse failed"}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "none"
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
            {
                "input_tokens": 40,
                "output_tokens": 15,
                "usage_details": {"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
            },
        ]

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_extraction_rejects_empty_parsed_content(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A schema-violating extraction parse must fail the step, not complete empty.

        The tool-loop answer holds plain prose (no recoverable JSON), and the
        extraction response parses to an empty object without any tool call.
        """
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)

    @pytest.mark.asyncio
    async def test_extraction_recovers_tool_call_arguments(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """The structured result arriving as a tool call is recovered after the tool loop."""
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        tool_call_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        extraction_raw = AIMessage(
            content="{}",
            tool_calls=[{"id": "structured-output", "name": "json_schema", "args": tool_call_output}],
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == tool_call_output
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "tool_call_args"

    @pytest.mark.asyncio
    async def test_extraction_recovers_json_payload_from_answer_text(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """The tool-loop answer's JSON payload is recovered when extraction returns empty.

        The model writes the answer as text and the gateway mangles the extraction
        call into an empty object, so the text is parsed as a last resort.
        """
        sample_state["response_schema"] = server_info_schema

        answer_payload = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        standard_message = AIMessage(
            content=f"{json.dumps(answer_payload)}{{}}",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    async def test_extraction_degenerate_json_mode_does_not_outrank_text(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """The tool loop's real answer must beat an empty json_mode reformat.

        A schema with no ``required`` array makes ``{}`` a schema-valid
        candidate, so before the fix it won at ``json_mode`` and the tool loop's
        real, populated answer (available as ``text_parse``) was never
        consulted — the step completed green with ``result.content: {}``.
        """
        sample_state["response_schema"] = schema_without_required

        answer_payload = {"route": "auto_patch", "confidence": 0.95}
        standard_message = AIMessage(
            content=f"{json.dumps(answer_payload)}{{}}",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == answer_payload
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    async def test_extraction_ignores_draft_json_inside_reasoning_preamble(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """The tool loop's reasoning preamble must not outrank its own final answer.

        A reasoning model can leave its chain-of-thought inline in the tool
        loop's final answer text, wrapped in ``<think>`` tags. A JSON-shaped
        draft inside that block is schema-valid on its own and would be
        recovered ahead of the real answer unless it is stripped first.
        """
        sample_state["response_schema"] = schema_without_required

        final_answer = {"route": "auto_patch", "confidence": 0.95}
        standard_message = AIMessage(
            content=(
                '<think>Maybe {"route": "manual_review"}? No — auto-patch fits '
                "better.</think>"
                f"{json.dumps(final_answer)}"
            ),
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == final_answer
        assert result_state["result"]["structured_output_metadata"]["fallback_strategy_used"] == "text_parse"

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_extraction_rejects_degenerate_parse_with_prose_only_text(
        self, mock_llm: MagicMock, sample_state: AgentState, schema_without_required: dict[str, Any]
    ) -> None:
        """A degenerate extraction parse with no recoverable text must fail the step.

        With no ``required`` array, ``{}`` is schema-valid, so without the
        degenerate guard this would complete green with ``result.content: {}``.
        The tool loop's answer is plain prose with no embedded JSON, so there
        is no text candidate to recover from either — the step must fail, and
        the failure path must still park the billed tokens from this attempt
        and restore the node-entry conversation for the retry. Every attempt
        fails identically and is retried (``fast_retry_settings`` keeps that
        fast), parking two more entries each time.
        """
        sample_state["response_schema"] = schema_without_required

        standard_message = AIMessage(
            content="I could not determine a route for this request.",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        extraction_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": {}, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            with pytest.raises(AgentOrchestratorError, match="Structured output did not match the response schema"):
                await agent.execute_as_node(sample_state)

        # Both the tool loop and the extraction call were billed on every
        # attempt; the failure path must park them for the retry's success
        # write to report, not drop them. Each exhausted attempt parks the
        # same pair, so every two-entry slice must match it.
        expected_pair = [
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
            {
                "input_tokens": 40,
                "output_tokens": 15,
                "usage_details": {"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
            },
        ]
        stashed = agent._retry_billed_token_entries
        assert stashed
        assert len(stashed) % 2 == 0
        assert [stashed[i : i + 2] for i in range(0, len(stashed), 2)] == [expected_pair] * (len(stashed) // 2)
        assert sample_state["llm_token_usage_log"] == []
        # The tool loop replaced the conversation with its final AIMessage;
        # the failure path must restore the original node-entry messages so
        # the retry replays the request instead of the stale answer.
        assert sample_state["messages"] == [HumanMessage(content="Extract server information")]

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_extraction_retry_preserves_billed_tokens_from_failed_attempts(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Every billed call — including failed retry attempts — lands in the token log.

        The tool loop and the extraction call are both billed on the failing
        attempt; the successful retry must report all four entries.
        """
        sample_state["response_schema"] = server_info_schema

        standard_first = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        standard_second = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 110, "output_tokens": 60, "total_tokens": 170},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(side_effect=[standard_first, standard_second])

        valid_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        extraction_invalid_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        extraction_valid_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 50, "output_tokens": 20, "total_tokens": 70},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            side_effect=[
                {"raw": extraction_invalid_raw, "parsed": {}, "parsing_error": None},
                {"raw": extraction_valid_raw, "parsed": valid_output, "parsing_error": None},
            ]
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == valid_output
        # One entry per billed call: tool-loop + extraction on the failed
        # attempt, then tool-loop + extraction on the successful retry.
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
            {
                "input_tokens": 40,
                "output_tokens": 15,
                "usage_details": {"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
            },
            {
                "input_tokens": 110,
                "output_tokens": 60,
                "usage_details": {"input_tokens": 110, "output_tokens": 60, "total_tokens": 170},
            },
            {
                "input_tokens": 50,
                "output_tokens": 20,
                "usage_details": {"input_tokens": 50, "output_tokens": 20, "total_tokens": 70},
            },
        ]

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_extraction_retry_replays_node_entry_messages(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A retry replays the node-entry conversation, not the failed attempt's final message.

        The tool loop replaces state["messages"] with its final AIMessage before
        the extraction failure raises; replaying that stale message makes the
        retry answer against its own prior answer (and drops the mid-loop tool
        history on re-entries) instead of the original request.
        """
        sample_state["response_schema"] = server_info_schema

        attempt_one_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        attempt_two_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 110, "output_tokens": 60, "total_tokens": 170},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(side_effect=[attempt_one_message, attempt_two_message])

        valid_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        extraction_invalid_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        extraction_valid_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 50, "output_tokens": 20, "total_tokens": 70},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            side_effect=[
                {"raw": extraction_invalid_raw, "parsed": {}, "parsing_error": None},
                {"raw": extraction_valid_raw, "parsed": valid_output, "parsing_error": None},
            ]
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == valid_output

        # The retry's request must be rebuilt from the node-entry conversation:
        # system + human prompt only, without the failed attempt's AIMessage.
        second_call_messages = mock_llm.bind_tools.return_value.ainvoke.call_args_list[1].args[0]
        assert not any(isinstance(message, AIMessage) for message in second_call_messages)
        assert len(second_call_messages) == 2

    @pytest.mark.asyncio
    async def test_extraction_skipped_on_intermediate_tool_round(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Extraction must not run while the model is still calling tools.

        Intermediate tool-loop rounds carry preamble text plus tool calls and
        route to the ToolNode; extracting there would parse the preamble against
        the schema, fail validation for schemas with required fields, and bill
        a useless extraction call per round.
        """
        sample_state["response_schema"] = server_info_schema

        standard_message = AIMessage(
            content="Let me look up the server details.",
            tool_calls=[{"id": "call-1", "name": "test_tool", "args": {"query": "server-01"}}],
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock()
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        mock_extraction_llm.ainvoke.assert_not_called()
        # The tool-call message is preserved so the graph routes to the ToolNode.
        assert result_state["messages"][-1] is standard_message

    @pytest.mark.asyncio
    @pytest.mark.usefixtures("fast_retry_settings")
    async def test_extraction_retry_preserves_mid_loop_tool_history(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """A retry on a re-entered node replays the full tool-loop conversation.

        The node-entry conversation of a graph re-entry carries the tool-call
        history (AIMessage with tool_calls followed by its ToolMessage); the
        restore must preserve it so the retry replays a request the provider
        accepts, instead of the failed attempt's final answer message.
        """
        sample_state["response_schema"] = server_info_schema
        tool_call_message = AIMessage(
            content="",
            tool_calls=[{"id": "call-0", "name": "test_tool", "args": {"query": "server-01"}}],
        )
        tool_result_message = ToolMessage(content="tool result", tool_call_id="call-0")
        sample_state["messages"] = [
            HumanMessage(content="Extract server information"),
            tool_call_message,
            tool_result_message,
        ]

        attempt_one_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        attempt_two_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 110, "output_tokens": 60, "total_tokens": 170},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(side_effect=[attempt_one_message, attempt_two_message])

        valid_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        extraction_invalid_raw = AIMessage(
            content="{}",
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        extraction_valid_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 50, "output_tokens": 20, "total_tokens": 70},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            side_effect=[
                {"raw": extraction_invalid_raw, "parsed": {}, "parsing_error": None},
                {"raw": extraction_valid_raw, "parsed": valid_output, "parsing_error": None},
            ]
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        assert result_state["result"] is not None
        assert result_state["result"]["content"] == valid_output

        # The retry's request replays the node-entry tool-loop conversation:
        # system, human prompt, the tool call, and its result — without the
        # failed attempt's final AIMessage.
        second_call_messages = mock_llm.bind_tools.return_value.ainvoke.call_args_list[1].args[0]
        assert len(second_call_messages) == 4
        assert isinstance(second_call_messages[2], AIMessage)
        assert second_call_messages[2] is tool_call_message
        assert isinstance(second_call_messages[3], ToolMessage)
        assert second_call_messages[3] is tool_result_message
        assert attempt_one_message not in second_call_messages

    @pytest.mark.asyncio
    async def test_node_token_log_returns_delta_not_channel_value(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """The returned token log is a delta: the state graph merges it with operator.add.

        Calling execute_as_node directly bypasses the graph's reducer, so token
        tests cannot catch an append-versus-overwrite regression that would
        double-count entries on tool-loop re-entries. The returned log must
        contain only entries billed during this node execution; the channel
        value from earlier executions is merged in by the reducer.
        """
        sample_state["response_schema"] = server_info_schema
        # Channel value from a hypothetical earlier node execution.
        incoming_entry = {
            "input_tokens": 70,
            "output_tokens": 10,
            "usage_details": {"input_tokens": 70, "output_tokens": 10, "total_tokens": 80},
        }
        sample_state["llm_token_usage_log"] = [dict(incoming_entry)]

        standard_message = AIMessage(
            content="The server hostname is server-01 and IP is 192.168.1.10",
            response_metadata={"model": "gpt-4"},
            usage_metadata={"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
        )
        mock_llm.bind_tools.return_value.ainvoke = AsyncMock(return_value=standard_message)

        valid_output = {"hostname": "server-01", "ip": "192.168.1.10", "status": "active"}
        extraction_raw = AIMessage(
            content='{"hostname":"server-01"}',
            usage_metadata={"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
        )
        mock_extraction_llm = MagicMock()
        mock_extraction_llm.ainvoke = AsyncMock(
            return_value={"raw": extraction_raw, "parsed": valid_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_extraction_llm

        mock_tool = MagicMock()
        mock_tool.name = "test_tool"

        agent = GenericAgent(llm=mock_llm, available_tools=[mock_tool])
        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        # The node returns only its own delta — the incoming entry must not be
        # repeated, or the operator.add merge would double-count it.
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 100,
                "output_tokens": 50,
                "usage_details": {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150},
            },
            {
                "input_tokens": 40,
                "output_tokens": 15,
                "usage_details": {"input_tokens": 40, "output_tokens": 15, "total_tokens": 55},
            },
        ]

        # Simulate the state graph's operator.add merge: each billed call is
        # counted exactly once across the whole invocation.
        merged_log = [incoming_entry, *result_state["llm_token_usage_log"]]
        assert len(merged_log) == 3


class TestGenericAgentTokenTracking:
    """Test token usage tracking with structured output."""

    @pytest.mark.asyncio
    async def test_token_tracking_structured_output(
        self, mock_llm: MagicMock, sample_state: AgentState, server_info_schema: dict[str, Any]
    ) -> None:
        """Test structured output with include_raw logs provider token usage."""
        sample_state["response_schema"] = server_info_schema

        parsed_output = {"hostname": "server-01", "ip": "192.168.1.10"}
        raw_message = AIMessage(
            content='{"hostname":"server-01","ip":"192.168.1.10"}',
            usage_metadata={"input_tokens": 120, "output_tokens": 30, "total_tokens": 150},
        )

        mock_structured_llm = MagicMock()
        mock_structured_llm.ainvoke = AsyncMock(
            return_value={"raw": raw_message, "parsed": parsed_output, "parsing_error": None}
        )
        mock_llm.with_structured_output.return_value = mock_structured_llm

        agent = GenericAgent(llm=mock_llm, available_tools=[])

        with patch("syntara.agent_orchestrator.agents.generic_agent.record_llm_call") as mock_record:
            mock_record.side_effect = _make_record_side_effect()
            result_state = await agent.execute_as_node(sample_state)

        result = result_state["result"]
        assert result is not None
        assert result["content"] == parsed_output
        assert result["structured_output_metadata"]["fallback_strategy_used"] == "json_mode"
        assert result_state["llm_token_usage_log"] == [
            {
                "input_tokens": 120,
                "output_tokens": 30,
                "usage_details": {"input_tokens": 120, "output_tokens": 30, "total_tokens": 150},
            }
        ]

    def test_unpack_structured_response_include_raw(self) -> None:
        raw = AIMessage(content="{}")
        parsed, raw_out = GenericAgent._unpack_structured_response(
            {"raw": raw, "parsed": {"a": 1}, "parsing_error": None}
        )
        assert parsed == {"a": 1}
        assert raw_out is raw

    def test_unpack_structured_response_legacy_parsed_only(self) -> None:
        parsed, raw_out = GenericAgent._unpack_structured_response({"hostname": "x"})
        assert parsed == {"hostname": "x"}
        assert raw_out is None


class TestJsonPayloadExtractionHelpers:
    """Test recovery of JSON payloads embedded in answer text."""

    def test_json_object_substrings_bare_object(self) -> None:
        assert GenericAgent._json_object_substrings('{"a": 1}') == ['{"a": 1}']

    def test_json_object_substrings_prose_wrapped(self) -> None:
        text = 'Here is the answer: {"a": {"b": 2}} — enjoy'
        assert GenericAgent._json_object_substrings(text) == ['{"a": {"b": 2}}']

    def test_json_object_substrings_trailing_empty_object(self) -> None:
        # Gateways that force structured output into a tool call can leave a
        # stray empty object after the model's answer.
        assert GenericAgent._json_object_substrings('{"a": 1}{}') == ['{"a": 1}', "{}"]

    def test_json_object_substrings_braces_inside_strings(self) -> None:
        assert GenericAgent._json_object_substrings('{"a": "} not a brace"}') == ['{"a": "} not a brace"}']

    def test_json_object_substrings_no_objects(self) -> None:
        assert GenericAgent._json_object_substrings("plain text, no braces") == []
        assert GenericAgent._json_object_substrings("") == []

    def test_json_payload_matching_schema_recovers_first_valid(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
        assert GenericAgent._json_payload_matching_schema('{"a": "x"}{}', schema) == {"a": "x"}

    def test_json_payload_matching_schema_skips_invalid_candidates(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
        # The first object misses the required field; the second satisfies it.
        text = '{"b": 1} {"a": "x"}'
        assert GenericAgent._json_payload_matching_schema(text, schema) == {"a": "x"}

    def test_json_payload_matching_schema_returns_none_when_nothing_matches(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
        assert GenericAgent._json_payload_matching_schema("no json here", schema) is None
        assert GenericAgent._json_payload_matching_schema('{"b": 1}', schema) is None

    def test_json_payload_matching_schema_skips_draft_json_inside_think_block(self) -> None:
        """A schema-valid draft written out loud mid-reasoning must not beat the real answer.

        Some providers format reasoning-model output with the chain-of-thought
        left inline in the answer text, wrapped in ``<think>`` tags. Without
        stripping that block first, the balanced-object scan would return the
        draft ahead of the real answer because it also validates on its own.
        """
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}, "required": ["a"]}
        text = '<think>Maybe {"a": "draft"}? No, final answer below.</think>{"a": "final"}'
        assert GenericAgent._json_payload_matching_schema(text, schema) == {"a": "final"}


class TestStripReasoningPreamble:
    """Inline ``<think>...</think>`` reasoning blocks are removed before JSON recovery."""

    def test_removes_closed_think_block(self) -> None:
        text = '<think>drafting an answer</think>{"a": "final"}'
        assert GenericAgent._strip_reasoning_preamble(text) == '{"a": "final"}'

    def test_removes_unclosed_think_block_to_end_of_text(self) -> None:
        # The token budget ran out mid-thought: there is no closing tag and no
        # real answer after it, so everything from the opening tag on is dropped.
        text = '<think>drafting an answer, maybe {"a": "draft"}'
        assert GenericAgent._strip_reasoning_preamble(text) == ""

    def test_is_case_insensitive(self) -> None:
        text = '<THINK>drafting</THINK>{"a": "final"}'
        assert GenericAgent._strip_reasoning_preamble(text) == '{"a": "final"}'

    def test_leaves_text_without_think_tags_unchanged(self) -> None:
        text = '{"a": "final"}'
        assert GenericAgent._strip_reasoning_preamble(text) == text


class TestIsDegenerate:
    """A schema-valid candidate that shares none of the schema's keys is degenerate."""

    def test_empty_dict_against_schema_with_properties_is_degenerate(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}}
        assert GenericAgent._is_degenerate({}, schema) is True

    def test_dict_with_unrelated_keys_is_degenerate(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}}
        assert GenericAgent._is_degenerate({"unrelated": 1}, schema) is True

    def test_dict_with_a_schema_key_is_not_degenerate(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}, "b": {"type": "number"}}}
        assert GenericAgent._is_degenerate({"a": "x"}, schema) is False

    def test_non_dict_output_is_not_degenerate(self) -> None:
        schema: dict[str, Any] = {"type": "object", "properties": {"a": {"type": "string"}}}
        assert GenericAgent._is_degenerate("not-a-dict", schema) is False
        assert GenericAgent._is_degenerate(None, schema) is False

    def test_schema_without_properties_is_never_degenerate(self) -> None:
        # No declared properties means there is nothing to compare keys against.
        assert GenericAgent._is_degenerate({}, {"type": "object"}) is False

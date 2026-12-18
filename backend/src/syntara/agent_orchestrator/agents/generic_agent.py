"""GenericAgent implementation using LangChain.

Handles information queries and questions using LLM via OpenRouter.
"""

import inspect
import json as _json
from collections.abc import AsyncGenerator, Sequence
from functools import lru_cache
from typing import TYPE_CHECKING, Any, NamedTuple, NoReturn, cast
from uuid import UUID

import jsonschema
import structlog
from langchain_core.messages import AIMessage, AIMessageChunk, BaseMessage, HumanMessage, SystemMessage
from langchain_core.runnables import Runnable
from langchain_core.tools import BaseTool
from langchain_openai import ChatOpenAI

from syntara.agent_orchestrator.agents.base_agent import BaseAgent
from syntara.agent_orchestrator.audit.agent_execution import (
    AgentExecutionEvent,
    AgentExecutionStatus,
)
from syntara.agent_orchestrator.audit.llm_interaction import (
    LLMInteractionEvent,
    LLMInteractionStatus,
    LLMInteractionType,
)
from syntara.agent_orchestrator.exceptions import (
    AgentOrchestratorError,
    EmptyLLMResponseError,
    StructuredOutputValidationError,
)
from syntara.agent_orchestrator.models import GenericAgentResponse
from syntara.agent_orchestrator.models.agent_state import AgentState
from syntara.agent_orchestrator.utils.keyword_association import annotate_tools_with_relevance
from syntara.agent_orchestrator.utils.response_metadata import normalize_response_metadata
from syntara.agent_orchestrator.utils.response_size import (
    get_max_agent_response_bytes,
    merge_message_chunks,
    raise_if_response_too_large,
    response_chunk_size_bytes,
    response_message_size_bytes,
)
from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.core.utils.retry import retry_with_backoff
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.instrumentation import record_llm_call
from syntara.settings.cache.settings_cache import get_runtime_settings

if TYPE_CHECKING:
    from langchain.messages import AnyMessage

logger = structlog.stdlib.get_logger(__name__)


_INVALID_STREAM_MESSAGE = "The LLM stream returned an invalid response"

# Some providers format reasoning-model output with the chain-of-thought left
# inline in the answer text rather than split into its own field, wrapped in
# <think> tags — the convention used by DeepSeek-R1, Qwen3, and other open
# reasoning models. An OpenAI-compatible gateway that doesn't split this out
# leaves it in raw_message.text, where the balanced-object scan below would
# otherwise treat a JSON-shaped fragment drafted mid-reasoning as the answer.
# Stripping uses a linear scan (not regex) to avoid quadratic backtracking on
# adversarial inputs with many opening tags and no closing tag.


def _raise_invalid_stream() -> NoReturn:
    raise TypeError(_INVALID_STREAM_MESSAGE)


def _unpack_structured_response(response: object) -> tuple[object, AIMessage | None]:
    if isinstance(response, dict) and "parsed" in response:
        raw = response.get("raw")
        return response.get("parsed"), raw if isinstance(raw, AIMessage) else None
    return response, None


def _get_async_generator(
    runnable: Runnable[Sequence[BaseMessage], object], messages: Sequence[BaseMessage]
) -> AsyncGenerator[object, None] | None:
    stream = cast("object", runnable.astream(messages))
    if inspect.iscoroutine(stream):
        stream.close()
        return None
    if inspect.isasyncgen(stream):
        return cast("AsyncGenerator[object, None]", stream)
    return None


def _merge_partial_value(previous: object, current: object) -> object:
    """Merge partial structured stream dictionaries while retaining completed keys."""
    if isinstance(previous, dict) and isinstance(current, dict):
        merged: dict[str, object] = {key: value for key, value in previous.items() if isinstance(key, str)}
        for key, value in current.items():
            if isinstance(key, str):
                merged[key] = _merge_partial_value(merged.get(key), value)
        return merged
    return current


async def _invoke_nonstreaming_chat(
    runnable: Runnable[Sequence[BaseMessage], AIMessage], messages: Sequence[BaseMessage], max_response_bytes: int
) -> AIMessage:
    response = await runnable.ainvoke(messages)
    if not isinstance(response, AIMessage):
        _raise_invalid_stream()
    raise_if_response_too_large(response_message_size_bytes(response, max_response_bytes), max_response_bytes)
    return response


async def _stream_chat_response(
    runnable: Runnable[Sequence[BaseMessage], AIMessage], messages: Sequence[BaseMessage], max_response_bytes: int
) -> AIMessage:
    """Consume one chat completion incrementally and bound generated payload memory."""
    stream = _get_async_generator(cast("Runnable[Sequence[BaseMessage], object]", runnable), messages)
    if stream is None:
        return await _invoke_nonstreaming_chat(runnable, messages, max_response_bytes)

    chunks: list[AIMessageChunk] = []
    response_bytes = 0
    async for value in stream:
        if not isinstance(value, AIMessageChunk):
            _raise_invalid_stream()
        response_bytes += response_chunk_size_bytes(value, max_response_bytes - response_bytes)
        raise_if_response_too_large(response_bytes, max_response_bytes)
        chunks.append(value)

    return merge_message_chunks(chunks)


async def _invoke_nonstreaming_structured(
    runnable: Runnable[Sequence[BaseMessage], object], messages: Sequence[BaseMessage], max_response_bytes: int
) -> dict[str, object]:
    response = await runnable.ainvoke(messages)
    parsed, raw = _unpack_structured_response(response)
    if raw is not None:
        raise_if_response_too_large(response_message_size_bytes(raw, max_response_bytes), max_response_bytes)
    result: dict[str, object] = {"parsed": parsed, "raw": raw}
    if isinstance(response, dict):
        result["parsing_error"] = response.get("parsing_error")
    return result


def _collect_structured_raw_chunk(
    raw: object,
    raw_chunks: list[AIMessageChunk],
    raw_message: AIMessage | None,
    response_bytes: int,
    max_response_bytes: int,
) -> tuple[AIMessage | None, int]:
    if isinstance(raw, AIMessageChunk):
        response_bytes += response_chunk_size_bytes(raw, max_response_bytes - response_bytes)
        raise_if_response_too_large(response_bytes, max_response_bytes)
        raw_chunks.append(raw)
    elif isinstance(raw, AIMessage):
        if not raw_chunks:
            response_bytes += response_message_size_bytes(raw, max_response_bytes - response_bytes)
            raise_if_response_too_large(response_bytes, max_response_bytes)
        raw_message = raw
    return raw_message, response_bytes


async def _stream_structured_response(
    runnable: Runnable[Sequence[BaseMessage], object], messages: Sequence[BaseMessage], max_response_bytes: int
) -> dict[str, object]:
    """Consume a structured runnable while bounding its underlying raw response."""
    stream = _get_async_generator(runnable, messages)
    if stream is None:
        return await _invoke_nonstreaming_structured(runnable, messages, max_response_bytes)

    partial_output: dict[str, object] = {}
    raw_chunks: list[AIMessageChunk] = []
    raw_message: AIMessage | None = None
    response_bytes = 0
    async for value in stream:
        if not isinstance(value, dict):
            _raise_invalid_stream()
        raw_message, response_bytes = _collect_structured_raw_chunk(
            value.get("raw"), raw_chunks, raw_message, response_bytes, max_response_bytes
        )

        for key, partial_value in value.items():
            if isinstance(key, str) and key != "raw":
                partial_output[key] = _merge_partial_value(partial_output.get(key), partial_value)

    if raw_chunks:
        partial_output["raw"] = merge_message_chunks(raw_chunks)
    elif raw_message is not None:
        partial_output["raw"] = raw_message
    return partial_output


@lru_cache(maxsize=64)
def _compiled_schema_validator(schema_key: str) -> jsonschema.Draft7Validator:
    """Compile a validator for the canonical JSON dump of a response schema."""
    return jsonschema.Draft7Validator(_json.loads(schema_key))


def _schema_validator(response_schema: dict[str, Any]) -> jsonschema.Draft7Validator:
    """Return a compiled validator for ``response_schema``, cached across calls.

    Validators are compiled per check site otherwise — several times per
    structured response and once per embedded-JSON candidate — for a schema
    that is identical within (and often across) node executions. The dict is
    unhashable, so the canonical JSON dump is the cache key.
    """
    return _compiled_schema_validator(_json.dumps(response_schema, sort_keys=True))


def _enforce_raw_response_size(raw_message: AIMessage | None, max_response_bytes: int) -> None:
    """Apply the response-size guard to a structured result's raw message."""
    if raw_message is not None:
        response_bytes = response_message_size_bytes(raw_message, max_response_bytes)
        raise_if_response_too_large(response_bytes, max_response_bytes)


def _default_task_agent_prompt() -> str:
    """Resolve default for ``agentic.task_agent_system_prompt``.

    Keeps the agent functional before the settings seeder has run.
    """
    from syntara.core.config.base import get_settings  # noqa: PLC0415

    return (
        f"You are an information assistant for the {get_settings().product_name} automation system. "
        "Answer user questions concisely and accurately. "
        "Focus on providing helpful, direct answers about tools, services, and capabilities."
    )


class _InvocationContext(NamedTuple):
    """Context fields extracted from AgentState for audit events."""

    session_id: str
    invocation_id: UUID
    execution_id: UUID | None
    request_id: UUID | None
    metadata: dict[str, Any]
    activity_id: str | None
    activity_name: str | None


class GenericAgent(BaseAgent):
    """Agent for answering information queries using LangChain LLM.

    Uses LangChain with OpenRouter to provide natural language answers
    to user questions about tools, services, and capabilities.
    """

    def __init__(self, llm: ChatOpenAI, available_tools: list[BaseTool]) -> None:
        """Initialize GenericAgent with LangChain LLM.

        Args:
            llm: Configured ChatOpenAI instance (from openrouter_config)
            available_tools: Tools that are available to the LLM

        """
        super().__init__()
        self.llm: ChatOpenAI = llm
        self.available_tools = available_tools
        # Token entries billed by retry attempts that ended in a validation
        # failure. The instance lives for a single node execution (retries
        # included), so the stash cannot leak across graph re-entries.
        self._retry_billed_token_entries: list[dict[str, Any]] = []
        # Conversation as it entered this node execution, captured on the first
        # attempt. A retryable failure restores it so the retry replays the
        # original request instead of the failed attempt's final message.
        self._node_entry_messages: list[AnyMessage] | None = None

    @retry_with_backoff
    async def _execute(self, state: AgentState) -> AgentState:
        """Execute GenericAgent-specific logic: query LLM for answer.

        Args:
            state: LangGraph state containing enhanced prompt and metadata

        Returns:
            GenericAgentResponse SQLModel instance with LLM-generated answer

        """
        # Extract context from AgentState
        session_id = state["session_id"]
        invocation_id = state["invocation_id"]
        execution_id = state.get("execution_id", None)
        request_id = state.get("request_id", None)

        # Capture the node-entry conversation on the first attempt only:
        # retry_with_backoff re-enters _execute with the same (mutated) state,
        # so the snapshot must not be overwritten by a failed attempt's
        # leftover messages.
        if self._node_entry_messages is None:
            self._node_entry_messages = list(state.get("messages") or [])

        # Emit START event
        AuditEventDispatcher.dispatch(
            AgentExecutionEvent(
                agent_type="generic_agent",
                session_id=session_id,
                invocation_id=invocation_id,
                execution_id=execution_id,
                request_id=request_id,
                status=AgentExecutionStatus.STARTED,
            )
        )

        try:
            response_schema = state.get("response_schema")

            # Case B: Structured output with no tools - use .with_structured_output() directly
            if response_schema and not self.available_tools:
                state = await self._execute_structured(state, response_schema)
            else:
                # Standard execution (with or without tools)
                state = await self._execute_standard(state)

                # Case A: Structured output with tools - run extraction after the
                # FINAL tool-loop round only. Intermediate rounds carry preamble
                # text plus tool calls and route to the ToolNode; extracting there
                # would parse the preamble against the schema (failing validation
                # for schemas with required fields) and bill a useless extraction
                # call per round.
                last_message = state["messages"][-1]
                if (
                    response_schema
                    and self.available_tools
                    and not (isinstance(last_message, AIMessage) and last_message.tool_calls)
                ):
                    state = await self._extract_structured_output(state, response_schema)

            # Emit COMPLETED event
            AuditEventDispatcher.dispatch(
                AgentExecutionEvent(
                    agent_type="generic_agent",
                    session_id=session_id,
                    invocation_id=invocation_id,
                    execution_id=execution_id,
                    request_id=request_id,
                    status=AgentExecutionStatus.COMPLETED,
                )
            )

            return state

        except Exception as e:
            # Emit FAILED event
            AuditEventDispatcher.dispatch(
                AgentExecutionEvent(
                    agent_type="generic_agent",
                    session_id=session_id,
                    invocation_id=invocation_id,
                    execution_id=execution_id,
                    request_id=request_id,
                    status=AgentExecutionStatus.FAILED,
                    error_type=type(e).__name__,
                )
            )
            raise

    @staticmethod
    def _extract_context(state: AgentState) -> _InvocationContext:
        """Extract common invocation context from AgentState.

        Args:
            state: LangGraph state containing session/invocation metadata

        Returns:
            _InvocationContext with all extracted fields

        """
        metadata = state.get("metadata") or {}
        return _InvocationContext(
            session_id=state["session_id"],
            invocation_id=state["invocation_id"],
            execution_id=state.get("execution_id", None),
            request_id=state.get("request_id", None),
            metadata=metadata,
            activity_id=metadata.get("activity_id"),
            activity_name=metadata.get("activity_name"),
        )

    def _dispatch_llm_error(
        self,
        ctx: _InvocationContext,
        interaction_type: LLMInteractionType,
        error_type: str,
        status: LLMInteractionStatus = LLMInteractionStatus.ERROR,
        *,
        tools_available: int | None = None,
        response_schema_provided: bool | None = None,
    ) -> None:
        """Dispatch an ERROR (or EMPTY_RESPONSE) LLMInteractionEvent with the shared base fields."""
        optional_fields: dict[str, Any] = {}
        if tools_available is not None:
            optional_fields["tools_available"] = tools_available
        if response_schema_provided is not None:
            optional_fields["response_schema_provided"] = response_schema_provided
        AuditEventDispatcher.dispatch(
            LLMInteractionEvent(
                session_id=ctx.session_id,
                invocation_id=ctx.invocation_id,
                execution_id=ctx.execution_id,
                request_id=ctx.request_id,
                interaction_type=interaction_type,
                model_name=getattr(self.llm, "model_name", "unknown"),
                status=status,
                error_type=error_type,
                activity_id=ctx.activity_id,
                activity_name=ctx.activity_name,
                **optional_fields,
            )
        )

    async def _execute_standard(self, state: AgentState) -> AgentState:
        """Execute standard LLM call with tools.

        Args:
            state: LangGraph state containing enhanced prompt and metadata

        Returns:
            Updated state with LLM response

        """
        ctx = self._extract_context(state)

        # Annotate tools with keyword relevance hints before binding
        # Use original_prompt (raw user input) — the enhanced prompt includes
        # context sections that dilute keyword scores.
        prompt = state.get("original_prompt", "")
        annotated_tools = annotate_tools_with_relevance(prompt, self.available_tools)

        # Bind tools only when available. Some OpenAI-compatible providers reject
        # requests that include an empty ``tools`` array.
        llm_for_call = self.llm.bind_tools(annotated_tools) if annotated_tools else self.llm
        # Use state["prompt"] which contains the context-enhanced prompt
        # (with retrieved documents) from the orchestrator, rather than
        # state["messages"] which only has the original user input.
        system_prompt = await get_runtime_settings().get_str(
            "agentic.task_agent_system_prompt",
            default=_default_task_agent_prompt(),
        )
        messages: list[AnyMessage] = [
            SystemMessage(content=system_prompt),
            HumanMessage(content=state["prompt"]),
        ]
        # On re-entry after tool execution, carry forward tool-call history
        # (AIMessage with tool_calls + ToolMessage with results).
        messages.extend(msg for msg in state["messages"] if not isinstance(msg, HumanMessage))
        max_response_bytes = state.get("max_response_bytes")
        if max_response_bytes is None:
            max_response_bytes = await get_max_agent_response_bytes()
        result_message = await record_llm_call(
            get_metrics_recorder(),
            lambda: _stream_chat_response(
                cast("Runnable[Sequence[BaseMessage], AIMessage]", llm_for_call), messages, max_response_bytes
            ),
            model=getattr(self.llm, "model_name", None),
        )

        # Tool-call-only responses (empty text but tool_calls present) are valid;
        # check BEFORE mutating state so retry_with_backoff replays the original messages.
        answer = str(result_message.text)
        if (not answer or not answer.strip()) and not result_message.tool_calls:
            # Emit EMPTY_RESPONSE event before raising
            self._dispatch_llm_error(
                ctx,
                LLMInteractionType.STANDARD,
                "EmptyLLMResponseError",
                status=LLMInteractionStatus.EMPTY_RESPONSE,
            )
            raise EmptyLLMResponseError(invocation_id=str(ctx.invocation_id))

        # Emit SUCCESS event after successful LLM call
        tool_calls_count = len(result_message.tool_calls) if result_message.tool_calls else 0
        AuditEventDispatcher.dispatch(
            LLMInteractionEvent(
                session_id=ctx.session_id,
                invocation_id=ctx.invocation_id,
                execution_id=ctx.execution_id,
                request_id=ctx.request_id,
                interaction_type=LLMInteractionType.STANDARD,
                model_name=getattr(self.llm, "model_name", "unknown"),
                status=LLMInteractionStatus.SUCCESS,
                tools_available=len(self.available_tools),
                tool_calls_made=tool_calls_count,
                response_schema_provided=bool(state.get("response_schema")),
                activity_id=ctx.activity_id,
                activity_name=ctx.activity_name,
            )
        )

        # Collect token usage from LLM response for post-LLM update. The state
        # graph merges llm_token_usage_log with operator.add, so the value a
        # node execution returns must hold only entries billed during that
        # execution — earlier executions' entries already live in the channel.
        # Entries stashed by failed retry attempts are merged back in here.
        token_entry = self._build_token_usage_entry(result_message)
        self._write_node_token_delta(state, [token_entry] if token_entry is not None else [])

        # Update AgentState
        state["messages"] = [result_message]
        response_metadata = normalize_response_metadata(
            result_message.response_metadata,
            usage_metadata=getattr(result_message, "usage_metadata", None),
        )
        response_model: GenericAgentResponse = GenericAgentResponse(content=answer, response_metadata=response_metadata)

        state["result"] = response_model.model_dump(by_alias=True)

        return state

    async def _execute_structured(self, state: AgentState, response_schema: dict[str, Any]) -> AgentState:
        """Execute with structured output directly (no tools).

        Args:
            state: LangGraph state
            response_schema: JSON Schema for structured output

        Returns:
            Updated state with structured output

        """
        ctx = self._extract_context(state)

        max_response_bytes = state.get("max_response_bytes")
        if max_response_bytes is None:
            max_response_bytes = await get_max_agent_response_bytes()

        try:
            # include_raw=True so we can read provider usage from the AIMessage
            structured_llm = self.llm.with_structured_output(response_schema, method="json_mode", include_raw=True)
            schema_str = _json.dumps(response_schema, indent=2)
            system_prompt = await get_runtime_settings().get_str(
                "agentic.task_agent_system_prompt",
                default=_default_task_agent_prompt(),
            )
            messages = [
                SystemMessage(
                    content=f"{system_prompt}\n\n"
                    "You MUST respond with ONLY a valid JSON object matching this exact schema:\n\n"
                    f"```json\n{schema_str}\n```\n\n"
                    "Use exactly the property names from the schema. "
                    "Do not include any text outside the JSON object."
                ),
                HumanMessage(content=state["prompt"]),
            ]

            structured_response = await record_llm_call(
                get_metrics_recorder(),
                lambda: _stream_structured_response(
                    cast("Runnable[Sequence[BaseMessage], object]", structured_llm), messages, max_response_bytes
                ),
                model=getattr(self.llm, "model_name", None),
            )
            parsed_output, raw_message = self._unpack_structured_response(structured_response)
            _enforce_raw_response_size(raw_message, max_response_bytes)

            # Same candidate resolution as the post-tool-loop extraction path:
            # the sole tool-call arguments, then the json_mode parse, then a
            # JSON object embedded in the raw message text. A parsed body that
            # violates the schema (an empty object when the schema requires
            # properties) must fail the step instead of silently completing it
            # — with or without tool calls on the response. A forced
            # structured-output tool call that could not be recovered is
            # treated the same way when nothing was parsed at all.
            forced_tool_call = raw_message is not None and bool(raw_message.tool_calls)
            raw_text = raw_message.text if raw_message is not None else None
            candidate = self._resolve_extraction_candidate(parsed_output, raw_message, raw_text, response_schema)
            if candidate is None and (parsed_output is not None or forced_tool_call):
                self._fail_toolless_structured_output(ctx, raw_message)
            if candidate is not None:
                parsed_output, strategy = candidate
        except AgentOrchestratorError:
            # Typed errors must propagate to the retry layer, not degrade to
            # the standard-execution fallback below.
            raise
        except Exception as e:  # noqa: BLE001
            # Emit ERROR event before fallback
            self._dispatch_llm_error(
                ctx,
                LLMInteractionType.STRUCTURED_OUTPUT,
                type(e).__name__,
                tools_available=0,
                response_schema_provided=True,
            )
            logger.warning("Structured output failed, falling back to standard execution", exc_info=True)
            state = await self._execute_standard(state)
            self._mark_structured_fallback(state)
            return state

        # include_raw=True returns parse failures as {parsed: None, raw: ...} instead of
        # raising — treat like the exception path: count billed tokens, then degrade to
        # standard execution (pre-include_raw behavior).
        if parsed_output is None:
            return await self._fallback_to_standard_after_parse_failure(ctx, state, raw_message)

        # Emit SUCCESS event after successful structured output
        AuditEventDispatcher.dispatch(
            LLMInteractionEvent(
                session_id=ctx.session_id,
                invocation_id=ctx.invocation_id,
                execution_id=ctx.execution_id,
                request_id=ctx.request_id,
                interaction_type=LLMInteractionType.STRUCTURED_OUTPUT,
                model_name=getattr(self.llm, "model_name", "unknown"),
                status=LLMInteractionStatus.SUCCESS,
                tools_available=0,  # No tools in structured mode
                response_schema_provided=True,
                fallback_strategy_used=strategy,
                activity_id=ctx.activity_id,
                activity_name=ctx.activity_name,
            )
        )

        token_entry = self._build_token_usage_entry(raw_message) if raw_message is not None else None
        self._write_node_token_delta(state, [token_entry] if token_entry is not None else [])
        if raw_message is not None:
            state["messages"] = [self._routing_safe_message(raw_message, parsed_output)]

        result_dict = GenericAgentResponse(
            content=parsed_output,
            response_metadata=normalize_response_metadata(
                getattr(raw_message, "response_metadata", None),
                usage_metadata=getattr(raw_message, "usage_metadata", None),
            ),
        ).model_dump(by_alias=True)
        result_dict["structured_output_metadata"] = {"fallback_strategy_used": strategy}
        state["result"] = result_dict

        return state

    def _fail_toolless_structured_output(self, ctx: _InvocationContext, raw_message: AIMessage | None) -> NoReturn:
        """Emit the validation-error event, park billed tokens, and fail the step.

        Called from inside the structured try block so the audit event fires
        before the raise; the AgentOrchestratorError clause re-raises the typed
        error past the broad fallback.
        """
        self._dispatch_llm_error(
            ctx,
            LLMInteractionType.STRUCTURED_OUTPUT,
            "StructuredOutputValidationError",
            tools_available=0,
            response_schema_provided=True,
        )
        # The provider was billed for the failed attempt even though the node
        # never returned — park the entry so the retry's success write reports
        # every attempt's usage instead of only the final one.
        failed_entry = self._build_token_usage_entry(raw_message) if raw_message is not None else None
        if failed_entry is not None:
            self._retry_billed_token_entries.append(failed_entry)
        raise StructuredOutputValidationError(invocation_id=str(ctx.invocation_id))

    async def _fallback_to_standard_after_parse_failure(
        self, ctx: _InvocationContext, state: AgentState, raw_message: AIMessage | None
    ) -> AgentState:
        """Degrade a parsed-None structured response to standard execution.

        ``include_raw=True`` returns parse failures as ``{parsed: None, ...}``
        instead of raising: count the billed structured call, run the standard
        path, and record that no structured strategy produced the result.
        """
        self._dispatch_llm_error(
            ctx,
            LLMInteractionType.STRUCTURED_OUTPUT,
            "StructuredOutputParseError",
            tools_available=0,
            response_schema_provided=True,
        )
        logger.warning("Structured output parse returned None, falling back to standard execution")
        structured_token_entry = self._build_token_usage_entry(raw_message) if raw_message is not None else None
        state = await self._execute_standard(state)
        # _execute_standard replaces llm_token_usage_log — keep the billed structured call.
        if structured_token_entry is not None:
            fallback_log = list(state.get("llm_token_usage_log") or [])
            state["llm_token_usage_log"] = [structured_token_entry, *fallback_log]
        self._mark_structured_fallback(state)
        return state

    async def _extract_structured_output(self, state: AgentState, response_schema: dict[str, Any]) -> AgentState:
        """Post-tool-loop extraction: reformat result into schema.

        Args:
            state: State after tool execution
            response_schema: JSON Schema for structured output

        Returns:
            Updated state with structured content

        Raises:
            StructuredOutputValidationError: If the extraction response is parsed
                but violates the schema and no recovery path produces valid content.

        """
        ctx = self._extract_context(state)

        max_response_bytes = state.get("max_response_bytes")
        if max_response_bytes is None:
            max_response_bytes = await get_max_agent_response_bytes()

        try:
            result_dict = state.get("result")
            if not result_dict:
                return state

            current_answer = result_dict.get("content", "")
            if not current_answer:
                return state

            # include_raw=True so the extraction LLM call is counted in token totals
            extraction_llm = self.llm.with_structured_output(response_schema, method="json_mode", include_raw=True)
            schema_str = _json.dumps(response_schema, indent=2)
            extraction_messages = [
                SystemMessage(
                    content="Extract and format the following information into this exact JSON schema:\n\n"
                    f"```json\n{schema_str}\n```\n\n"
                    "Use exactly the property names from the schema. "
                    "Do not include any text outside the JSON object."
                ),
                HumanMessage(content=f"Extract from this text:\n\n{current_answer}"),
            ]

            structured_response = await record_llm_call(
                get_metrics_recorder(),
                lambda: _stream_structured_response(
                    cast("Runnable[Sequence[BaseMessage], object]", extraction_llm),
                    extraction_messages,
                    max_response_bytes,
                ),
                model=getattr(self.llm, "model_name", None),
            )
            parsed_output, raw_message = self._unpack_structured_response(structured_response)
            _enforce_raw_response_size(raw_message, max_response_bytes)

            # Count provider tokens for the extraction call even when parsing fails —
            # the LLM was billed regardless of whether parsed_output is usable.
            token_entry = self._build_token_usage_entry(raw_message) if raw_message is not None else None
            if token_entry is not None:
                existing_log = list(state.get("llm_token_usage_log") or [])
                existing_log.append(token_entry)
                state["llm_token_usage_log"] = existing_log

            candidate = self._resolve_extraction_candidate(parsed_output, raw_message, current_answer, response_schema)

            if candidate is None and parsed_output is None:
                result_dict["structured_output_metadata"] = {"fallback_strategy_used": "none"}
                return state

            if candidate is None:
                # Parsed but schema-violating with nothing to recover — the step
                # must not complete with empty content. Raised inside the try;
                # the AgentOrchestratorError clause below lets it propagate.
                self._dispatch_llm_error(
                    ctx,
                    LLMInteractionType.EXTRACTION,
                    "StructuredOutputValidationError",
                    response_schema_provided=True,
                )
                # The tool loop and extraction call were both billed for this
                # attempt. Their entries were written as this node execution's
                # delta, which the next retry attempt overwrites — park them so
                # the eventual success write reports every attempt's usage.
                self._stash_node_token_delta(state)
                # The tool loop also replaced the conversation with its final
                # message; restore the node-entry messages so the retry replays
                # the original request instead of a stale AIMessage.
                self._restore_node_entry_messages(state)
                # Raised inside the try so the audit event above is emitted first;
                # the AgentOrchestratorError clause re-raises it past the fallback.
                raise StructuredOutputValidationError(  # noqa: TRY301
                    invocation_id=str(ctx.invocation_id)
                )

            # Emit SUCCESS only when extraction produced usable structured output
            resolved_output, strategy = candidate
            AuditEventDispatcher.dispatch(
                LLMInteractionEvent(
                    session_id=ctx.session_id,
                    invocation_id=ctx.invocation_id,
                    execution_id=ctx.execution_id,
                    request_id=ctx.request_id,
                    interaction_type=LLMInteractionType.EXTRACTION,
                    model_name=getattr(self.llm, "model_name", "unknown"),
                    status=LLMInteractionStatus.SUCCESS,
                    response_schema_provided=True,
                    fallback_strategy_used=strategy,
                    activity_id=ctx.activity_id,
                    activity_name=ctx.activity_name,
                )
            )

            result_dict["content"] = resolved_output
            result_dict["structured_output_metadata"] = {"fallback_strategy_used": strategy}
        except AgentOrchestratorError:
            # Typed errors must propagate to the retry layer, not degrade to
            # the keep-raw-text fallback below.
            raise
        except Exception as e:  # noqa: BLE001
            # Emit ERROR event before fallback
            self._dispatch_llm_error(ctx, LLMInteractionType.EXTRACTION, type(e).__name__)
            logger.warning("Structured output extraction failed, keeping raw text", exc_info=True)
            result_dict = state.get("result")
            if result_dict:
                result_dict["structured_output_metadata"] = {"fallback_strategy_used": "none"}
            return state

        return state

    @staticmethod
    def _unpack_structured_response(response: object) -> tuple[object, AIMessage | None]:
        """Unpack ``with_structured_output(..., include_raw=True)`` response."""
        return _unpack_structured_response(response)

    @staticmethod
    def _matches_response_schema(output: object, response_schema: dict[str, Any]) -> bool:
        """Check whether structured output satisfies the configured schema."""
        return _schema_validator(response_schema).is_valid(output)

    @staticmethod
    def _is_usable_candidate(output: object, response_schema: dict[str, Any]) -> bool:
        """Check whether ``output`` is schema-valid and not a degenerate stand-in for it.

        Every extraction candidate — the sole tool-call arguments, the
        json_mode parse, and any JSON object recovered from the answer text —
        goes through this one predicate, so a degenerate match from an earlier
        candidate can never outrank a populated one later in the chain.
        """
        return GenericAgent._matches_response_schema(output, response_schema) and not GenericAgent._is_degenerate(
            output, response_schema
        )

    @staticmethod
    def _tool_call_output_matching_schema(raw_message: AIMessage, response_schema: dict[str, Any]) -> object | None:
        """Return the sole tool-call arguments when they are a usable structured-output candidate."""
        tool_calls = raw_message.tool_calls or []
        if len(tool_calls) != 1:
            return None

        candidate = tool_calls[0].get("args")
        if candidate is None:
            return None

        return candidate if GenericAgent._is_usable_candidate(candidate, response_schema) else None

    @staticmethod
    def _is_degenerate(output: object, response_schema: dict[str, Any]) -> bool:
        """Check whether ``output`` is a dict sharing none of the schema's declared properties.

        A schema without a ``required`` array makes ``{}`` a valid instance, so
        schema validation alone can't distinguish a real-but-sparse answer from
        an empty one. Comparing keys against ``properties`` catches the empty
        case, but it's a blunt filter: ``{}`` against a schema with any
        declared properties is always treated as degenerate, even when every
        property is optional and an empty answer would otherwise be legitimate.
        """
        properties = response_schema.get("properties")
        if not isinstance(output, dict) or not isinstance(properties, dict) or not properties:
            return False
        return not (output.keys() & properties.keys())

    def _resolve_extraction_candidate(
        self,
        parsed_output: object,
        raw_message: AIMessage | None,
        current_answer: object,
        response_schema: dict[str, Any],
    ) -> tuple[object, str] | None:
        """Return the first usable structured-output candidate and its strategy.

        Candidate order: the sole tool-call arguments, the json_mode parse, then
        a JSON object embedded in the answer text (object-rooted — see
        ``_json_payload_matching_schema``). Gateways that force the structured
        result into a tool call can empty the message content, so a later
        candidate often rescues an unusable earlier one. Every candidate is
        checked with ``_is_usable_candidate``, not schema validity alone: a
        dict that is schema-valid only because the schema has no ``required``
        fields (an empty object, or one sharing none of the schema's
        properties) is degenerate and treated as unusable, so it doesn't
        outrank a populated candidate later in the chain — whether that
        degenerate value shows up as the tool-call args, the json_mode parse,
        or a JSON object recovered from the answer text.

        Used by both structured paths: the post-tool-loop extraction passes the
        tool-loop's final answer as ``current_answer``; the toolless path
        passes the raw message text, so a json_mode parse failure can still be
        recovered from the text the provider actually returned.
        """
        if raw_message is not None and raw_message.tool_calls:
            tool_call_output = self._tool_call_output_matching_schema(raw_message, response_schema)
            if tool_call_output is not None:
                return tool_call_output, "tool_call_args"

        if parsed_output is not None and self._is_usable_candidate(parsed_output, response_schema):
            return parsed_output, "json_mode"

        if isinstance(current_answer, str):
            text_payload = self._json_payload_matching_schema(current_answer, response_schema)
            if text_payload is not None:
                return text_payload, "text_parse"

        return None

    @staticmethod
    def _strip_reasoning_preamble(text: str) -> str:
        r"""Remove a leading ``<think>...</think>`` reasoning preamble.

        A reasoning model's draft JSON, written out loud while it thinks through
        the answer, can otherwise look like a usable candidate to the balanced-
        object scan and get recovered ahead of the real, final answer. An
        unterminated tag (the token budget ran out mid-thought) has no usable
        content after it either, so everything from the opening tag on is
        dropped in that case too.

        Only a leading block is stripped — a ``<think>`` that appears inside
        prose or inside a JSON string value (e.g. ``{"note": "<thinking>"}``)
        is left intact. The check requires a complete ``<think>`` opening tag
        (``>`` or whitespace after ``<think``) so ``<thinking>`` does not
        trigger truncation. The scan is linear (``str.find``) to avoid quadratic
        regex backtracking on adversarial inputs with many opening tags.
        """
        # Find leading preamble after optional whitespace
        lstrip = text.lstrip()
        if not lstrip:
            return text
        low_lstrip = lstrip.lower()
        if not low_lstrip.startswith("<think"):
            return text
        # After "<think", next char must be ">" or whitespace to avoid "<thinking>"
        think_len = len("<think")
        if len(low_lstrip) > think_len:
            nxt = low_lstrip[think_len]
            if nxt not in (">", " ", "\t", "\n", "\r", "/"):
                return text
        # Find end of opening tag
        open_end = low_lstrip.find(">")
        if open_end == -1:
            return text
        # Find closing tag
        close_start = low_lstrip.find("</think>", open_end + 1)
        prefix_len = len(text) - len(lstrip)
        if close_start != -1:
            close_end = close_start + len("</think>")
            return text[prefix_len + close_end :]
        # No closing tag — drop from opening to end of text
        return ""

    @staticmethod
    def _json_payload_matching_schema(  # noqa: C901, PLR0912
        text: str, response_schema: dict[str, Any]
    ) -> object | None:
        r"""Return a usable JSON object for the schema with conservative provenance.

        When a gateway forces the structured result into a tool call, the model's
        answer often remains in the message text — as bare JSON, wrapped in prose,
        or trailed by stray characters. Scanning balanced object substrings lets
        any of those shapes be recovered before the step is failed. A degenerate
        substring (see ``_is_usable_candidate``) is skipped rather than returned,
        so a stray empty object ahead of the real answer doesn't win. An inline
        reasoning preamble (see ``_strip_reasoning_preamble``) is removed first,
        so a draft fragment from mid-reasoning can't be recovered as the answer.

        Recovery is object-rooted: array- or primitive-rooted payloads are only
        recovered when they make up the entire answer text, not from prose.

        To avoid returning a quoted object from untrusted context (e.g. a webhook
        payload the model reproduced in prose) as the agent's own decision, the
        text fallback is conservative: a stripped whole-text JSON is accepted;
        otherwise, only a trailing object is considered. Prose-embedded objects
        that are not at the end of the answer are left to fail the step, and the
        caller can distinguish this path via ``fallback_strategy_used: text_parse``.
        When the text contains only JSON objects and whitespace (no prose), the
        first usable object is still returned to handle concatenated gateway
        outputs like ``'{"a": "x"}{}'``.
        """
        text = GenericAgent._strip_reasoning_preamble(text)
        stripped = text.strip()
        if not stripped:
            return None
        # Whole-text JSON is the common case — bare object returned by the model
        try:
            payload: object = _json.loads(stripped)
            if GenericAgent._is_usable_candidate(payload, response_schema):
                return payload
        except ValueError:
            pass
        substrings = GenericAgent._json_object_substrings(text)
        if not substrings:
            return None
        # If text is pure JSON objects + whitespace (no prose), allow any object
        # to handle cases like '{"a": "x"}{}' where the first is the answer
        remaining = stripped
        for sub in substrings:
            remaining = remaining.replace(sub, "", 1)
        if not remaining.strip():
            for candidate in substrings:
                try:
                    payload = _json.loads(candidate)
                except ValueError:
                    continue
                if GenericAgent._is_usable_candidate(payload, response_schema):
                    return payload
        # Otherwise, only consider trailing objects to avoid quoting attacks
        for substring in reversed(substrings):
            if not stripped.endswith(substring):
                continue
            try:
                payload = _json.loads(substring)
            except ValueError:
                continue
            if GenericAgent._is_usable_candidate(payload, response_schema):
                return payload
        return None

    @staticmethod
    def _json_object_substrings(text: str) -> list[str]:
        """Extract balanced top-level ``{...}`` substrings, respecting string literals."""
        substrings: list[str] = []
        depth = 0
        start = -1
        index = 0
        length = len(text)
        while index < length:
            char = text[index]
            if char == '"':
                index = GenericAgent._skip_json_string(text, index)
                continue
            if char == "{":
                if depth == 0:
                    start = index
                depth += 1
            elif char == "}" and depth > 0:
                depth -= 1
                if depth == 0 and start >= 0:
                    substrings.append(text[start : index + 1])
            index += 1
        return substrings

    @staticmethod
    def _skip_json_string(text: str, start: int) -> int:
        """Return the index just past the string literal beginning at ``start``."""
        index = start + 1
        length = len(text)
        while index < length:
            char = text[index]
            if char == "\\":
                index += 2
                continue
            if char == '"':
                return index + 1
            index += 1
        return length

    @staticmethod
    def _mark_structured_fallback(state: AgentState) -> None:
        """Record that no structured-output strategy produced the result content."""
        result_dict = state.get("result")
        if isinstance(result_dict, dict):
            result_dict["structured_output_metadata"] = {"fallback_strategy_used": "none"}

    def _write_node_token_delta(self, state: AgentState, entries: list[dict[str, Any]]) -> None:
        """Write this node execution's billed-token entries to the state log.

        ``llm_token_usage_log`` is a reducer-accumulated state field: the graph
        merges whatever a node returns into the channel with ``operator.add``.
        The written value must therefore contain only entries billed during
        this node execution — earlier executions' entries already live in the
        channel and would be double-counted if repeated here. Entries parked by
        failed retry attempts are merged in and the stash cleared.
        """
        state["llm_token_usage_log"] = [*self._retry_billed_token_entries, *entries]
        self._retry_billed_token_entries.clear()

    @staticmethod
    def _routing_safe_message(raw_message: AIMessage, parsed_output: object) -> AIMessage:
        """Return the message to store for graph routing after structured output.

        A gateway that forces the structured result into a tool call leaves
        ``tool_calls`` on the raw message. The graph routes any message with
        tool calls to the ToolNode, which has no matching tool for a toolless
        agent — every recovered completion would dispatch a bogus tool call and
        re-enter the agent for another billed structured call. The resolved
        answer is therefore stored as plain JSON content with the tool calls
        stripped, so the node routes to END.
        """
        if not raw_message.tool_calls:
            return raw_message
        return AIMessage(
            content=_json.dumps(parsed_output),
            response_metadata=raw_message.response_metadata,
            usage_metadata=raw_message.usage_metadata,
        )

    def _stash_node_token_delta(self, state: AgentState) -> None:
        """Park this execution's billed-token entries for the next retry attempt.

        A validation failure raises after the provider was billed, and the
        retry re-runs from a state whose token log the next attempt overwrites.
        Moving the delta onto the instance keeps those entries available until
        a terminal write merges them back via ``_write_node_token_delta``.
        """
        log = state.get("llm_token_usage_log") or []
        if log:
            self._retry_billed_token_entries.extend(log)
            state["llm_token_usage_log"] = []

    def _restore_node_entry_messages(self, state: AgentState) -> None:
        """Restore the node-entry conversation for the next retry attempt.

        The tool loop replaces ``state["messages"]`` with its final AIMessage,
        so a retry would replay that stale message instead of the original
        request — an AIMessage carrying tool calls without a following
        ToolMessage is rejected by OpenAI-compatible endpoints, and even a
        plain one drops the mid-loop tool history. Restoring the first-attempt
        snapshot keeps retries semantically identical to the initial attempt.
        """
        if self._node_entry_messages is not None:
            state["messages"] = list(self._node_entry_messages)

    @staticmethod
    def _build_token_usage_entry(result_message: AIMessage) -> dict[str, Any] | None:
        """Extract token usage data from an AIMessage response.

        Args:
            result_message: AIMessage from the LLM provider

        Returns:
            Dict with input_tokens, output_tokens, and usage_details,
            or None if no token metadata is available.

        """
        usage_meta = result_message.usage_metadata
        if usage_meta and isinstance(usage_meta, dict):
            input_tokens = usage_meta.get("input_tokens")
            if input_tokens is not None:
                return {
                    "input_tokens": input_tokens,
                    "output_tokens": usage_meta.get("output_tokens") or 0,
                    "usage_details": dict(usage_meta),
                }

        # Fallback path: response_metadata["token_usage"]
        response_meta = result_message.response_metadata
        if response_meta and isinstance(response_meta, dict):
            token_usage = response_meta.get("token_usage")
            if token_usage and isinstance(token_usage, dict):
                prompt_tokens = token_usage.get("prompt_tokens")
                if prompt_tokens is not None:
                    return {
                        "input_tokens": prompt_tokens,
                        "output_tokens": token_usage.get("completion_tokens") or 0,
                        "usage_details": dict(token_usage),
                    }

        return None

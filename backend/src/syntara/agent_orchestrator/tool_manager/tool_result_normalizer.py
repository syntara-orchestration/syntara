"""Tool result normalization for MCP non-text content.

MCP tool results can carry content blocks that are not plain text: embedded
resources (a GitHub MCP ``get_file_contents`` response, for example, is an
``EmbeddedResource`` wrapping a ``TextResourceContents``), images, audio or
resource links. The LangChain MCP adapter collects those in the tool's
*artifact* rather than its text content, so a ToolMessage ends up with an
empty content (the LLM never sees the file) and pydantic objects in the
artifact slot, which the LangGraph checkpoint serializer cannot pack —
``TypeError: Type is not msgpack serializable: ToolMessage`` — killing the
streaming run.

This module normalizes such results:

* embedded *text* resources are surfaced into ``ToolMessage.content`` so the
  LLM can read them;
* non-text blocks (binary blobs, images, audio, resource links) are replaced
  by a short textual note in the content, so the LLM knows something was
  returned;
* the artifact is rebuilt from JSON-serializable dictionaries so it survives
  checkpointing for debugging and traces.
"""

import base64
import binascii
from typing import Any, overload

import structlog
from langchain_core.messages.tool import ToolMessage
from langgraph.types import Command
from mcp.types import (
    AudioContent,
    BlobResourceContents,
    EmbeddedResource,
    ImageContent,
    ResourceLink,
    TextResourceContents,
)

logger = structlog.stdlib.get_logger(__name__)

# Character budget for the bounded repr fallback on non-serializable objects.
_MAX_NOTE_LENGTH = 200
# Upper bound for embedded text surfaced into ToolMessage.content. A single MCP
# resource (a whole file, say) would otherwise flow unbounded into the content,
# the Redis stream and the model context. Matches the agent response byte cap.
_MAX_EMBEDDED_TEXT_LENGTH = 1_048_576
_EMBEDDED_TRUNCATION_MARKER = "\n\n[... truncated by orchestrator ...]"


@overload
def normalize_tool_result(result: ToolMessage) -> ToolMessage: ...


@overload
def normalize_tool_result(result: Command[Any]) -> Command[Any]: ...


def normalize_tool_result(result: Any) -> Any:
    """Return a tool result that is LLM-readable and checkpoint-serializable.

    Args:
        result: The ToolMessage (or Command) produced by a tool call.

    Returns:
        The same result with non-text MCP artifacts normalized: embedded text
        resources moved into the content, artifacts reduced to plain
        dictionaries. Results without artifacts are returned unchanged.

    """
    if isinstance(result, ToolMessage):
        return _normalize_tool_message(result)
    if isinstance(result, Command):
        return _normalize_command(result)
    return result  # runtime safety: tolerate unexpected shapes


def _normalize_command(command: Command[Any]) -> Command[Any]:
    """Normalize ToolMessages carried inside a Command's state update."""
    update = command.update
    if not isinstance(update, dict):  # defensive: tolerate runtime-shape violations
        return command
    changed = False
    new_update: dict[str, Any] = {}
    for key, value in update.items():
        if isinstance(value, list):
            new_value = [_normalize_tool_message(item) if isinstance(item, ToolMessage) else item for item in value]
            changed = changed or any(new is not old for new, old in zip(new_value, value, strict=False))
        else:
            new_value = value
        new_update[key] = new_value
    if not changed:
        return command
    return Command(update=new_update, goto=command.goto, graph=command.graph, resume=command.resume)


def _normalize_tool_message(message: ToolMessage) -> ToolMessage:
    """Normalize a single ToolMessage's content and artifact."""
    artifact = message.artifact
    if artifact is None or artifact in ("", []):
        return message

    items = artifact if isinstance(artifact, (list, tuple)) else [artifact]
    extra_texts: list[str] = []
    safe_artifact: list[Any] = []

    for item in items:
        extra_texts.extend(_extract_llm_text(item))
        safe_artifact.append(_to_serializable(item))

    new_content = _merge_content(message.content, extra_texts)
    new_artifact: Any = safe_artifact if isinstance(artifact, (list, tuple)) else safe_artifact[0]
    if isinstance(artifact, tuple):
        new_artifact = tuple(safe_artifact)

    if new_content == message.content and new_artifact == artifact:
        return message

    return message.model_copy(update={"content": new_content, "artifact": new_artifact})


def _extract_llm_text(item: Any) -> list[str]:  # noqa: ANN401, PLR0911 - artifact entries are heterogeneous
    """Return LLM-readable text segments for a non-text content block."""
    if isinstance(item, EmbeddedResource):
        resource = item.resource
        if isinstance(resource, TextResourceContents):
            return [_truncate_embedded_text(resource.text or "")]
        if isinstance(resource, BlobResourceContents):
            size = _decoded_size(resource.blob)
            mime = resource.mimeType or "unknown"
            # No URI here on purpose: it may carry userinfo or signed query
            # tokens, and this text is sent to the LLM provider.
            return [f"[binary resource returned ({mime}, {size} bytes)]"]
        return ["[embedded resource of unknown type returned]"]  # type: ignore[unreachable]  # future mcp resource types
    if isinstance(item, ImageContent):
        size = _decoded_size(item.data)
        return [f"[image returned ({item.mimeType}, {size} bytes)]"]
    if isinstance(item, AudioContent):
        return [f"[audio returned ({item.mimeType})]"]
    if isinstance(item, ResourceLink):
        # No URI here on purpose: it may carry userinfo or signed query
        # tokens, and this text is sent to the LLM provider.
        mime = item.mimeType or "unknown type"
        return [f"[resource link returned: {item.name} ({mime})]"]
    return []


def _to_serializable(value: Any) -> Any:  # noqa: ANN401 - mirrors arbitrary artifacts
    """Recursively convert a value into JSON/msgpack-serializable data."""
    if hasattr(value, "model_dump") and callable(value.model_dump):
        try:
            # mode="json" renders AnyUrl, datetime, UUID, Decimal and bytes as
            # their JSON forms (plain strings), matching the repo's JSON-safe
            # convention; a plain model_dump() would leave typed objects that
            # fall through to the repr() branch below and mangle the artifact.
            return _to_serializable(value.model_dump(mode="json"))
        except Exception:  # noqa: BLE001 - defensive: never fail a tool result
            logger.warning("Failed to serialize tool artifact entry", entry_type=type(value).__name__)
            return _bounded_repr(value)
    if isinstance(value, dict):
        return {key: _to_serializable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_to_serializable(item) for item in value]
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    # Unknown non-pydantic object: keep a bounded textual representation, and
    # surface it so the silent degradation is visible in logs.
    logger.warning("Tool artifact entry is not JSON-serializable; storing repr", entry_type=type(value).__name__)
    return _bounded_repr(value)


def _bounded_repr(value: Any) -> str:  # noqa: ANN401 - fallback for arbitrary objects
    """Return a repr of ``value`` bounded to ``_MAX_NOTE_LENGTH`` characters."""
    text = repr(value)
    if len(text) > _MAX_NOTE_LENGTH:
        # Reserve one character for the ellipsis so the result honours the bound.
        text = text[: _MAX_NOTE_LENGTH - 1] + "…"
    return text


def _decoded_size(data: str | None) -> int:
    """Return the decoded byte count of a base64 payload, tolerating bad input.

    MCP blob/image payloads are base64-encoded strings, so ``len(data)`` would
    report the encoded length rather than the real byte count.
    """
    if not data:
        return 0
    try:
        return len(base64.b64decode(data, validate=False))
    except (binascii.Error, ValueError):
        # Malformed base64: fall back to the encoded length rather than fail.
        return len(data)


def _truncate_embedded_text(text: str) -> str:
    """Bound embedded resource text before it enters the content/stream/context."""
    if len(text) <= _MAX_EMBEDDED_TEXT_LENGTH:
        return text
    keep = _MAX_EMBEDDED_TEXT_LENGTH - len(_EMBEDDED_TRUNCATION_MARKER)
    return text[:keep] + _EMBEDDED_TRUNCATION_MARKER


def _merge_content(content: Any, extra_texts: list[str]) -> Any:  # noqa: ANN401 - LangChain content is Any
    """Merge extracted text segments into the ToolMessage content."""
    extra_texts = [text for text in extra_texts if text]
    if not extra_texts:
        return content
    joined = "\n\n".join(extra_texts)
    if isinstance(content, str):
        return f"{content}\n\n{joined}" if content else joined
    if isinstance(content, list):
        return [*content, joined]
    return joined

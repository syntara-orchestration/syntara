"""Estimate and bound agent response payload bytes during provider streaming.

The estimator recursively counts common JSON-like values. For unsupported
objects it uses ``str(value)`` as a best-effort estimate; a custom serializer
may produce more bytes than that representation. Counts cover payload bytes,
not Python object or container overhead, so this is not a total heap-memory
limit.
"""

from collections.abc import Mapping

from langchain_core.messages import AIMessage, AIMessageChunk, message_chunk_to_message

from syntara.agent_orchestrator.exceptions import LLMResponseTooLargeError
from syntara.settings.cache.settings_cache import get_runtime_settings

DEFAULT_MAX_AGENT_RESPONSE_BYTES = 1_048_576
_UTF8_ONE_BYTE_MAX = 0x7F
_UTF8_TWO_BYTE_MAX = 0x7FF
_UTF8_THREE_BYTE_MAX = 0xFFFF
AGENT_RESPONSE_SIZE_SETTING = "agentic.max_response_size_bytes"


async def get_max_agent_response_bytes() -> int:
    """Return the configured response limit, falling back to the safe default."""
    try:
        settings = get_runtime_settings()
    except RuntimeError:
        return DEFAULT_MAX_AGENT_RESPONSE_BYTES
    return await settings.get_int(
        AGENT_RESPONSE_SIZE_SETTING,
        default=DEFAULT_MAX_AGENT_RESPONSE_BYTES,
    )


def utf8_size_bytes(value: str, limit_bytes: int | None = None) -> int:
    """Count UTF-8 bytes without allocating a second copy of a large string."""
    size_bytes = 0
    for character in value:
        codepoint = ord(character)
        if codepoint <= _UTF8_ONE_BYTE_MAX:
            size_bytes += 1
        elif codepoint <= _UTF8_TWO_BYTE_MAX:
            size_bytes += 2
        elif codepoint <= _UTF8_THREE_BYTE_MAX:
            size_bytes += 3
        else:
            size_bytes += 4
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
    return size_bytes


def _serialized_mapping_size(value: Mapping[object, object], limit_bytes: int | None) -> int:
    size_bytes = 0
    for key, item in value.items():
        remaining = limit_bytes - size_bytes if limit_bytes is not None else None
        size_bytes += _serialized_size_bytes(key, remaining)
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
        remaining = limit_bytes - size_bytes if limit_bytes is not None else None
        size_bytes += _serialized_size_bytes(item, remaining)
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
    return size_bytes


def _serialized_sequence_size(value: list[object] | tuple[object, ...], limit_bytes: int | None) -> int:
    size_bytes = 0
    for item in value:
        remaining = limit_bytes - size_bytes if limit_bytes is not None else None
        size_bytes += _serialized_size_bytes(item, remaining)
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
    return size_bytes


def _serialized_size_bytes(value: object, limit_bytes: int | None = None) -> int:
    """Estimate payload bytes, using ``str`` for unsupported object types.

    The fallback may undercount a custom serialized representation of an
    object. Provider response fields are expected to use strings, bytes,
    mappings, sequences, and scalar values, which are counted recursively.
    """
    if value is None or isinstance(value, bool | int | float):
        return 0 if value is None else len(str(value))
    if isinstance(value, str):
        return utf8_size_bytes(value, limit_bytes)
    if isinstance(value, bytes):
        return len(value)
    if isinstance(value, Mapping):
        return _serialized_mapping_size(value, limit_bytes)
    if isinstance(value, list | tuple):
        return _serialized_sequence_size(value, limit_bytes)
    return utf8_size_bytes(str(value), limit_bytes)


def response_chunk_size_bytes(chunk: AIMessageChunk, limit_bytes: int | None = None) -> int:
    """Estimate generated payload size, including tool arguments and metadata."""
    size_bytes = 0
    for value in (chunk.content, chunk.tool_call_chunks, chunk.additional_kwargs, chunk.response_metadata):
        size_bytes += _serialized_size_bytes(value, limit_bytes - size_bytes if limit_bytes is not None else None)
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
    return size_bytes


def response_message_size_bytes(message: AIMessage, limit_bytes: int | None = None) -> int:
    """Estimate generated payload size for a non-streaming adapter fallback."""
    size_bytes = 0
    for value in (message.content, message.tool_calls, message.additional_kwargs, message.response_metadata):
        size_bytes += _serialized_size_bytes(value, limit_bytes - size_bytes if limit_bytes is not None else None)
        if limit_bytes is not None and size_bytes > limit_bytes:
            return size_bytes
    return size_bytes


def raise_if_response_too_large(size_bytes: int, max_bytes: int) -> None:
    """Raise the typed non-retryable error when the streamed size exceeds the limit."""
    if size_bytes > max_bytes:
        raise LLMResponseTooLargeError(max_bytes=max_bytes)


def merge_message_chunks(chunks: list[AIMessageChunk]) -> AIMessage:
    """Merge chunks in a balanced tree to avoid quadratic repeated string copies."""
    if not chunks:
        return AIMessage(content="")

    merged_chunks = chunks
    while len(merged_chunks) > 1:
        next_level: list[AIMessageChunk] = []
        for index in range(0, len(merged_chunks), 2):
            if index + 1 < len(merged_chunks):
                next_level.append(merged_chunks[index] + merged_chunks[index + 1])
            else:
                next_level.append(merged_chunks[index])
        merged_chunks = next_level

    message = message_chunk_to_message(merged_chunks[0])
    if not isinstance(message, AIMessage):
        message_text = "The streamed LLM response did not produce an AI message"
        raise TypeError(message_text)
    return message

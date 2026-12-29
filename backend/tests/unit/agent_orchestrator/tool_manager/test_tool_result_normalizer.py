"""Unit tests for tool result normalization of MCP non-text content."""

from typing import Any
from uuid import uuid4

import mcp.types as mcp_types
import pytest
from langchain_core.messages import ToolMessage
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
from langgraph.types import Command
from pydantic import AnyUrl

from syntara.agent_orchestrator.tool_manager.tool_result_normalizer import normalize_tool_result

FILE_TEXT = "name: example\nversion: 1\n"


def _embedded_text_resource() -> mcp_types.EmbeddedResource:
    return mcp_types.EmbeddedResource(
        type="resource",
        resource=mcp_types.TextResourceContents(
            uri=AnyUrl("file:///repo/file.yaml"),
            mimeType="text/yaml",
            text=FILE_TEXT,
        ),
    )


def _embedded_blob_resource() -> mcp_types.EmbeddedResource:
    return mcp_types.EmbeddedResource(
        type="resource",
        resource=mcp_types.BlobResourceContents(
            uri=AnyUrl("file:///repo/logo.png"),
            mimeType="image/png",
            blob="aGVsbG8=",
        ),
    )


def _message(artifact: Any, content: Any = "") -> ToolMessage:  # noqa: ANN401
    return ToolMessage(
        content=content,
        artifact=artifact,
        tool_call_id="call_1",
        name="get_file_contents",
    )


class TestNormalizeToolMessage:
    """Normalization of ToolMessage content/artifact."""

    def test_message_without_artifact_is_returned_unchanged(self) -> None:
        message = ToolMessage(content="plain result", tool_call_id="call_1", name="tool")

        assert normalize_tool_result(message) is message

    @pytest.mark.parametrize("empty_artifact", [None, []])
    def test_message_with_empty_artifact_is_returned_unchanged(self, empty_artifact: Any) -> None:  # noqa: ANN401
        message = _message(empty_artifact)

        assert normalize_tool_result(message) is message

    def test_embedded_text_resource_is_surfaced_into_content(self) -> None:
        result = normalize_tool_result(_message([_embedded_text_resource()]))

        assert FILE_TEXT in result.content
        # The LLM-readable content is not empty anymore
        assert result.content

    def test_embedded_text_resource_is_truncated_when_oversized(self) -> None:
        from syntara.agent_orchestrator.tool_manager.tool_result_normalizer import (
            _EMBEDDED_TRUNCATION_MARKER,
            _MAX_EMBEDDED_TEXT_LENGTH,
        )

        oversized = mcp_types.EmbeddedResource(
            type="resource",
            resource=mcp_types.TextResourceContents(
                uri=AnyUrl("file:///repo/big.yaml"),
                mimeType="text/yaml",
                text="x" * (_MAX_EMBEDDED_TEXT_LENGTH + 1000),
            ),
        )

        result = normalize_tool_result(_message([oversized]))

        assert isinstance(result.content, str)
        assert len(result.content) <= _MAX_EMBEDDED_TEXT_LENGTH
        assert result.content.endswith(_EMBEDDED_TRUNCATION_MARKER)

    def test_embedded_text_resource_appended_to_existing_text(self) -> None:
        result = normalize_tool_result(_message([_embedded_text_resource()], content="partial output"))

        assert isinstance(result.content, str)
        assert result.content.startswith("partial output")
        assert FILE_TEXT in result.content

    def test_blob_resource_produces_note_and_serializable_artifact(self) -> None:
        result = normalize_tool_result(_message([_embedded_blob_resource()]))

        # "aGVsbG8=" decodes to 5 bytes; the note reports the decoded size.
        assert "[binary resource returned (image/png, 5 bytes)]" in result.content
        artifact = result.artifact[0]
        assert isinstance(artifact, dict)
        assert artifact["resource"]["blob"] == "aGVsbG8="
        # URIs survive as plain strings, not pydantic repr wrappers.
        uri = artifact["resource"]["uri"]
        assert isinstance(uri, str)
        assert "AnyUrl(" not in uri
        assert uri.startswith("file:///repo/logo.png")
        # The normalized artifact round-trips through the checkpoint serializer.
        serde = JsonPlusSerializer()
        assert serde.loads_typed(serde.dumps_typed(result)).artifact == result.artifact

    def test_blob_note_omits_uri_with_signed_query(self) -> None:
        """A pre-signed URL's query string is the credential; it must not reach the LLM."""
        signed = mcp_types.EmbeddedResource(
            type="resource",
            resource=mcp_types.BlobResourceContents(
                uri=AnyUrl(
                    "https://bucket.example.com/logo.png?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123/20261216"
                ),
                mimeType="image/png",
                blob="aGVsbG8=",
            ),
        )
        result = normalize_tool_result(_message([signed]))

        content = result.content if isinstance(result.content, str) else str(result.content)
        assert "X-Amz-Signature" not in content
        assert "AKIA123" not in content
        assert "bucket.example.com" not in content
        # The full URI stays available in the artifact for debugging.
        assert result.artifact[0]["resource"]["uri"] is not None

    def test_image_content_produces_note(self) -> None:
        image = mcp_types.ImageContent(type="image", data="aGVsbG8=", mimeType="image/png")
        result = normalize_tool_result(_message([image]))

        # "aGVsbG8=" decodes to 5 bytes; the note reports the decoded size.
        assert "[image returned (image/png, 5 bytes)]" in result.content

    def test_resource_link_produces_note(self) -> None:
        link = mcp_types.ResourceLink(type="resource_link", uri=AnyUrl("file:///repo/x.bin"), name="x.bin")
        result = normalize_tool_result(_message([link]))

        assert "[resource link returned: x.bin (unknown type)]" in result.content

    def test_resource_link_note_omits_uri_with_userinfo_and_signed_query(self) -> None:
        """Userinfo and signed query tokens in a resource link must not reach the LLM."""
        link = mcp_types.ResourceLink(
            type="resource_link",
            uri=AnyUrl("https://user:secret@cdn.example.com/doc.pdf?sig=abc123"),
            mimeType="application/pdf",
            name="doc.pdf",
        )
        result = normalize_tool_result(_message([link]))

        content = result.content if isinstance(result.content, str) else str(result.content)
        assert "user:secret" not in content
        assert "sig=abc123" not in content
        assert "cdn.example.com" not in content
        assert "[resource link returned: doc.pdf (application/pdf)]" in content
        # The full URI stays available in the artifact for debugging.
        assert result.artifact[0]["uri"] is not None

    def test_plain_text_artifact_keeps_content_and_stays_serializable(self) -> None:
        message = _message(["some structured payload"], content="done")

        result = normalize_tool_result(message)

        assert result.content == "done"
        assert result.artifact == ["some structured payload"]

    def test_normalization_result_survives_checkpoint_serialization(self) -> None:
        result = normalize_tool_result(_message([_embedded_text_resource()]))

        serde = JsonPlusSerializer()
        serialized = serde.dumps_typed(result)  # would raise TypeError before the fix
        restored = serde.loads_typed(serialized)

        assert isinstance(restored, ToolMessage)
        assert FILE_TEXT in restored.content

    def test_raw_artifact_fails_checkpoint_serialization(self) -> None:
        """Guard test: the unnormalized shape is what breaks checkpointing."""
        serde = JsonPlusSerializer()

        with pytest.raises(TypeError):
            serde.dumps_typed(_message([_embedded_text_resource()]))


class TestNormalizeCommand:
    """Normalization of Command results carrying ToolMessages."""

    def test_command_with_tool_messages_is_normalized(self) -> None:
        command: Command[Any] = Command(update={"messages": [_message([_embedded_text_resource()])]})

        result = normalize_tool_result(command)

        assert isinstance(result, Command)
        assert result.update is not None
        (message,) = result.update["messages"]
        assert FILE_TEXT in message.content

    def test_command_without_messages_is_returned_unchanged(self) -> None:
        command: Command[Any] = Command(update={"foo": "bar"})

        assert normalize_tool_result(command) is command


class TestWrapperIntegration:
    """The tool wrappers are the chokepoint: normalization must apply there."""

    async def test_async_wrapper_normalizes_embedded_resource(self, monkeypatch: pytest.MonkeyPatch) -> None:
        from unittest.mock import Mock

        from langchain_core.messages import ToolCall
        from langgraph.prebuilt.tool_node import ToolCallRequest

        from syntara.agent_orchestrator.tool_manager.execution_failure_handler import create_tool_awrapper

        async def _noop(*_args: object, **_kwargs: object) -> None:
            return None

        monkeypatch.setattr(
            "syntara.agent_orchestrator.tool_manager.execution_failure_handler.raise_if_invocation_cancelled",
            _noop,
        )

        async def execute(_request: ToolCallRequest) -> ToolMessage:
            return _message([_embedded_text_resource()])

        wrapper = create_tool_awrapper(session_id="s", invocation_id=uuid4())
        request = ToolCallRequest(
            tool_call=ToolCall(name="get_file_contents", args={}, id="call_1"),
            tool=Mock(),
            state={},
            runtime=Mock(),
        )

        result = await wrapper(request, execute)

        assert isinstance(result, ToolMessage)
        assert FILE_TEXT in result.content
        serde = JsonPlusSerializer()
        serde.dumps_typed(result)  # must not raise

    def test_sync_wrapper_normalizes_embedded_resource(self, monkeypatch: pytest.MonkeyPatch) -> None:
        from unittest.mock import Mock

        from langchain_core.messages import ToolCall
        from langgraph.prebuilt.tool_node import ToolCallRequest

        from syntara.agent_orchestrator.tool_manager.execution_failure_handler import create_tool_wrapper

        async def _noop(*_args: object, **_kwargs: object) -> None:
            return None

        monkeypatch.setattr(
            "syntara.agent_orchestrator.tool_manager.execution_failure_handler.raise_if_invocation_cancelled",
            _noop,
        )

        def execute(_request: ToolCallRequest) -> ToolMessage:
            return _message([_embedded_text_resource()])

        wrapper = create_tool_wrapper(session_id="s", invocation_id=uuid4())
        request = ToolCallRequest(
            tool_call=ToolCall(name="get_file_contents", args={}, id="call_1"),
            tool=Mock(),
            state={},
            runtime=Mock(),
        )

        result = wrapper(request, execute)

        assert isinstance(result, ToolMessage)
        assert FILE_TEXT in result.content
        serde = JsonPlusSerializer()
        serde.dumps_typed(result)  # must not raise

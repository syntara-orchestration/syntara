"""Unit tests for tool result normalization of MCP non-text content."""

from typing import Any
from uuid import uuid4

import mcp.types as mcp_types
import pytest
from langchain_core.messages import ToolMessage
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
from langgraph.types import Command

from syntara.agent_orchestrator.tool_manager.tool_result_normalizer import normalize_tool_result

FILE_TEXT = "name: example\nversion: 1\n"


def _embedded_text_resource() -> mcp_types.EmbeddedResource:
    return mcp_types.EmbeddedResource(
        type="resource",
        resource=mcp_types.TextResourceContents(
            uri="file:///repo/file.yaml",
            mimeType="text/yaml",
            text=FILE_TEXT,
        ),
    )


def _embedded_blob_resource() -> mcp_types.EmbeddedResource:
    return mcp_types.EmbeddedResource(
        type="resource",
        resource=mcp_types.BlobResourceContents(
            uri="file:///repo/logo.png",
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

    def test_embedded_text_resource_appended_to_existing_text(self) -> None:
        result = normalize_tool_result(_message([_embedded_text_resource()], content="partial output"))

        assert result.content.startswith("partial output")
        assert FILE_TEXT in result.content

    def test_blob_resource_produces_note_and_serializable_artifact(self) -> None:
        result = normalize_tool_result(_message([_embedded_blob_resource()]))

        assert "binary resource" in result.content
        assert "image/png" in result.content
        artifact = result.artifact[0]
        assert isinstance(artifact, dict)
        assert artifact["resource"]["blob"] == "aGVsbG8="

    def test_image_content_produces_note(self) -> None:
        image = mcp_types.ImageContent(type="image", data="aGVsbG8=", mimeType="image/png")
        result = normalize_tool_result(_message([image]))

        assert "[image returned (image/png, 8 bytes)]" in result.content

    def test_resource_link_produces_note(self) -> None:
        link = mcp_types.ResourceLink(type="resource_link", uri="file:///repo/x.bin", name="x.bin")
        result = normalize_tool_result(_message([link]))

        assert "file:///repo/x.bin" in result.content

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
        command = Command(update={"messages": [_message([_embedded_text_resource()])]})

        result = normalize_tool_result(command)

        assert isinstance(result, Command)
        (message,) = result.update["messages"]
        assert FILE_TEXT in message.content

    def test_command_without_messages_is_returned_unchanged(self) -> None:
        command = Command(update={"foo": "bar"})

        assert normalize_tool_result(command) is command

    def test_non_message_non_command_result_is_returned_unchanged(self) -> None:
        assert normalize_tool_result("raw string") == "raw string"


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

        assert FILE_TEXT in result.content
        serde = JsonPlusSerializer()
        serde.dumps_typed(result)  # must not raise

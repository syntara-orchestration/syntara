"""Unit tests for AO's authenticated Execution Plane dispatch activity."""

import asyncio
from collections.abc import Generator
from types import SimpleNamespace
from typing import Any, ClassVar, Self, cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid5

import pytest
from execution_plane_client.commands.results import TransportReceipt
from execution_plane_client.protocol import MessageEnvelope, ResourceReference
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneRejectedError,
    ExecutionPlaneUnavailableError,
)
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.activities.ep import ep_dispatch_activity as activity_module
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import (
    _work_runtime_context as build_runtime_context,
)
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_MAX_OUTPUT_BYTES_KEY, ENGINE_TIMEOUT_SECONDS_KEY

ACTIVITY_INFO_PATH = "syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity.activity.info"
EXECUTION_ID = "00000000-0000-0000-0000-000000000010"
NODE_ID = "unit-activity"
WORK_ITEM_ID = uuid5(UUID(EXECUTION_ID), "unit-activity")
EXECUTION_TARGET_ID = UUID("00000000-0000-0000-0000-000000000030")


class _FakeEPClient:
    """Accept commands; any status lookup is a dispatch regression."""

    responses: ClassVar[list[TransportReceipt | Exception]] = []
    submissions: ClassVar[list[MessageEnvelope]] = []
    work_items: ClassVar[list[dict[str, object]]] = []

    def __init__(self, *, timeout: float | None = None) -> None:
        self.timeout = timeout

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def submit_command(self, message: MessageEnvelope) -> TransportReceipt:
        self.submissions.append(message)
        if self.responses:
            response = self.responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return response
        return TransportReceipt(
            message_id=message.message_id,
            resource=ResourceReference(
                kind="work_item", resource_id=UUID(str(message.command.payload["work_item_id"]))
            ),
        )

    async def get_work_item(self, *, work_item_id: UUID) -> dict[str, object]:
        del work_item_id
        if self.work_items:
            return self.work_items.pop(0)
        raise AssertionError


class _FakePluginSession:
    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None


def _plugin_manifest(*, require_environment: bool = False) -> dict[str, object]:
    required = ["code", "environment"] if require_environment else ["code"]
    return {
        "spec": {
            "input": {
                "kind": "inline",
                "value": {
                    "type": "object",
                    "required": required,
                    "additionalProperties": False,
                    "properties": {
                        "code": {"type": "string", "minLength": 1},
                        "environment": {"type": "object", "additionalProperties": {"type": "string"}},
                        "max_output_bytes": {"type": "integer", "minimum": 1},
                    },
                },
            }
        }
    }


@pytest.fixture(autouse=True)
def mock_activity_context(monkeypatch: pytest.MonkeyPatch) -> Generator[MagicMock, None, None]:
    """Provide stable Temporal metadata without an activity worker."""
    info = MagicMock()
    info.attempt = 1
    info.workflow_id = "unit-workflow"
    info.workflow_run_id = "unit-run"
    info.activity_id = "unit-activity"
    info.task_token = b"opaque-temporal-token"
    with (
        patch(ACTIVITY_INFO_PATH, return_value=info) as activity_info,
        patch("temporalio.activity.heartbeat"),
        patch.object(activity_module, "ExecutionPlaneHttpClient", _FakeEPClient),
        patch.object(activity_module, "AsyncSessionLocal", _FakePluginSession),
        patch.object(
            activity_module,
            "get_execution_plane_plugin",
            AsyncMock(
                return_value=SimpleNamespace(
                    name="script-bash",
                    node_type=NodeType.SCRIPT_BASH,
                    image_reference="quay.io/example/script-bash:test",
                    step_identity="syntara.script-bash.script-bash",
                    manifest=_plugin_manifest(),
                )
            ),
        ),
        patch.object(
            activity_module,
            "_work_runtime_context",
            AsyncMock(return_value={"project_id": "test-project", "workflow_id": "test-workflow"}),
        ),
    ):
        monkeypatch.setattr(_FakeEPClient, "responses", [])
        monkeypatch.setattr(_FakeEPClient, "submissions", [])
        monkeypatch.setattr(_FakeEPClient, "work_items", [])
        yield activity_info


class CompletionDeferred(BaseException):
    """Mirror Temporal completion deferral without completing the activity."""


@pytest.fixture(autouse=True)
def mock_async_completion() -> Generator[MagicMock, None, None]:
    with patch.object(activity, "raise_complete_async", side_effect=CompletionDeferred) as complete_async:
        yield complete_async


class TestScriptActivityValidation:
    """Reject invalid requests before making an HTTP call to EP."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "input_config",
        [
            {},
            {"code": ""},
            {"code": "echo hello", "environment": "invalid"},
            {"language": "bash", "code": "echo hello"},
        ],
    )
    async def test_invalid_config_is_non_retryable(self, input_config: dict[str, str]) -> None:
        """Invalid script fields fail before AO contacts the remote service."""
        with pytest.raises(ApplicationError) as exc_info:
            await activity_module.execute_bash_script_activity(input_config, None, EXECUTION_ID, NODE_ID)
        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert _FakeEPClient.submissions == []

    @pytest.mark.asyncio
    async def test_invalid_execution_id_is_non_retryable(self) -> None:
        with pytest.raises(ApplicationError) as exc_info:
            await activity_module.execute_bash_script_activity({"code": ":"}, None, "invalid", NODE_ID)
        assert exc_info.value.type == "ConfigError"
        assert _FakeEPClient.submissions == []

    @pytest.mark.asyncio
    async def test_registry_input_contract_is_enforced_before_dispatch(self) -> None:
        """Registry input schemas constrain requests beyond the typed node model."""
        with patch.object(
            activity_module,
            "get_execution_plane_plugin",
            AsyncMock(
                return_value=SimpleNamespace(
                    name="script-bash",
                    node_type=NodeType.SCRIPT_BASH,
                    image_reference="quay.io/example/script-bash:test",
                    step_identity="syntara.script-bash.script-bash",
                    manifest=_plugin_manifest(require_environment=True),
                )
            ),
        ):
            with pytest.raises(ApplicationError) as exc_info:
                await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert "environment" in str(exc_info.value)
        assert _FakeEPClient.submissions == []

    @pytest.mark.parametrize(
        "invalid_value",
        [
            "string-secret-value",
            {"secret": "object-secret-value"},
            ["array-secret-value"],
        ],
    )
    def test_registry_input_schema_error_omits_payload_values(self, invalid_value: object) -> None:
        manifest = _plugin_manifest()
        spec = cast("dict[str, Any]", manifest["spec"])
        input_contract = cast("dict[str, Any]", spec["input"])
        schema = cast("dict[str, Any]", input_contract["value"])
        schema["properties"]["code"] = {"type": "integer"}

        with patch.object(activity_module, "logger") as logger:
            with pytest.raises(ApplicationError) as exc_info:
                activity_module._validate_input_schema({"code": invalid_value}, schema)

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert "secret-value" not in exc_info.value.message
        assert "$.code" in exc_info.value.message
        assert "type" in exc_info.value.message
        logger.debug.assert_called_once()
        logged_error = logger.debug.call_args.kwargs["validation_error"]
        assert "secret-value" in str(logged_error)


class TestScriptActivityDispatch:
    """Exercise the service boundary and stable idempotency behavior."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize("activity_name", ["execute_bash_script_activity", "execute_python_script_activity"])
    @pytest.mark.parametrize("duplicate", [False, True])
    async def test_acceptance_waits_for_callback_without_reading_work(
        self, activity_name: str, mock_async_completion: MagicMock, monkeypatch: pytest.MonkeyPatch, *, duplicate: bool
    ) -> None:
        if duplicate:
            monkeypatch.setattr(
                _FakeEPClient, "responses", [ExecutionPlaneRejectedError("already exists", status_code=409)]
            )

        with pytest.raises(CompletionDeferred):
            await getattr(activity_module, activity_name)({"code": "echo ok"}, None, EXECUTION_ID, NODE_ID)

        mock_async_completion.assert_called_once()
        assert len(_FakeEPClient.submissions) == 1
        assert UUID(str(_FakeEPClient.submissions[0].command.payload["work_item_id"])) == WORK_ITEM_ID

    @pytest.mark.asyncio
    async def test_engine_control_fields_are_used_but_not_validated_as_parameters(self) -> None:
        with pytest.raises(CompletionDeferred):
            await activity_module.execute_bash_script_activity(
                {
                    "code": "echo ok",
                    ENGINE_TIMEOUT_SECONDS_KEY: 17,
                    ENGINE_MAX_OUTPUT_BYTES_KEY: 2048,
                },
                None,
                EXECUTION_ID,
                NODE_ID,
            )

        payload = _FakeEPClient.submissions[0].command.payload
        assert isinstance(payload, dict)
        invocation = payload["invocation"]
        assert isinstance(invocation, dict)
        assert invocation["inputs"] == {"code": "echo ok", "max_output_bytes": 2048}
        assert invocation["timeout_seconds"] == 17

    @pytest.mark.asyncio
    async def test_temporal_retry_reuses_work_item_id(self, mock_activity_context: MagicMock) -> None:
        """Task attempts share an identity without an AO row lookup."""
        for attempt in (1, 2):
            mock_activity_context.return_value.attempt = attempt
            with pytest.raises(CompletionDeferred):
                await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)

        assert [UUID(str(message.command.payload["work_item_id"])) for message in _FakeEPClient.submissions] == [
            WORK_ITEM_ID,
            WORK_ITEM_ID,
        ]

    @pytest.mark.asyncio
    async def test_execution_target_profile_is_sent_as_ep_selector(self) -> None:
        """The selected Execution Target profile is routed through WorkExecute selectors."""

    async def test_execution_target_profile_uses_sdk_workload_contract(self) -> None:
        """Route selected targets while submitting the SDK container invocation."""
        with pytest.raises(CompletionDeferred):
            await activity_module.execute_bash_script_activity(
                {
                    "code": ":",
                    "execution_profile": {
                        "type": "execution_target",
                        "execution_target_id": str(EXECUTION_TARGET_ID),
                    },
                },
                None,
                EXECUTION_ID,
                NODE_ID,
            )

        assert len(_FakeEPClient.submissions) == 1
        command_payload = _FakeEPClient.submissions[0].command.payload
        assert isinstance(command_payload, dict)
        assert command_payload["selectors"] == {"_execution_target_id": str(EXECUTION_TARGET_ID)}
        assert command_payload["workload_type"] == "container"
        invocation = command_payload["invocation"]
        assert isinstance(invocation, dict)
        assert invocation == {
            "step_revision_id": "syntara.script-bash.script-bash",
            "inputs": {"code": ":"},
            "credential_bindings": [],
            "host_operations": [],
            "resolved_execution": None,
            "timeout_seconds": 300,
        }

    def test_legacy_credential_reference_becomes_ep_binding(self) -> None:
        credential_ref = "00000000-0000-0000-0000-000000000040"

        invocation = activity_module._build_invocation(
            {"credential_id": credential_ref}, "future-step.v1", ("future.plugin.token",)
        )

        assert invocation["inputs"] == {}
        assert invocation["credential_bindings"] == [
            {
                "credential_recipe_id": "future.plugin.token",
                "credential_ref": credential_ref,
            }
        ]

    def test_max_output_bytes_injected_only_when_schema_declares_it(self) -> None:
        schema_with_limit = {"properties": {"code": {"type": "string"}, "max_output_bytes": {"type": "integer"}}}
        schema_without_limit = {"properties": {"workflow_job_template_id": {"type": "integer"}}}

        injection = activity_module._build_invocation(
            {"code": ":", ENGINE_MAX_OUTPUT_BYTES_KEY: 2048},
            "future-step.v1",
            (),
            schema_with_limit,
        )
        assert injection["inputs"] == {"code": ":", "max_output_bytes": 2048}

        # Actions with additionalProperties: false input contracts (for example
        # aap-wf) must not receive the engine-injected output limit.
        skipped = activity_module._build_invocation(
            {"workflow_job_template_id": 21, ENGINE_MAX_OUTPUT_BYTES_KEY: 2048},
            "future-step.v1",
            (),
            schema_without_limit,
        )
        assert skipped["inputs"] == {"workflow_job_template_id": 21}

    def test_legacy_credential_cannot_combine_with_explicit_bindings(self) -> None:
        input_config = {
            "credential_id": "00000000-0000-0000-0000-000000000040",
            "credential_bindings": [
                {
                    "credential_recipe_id": "future.plugin.token",
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ],
        }

        with pytest.raises(ApplicationError) as exc_info:
            activity_module._build_invocation(input_config, "future-step.v1", ("future.plugin.token",))

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    def test_explicit_credential_binding_must_match_plugin_recipe(self) -> None:
        input_config = {
            "credential_bindings": [
                {
                    "credential_recipe_id": "other.plugin.token",
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ]
        }

        with pytest.raises(ApplicationError) as exc_info:
            activity_module._build_invocation(input_config, "future-step.v1", ("future.plugin.token",))

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    def test_explicit_credential_binding_rejects_plugin_without_recipes(self) -> None:
        input_config = {
            "credential_bindings": [
                {
                    "credential_recipe_id": "future.plugin.token",
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ]
        }

        with pytest.raises(ApplicationError) as exc_info:
            activity_module._build_invocation(input_config, "future-step.v1", ())

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_legacy_credential_is_resolved_from_registry(self) -> None:
        credential_ref = "00000000-0000-0000-0000-000000000040"
        with (
            patch.object(
                activity_module,
                "get_execution_plane_plugin",
                AsyncMock(
                    return_value=SimpleNamespace(
                        name="script-bash",
                        node_type=NodeType.SCRIPT_BASH,
                        image_reference="quay.io/example/script-bash:test",
                        step_identity="syntara.script-bash.script-bash",
                        manifest=_plugin_manifest(),
                    )
                ),
            ),
            patch.object(
                activity_module,
                "execution_plane_plugin_credential_recipe_ids",
                AsyncMock(return_value=("future.plugin.token",)),
            ),
        ):
            with pytest.raises(CompletionDeferred):
                await activity_module.execute_bash_script_activity(
                    {"code": ":", "credential_id": credential_ref}, None, EXECUTION_ID, NODE_ID
                )

        invocation = _FakeEPClient.submissions[0].command.payload["invocation"]
        assert isinstance(invocation, dict)
        assert invocation["inputs"] == {"code": ":"}
        assert invocation["credential_bindings"] == [
            {
                "credential_recipe_id": "future.plugin.token",
                "credential_ref": credential_ref,
            }
        ]

    @pytest.mark.asyncio
    async def test_rejected_request_is_non_retryable(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_FakeEPClient, "responses", [ExecutionPlaneRejectedError("request rejected")])
        with pytest.raises(ApplicationError) as exc_info:
            await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)
        assert exc_info.value.type == "ExecutionPlaneRejected"
        assert exc_info.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_invalid_response_is_non_retryable(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_FakeEPClient, "responses", [ExecutionPlaneInvalidResponseError("invalid receipt")])
        with pytest.raises(ApplicationError) as exc_info:
            await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)
        assert exc_info.value.type == "ExecutionPlaneInvalidResponse"
        assert exc_info.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_service_unavailability_retries_same_work_item_id(self, monkeypatch: pytest.MonkeyPatch) -> None:
        unavailable = ExecutionPlaneUnavailableError()
        monkeypatch.setattr(_FakeEPClient, "responses", [unavailable])

        with patch.object(asyncio, "sleep", new_callable=AsyncMock) as sleep:
            with pytest.raises(CompletionDeferred):
                await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)

        sleep.assert_awaited_once_with(activity_module.INITIAL_RETRY_DELAY_SECONDS)
        assert len(_FakeEPClient.submissions) == 2
        assert _FakeEPClient.submissions[1] == _FakeEPClient.submissions[0]

    @pytest.mark.asyncio
    async def test_service_unavailability_is_bounded(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_FakeEPClient, "responses", [ExecutionPlaneUnavailableError() for _ in range(5)])
        loop = asyncio.get_running_loop()
        elapsed_time = 0.0

        async def advance_elapsed_time(delay: float) -> None:
            nonlocal elapsed_time
            elapsed_time += delay

        with (
            patch.object(loop, "time", lambda: elapsed_time),
            patch.object(asyncio, "sleep", side_effect=advance_elapsed_time),
        ):
            with pytest.raises(ApplicationError) as exc_info:
                await activity_module.execute_bash_script_activity(
                    {"code": ":", ENGINE_TIMEOUT_SECONDS_KEY: 10}, None, EXECUTION_ID, NODE_ID
                )

        assert exc_info.value.type == "ExecutionPlaneUnavailable"
        assert exc_info.value.non_retryable is False
        assert len(_FakeEPClient.submissions) == 5
        assert all(message == _FakeEPClient.submissions[0] for message in _FakeEPClient.submissions)


@pytest.mark.asyncio
async def test_conflict_recovers_existing_work_instead_of_failing_activity(monkeypatch: pytest.MonkeyPatch):
    conflict = ExecutionPlaneRejectedError("already exists")
    conflict.status_code = 409
    monkeypatch.setattr(_FakeEPClient, "responses", [conflict])
    with pytest.raises(CompletionDeferred):
        await activity_module.execute_bash_script_activity({"code": ":"}, None, EXECUTION_ID, NODE_ID)
    assert len(_FakeEPClient.submissions) == 1
    assert UUID(str(_FakeEPClient.submissions[0].command.payload["work_item_id"])) == WORK_ITEM_ID
    assert _FakeEPClient.submissions[0].command.command_type == "work.execute"


@pytest.mark.asyncio
async def test_integration_context_cannot_replace_execution_context() -> None:
    with pytest.raises(ApplicationError, match="cannot replace execution correlation"):
        await activity_module._dispatch_to_ep(
            {"code": ":"},
            None,
            UUID(EXECUTION_ID),
            NODE_ID,
            None,
            "script-bash",
            runtime_context_additions={"project_id": "different-project"},
        )
    assert _FakeEPClient.submissions == []


@pytest.mark.asyncio
async def test_http_submission_recovery_reuses_the_same_command(monkeypatch: pytest.MonkeyPatch) -> None:
    from syntara.execution_plane.registry.seeder import _load_manifest
    from syntara.workflow_runtime.engines.temporal.activities.http_request_activity import execute_http_request_activity

    expected = {"output": {"status_code": 200, "body": "ok", "headers": {}, "elapsed": 0.1}}
    monkeypatch.setattr(_FakeEPClient, "responses", [ExecutionPlaneUnavailableError()])
    monkeypatch.setattr(
        _FakeEPClient, "work_items", [{"id": str(WORK_ITEM_ID), "status": "completed", "result": expected}]
    )
    plugin = SimpleNamespace(
        name="http-request",
        node_type=NodeType.HTTP_REQUEST,
        image_reference="registry.example/http@sha256:" + "a" * 64,
        step_identity="syntara.http-request.http-request",
        manifest=_load_manifest("http-request.yaml", "http-request"),
    )
    inputs = {
        "url": "https://example.com/items",
        "method": "POST",
        "body": {"item": "one"},
        "execution_profile": {"type": "execution_target", "execution_target_id": str(EXECUTION_TARGET_ID)},
    }
    with (
        patch.object(activity_module, "get_execution_plane_plugin", AsyncMock(return_value=plugin)),
        patch.object(activity_module, "execution_plane_plugin_credential_recipe_ids", AsyncMock(return_value=())),
        patch.object(asyncio, "sleep", AsyncMock()),
    ):
        result = await execute_http_request_activity(inputs, None, EXECUTION_ID, NODE_ID)
    assert result == expected
    assert len(_FakeEPClient.submissions) == 2
    assert _FakeEPClient.submissions[0] == _FakeEPClient.submissions[1]
    assert UUID(str(_FakeEPClient.submissions[0].command.payload["work_item_id"])) == WORK_ITEM_ID


@pytest.mark.asyncio
@pytest.mark.parametrize("activity_name", ["execute_python_script_activity", "execute_bash_script_activity"])
async def test_script_activity_accepts_existing_three_argument_history(activity_name: str) -> None:
    execute = getattr(activity_module, activity_name)
    with pytest.raises(CompletionDeferred):
        await execute({"code": "print('ok')"}, None, EXECUTION_ID)
    context_builder = activity_module._work_runtime_context
    assert isinstance(context_builder, AsyncMock)
    context_builder.assert_awaited_once_with(UUID(EXECUTION_ID), None, "unit-activity")
    assert len(_FakeEPClient.submissions) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("node_id", [None, "canvas-node"])
async def test_runtime_context_omits_missing_canvas_node(node_id: str | None) -> None:
    session = AsyncMock()
    row = MagicMock()
    row.first.return_value = (UUID(int=1), UUID(int=2))
    session.exec.return_value = row
    factory = MagicMock()
    factory.return_value.__aenter__ = AsyncMock(return_value=session)
    factory.return_value.__aexit__ = AsyncMock(return_value=None)
    with patch.object(activity_module, "AsyncSessionLocal", factory):
        context = await build_runtime_context(UUID(EXECUTION_ID), node_id, "unit-activity")
    assert context["execution_id"] == EXECUTION_ID
    assert context["temporal_activity_id"] == "unit-activity"
    if node_id is None:
        assert "canvas_node_id" not in context
    else:
        assert context["canvas_node_id"] == node_id

"""Unit tests for the AAP workflow Execution Plane dispatch activity."""

from collections.abc import Generator
from types import SimpleNamespace
from typing import Any, ClassVar, Self, cast
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

import pytest
from execution_plane_client.commands.results import TransportReceipt
from execution_plane_client.commands.work import ResolvedExecution
from execution_plane_client.protocol import MessageEnvelope, ResourceReference
from temporalio.exceptions import ApplicationError

from syntara.workflow_runtime.engines.temporal.activities.ep import (
    aap_workflow_result as aap_result_module,
)
from syntara.workflow_runtime.engines.temporal.activities.ep import ep_dispatch_activity as dispatch_module
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_workflow_dispatch_activity import (
    execute_aap_workflow_ep_activity,
)

ACTIVITY_INFO_PATH = "syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity.activity.info"
EXECUTION_ID = "00000000-0000-0000-0000-000000000010"


class _FakeEPClient:
    """Minimal async transport double for an already-completed work item."""

    responses: ClassVar[list[dict[str, object] | Exception]] = []
    submissions: ClassVar[list[MessageEnvelope]] = []

    def __init__(self, *, timeout: float | None = None) -> None:
        self.timeout = timeout

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def submit_command(self, message: MessageEnvelope) -> TransportReceipt:
        self.submissions.append(message)
        if isinstance(self.responses[0], Exception):
            error = self.responses.pop(0)
            assert isinstance(error, Exception)
            raise error
        return TransportReceipt(
            message_id=message.message_id,
            resource=ResourceReference(
                kind="work_item", resource_id=UUID(str(message.command.payload["work_item_id"]))
            ),
        )

    async def get_work_item(self, *, work_item_id: UUID) -> dict[str, object]:
        response = self.responses.pop(0)
        assert isinstance(response, dict)
        return response


class _FakePluginSession:
    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None


def _aap_plugin() -> SimpleNamespace:
    return SimpleNamespace(
        name="aap-workflow",
        resolved_execution=None,
        image_reference="quay.io/example/aap-workflow:test",
        step_identity="syntara.aap-workflow.aap-workflow",
        manifest={
            "spec": {
                "integrationType": "syntara.aap",
                "input": {
                    "kind": "inline",
                    "value": {
                        "type": "object",
                        "additionalProperties": False,
                        "anyOf": [
                            {"required": ["workflow_job_template_id"]},
                            {"required": ["workflow_job_template_name", "organization_name"]},
                        ],
                        "properties": {
                            "workflow_job_template_id": {"type": "integer", "minimum": 1},
                            "workflow_job_template_name": {"type": "string", "minLength": 1},
                            "organization_id": {"type": "integer"},
                            "organization_name": {"type": "string"},
                            "extra_vars": {"type": "object"},
                            "limit": {"type": "string"},
                            "scm_branch": {"type": "string"},
                            "tags": {"type": "string"},
                            "skip_tags": {"type": "string"},
                            "labels": {"type": "array", "items": {"type": "string"}},
                            "inventory_id": {"type": "integer"},
                            "inventory_name": {"type": "string"},
                            "timeout": {"type": "integer", "minimum": 1},
                        },
                    },
                },
            }
        },
    )


def _submitted_runtime_context() -> dict[str, Any]:
    """Return the runtime context of the first submitted work command."""
    payload = _FakeEPClient.submissions[0].command.payload
    return cast("dict[str, Any]", payload["runtime_context"])


def _submitted_invocation() -> dict[str, Any]:
    """Return the invocation of the first submitted work command."""
    payload = _FakeEPClient.submissions[0].command.payload
    return cast("dict[str, Any]", payload["invocation"])


def _valid_input_config() -> dict[str, object]:
    return {
        "workflow_job_template_id": 7,
        "integration_id": "00000000-0000-0000-0000-000000000099",
        "credential_id": "00000000-0000-0000-0000-000000000098",
        "_resolved_integration": {
            "base_url": "https://aap.example.com",
            "verify_ssl": True,
            "ca_certificate": "-----BEGIN CERTIFICATE-----",
        },
        "_resolved_credentials": {"extra_vars": {"aap_oauth_token": "secret"}},
    }


def _compiled_binding(*, step_identity: str = "syntara.aap-workflow.aap-workflow") -> dict[str, object]:
    digest = "sha256:" + "a" * 64
    return {
        "bindings": [
            {
                "step_revision_id": digest,
                "step_identity": step_identity,
                "runtime_kind": "custom-runner",
                "entry_point": "python -m syntara_aap_workflow",
                "abi": "syntara.container/v1alpha2",
                "schema_digests": {"input": digest, "output": digest},
            }
        ]
    }


def test_compiled_execution_requires_registered_binding_for_aap_plugin() -> None:
    plugin = SimpleNamespace(step_identity="syntara.aap-job.aap-job", resolved_execution=None)

    with pytest.raises(ApplicationError, match="has no compiled binding registered") as error:
        dispatch_module._compiled_execution("aap-job", cast("Any", plugin))

    assert error.value.type == "ConfigError"
    assert error.value.non_retryable is True


def test_compiled_execution_keeps_legacy_identity_without_binding() -> None:
    plugin = SimpleNamespace(step_identity="syntara.script.python", resolved_execution=None)

    assert dispatch_module._compiled_execution("script-python", cast("Any", plugin)) == (
        "syntara.script.python",
        None,
    )


@pytest.mark.parametrize(
    "binding",
    [
        {},
        _compiled_binding(step_identity="syntara.other.step"),
    ],
)
def test_compiled_execution_rejects_invalid_or_mismatched_binding(binding: dict[str, object]) -> None:
    plugin = SimpleNamespace(
        step_identity="syntara.aap-workflow.aap-workflow",
        resolved_execution=binding,
    )

    with pytest.raises(ApplicationError) as error:
        dispatch_module._compiled_execution("aap-workflow", cast("Any", plugin))

    assert error.value.type == "ConfigError"
    assert error.value.non_retryable is True


def test_compiled_execution_accepts_matching_binding(monkeypatch: pytest.MonkeyPatch) -> None:
    binding = _compiled_binding()
    plugin = SimpleNamespace(
        step_identity="syntara.aap-workflow.aap-workflow",
        resolved_execution=binding,
    )
    monkeypatch.setattr(dispatch_module, "execution_plane_plugin_supports_revision", lambda *_: True)

    revision, execution = dispatch_module._compiled_execution("aap-workflow", cast("Any", plugin))

    assert revision == "sha256:" + "a" * 64
    assert isinstance(execution, ResolvedExecution)


def test_compiled_execution_rejects_revision_the_plugin_does_not_support(monkeypatch: pytest.MonkeyPatch) -> None:
    plugin = SimpleNamespace(
        step_identity="syntara.aap-workflow.aap-workflow",
        resolved_execution=_compiled_binding(),
    )
    monkeypatch.setattr(dispatch_module, "execution_plane_plugin_supports_revision", lambda *_: False)

    with pytest.raises(ApplicationError, match="has no matching compiled binding"):
        dispatch_module._compiled_execution("aap-workflow", cast("Any", plugin))


def test_reconciliation_required_work_returns_a_terminal_error() -> None:
    with pytest.raises(dispatch_module.ExecutionPlaneWorkTerminalError) as error:
        dispatch_module._result_for_work_state("reconciliation_required", {})

    assert error.value.type == "ExecutionPlaneReconciliationRequired"
    assert error.value.work_result == {}
    assert error.value.message == "Execution Plane could not determine the work outcome"


def test_failed_aap_workflow_result_rejects_a_non_string_error() -> None:
    projection = aap_result_module.project_aap_workflow_result(
        {
            "status": "failed",
            "error": {"message": "invalid"},
            "workflow_job_id": 42,
            "workflow_job_status": "failed",
        },
        execution_uuid=UUID(EXECUTION_ID),
        template_id=7,
        template_name="deploy",
        actor_id=None,
        base_url="https://aap.example.com",
        output_config=None,
        duration_ms=0,
    )

    assert projection.error is not None
    assert projection.error.type == "ExecutionPlaneProtocolError"
    assert "error must be a string" in projection.error.message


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
        patch.object(dispatch_module, "ExecutionPlaneHttpClient", _FakeEPClient),
        patch.object(dispatch_module, "AsyncSessionLocal", _FakePluginSession),
        patch.object(dispatch_module, "get_execution_plane_plugin", AsyncMock(return_value=_aap_plugin())),
        patch.object(
            dispatch_module,
            "execution_plane_plugin_credential_recipe_ids",
            AsyncMock(return_value=("syntara.aap.auth",)),
        ),
        patch.object(
            dispatch_module,
            "_work_runtime_context",
            AsyncMock(return_value={"execution_id": EXECUTION_ID, "project_id": "test-project"}),
        ),
    ):
        monkeypatch.setattr(_FakeEPClient, "responses", [])
        monkeypatch.setattr(_FakeEPClient, "submissions", [])
        yield activity_info


class TestAAPWorkflowDispatchValidation:
    """Reject invalid requests before making an HTTP call to EP."""

    @pytest.mark.asyncio
    async def test_missing_integration_is_non_retryable(self) -> None:
        input_config = _valid_input_config()
        input_config.pop("_resolved_integration")

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert _FakeEPClient.submissions == []

    @pytest.mark.asyncio
    async def test_missing_base_url_is_non_retryable(self) -> None:
        input_config = _valid_input_config()
        input_config["_resolved_integration"] = {"base_url": "", "verify_ssl": True}

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert _FakeEPClient.submissions == []

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "input_config",
        [
            {},
            {"workflow_job_template_name": "only-name"},
        ],
    )
    async def test_invalid_node_config_is_non_retryable(self, input_config: dict[str, object]) -> None:
        input_config["_resolved_integration"] = {"base_url": "https://aap.example.com", "verify_ssl": True}

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert _FakeEPClient.submissions == []

    @pytest.mark.asyncio
    async def test_missing_execution_id_is_non_retryable(self) -> None:
        input_config = _valid_input_config()

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, None)

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True
        assert _FakeEPClient.submissions == []


class TestAAPWorkflowDispatch:
    """Exercise the integration projection and result translation."""

    @pytest.mark.asyncio
    async def test_completed_result_projects_integration_into_runtime_context(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "workflow_job_url": "https://aap.example.com/execution/jobs/workflow/42/output",
                            "workflow_job_status": "successful",
                            "artifacts": {"key": "value"},
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        result = await execute_aap_workflow_ep_activity(_valid_input_config(), None, EXECUTION_ID, "aap_node")

        assert result == {
            "output": {
                "workflow_job_id": 42,
                "workflow_job_url": "https://aap.example.com/execution/jobs/workflow/42/output",
                "workflow_job_status": "successful",
                "artifacts": {"key": "value"},
                "created": "2026-01-01T00:00:00Z",
                "started": "2026-01-01T00:00:01Z",
                "finished": "2026-01-01T00:00:02Z",
            }
        }
        assert len(_FakeEPClient.submissions) == 1
        runtime_context = _submitted_runtime_context()
        assert runtime_context["aapEndpoint"] == "https://aap.example.com"
        assert runtime_context["aapVerifySsl"] is True
        assert runtime_context["aapCaCertificate"] == "-----BEGIN CERTIFICATE-----"

    @pytest.mark.asyncio
    async def test_ca_certificate_is_dropped_when_verification_is_disabled(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """The container step rejects CA + verify off; mirror the in-process helper."""
        input_config = _valid_input_config()
        input_config["_resolved_integration"] = {
            "base_url": "https://aap.example.com",
            "verify_ssl": False,
            "ca_certificate": "-----BEGIN CERTIFICATE-----",
        }
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        runtime_context = _submitted_runtime_context()
        assert runtime_context["aapVerifySsl"] is False
        assert "aapCaCertificate" not in runtime_context

    @pytest.mark.asyncio
    async def test_ao_only_identifiers_are_not_forwarded_as_inputs(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 1,
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        await execute_aap_workflow_ep_activity(_valid_input_config(), None, EXECUTION_ID, "aap_node")

        invocation = _submitted_invocation()
        inputs = invocation["inputs"]
        assert "integration_id" not in inputs
        assert "credential_id" not in inputs
        assert "workflow_job_template_id" in inputs
        bindings = invocation["credential_bindings"]
        assert bindings == [
            {
                "credential_recipe_id": "syntara.aap.auth",
                "credential_ref": "00000000-0000-0000-0000-000000000098",
            }
        ]

    @pytest.mark.asyncio
    async def test_runtime_context_carries_callback_projection_inputs(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """The callback path re-derives its projection from the echoed context."""
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        await execute_aap_workflow_ep_activity(
            _valid_input_config(), {"job_id": "workflow_job_id"}, EXECUTION_ID, "aap_node"
        )

        runtime_context = _submitted_runtime_context()
        assert runtime_context["aapJobTemplateId"] == 7
        assert runtime_context["aapJobTemplateName"] is None
        assert runtime_context["aapOutputConfig"] == {"job_id": "workflow_job_id"}

    @pytest.mark.asyncio
    async def test_failed_status_raises_non_retryable_with_output(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "failed",
                            "error": "workflow job failed",
                            "workflow_job_id": 42,
                            "workflow_job_status": "failed",
                        }
                    },
                }
            ],
        )

        input_config = _valid_input_config()

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "AAPWorkflowJobExecutionError"
        assert exc_info.value.non_retryable is True
        assert exc_info.value.details[0]["output"]["workflow_job_id"] == 42

    @pytest.mark.asyncio
    @pytest.mark.parametrize("result_status", ["running", None])
    async def test_invalid_result_status_is_rejected_as_protocol_error(
        self, monkeypatch: pytest.MonkeyPatch, result_status: str | None
    ) -> None:
        """A non-terminal workload status must not complete the activity as success."""
        output: dict[str, Any] = {"workflow_job_id": 42, "workflow_job_status": "running"}
        if result_status is not None:
            output["status"] = result_status
        monkeypatch.setattr(_FakeEPClient, "responses", [{"status": "completed", "result": {"output": output}}])
        input_config = _valid_input_config()

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_completed") as emit_completed,
        ):
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneProtocolError"
        assert exc_info.value.non_retryable is True
        # No audit events for an unvalidated result.
        assert emit_launched.call_count == 0
        assert emit_completed.call_count == 0

    @pytest.mark.asyncio
    async def test_incomplete_completed_result_is_rejected_as_protocol_error(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A completed result missing the union's required fields must not succeed."""
        # Same payload shape as the completed variant, minus every required
        # field except the status discriminator.
        monkeypatch.setattr(
            _FakeEPClient, "responses", [{"status": "completed", "result": {"output": {"status": "completed"}}}]
        )
        input_config = _valid_input_config()

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_completed") as emit_completed,
        ):
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneProtocolError"
        assert exc_info.value.non_retryable is True
        assert "workflow_job_id" in str(exc_info.value.message)
        # No audit events for an incomplete result: no completed event with job ID 0.
        assert emit_launched.call_count == 0
        assert emit_completed.call_count == 0

    @pytest.mark.asyncio
    async def test_completed_result_missing_one_required_field_is_rejected(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A single missing required field rejects the completed result."""
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                        }
                    },
                }
            ],
        )
        input_config = _valid_input_config()

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneProtocolError"
        assert exc_info.value.non_retryable is True
        assert "finished" in str(exc_info.value.message)

    @pytest.mark.asyncio
    async def test_incomplete_failed_result_is_rejected_as_protocol_error(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """A failed result missing the union's required fields must not be projected."""
        monkeypatch.setattr(
            _FakeEPClient, "responses", [{"status": "completed", "result": {"output": {"status": "failed"}}}]
        )
        input_config = _valid_input_config()

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_failed") as emit_failed,
        ):
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneProtocolError"
        assert exc_info.value.non_retryable is True
        assert "error" in str(exc_info.value.message)
        # No audit events for an incomplete result: no failure event with
        # missing job metadata.
        assert emit_launched.call_count == 0
        assert emit_failed.call_count == 0

    @pytest.mark.asyncio
    async def test_failed_result_missing_one_required_field_is_rejected(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A single missing required field rejects the failed result."""
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "failed",
                            "error": "workflow job failed",
                            "workflow_job_id": 42,
                        }
                    },
                }
            ],
        )
        input_config = _valid_input_config()

        with pytest.raises(ApplicationError) as exc_info:
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneProtocolError"
        assert exc_info.value.non_retryable is True
        assert "workflow_job_status" in str(exc_info.value.message)

    @pytest.mark.asyncio
    async def test_failed_result_accepts_nullable_job_identity_fields(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A launch failure may happen before AAP assigns a job ID or status."""
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "failed",
                            "error": "workflow launch rejected",
                            "workflow_job_id": None,
                            "workflow_job_status": None,
                        }
                    },
                }
            ],
        )
        with patch.object(aap_result_module, "emit_failed") as emit_failed:
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(_valid_input_config(), None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "AAPWorkflowJobExecutionError"
        emit_failed.assert_called_once()
        assert emit_failed.call_args.kwargs["job_id"] is None
        assert emit_failed.call_args.kwargs["job_status"] == "failed"

    @pytest.mark.asyncio
    async def test_terminal_work_item_failure_emits_audit_event(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A work item already failed at the dispatch read emits the AAP failure event.

        The work never becomes asynchronous, so the callback path's AAP
        failure handling cannot run; the dispatch path must emit it.
        """
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [{"status": "failed", "result": {"error": "launch rejected"}}],
        )
        input_config = _valid_input_config()

        with patch.object(aap_result_module, "emit_failed") as emit_failed:
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneWorkFailed"
        assert exc_info.value.non_retryable is True
        assert emit_failed.call_count == 1
        assert emit_failed.call_args.args[0] == UUID(EXECUTION_ID)
        assert emit_failed.call_args.args[1] == 7
        assert emit_failed.call_args.kwargs["job_status"] == "failed"
        assert emit_failed.call_args.kwargs["error_message"] == "launch rejected"
        assert emit_failed.call_args.kwargs["job_id"] is None

    @pytest.mark.asyncio
    async def test_terminal_work_item_failure_uses_workload_metadata(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A terminal work item carrying job metadata attributes the audit event to it."""
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "failed",
                    "result": {
                        "output": {
                            "status": "failed",
                            "error": "child job failed",
                            "workflow_job_id": 42,
                            "workflow_job_status": "error",
                            "workflow_job_url": "https://aap.example.com/jobs/42",
                        }
                    },
                }
            ],
        )
        input_config = _valid_input_config()

        with patch.object(aap_result_module, "emit_failed") as emit_failed:
            with pytest.raises(ApplicationError):
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert emit_failed.call_count == 1
        assert emit_failed.call_args.kwargs["job_id"] == 42
        assert emit_failed.call_args.kwargs["job_status"] == "error"
        assert emit_failed.call_args.kwargs["job_url"] == "https://aap.example.com/jobs/42"
        assert emit_failed.call_args.kwargs["error_message"] == "child job failed"

    @pytest.mark.asyncio
    async def test_terminal_work_item_cancellation_emits_audit_event(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """A work item cancelled before execution emits the AAP failure event."""
        monkeypatch.setattr(_FakeEPClient, "responses", [{"status": "cancelled", "result": {}}])
        input_config = _valid_input_config()

        with patch.object(aap_result_module, "emit_failed") as emit_failed:
            with pytest.raises(ApplicationError) as exc_info:
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert exc_info.value.type == "ExecutionPlaneWorkCancelled"
        assert emit_failed.call_count == 1
        assert emit_failed.call_args.kwargs["job_status"] == "cancelled"
        assert emit_failed.call_args.kwargs["error_message"] == "Execution Plane work was cancelled before execution"


class TestAAPWorkflowAuditEvents:
    """Audit events are derived from the projected result."""

    @pytest.mark.asyncio
    async def test_completed_result_emits_launched_and_completed(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "workflow_job_url": "https://aap.example.com/execution/jobs/workflow/42/output",
                            "workflow_job_status": "successful",
                            "artifacts": {"key": "value"},
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_completed") as emit_completed,
        ):
            await execute_aap_workflow_ep_activity(
                _valid_input_config(), None, EXECUTION_ID, "aap_node", "00000000-0000-0000-0000-000000000077"
            )

        assert emit_launched.call_count == 1
        assert emit_launched.call_args.args[1] == 7  # template id from node config
        assert emit_launched.call_args.kwargs["job_id"] == 42
        assert emit_launched.call_args.kwargs["base_url"] == "https://aap.example.com"
        assert emit_launched.call_args.kwargs["actor_id"].bytes == UUID("00000000-0000-0000-0000-000000000077").bytes
        assert emit_completed.call_count == 1
        assert emit_completed.call_args.kwargs["final_status"] == "successful"

    @pytest.mark.asyncio
    async def test_failed_result_emits_launched_and_failed(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "failed",
                            "error": "child job failed",
                            "workflow_job_id": 42,
                            "workflow_job_status": "failed",
                        }
                    },
                }
            ],
        )

        input_config = _valid_input_config()

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_failed") as emit_failed,
            patch.object(aap_result_module, "emit_completed") as emit_completed,
        ):
            with pytest.raises(ApplicationError):
                await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        assert emit_launched.call_count == 1
        assert emit_failed.call_count == 1
        assert emit_failed.call_args.kwargs["job_status"] == "failed"
        assert emit_failed.call_args.kwargs["error_message"] == "child job failed"
        assert emit_completed.call_count == 0

    @pytest.mark.asyncio
    async def test_name_based_template_skips_audit_events(self, monkeypatch: pytest.MonkeyPatch) -> None:
        """Emitters no-op without a template ID, matching in-process behavior."""
        input_config = _valid_input_config()
        input_config.pop("workflow_job_template_id")
        input_config["workflow_job_template_name"] = "deploy"
        input_config["organization_name"] = "org"
        monkeypatch.setattr(
            _FakeEPClient,
            "responses",
            [
                {
                    "status": "completed",
                    "result": {
                        "output": {
                            "status": "completed",
                            "workflow_job_id": 42,
                            "created": "2026-01-01T00:00:00Z",
                            "started": "2026-01-01T00:00:01Z",
                            "finished": "2026-01-01T00:00:02Z",
                        }
                    },
                }
            ],
        )

        with (
            patch.object(aap_result_module, "emit_launched") as emit_launched,
            patch.object(aap_result_module, "emit_completed") as emit_completed,
        ):
            await execute_aap_workflow_ep_activity(input_config, None, EXECUTION_ID, "aap_node")

        # emit_launched/emit_completed no-op on template_id=None; the activity
        # still calls them, but the emitters drop the events.
        assert emit_launched.call_args.args[1] is None
        assert emit_completed.call_args.args[1] is None

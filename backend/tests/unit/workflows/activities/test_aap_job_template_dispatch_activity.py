"""Tests for dispatching AAP job templates through the Execution Plane."""

from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from temporalio import activity as temporal_activity
from temporalio.exceptions import ApplicationError, CancelledError

from syntara.workflow_core.models import AAPJobTemplateOutput, ActivityName, NodeType
from syntara.workflow_runtime.engines.temporal.activities.ep import aap_dispatch_common as aap_dispatch_common_module
from syntara.workflow_runtime.engines.temporal.activities.ep import (
    aap_job_result as aap_job_result_module,
)
from syntara.workflow_runtime.engines.temporal.activities.ep import (
    aap_job_template_dispatch_activity as activity_module,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.aap_workflow_dispatch_activity import (
    execute_aap_workflow_job_template_activity,
)
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_MAX_OUTPUT_BYTES_KEY, ENGINE_TIMEOUT_SECONDS_KEY
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow

EXECUTION_ID = str(uuid4())
NODE_ID = "aap_job"
BASE_CONFIG: dict[str, Any] = {
    "job_template_id": 42,
    "extra_vars": {"release": "1.2"},
    "credential_id": str(uuid4()),
    "integration_id": str(uuid4()),
    "execution_profile": {"kind": "default"},
    "_resolved_integration": {
        "base_url": "https://aap.example.com",
        "verify_ssl": True,
        "ca_certificate": "test-ca",
    },
}


@pytest.fixture(autouse=True)
def mock_activity_info(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(temporal_activity, "info", lambda: MagicMock(activity_id=NODE_ID))


def test_activity_keeps_the_historical_temporal_type() -> None:
    definition = getattr(activity_module.execute_aap_job_template_ep_activity, "__temporal_activity_definition")
    assert definition.name == ActivityName.AAP_JOB_TEMPLATE
    assert definition.name == "execute_aap_job_template_activity"


def test_both_aap_nodes_keep_the_historical_activity_identity_and_arguments() -> None:
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    workflow.execution_id = EXECUTION_ID
    workflow._created_by_user_id = "creator-id"

    assert workflow._EXECUTOR_ACTIVITY_MAP[NodeType.AAP_JOB_TEMPLATE] == ActivityName.AAP_JOB_TEMPLATE
    assert workflow._EXECUTOR_ACTIVITY_MAP[NodeType.AAP_WORKFLOW_JOB_TEMPLATE] == ActivityName.AAP_WORKFLOW_JOB_TEMPLATE
    assert workflow._executor_activity_extra_args(NodeType.AAP_JOB_TEMPLATE, NODE_ID) == [
        EXECUTION_ID,
        "creator-id",
    ]
    assert workflow._executor_activity_extra_args(NodeType.AAP_WORKFLOW_JOB_TEMPLATE, NODE_ID) == [
        EXECUTION_ID,
        "creator-id",
    ]

    definition = getattr(execute_aap_workflow_job_template_activity, "__temporal_activity_definition")
    assert definition.name == ActivityName.AAP_WORKFLOW_JOB_TEMPLATE
    assert definition.name == "execute_aap_workflow_job_template_activity"


def test_config_helpers_validate_and_prepare_plugin_inputs() -> None:
    config = activity_module._validated_config(BASE_CONFIG)

    inputs = activity_module._plugin_inputs(config, 120)

    assert inputs["job_template_id"] == 42
    assert inputs["extra_vars"] == {"release": "1.2"}
    assert inputs["timeout_seconds"] == 120
    translated = activity_module._plugin_inputs(
        activity_module._validated_config({**BASE_CONFIG, "organizationId": 9, "timeout": 40}), 120
    )
    assert translated["organizationId"] == 9
    assert translated["timeout_seconds"] == 120
    assert "organization_id" not in translated
    assert "timeout" not in translated
    assert not {"credential_id", "credential_bindings", "integration_id", "execution_profile"} & inputs.keys()
    assert aap_dispatch_common_module.build_aap_runtime_context(
        BASE_CONFIG,
        template_id=None,
        template_name=None,
        output_config=None,
    ).values == {
        "aapEndpoint": "https://aap.example.com",
        "aapVerifySsl": True,
        "aapCaCertificate": "test-ca",
        "aapJobTemplateId": None,
        "aapJobTemplateName": None,
        "aapOutputConfig": None,
    }

    with pytest.raises(ApplicationError) as error:
        activity_module._validated_config({"job_template_id": "invalid"})
    assert error.value.type == "ConfigError"


@pytest.mark.parametrize(
    "integration",
    [None, {"base_url": "", "verify_ssl": True}, {"base_url": "https://aap.example.com", "verify_ssl": "true"}],
)
def test_runtime_context_rejects_missing_or_invalid_integration(integration: object) -> None:
    with pytest.raises(ApplicationError) as error:
        aap_dispatch_common_module.build_aap_runtime_context(
            {"_resolved_integration": integration},
            template_id=None,
            template_name=None,
            output_config=None,
        )
    assert error.value.type == "ConfigError"


def test_runtime_context_omits_empty_ca_certificate() -> None:
    context = aap_dispatch_common_module.build_aap_runtime_context(
        {"_resolved_integration": {"base_url": "https://aap.example.com", "verify_ssl": False, "ca_certificate": ""}},
        template_id=None,
        template_name=None,
        output_config=None,
    ).values
    assert context == {
        "aapEndpoint": "https://aap.example.com",
        "aapVerifySsl": False,
        "aapJobTemplateId": None,
        "aapJobTemplateName": None,
        "aapOutputConfig": None,
    }


def test_result_output_accepts_wrapped_or_direct_result() -> None:
    assert aap_dispatch_common_module.aap_workload_output(
        {"output": {"job_id": 10}}, action_label="AAP job template"
    ) == {"job_id": 10}
    assert aap_dispatch_common_module.aap_workload_output({"job_id": 10}, action_label="AAP job template") == {
        "job_id": 10
    }
    with pytest.raises(ApplicationError) as error:
        aap_dispatch_common_module.aap_workload_output({"output": None}, action_label="AAP job template")
    assert error.value.type == "ExecutionPlaneProtocolError"


@pytest.mark.asyncio
async def test_successful_dispatch_projects_inputs_and_records_audit_events(monkeypatch: pytest.MonkeyPatch) -> None:
    dispatch = AsyncMock(return_value={"output": {"job_id": 10, "job_url": "/jobs/10", "job_status": "successful"}})
    launched = patch.object(aap_job_result_module, "emit_launched")
    completed = patch.object(aap_job_result_module, "emit_completed")
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", dispatch)

    with launched as emit_launched, completed as emit_completed:
        result = await activity_module.execute_aap_job_template_ep_activity(
            {
                **BASE_CONFIG,
                ENGINE_TIMEOUT_SECONDS_KEY: 120,
                ENGINE_MAX_OUTPUT_BYTES_KEY: 2048,
                "organizationId": 9,
                "organization_id": 8,
                "timeout": 60,
            },
            None,
            EXECUTION_ID,
            str(uuid4()),
        )

    assert result["output"]["job_id"] == 10
    assert dispatch.await_args is not None
    args, kwargs = dispatch.await_args
    assert args[0]["job_template_id"] == 42
    assert args[0]["organizationId"] == 9
    assert args[0]["timeout_seconds"] == 120
    assert "organization_id" not in args[0]
    assert "timeout" not in args[0]
    assert args[0]["credential_id"] == BASE_CONFIG["credential_id"]
    assert "integration_id" not in args[0]
    assert ENGINE_MAX_OUTPUT_BYTES_KEY not in args[0]
    assert args[2:6] == (UUID(EXECUTION_ID), NODE_ID, None, "aap-job")
    assert kwargs["runtime_context_additions"] == {
        "aapEndpoint": "https://aap.example.com",
        "aapVerifySsl": True,
        "aapCaCertificate": "test-ca",
        "aapJobTemplateId": 42,
        "aapJobTemplateName": None,
        "aapOutputConfig": None,
    }
    emit_launched.assert_called_once()
    emit_completed.assert_called_once()


@pytest.mark.asyncio
async def test_canvas_node_id_is_recovered_from_a_loop_activity_id(monkeypatch: pytest.MonkeyPatch) -> None:
    dispatch = AsyncMock(return_value={"job_id": 10, "job_status": "successful"})
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", dispatch)
    monkeypatch.setattr(temporal_activity, "info", lambda: MagicMock(activity_id="aap_job_iter_2"))

    await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)

    assert dispatch.await_args is not None
    assert dispatch.await_args.args[3] == NODE_ID


@pytest.mark.asyncio
async def test_invalid_execution_and_actor_ids(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(ApplicationError) as error:
        await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, "bad-id")
    assert error.value.type == "ConfigError"

    dispatch = AsyncMock(return_value={"job_id": 10, "job_status": "successful"})
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", dispatch)
    with patch.object(aap_dispatch_common_module.logger, "warning") as warning:
        result = await activity_module.execute_aap_job_template_ep_activity(
            BASE_CONFIG, None, EXECUTION_ID, "bad-actor-id"
        )
    assert result["output"]["job_id"] == 10
    warning.assert_called_once()


@pytest.mark.asyncio
async def test_pending_dispatch_requests_async_completion(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", AsyncMock(return_value=None))
    with patch.object(temporal_activity, "raise_complete_async") as complete_async:
        result = await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)
    assert result == {}
    complete_async.assert_called_once()


@pytest.mark.asyncio
async def test_failed_job_preserves_output_and_emits_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        aap_dispatch_common_module,
        "_dispatch_to_ep",
        AsyncMock(return_value={"job_id": 10, "job_url": "/jobs/10", "job_status": "failed"}),
    )
    with patch.object(aap_job_result_module, "emit_failed") as emit_failed:
        with pytest.raises(ApplicationError) as error:
            await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)
    assert error.value.type == "AAPJobExecutionError"
    assert error.value.details[0]["output"]["job_status"] == "failed"
    emit_failed.assert_called_once()


@pytest.mark.asyncio
async def test_application_and_unexpected_dispatch_errors_emit_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    dispatch = AsyncMock(side_effect=ApplicationError("rejected", type="ConfigError"))
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", dispatch)
    with patch.object(activity_module, "emit_failed") as emit_failed:
        with pytest.raises(ApplicationError, match="rejected"):
            await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)
    emit_failed.assert_called_once()
    assert emit_failed.call_args.kwargs["error_type"] == "ConfigError"

    dispatch.side_effect = RuntimeError("transport failed")
    with patch.object(activity_module, "emit_failed") as emit_failed:
        with pytest.raises(ApplicationError) as error:
            await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)
    assert error.value.type == "RuntimeError"
    emit_failed.assert_called_once()


@pytest.mark.asyncio
async def test_cancellation_emits_canceled_audit_event_and_propagates(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(aap_dispatch_common_module, "_dispatch_to_ep", AsyncMock(side_effect=CancelledError()))
    with patch.object(activity_module, "emit_failed") as emit_failed:
        with pytest.raises(CancelledError):
            await activity_module.execute_aap_job_template_ep_activity(BASE_CONFIG, None, EXECUTION_ID)
    assert emit_failed.call_args.kwargs["job_status"] == "canceled"


def test_failed_result_without_job_id_still_emits_failure() -> None:
    with patch.object(aap_job_result_module, "emit_failed") as emit_failed:
        with pytest.raises(ApplicationError) as error:
            activity_module._record_job_result(
                AAPJobTemplateOutput(job_status="error"),
                None,
                uuid4(),
                activity_module._validated_config({"job_template_id": 42}),
                {"aapEndpoint": "https://aap.example.com"},
                None,
                1,
            )
    assert error.value.type == "ExecutionPlaneProtocolError"
    emit_failed.assert_not_called()

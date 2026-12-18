"""Integration tests for TemporalExecutionService.

These tests verify the TemporalExecutionService works correctly with a real Temporal test server.
They focus on the service layer (YAML parsing, workflow management) rather than
workflow execution details (which are tested in tests/integration/workflow/).
"""

import asyncio
import uuid
from copy import deepcopy
from typing import Any

import pytest
import pytest_asyncio
import yaml
from temporalio.client import Client
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from syntara.workflow_runtime.engines.temporal.activities.ep import ep_dispatch_activity
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import execute_bash_script_activity
from syntara.workflow_runtime.engines.temporal.activities.manual_trigger import manual_trigger
from syntara.workflow_runtime.engines.temporal.activities.runtime_settings_activity import (
    fetch_workflow_runtime_settings,
)
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
from syntara.workflows.models.execution import Execution


def _bash_workflow(node_id: str, code: str, inputs: dict[str, str] | None = None) -> dict[str, object]:
    return {
        "schema_version": "2.1.0",
        "name": "integration-test",
        "description": "Simple integration test",
        "triggers": [{"id": "trigger_manual", "type": "manual_trigger"}],
        "nodes": [
            {
                "id": node_id,
                "type": "script_bash",
                **({"inputs": inputs} if inputs else {}),
                "parameters": {"code": code},
                "settings": {"timeout": 1},
            }
        ],
        "edges": [{"from": "trigger_manual", "to": node_id}],
    }


@pytest_asyncio.fixture
async def execution_service(
    temporal_client: Client,
    temporal_worker: Worker,
    task_queue: str,
) -> TemporalExecutionService:
    """Provide an TemporalExecutionService connected to the test environment.

    Args:
        temporal_client: Temporal test client
        temporal_worker: Temporal test worker (ensures it's running)
        task_queue: Test task queue name

    Returns:
        TemporalExecutionService instance

    """
    return TemporalExecutionService(temporal_client=temporal_client, task_queue=task_queue)


@pytest.mark.integration
@pytest.mark.asyncio
class TestTemporalExecutionServiceIntegration:
    """Integration tests for TemporalExecutionService with real Temporal."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [_bash_workflow("test_task", 'echo "Integration test successful"')],
        indirect=True,
    )
    async def test_start_and_complete_workflow(
        self,
        execution_service: TemporalExecutionService,
        test_execution: Execution,
        test_workflow_definition: dict[str, object],
    ) -> None:
        """Test starting a workflow and waiting for completion."""
        # Start workflow
        result = await execution_service.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=test_workflow_definition,
            workflow_name="integration-test",
            trigger_node_id="trigger_manual",
            workflow_metadata={
                "workflow_context": {
                    "workflow": {"project_id": str(test_execution.project_id), "id": str(test_execution.workflow_id)}
                }
            },
        )

        # Verify result structure (Pydantic model)
        assert result.execution_id is not None
        assert result.workflow_id is not None
        assert result.temporal_workflow_id is not None
        assert result.temporal_run_id is not None
        assert result.status == "running"

        handle = execution_service.temporal_client.get_workflow_handle(
            result.temporal_workflow_id, run_id=result.temporal_run_id
        )
        workflow_result = await asyncio.wait_for(handle.result(), timeout=30)

        # Verify completion (activity_outputs are empty when include_node_results=False)
        assert workflow_result["status"] == "completed", f"Unexpected workflow result: {workflow_result!r}"

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [
            {
                "schema_version": "2.1.0",
                "name": "template-environment-test",
                "description": "Resolve a numeric trigger value into a script environment variable",
                "triggers": [{"id": "trigger_manual", "type": "manual_trigger"}],
                "nodes": [
                    {
                        "id": "script",
                        "type": "script_bash",
                        "parameters": {
                            "code": "echo $N",
                            "environment": {"N": "${trigger.n}"},
                        },
                        "settings": {"timeout": 1},
                    }
                ],
                "edges": [{"from": "trigger_manual", "to": "script"}],
            }
        ],
        indirect=True,
    )
    async def test_numeric_template_environment_value_is_coerced_for_dispatch(
        self,
        execution_service: TemporalExecutionService,
        test_execution: Execution,
        test_workflow_definition: dict[str, object],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """Run the reported manual-trigger workflow without a deployed Execution Plane."""
        dispatched_inputs: list[dict[str, object]] = []
        original_dispatch = ep_dispatch_activity._dispatch_to_ep

        async def record_dispatch(
            input_config: dict[str, Any],
            output_config: dict[str, str] | None,
            execution_id: uuid.UUID,
            canvas_node_id: str,
            execution_target_id: uuid.UUID | None,
            plugin_name: str,
        ) -> None:
            dispatched_inputs.append(deepcopy(input_config))
            await original_dispatch(
                input_config,
                output_config,
                execution_id,
                canvas_node_id,
                execution_target_id,
                plugin_name,
            )

        monkeypatch.setattr(ep_dispatch_activity, "_dispatch_to_ep", record_dispatch)

        result = await execution_service.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=test_workflow_definition,
            workflow_name="template-environment-test",
            trigger_node_id="trigger_manual",
            input_data={"n": 5},
            include_node_results=True,
            workflow_metadata={
                "workflow_context": {
                    "workflow": {
                        "project_id": str(test_execution.project_id),
                        "id": str(test_execution.workflow_id),
                    }
                }
            },
        )

        handle = execution_service.temporal_client.get_workflow_handle(
            result.temporal_workflow_id, run_id=result.temporal_run_id
        )
        workflow_result = await asyncio.wait_for(handle.result(), timeout=30)

        assert workflow_result["status"] == "completed", f"Unexpected workflow result: {workflow_result!r}"
        assert dispatched_inputs[0]["environment"] == {"N": "5"}
        assert workflow_result["activity_outputs"]["script"]["stdout"] == "5\n"

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [_bash_workflow("task1", 'echo "Custom ID test"')],
        indirect=True,
    )
    async def test_start_workflow_with_custom_id(
        self,
        execution_service: TemporalExecutionService,
        test_execution: Execution,
        test_workflow_definition: dict[str, object],
    ) -> None:
        """Test starting a workflow with a custom workflow ID."""
        custom_id = "my-custom-workflow-id-12345"

        result = await execution_service.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=test_workflow_definition,
            workflow_name="custom-id-test",
            workflow_id=custom_id,
            trigger_node_id="trigger_manual",
            workflow_metadata={
                "workflow_context": {
                    "workflow": {"project_id": str(test_execution.project_id), "id": str(test_execution.workflow_id)}
                }
            },
        )

        assert result.workflow_id == custom_id

        handle = execution_service.temporal_client.get_workflow_handle(
            result.temporal_workflow_id, run_id=result.temporal_run_id
        )
        workflow_result = await asyncio.wait_for(handle.result(), timeout=30)
        assert workflow_result["status"] == "completed", f"Unexpected workflow result: {workflow_result!r}"

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [_bash_workflow("use_input", 'echo "Hello, $INPUT_NAME!"', {"name": "${input.user_name}"})],
        indirect=True,
    )
    async def test_start_workflow_with_inputs(
        self,
        execution_service: TemporalExecutionService,
        test_execution: Execution,
        test_workflow_definition: dict[str, object],
    ) -> None:
        """Test starting a workflow with input parameters."""
        result = await execution_service.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=test_workflow_definition,
            workflow_name="input-test",
            input_data={"user_name": "Alice"},
            trigger_node_id="trigger_manual",
            workflow_metadata={
                "workflow_context": {
                    "workflow": {"project_id": str(test_execution.project_id), "id": str(test_execution.workflow_id)}
                }
            },
        )

        handle = execution_service.temporal_client.get_workflow_handle(
            result.temporal_workflow_id, run_id=result.temporal_run_id
        )
        workflow_result = await asyncio.wait_for(handle.result(), timeout=30)

        # Verify workflow completed (activity_outputs are empty when include_node_results=False)
        assert workflow_result["status"] == "completed", f"Unexpected workflow result: {workflow_result!r}"

    async def test_invalid_workflow_definition_raises_validation_error(
        self, execution_service: TemporalExecutionService, test_execution: Execution
    ) -> None:
        """Test that invalid workflow definition raises an error."""
        from syntara.core.exceptions import SafeValueError

        # Valid YAML but missing required 'triggers' field
        invalid_workflow_yaml = """
schema_version: "2.1.0"
name: invalid-workflow
description: Missing triggers field
nodes:
- id: test_task
  type: script_bash
  parameters:
    code: echo "test"
  settings:
    timeout: 1
edges: []
"""
        workflow_def = yaml.safe_load(invalid_workflow_yaml)

        with pytest.raises(SafeValueError):
            await execution_service.start_workflow(
                execution_id=str(test_execution.id),
                workflow_def=workflow_def,
                workflow_name="invalid-workflow",
                trigger_node_id="trigger_manual",
                workflow_metadata={
                    "workflow_context": {
                        "workflow": {
                            "project_id": str(test_execution.project_id),
                            "id": str(test_execution.workflow_id),
                        }
                    }
                },
            )

    async def test_cancel_workflow(
        self, execution_service: TemporalExecutionService, test_execution: Execution
    ) -> None:
        """Test cancelling a running workflow."""
        workflow_yaml = """
schema_version: "2.1.0"
name: cancel-test
description: Test workflow cancellation
triggers:
- id: trigger_manual
  type: manual_trigger
nodes:
- id: long_task
  type: script_bash
  parameters:
    code: |
      sleep 10
      echo "This should not complete"
  settings:
    timeout: 1
edges:
- from: trigger_manual
  to: long_task
"""
        workflow_def = yaml.safe_load(workflow_yaml)

        # Start workflow
        result = await execution_service.start_workflow(
            execution_id=str(test_execution.id),
            workflow_def=workflow_def,
            workflow_name="cancel-test",
            trigger_node_id="trigger_manual",
            workflow_metadata={
                "workflow_context": {
                    "workflow": {"project_id": str(test_execution.project_id), "id": str(test_execution.workflow_id)}
                }
            },
        )

        # Yield control so the worker can pick up the workflow
        await asyncio.sleep(0)

        # Cancel the workflow
        await execution_service.cancel_workflow(
            temporal_workflow_id=result.temporal_workflow_id,
        )


@pytest.mark.integration
@pytest.mark.asyncio
class TestCreateTemporalExecutionServiceFactory:
    """Test the factory function for creating TemporalExecutionService."""

    @pytest.mark.parametrize(
        "test_workflow_definition",
        [_bash_workflow("task1", 'echo "Factory test"')],
        indirect=True,
    )
    async def test_create_execution_service_integration(
        self,
        temporal_env: WorkflowEnvironment,
        temporal_worker: Worker,
        test_execution: Execution,
        test_workflow_definition: dict[str, object],
    ) -> None:
        """Test creating TemporalExecutionService via factory function.

        Note: This test uses the real test environment but doesn't connect to
        localhost:7233 - it uses the test environment's client instead.
        """
        # Use the environment paired with the execution-plane completion client.
        service = TemporalExecutionService(
            temporal_client=temporal_env.client,
            task_queue="test-queue",
        )

        assert service.temporal_client is not None
        assert service.task_queue == "test-queue"

        # Verify we can use it
        # Need to start a worker for this test
        async with Worker(
            temporal_env.client,
            task_queue="test-queue",
            workflows=[OrchestratorWorkflow],
            activities=[execute_bash_script_activity, manual_trigger, fetch_workflow_runtime_settings],
        ):
            result = await service.start_workflow(
                execution_id=str(test_execution.id),
                workflow_def=test_workflow_definition,
                workflow_name="factory-test",
                trigger_node_id="trigger_manual",
                workflow_metadata={
                    "workflow_context": {
                        "workflow": {
                            "project_id": str(test_execution.project_id),
                            "id": str(test_execution.workflow_id),
                        }
                    }
                },
            )

            assert result.status == "running"

            handle = service.temporal_client.get_workflow_handle(
                result.temporal_workflow_id, run_id=result.temporal_run_id
            )
            workflow_result = await asyncio.wait_for(handle.result(), timeout=30)
            assert workflow_result["status"] == "completed", f"Unexpected workflow result: {workflow_result!r}"

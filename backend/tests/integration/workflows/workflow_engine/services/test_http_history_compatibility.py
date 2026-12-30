"""Exercise HTTP occurrence cutover and terminal redelivery against Temporal."""

from __future__ import annotations

import asyncio
import shutil
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast
from uuid import uuid4

import pytest
import pytest_asyncio
from execution_plane_client.commands.control import CompletionStatus
from temporalio import activity, workflow
from temporalio.client import WorkflowFailureError
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError
from temporalio.service import RPCError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

with workflow.unsafe.imports_passed_through():
    from syntara.execution_plane.commands.completion import CompletionCommandHandler
    from syntara.execution_plane.registry.models import ExecutionPlanePlugin
    from syntara.execution_plane.registry.seeder import _load_manifest
    from syntara.workflow_core.models import ActivityName, APIExecutorParameters, NodeType
    from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow
    from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
    from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import HTTP_EP_CALLBACK_PATCH

if TYPE_CHECKING:
    from collections.abc import AsyncIterator, Sequence

_WORKFLOW = "http_occurrence_cutover_test"


async def _run_http_attempts(args: list[Any], *, callback_only: bool) -> dict[str, Any]:
    orchestrator = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    orchestrator.loop_body_map = {"request": "loop"}
    orchestrator.node_control_data = {"loop": {"current_index": 2}}
    orchestrator._active_ep_nodes = set()
    orchestrator._active_ep_activity_ids = {}
    orchestrator._detached_nodes = set()
    orchestrator.skipped_nodes = set()
    return await orchestrator._execute_http_ep_attempts(
        cast("Any", SimpleNamespace(id="request")),
        ActivityName.HTTP_REQUEST,
        args,
        40,
        RetryPolicy(maximum_attempts=2),
        callback_only=callback_only,
    )


@workflow.defn(name=_WORKFLOW)
class _LegacyHttpWorkflow:
    @workflow.run
    async def run(self, args: list[Any]) -> dict[str, Any]:
        return await _run_http_attempts(args, callback_only=False)


@workflow.defn(name=_WORKFLOW)
class _CallbackHttpWorkflow:
    @workflow.run
    async def run(self, args: list[Any]) -> dict[str, Any]:
        return await _run_http_attempts(args, callback_only=workflow.patched(HTTP_EP_CALLBACK_PATCH))


@pytest_asyncio.fixture
async def http_temporal_server() -> AsyncIterator[WorkflowEnvironment]:
    """Use a real Temporal server without the database-backed Script test double."""
    async with await WorkflowEnvironment.start_local(dev_server_existing_path=shutil.which("temporal")) as server:
        yield server


@pytest.mark.integration
@pytest.mark.asyncio
async def test_legacy_http_argument_layouts_and_retries_replay(http_temporal_server: WorkflowEnvironment) -> None:
    scheduled: list[tuple[str, tuple[object, ...]]] = []

    @activity.defn(name=ActivityName.HTTP_REQUEST)
    async def record_http(
        inputs: dict[str, Any],
        outputs: dict[str, str] | None,
        execution_id: str | None = None,
        node_id: str | None = None,
    ) -> dict[str, Any]:
        activity_id = activity.info().activity_id
        scheduled.append((activity_id, (inputs, outputs, execution_id, node_id)))
        if activity_id == "request_iter_2":
            message = "HTTP 503"
            raise ApplicationError(message, type="HttpRequestTransientError")
        return {"output": {"status_code": 200}}

    queue = f"http-replay-{uuid4()}"
    inputs = {"url": "https://example.com", "method": "GET"}
    variants: Sequence[list[Any]] = [
        [inputs, None],
        [inputs, None, str(uuid4())],
        [inputs, None, str(uuid4()), "request"],
    ]
    async with Worker(
        http_temporal_server.client, task_queue=queue, workflows=[_LegacyHttpWorkflow], activities=[record_http]
    ):
        for args in variants:
            scheduled.clear()
            handle = await http_temporal_server.client.start_workflow(
                _LegacyHttpWorkflow.run, args, id=str(uuid4()), task_queue=queue
            )
            assert await handle.result() == {"output": {"status_code": 200}}
            assert [activity_id for activity_id, _ in scheduled] == [
                "request_iter_2",
                "__internal__http_retry_2::request_iter_2",
            ]
            expected_args = (*args, *([None] * (4 - len(args))))
            assert all(record == expected_args for _, record in scheduled)
            await Replayer(workflows=[_CallbackHttpWorkflow]).replay_workflow(await handle.fetch_history())


@pytest.mark.integration
@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["completed", "failed", "cancelled"])
async def test_http_callback_can_arrive_early_and_acknowledges_duplicate(
    http_temporal_server: WorkflowEnvironment,
    outcome: str,
) -> None:
    submitting = asyncio.Event()
    release = asyncio.Event()
    ids: list[str] = []

    @activity.defn(name=ActivityName.HTTP_REQUEST)
    async def dispatch_http(_inputs: dict[str, Any], _outputs: dict[str, str] | None) -> dict[str, Any]:
        ids.append(activity.info().activity_id)
        submitting.set()
        await release.wait()
        activity.raise_complete_async()

    queue = f"http-delivery-{uuid4()}"
    client = http_temporal_server.client
    temporal = TemporalExecutionService(client, queue)
    result: dict[str, Any] = {"output": {"status_code": 200, "body": {}, "headers": {}, "elapsed": 0.1}}
    plugin = ExecutionPlanePlugin(
        name="http-request",
        node_type=NodeType.HTTP_REQUEST,
        image_reference="registry.example/http:fixture",
        step_identity="syntara.http-request.http-request",
        manifest=_load_manifest("http-request.yaml", "http-request"),
    )
    status = CompletionStatus(outcome)
    callback_result: dict[str, Any] = result if status is CompletionStatus.COMPLETED else {"error": "HTTP 401"}
    if status is CompletionStatus.CANCELLED:
        callback_result = {"cancelled": True}

    async def deliver(workflow_id: str, activity_id: str) -> None:
        await CompletionCommandHandler()._deliver_generic_outcome(
            plugin=plugin,
            temporal_service=temporal,
            temporal_workflow_id=workflow_id,
            activity_id=activity_id,
            status=status,
            result=callback_result,
            parameters=APIExecutorParameters.model_validate({"method": "GET", "url": "https://example.com"}),
            outputs=None,
            runtime_context={"httpCallbackCompletion": True},
        )

    async with Worker(client, task_queue=queue, workflows=[_CallbackHttpWorkflow], activities=[dispatch_http]):
        handle = await client.start_workflow(_CallbackHttpWorkflow.run, [{}, None], id=str(uuid4()), task_queue=queue)
        try:
            await asyncio.wait_for(submitting.wait(), 10)
            assert ids == ["http:request:2"]
            await deliver(handle.id, ids[0])
            await deliver(handle.id, ids[0])
        finally:
            release.set()
        if outcome == "completed":
            assert await asyncio.wait_for(handle.result(), 10) == result
        else:
            with pytest.raises(WorkflowFailureError) as failure:
                await asyncio.wait_for(handle.result(), 10)
            activity_error = failure.value.cause
            assert isinstance(activity_error, ActivityError)
            application_error = activity_error.cause
            assert isinstance(application_error, ApplicationError)
            expected = "ExecutionPlaneWorkCancelled" if outcome == "cancelled" else "HttpRequestExecutionError"
            assert application_error.type == expected
        await deliver(handle.id, ids[0])
        with pytest.raises(RPCError):
            await deliver(handle.id, "http:request:3")

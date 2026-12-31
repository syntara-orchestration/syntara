"""HTTP placement must not change native requests or historical activity arguments."""

from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest

from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("opt_in", "patched", "runtime_context", "uses_ep"),
    [(False, True, True, False), (True, True, True, True), (True, True, False, True), (True, False, False, False)],
)
async def test_http_placement_controls_activity_identity_and_cancellation_tracking(
    *, opt_in: bool, patched: bool, runtime_context: bool, uses_ep: bool
) -> None:
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.execution_id = str(uuid4())
    wf._runtime_settings = {}
    wf._active_ep_nodes = set()
    node = cast("Any", SimpleNamespace(id="http", type=NodeType.HTTP_REQUEST, outputs=None))
    parameters: dict[str, Any] = {"method": "GET", "url": "https://example.com"}
    if opt_in:
        parameters["execution_profile"] = {"type": "execution_target", "execution_target_id": str(uuid4())}
    with (
        patch.object(wf, "_execute_executor_node", AsyncMock(return_value={"output": {}})) as execute,
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.patched",
            side_effect=lambda marker: (
                False
                if marker == "http-ep-dispatch-v2"
                else runtime_context
                if marker == "http-ep-runtime-context-v1"
                else patched
            ),
        ),
    ):
        await wf._dispatch_node_to_executor(node, parameters, cast("Any", None), 30)
    assert execute.await_args is not None
    expected_args = [wf.execution_id, "http"] if runtime_context else [wf.execution_id]
    assert execute.await_args.kwargs["extra_args"] == (expected_args if uses_ep else None)
    assert ("http" in wf._active_ep_nodes) is uses_ep


@pytest.mark.asyncio
async def test_ep_http_does_not_resolve_secrets_into_activity_inputs() -> None:
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    node = cast("Any", SimpleNamespace(id="http", type=NodeType.HTTP_REQUEST))
    parameters = {
        "credential_id": str(uuid4()),
        "execution_profile": {"type": "execution_target", "execution_target_id": str(uuid4())},
    }
    with (
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.patched", return_value=True),
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity", AsyncMock()
        ) as resolve,
    ):
        await wf._resolve_and_inject_credentials(node, parameters)
    resolve.assert_not_awaited()
    assert "_resolved_credentials" not in parameters


@pytest.mark.asyncio
async def test_http_loop_cleanup_cancels_runtime_activity_ids() -> None:
    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.execution_id = str(uuid4())
    wf._active_ep_nodes = {"http"}
    wf._active_ep_activity_ids = {"http": {"http_iter_1", "http_iter_2"}}
    with patch(
        "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity", AsyncMock()
    ) as cancel:
        await wf._cancel_execution_plane_work_nodes(["http"], reason="Loop detached")
    assert cancel.await_args is not None
    assert cancel.await_args.kwargs["args"] == [wf.execution_id, ["http_iter_1", "http_iter_2"], "Loop detached"]
    assert not wf._active_ep_nodes


@pytest.mark.asyncio
@pytest.mark.parametrize("retryable", [True, False])
async def test_http_request_retries_get_distinct_work_and_callback_identities(*, retryable: bool) -> None:
    from temporalio.common import RetryPolicy
    from temporalio.exceptions import ActivityError, ApplicationError

    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.loop_body_map = {}
    wf.node_control_data = {}
    wf._active_ep_activity_ids = {}
    failure = ActivityError(
        "HTTP failed",
        scheduled_event_id=1,
        started_event_id=2,
        identity="worker",
        activity_type="http",
        activity_id="http",
        retry_state=None,
    )
    failure.__cause__ = ApplicationError(
        "upstream unavailable", type="HttpRequestTransientError", non_retryable=not retryable
    )
    with (
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=[failure, {"output": {"status_code": 200}}]),
        ) as execute,
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.sleep", AsyncMock()) as sleep,
    ):
        if retryable:
            result = await wf._execute_http_ep_attempts(
                cast("Any", SimpleNamespace(id="http")),
                "execute_http_request_activity",
                [],
                30,
                RetryPolicy(maximum_attempts=2),
            )
            assert result == {"output": {"status_code": 200}}
            assert [call.kwargs["activity_id"] for call in execute.await_args_list] == [
                "http",
                "__internal__http_retry_2::http",
            ]
            sleep.assert_awaited_once_with(1.0)
            assert wf._active_ep_activity_ids["http"] == {"http", "__internal__http_retry_2::http"}
        else:
            with pytest.raises(ActivityError):
                await wf._execute_http_ep_attempts(
                    cast("Any", SimpleNamespace(id="http")),
                    "execute_http_request_activity",
                    [],
                    30,
                    RetryPolicy(maximum_attempts=2),
                )
            execute.assert_awaited_once()
            sleep.assert_not_awaited()


@pytest.mark.asyncio
async def test_http_retries_stop_at_limit_and_cap_backoff() -> None:
    from datetime import timedelta

    from temporalio.common import RetryPolicy
    from temporalio.exceptions import ActivityError, ApplicationError

    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.loop_body_map = {}
    wf.node_control_data = {}
    wf._active_ep_activity_ids = {}
    failure = ActivityError(
        "HTTP failed",
        scheduled_event_id=1,
        started_event_id=2,
        identity="worker",
        activity_type="http",
        activity_id="http",
        retry_state=None,
    )
    failure.__cause__ = ApplicationError("upstream unavailable", type="HttpRequestTransientError")
    with (
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=failure),
        ) as execute,
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.sleep", AsyncMock()) as sleep,
    ):
        with pytest.raises(ActivityError):
            await wf._execute_http_ep_attempts(
                cast("Any", SimpleNamespace(id="http")),
                "execute_http_request_activity",
                [],
                30,
                RetryPolicy(
                    maximum_attempts=4,
                    initial_interval=timedelta(seconds=2),
                    maximum_interval=timedelta(seconds=3),
                    backoff_coefficient=2,
                ),
            )
        assert execute.await_count == 4
        assert [call.args[0] for call in sleep.await_args_list] == [2.0, 3.0, 3.0]
        assert [call.kwargs["activity_id"] for call in execute.await_args_list] == [
            "http",
            "__internal__http_retry_2::http",
            "__internal__http_retry_3::http",
            "__internal__http_retry_4::http",
        ]
        assert all(call.kwargs["retry_policy"].maximum_attempts == 1 for call in execute.await_args_list)


@pytest.mark.asyncio
async def test_detached_http_occurrence_does_not_dispatch_after_backoff() -> None:
    from temporalio.common import RetryPolicy
    from temporalio.exceptions import ActivityError, ApplicationError

    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.loop_body_map = {}
    wf.node_control_data = {}
    wf._active_ep_nodes = set()
    wf._detached_nodes = set()
    wf.skipped_nodes = set()
    transient = ActivityError(
        "upstream failed",
        scheduled_event_id=1,
        started_event_id=2,
        identity="worker",
        activity_type="http",
        activity_id="request",
        retry_state=None,
    )
    transient.__cause__ = ApplicationError("HTTP 503", type="HttpRequestTransientError")

    async def detach(_delay: float) -> None:
        assert not wf._active_ep_nodes
        assert not wf._active_ep_activity_ids
        wf._detached_nodes.add("request")

    with (
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=transient),
        ) as execute,
        patch("syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.sleep", detach),
        pytest.raises(ActivityError),
    ):
        await wf._execute_http_ep_attempts(
            cast("Any", SimpleNamespace(id="request")),
            "execute_http_request_activity",
            [{}],
            30,
            RetryPolicy(maximum_attempts=2),
            callback_only=True,
        )
    execute.assert_awaited_once()


@pytest.mark.asyncio
async def test_http_timeout_cancels_only_the_unresolved_occurrence() -> None:
    from temporalio.common import RetryPolicy
    from temporalio.exceptions import ActivityError
    from temporalio.exceptions import TimeoutError as TemporalTimeoutError

    wf = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    wf.execution_id = str(uuid4())
    wf.loop_body_map = {"request": "loop"}
    wf.node_control_data = {"loop": {"current_index": 2}}
    wf.skipped_nodes = set()
    wf._active_ep_nodes = {"request"}
    wf._active_ep_activity_ids = {"request": {"http:request:1"}}
    wf._detached_nodes = set()
    timed_out = ActivityError(
        "activity timed out",
        scheduled_event_id=1,
        started_event_id=2,
        identity="worker",
        activity_type="http",
        activity_id="http:request:2",
        retry_state=None,
    )
    timed_out.__cause__ = TemporalTimeoutError("work still starting", type=None, last_heartbeat_details=())
    with (
        patch(
            "syntara.workflow_runtime.engines.temporal.dynamic_workflow.workflow.execute_activity",
            AsyncMock(side_effect=[timed_out, {}]),
        ) as execute,
        pytest.raises(ActivityError),
    ):
        await wf._execute_http_ep_attempts(
            cast("Any", SimpleNamespace(id="request")),
            "execute_http_request_activity",
            [{}],
            30,
            RetryPolicy(maximum_attempts=2),
            callback_only=True,
        )
    assert execute.await_count == 2
    assert execute.await_args_list[1].kwargs["args"] == [
        wf.execution_id,
        ["http:request:2"],
        "HTTP work outcome unknown",
    ]
    assert wf._active_ep_activity_ids == {"request": {"http:request:1"}}

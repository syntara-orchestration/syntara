"""Loop-iteration correlation for Execution Plane partial-result callbacks."""

from typing import TYPE_CHECKING, Any, cast
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from execution_plane_client.errors import ProtocolConflict
from execution_plane_client.protocol import MessageEnvelope
from pydantic import ValidationError

from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandDependencyUnavailableError, CommandResourceNotFoundError
from syntara.execution_plane.commands.partial_result import PartialResult
from syntara.execution_plane.commands.partial_result_handler import PartialResultCommandHandler
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_runtime.engines.temporal.activities.common import (
    HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY,
    HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY,
    HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY,
    HEARTBEAT_STOP_MONITOR,
)
from syntara.workflows.models.activity_execution import ActivityStatus

if TYPE_CHECKING:
    from execution_plane_client.commands.base import CommandPayload


def build_payload(**overrides: object) -> PartialResult:
    values: dict[str, object] = {
        "work_item_id": uuid4(),
        "attempt_generation": 2,
        "invocation_id": "invoke-2",
        "sequence": 1,
        "is_last": False,
        "data": {"progress": 50},
    }
    values.update(overrides)
    return PartialResult.model_validate(values)


def build_message(payload: PartialResult) -> MessageEnvelope:
    return payload.to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )


@pytest.mark.parametrize(
    "data",
    [
        pytest.param([], id="not-an-object"),
        pytest.param({f"field_{index}": index for index in range(33)}, id="too-many-fields"),
        pytest.param({"output": "x" * 16_384}, id="too-large"),
        pytest.param({"output": object()}, id="non-json-value"),
    ],
)
def test_partial_result_rejects_invalid_snapshot_data(data: object) -> None:
    with pytest.raises((TypeError, ValidationError)):
        PartialResult.model_validate(
            {
                "work_item_id": uuid4(),
                "attempt_generation": 1,
                "invocation_id": "invoke-1",
                "sequence": 1,
                "is_last": False,
                "data": data,
            }
        )


@pytest.mark.asyncio
async def test_partial_result_uses_runtime_context_for_loop_iteration_activity() -> None:
    execution_id = uuid4()
    temporal_activity_id = "script_iter_3"
    work_item_id = execution_plane_work_item_id(execution_id, temporal_activity_id)
    direct_lookup = MagicMock()
    direct_lookup.first.return_value = None
    base_activity_lookup = MagicMock()
    base_activity_lookup.first.return_value = "workflow-id"
    session = AsyncMock()
    session.exec.side_effect = [direct_lookup, base_activity_lookup]
    temporal_service = AsyncMock()
    temporal_service.get_async_activity_heartbeat_details.return_value = {}
    temporal_service.heartbeat_async_activity.return_value = True
    context = AOCommandContext(session=session, temporal_service=temporal_service)
    payload = PartialResult(
        work_item_id=work_item_id,
        attempt_generation=2,
        invocation_id="invoke-2",
        sequence=1,
        is_last=False,
        data={"complete_percentage": 30},
        runtime_context={
            "execution_id": str(execution_id),
            "temporal_activity_id": temporal_activity_id,
        },
    )
    message = payload.to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )

    await PartialResultCommandHandler().handle(message, payload, context)

    fallback_query = session.exec.await_args_list[1].args[0]
    compiled = str(fallback_query.compile()).lower()
    assert "from activity_execution join executions" in compiled
    temporal_service.get_async_activity_heartbeat_details.assert_awaited_once_with(
        temporal_workflow_id="workflow-id",
        activity_id=temporal_activity_id,
    )
    temporal_service.heartbeat_async_activity.assert_awaited_once()


@pytest.mark.asyncio
async def test_partial_result_rejects_runtime_context_for_another_work_item() -> None:
    execution_id = uuid4()
    direct_lookup = MagicMock()
    direct_lookup.first.return_value = None
    session = AsyncMock()
    session.exec.return_value = direct_lookup
    payload = PartialResult(
        work_item_id=uuid4(),
        attempt_generation=2,
        invocation_id="invoke-2",
        sequence=1,
        is_last=False,
        data={"complete_percentage": 30},
        runtime_context={
            "execution_id": str(execution_id),
            "temporal_activity_id": "script_iter_3",
        },
    )
    message = payload.to_message(
        source_id="execution-plane",
        destination_id="syntara-orchestration",
        client_id="syntara-orchestration",
    )

    with pytest.raises(CommandResourceNotFoundError):
        await PartialResultCommandHandler().handle(
            message,
            payload,
            AOCommandContext(session=session, temporal_service=AsyncMock()),
        )

    session.exec.assert_awaited_once()


@pytest.mark.parametrize(
    ("payload_generation", "payload_invocation", "payload_sequence", "current", "expected"),
    [
        pytest.param(1, "invoke-2", 1, {HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2}, True, id="older-attempt"),
        pytest.param(3, "invoke-3", 1, {HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2}, False, id="newer-attempt"),
        pytest.param(
            2,
            "invoke-other",
            1,
            {
                HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2,
                HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: "invoke-2",
            },
            True,
            id="other-invocation",
        ),
        pytest.param(
            2,
            "invoke-2",
            1,
            {
                HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2,
                HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: "invoke-2",
                HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY: 1,
            },
            True,
            id="duplicate-sequence",
        ),
        pytest.param(
            2,
            "invoke-2",
            2,
            {
                HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2,
                HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: "invoke-2",
                HEARTBEAT_STOP_MONITOR: True,
            },
            True,
            id="monitor-stopped",
        ),
        pytest.param(
            2,
            "invoke-2",
            2,
            {
                HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2,
                HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: "invoke-2",
                HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY: 1,
            },
            False,
            id="new-sequence",
        ),
        pytest.param(2, "invoke-2", 2, {}, False, id="no-current-generation"),
    ],
)
def test_partial_result_stale_detection(
    payload_generation: int,
    payload_invocation: str,
    payload_sequence: int,
    current: dict[str, object],
    *,
    expected: bool,
) -> None:
    payload = build_payload(
        attempt_generation=payload_generation,
        invocation_id=payload_invocation,
        sequence=payload_sequence,
    )
    assert PartialResultCommandHandler._is_stale(payload, current) is expected


@pytest.mark.asyncio
async def test_loop_correlation_ignores_invalid_runtime_context_and_missing_row() -> None:
    handler = PartialResultCommandHandler()
    payload = build_payload()
    context = AOCommandContext(session=AsyncMock(), temporal_service=AsyncMock())

    assert await handler._correlate_loop_activity(context, payload) is None

    invalid_id_payload = build_payload(
        runtime_context={"execution_id": "invalid", "temporal_activity_id": "script_iter_1"}
    )
    assert await handler._correlate_loop_activity(context, invalid_id_payload) is None

    execution_id = uuid4()
    mismatched_payload = build_payload(
        runtime_context={"execution_id": str(execution_id), "temporal_activity_id": "script_iter_1"}
    )
    assert await handler._correlate_loop_activity(context, mismatched_payload) is None

    matching_payload = build_payload(
        work_item_id=execution_plane_work_item_id(execution_id, "script_iter_1"),
        runtime_context={"execution_id": str(execution_id), "temporal_activity_id": "script_iter_1"},
    )
    missing_row = MagicMock()
    missing_row.first.return_value = None
    cast("Any", context.session).exec.return_value = missing_row
    assert await handler._correlate_loop_activity(context, matching_payload) is None


@pytest.mark.asyncio
async def test_partial_result_requires_temporal_service_for_active_work_item() -> None:
    lookup = MagicMock()
    lookup.first.return_value = ("workflow-id", "activity-id", ActivityStatus.RUNNING)
    session = AsyncMock()
    session.exec.return_value = lookup
    payload = build_payload()

    with pytest.raises(CommandDependencyUnavailableError):
        await PartialResultCommandHandler().handle(
            build_message(payload), payload, AOCommandContext(session=session, temporal_service=None)
        )


@pytest.mark.asyncio
async def test_partial_result_rejects_payload_of_another_command_type() -> None:
    payload = build_payload()
    with pytest.raises(ProtocolConflict):
        await PartialResultCommandHandler().handle(
            build_message(payload),
            cast("CommandPayload", object()),
            AOCommandContext(session=AsyncMock(), temporal_service=AsyncMock()),
        )


@pytest.mark.asyncio
async def test_partial_result_ignores_terminal_work_or_missing_heartbeat() -> None:
    payload = build_payload()
    lookup = MagicMock()
    lookup.first.return_value = ("workflow-id", "activity-id", ActivityStatus.COMPLETED)
    session = AsyncMock()
    session.exec.return_value = lookup
    temporal_service = AsyncMock()

    await PartialResultCommandHandler().handle(
        build_message(payload), payload, AOCommandContext(session=session, temporal_service=temporal_service)
    )
    temporal_service.get_async_activity_heartbeat_details.assert_not_awaited()

    lookup.first.return_value = ("workflow-id", "activity-id", ActivityStatus.RUNNING)
    temporal_service.get_async_activity_heartbeat_details.return_value = None
    await PartialResultCommandHandler().handle(
        build_message(payload), payload, AOCommandContext(session=session, temporal_service=temporal_service)
    )
    temporal_service.heartbeat_async_activity.assert_not_awaited()


@pytest.mark.asyncio
async def test_partial_result_ignores_stale_snapshot_and_unrecorded_heartbeat() -> None:
    payload = build_payload()
    lookup = MagicMock()
    lookup.first.return_value = ("workflow-id", "activity-id", ActivityStatus.RUNNING)
    session = AsyncMock()
    session.exec.return_value = lookup
    temporal_service = AsyncMock()
    temporal_service.get_async_activity_heartbeat_details.return_value = {
        HEARTBEAT_PARTIAL_RESULT_ATTEMPT_GENERATION_KEY: 2,
        HEARTBEAT_PARTIAL_RESULT_INVOCATION_ID_KEY: "invoke-2",
        HEARTBEAT_PARTIAL_RESULT_SEQUENCE_KEY: 1,
    }
    context = AOCommandContext(session=session, temporal_service=temporal_service)

    await PartialResultCommandHandler().handle(build_message(payload), payload, context)
    temporal_service.heartbeat_async_activity.assert_not_awaited()

    temporal_service.get_async_activity_heartbeat_details.return_value = {}
    temporal_service.heartbeat_async_activity.return_value = False
    await PartialResultCommandHandler().handle(build_message(payload), payload, context)
    temporal_service.heartbeat_async_activity.assert_awaited_once()

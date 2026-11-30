"""Loop-iteration correlation for Execution Plane partial-result callbacks."""

from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from pydantic import ValidationError

from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.errors import CommandResourceNotFoundError
from syntara.execution_plane.commands.partial_result import PartialResult
from syntara.execution_plane.commands.partial_result_handler import PartialResultCommandHandler
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import NodeType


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
    base_activity_lookup.first.return_value = ("workflow-id", NodeType.SCRIPT_BASH)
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

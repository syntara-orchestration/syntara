"""Deletion requires an acknowledged bulk request and propagates failures."""

from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from syntara.execution_plane import deletion
from syntara.execution_plane.exceptions import (
    ExecutionPlaneDeletionError,
    ExecutionPlaneDeletionInvalidResponseError,
    ExecutionPlaneDeletionRejectedError,
    ExecutionPlaneDeletionUnavailableError,
    ExecutionPlaneError,
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneRejectedError,
    ExecutionPlaneUnavailableError,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["project_id", "workflow_id", "execution_id"])
async def test_deletion_sends_one_filtered_command(monkeypatch, field):
    owner_id = uuid4()
    client = AsyncMock()
    client.__aenter__.return_value = client
    monkeypatch.setattr(deletion, "ExecutionPlaneHttpClient", lambda: client)
    await deletion.delete_execution_plane_work_items(owner_field=field, owner_id=owner_id)
    client.delete_work_items.assert_awaited_once()
    assert client.delete_work_items.call_args.kwargs["selector"].model_dump(exclude_none=True) == {
        "runtime_context": {field: str(owner_id)}
    }
    client.list_work_items.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [404, 409, 422])
async def test_deletion_preserves_permanent_rejection(monkeypatch, status_code):
    client = AsyncMock()
    client.__aenter__.return_value = client
    client.delete_work_items.side_effect = ExecutionPlaneRejectedError(
        "Execution Plane rejected the deletion",
        status_code=status_code,
        detail={"message": "Selector is invalid", "code": "SELECTOR_INVALID"},
        code="SELECTOR_INVALID",
    )
    monkeypatch.setattr(deletion, "ExecutionPlaneHttpClient", lambda: client)
    with pytest.raises(ExecutionPlaneDeletionRejectedError) as exc_info:
        await deletion.delete_execution_plane_work_items(owner_field="project_id", owner_id=uuid4())
    assert exc_info.value.status_code == status_code
    assert exc_info.value.detail == {"message": "Selector is invalid", "code": "SELECTOR_INVALID"}
    assert exc_info.value.code == "SELECTOR_INVALID"


@pytest.mark.asyncio
async def test_deletion_preserves_temporary_unavailability(monkeypatch):
    client = AsyncMock()
    client.__aenter__.return_value = client
    client.delete_work_items.side_effect = ExecutionPlaneUnavailableError("Execution Plane is offline", status_code=503)
    monkeypatch.setattr(deletion, "ExecutionPlaneHttpClient", lambda: client)
    with pytest.raises(ExecutionPlaneDeletionUnavailableError) as exc_info:
        await deletion.delete_execution_plane_work_items(owner_field="project_id", owner_id=uuid4())
    assert exc_info.value.message == "Execution Plane is offline"


@pytest.mark.asyncio
async def test_deletion_wraps_invalid_response_as_non_retryable(monkeypatch):
    client = AsyncMock()
    client.__aenter__.return_value = client
    client.delete_work_items.side_effect = ExecutionPlaneInvalidResponseError(
        "Execution Plane returned an invalid receipt"
    )
    monkeypatch.setattr(deletion, "ExecutionPlaneHttpClient", lambda: client)
    with pytest.raises(ExecutionPlaneDeletionInvalidResponseError) as exc_info:
        await deletion.delete_execution_plane_work_items(owner_field="project_id", owner_id=uuid4())
    assert exc_info.value.message == "Execution Plane returned an invalid receipt"


@pytest.mark.asyncio
async def test_deletion_wraps_unclassified_ep_failure(monkeypatch):
    class UnexpectedExecutionPlaneError(ExecutionPlaneError):
        """Represent a future Execution Plane failure classification."""

    client = AsyncMock()
    client.__aenter__.return_value = client
    client.delete_work_items.side_effect = UnexpectedExecutionPlaneError("uncertain response")
    monkeypatch.setattr(deletion, "ExecutionPlaneHttpClient", lambda: client)
    with pytest.raises(ExecutionPlaneDeletionError) as exc_info:
        await deletion.delete_execution_plane_work_items(owner_field="project_id", owner_id=uuid4())
    assert type(exc_info.value) is ExecutionPlaneDeletionError
    assert isinstance(exc_info.value.__cause__, UnexpectedExecutionPlaneError)

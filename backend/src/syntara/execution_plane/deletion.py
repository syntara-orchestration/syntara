"""Require committed EP deletion intent before deleting the corresponding Syntara owner."""

from typing import Literal
from uuid import UUID

from execution_plane_client.commands.bulk_work import WorkItemSelector

from syntara.execution_plane.client import (
    ExecutionPlaneHttpClient,
)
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


async def delete_execution_plane_work_items(
    *, owner_field: Literal["project_id", "workflow_id", "execution_id"], owner_id: UUID
) -> None:
    """Block Syntara deletion unless EP acknowledges durable intent for all matching work.

    EP performs resource cleanup asynchronously. No matches is a successful no-op.
    An uncertain outcome (including a timeout after EP commits) fails Syntara deletion;
    retrying the same selector is safe.
    """
    try:
        async with ExecutionPlaneHttpClient() as client:
            await client.delete_work_items(selector=WorkItemSelector(runtime_context={owner_field: str(owner_id)}))
    except ExecutionPlaneUnavailableError as exc:
        raise ExecutionPlaneDeletionUnavailableError(str(exc)) from exc
    except ExecutionPlaneInvalidResponseError as exc:
        raise ExecutionPlaneDeletionInvalidResponseError(str(exc)) from exc
    except ExecutionPlaneRejectedError as exc:
        raise ExecutionPlaneDeletionRejectedError(
            str(exc),
            status_code=exc.status_code,
            detail=exc.detail,
            code=exc.code,
        ) from exc
    except ExecutionPlaneError as exc:
        raise ExecutionPlaneDeletionError from exc

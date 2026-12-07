"""Loop-iteration correlation for Execution Plane commands.

Loop iterations dispatch under a work-item ID derived from Temporal's
suffixed activity ID, while the activity sync layer stores the first
iteration under the canvas row and each later iteration under a composite
``{canvas}#iter-N`` row with a generated ID (N is the sync layer's
re-schedule counter, not the Temporal loop index). Both the completion and
credential-resolution commands correlate such work through the runtime
context echoed by the Execution Plane and must select the *current*
iteration row, not the base canvas row.
"""

from collections.abc import Mapping
from uuid import UUID

from sqlalchemy.orm import selectinload
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes
from syntara.workflows.models.activity_execution import TERMINAL_ACTIVITY_STATUSES, ActivityExecution
from syntara.workflows.models.execution import Execution

# Wire-format separator for per-iteration composite activity names
# (e.g. "body-1#iter-2"); mirrors activity_execution_sync.
COMPOSITE_ITER_SEP = "#iter-"


async def correlate_loop_activity(
    session: AsyncSession,
    work_item_id: UUID,
    runtime_context: Mapping[str, object] | None,
) -> ActivityExecution | None:
    """Resolve the current iteration's activity row for loop-body work.

    Validates the echoed runtime context against the requested work item,
    then selects the current iteration row: the running row with the highest
    iteration number, falling back to the base canvas row while it runs and
    to the latest row when every iteration is terminal (so callers reject by
    state instead of a spurious not-found). Returns ``None`` when the
    context is unusable or names a different work item.
    """
    execution_id = runtime_context.get("execution_id") if runtime_context else None
    temporal_activity_id = runtime_context.get("temporal_activity_id") if runtime_context else None
    if not isinstance(execution_id, str) or not isinstance(temporal_activity_id, str):
        return None
    try:
        execution_uuid = UUID(execution_id)
    except ValueError:
        return None
    if work_item_id != execution_plane_work_item_id(execution_uuid, temporal_activity_id):
        return None
    base_activity_id = strip_loop_iteration_suffixes(temporal_activity_id)
    result = await session.exec(
        select(ActivityExecution)
        .where(
            col(ActivityExecution.execution_id) == execution_uuid,
            (col(ActivityExecution.activity_name) == base_activity_id)
            # autoescape: node IDs allow "_" (and "%"), which are SQL LIKE
            # wildcards; unescaped, a lookup for "deploy_a" also matches
            # another node's "deployXa#iter-N" rows.
            | (
                col(ActivityExecution.activity_name).startswith(
                    f"{base_activity_id}{COMPOSITE_ITER_SEP}", autoescape=True
                )
            ),
        )
        .options(
            selectinload(ActivityExecution.execution).selectinload(Execution.workflow_version),  # type: ignore[arg-type]
        )
    )
    rows = result.all()
    if not rows:
        return None
    running = [row for row in rows if row.status not in TERMINAL_ACTIVITY_STATUSES]
    candidates = running or rows
    return max(candidates, key=lambda row: row.iteration or 0)

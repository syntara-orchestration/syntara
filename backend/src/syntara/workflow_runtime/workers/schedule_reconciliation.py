"""Periodic reconciliation of Temporal Schedules against published workflows.

Runs a diff-based reconciliation cycle that:

1. Lists all ``orchestrator-sched-*`` Temporal Schedules to build the
   *actual* set.
2. Queries the database for published workflow versions with scheduled
   triggers to build the *expected* set (after the list, so a republish
   that landed during connect/list is not treated as an orphan).
3. Creates missing schedules (from failed publishes) and deletes orphans
   (from unpublish/delete that couldn't reach Temporal).
4. Moves an existing builtin schedule back to the background task queue
   when its action targets another queue, keeping its state (for example
   a pause).

Steady-state cost: two reads (one Temporal, one DB) plus one Temporal
describe per existing builtin schedule, zero writes.
"""

from __future__ import annotations

import asyncio
from functools import lru_cache
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import func, literal_column
from sqlmodel import select
from temporalio.client import ScheduleActionStartWorkflow

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlmodel.ext.asyncio.session import AsyncSession
    from temporalio.client import Client, ScheduleState

from syntara.core.config.base import get_settings
from syntara.core.database.session import AsyncSessionLocal
from syntara.core.workers.periodic import PeriodicWorker
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.temporal.schedule_parser import build_schedule_id
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.services.scheduled_trigger_service import (
    ScheduledTriggerService,
)

logger = structlog.stdlib.get_logger(__name__)

# Skip this cycle if Temporal connect, list, or mutate hangs. Waiters shield
# the shared connect; a timed-out get_client returns None to this cycle only
# and leaves the connect running for overlapping publish/delete waiters.
_RECONCILE_TEMPORAL_TIMEOUT_SECONDS = 10.0

# Row length once `Workflow.is_builtin` is included as a selected column.
_ROW_LEN_WITH_IS_BUILTIN = 3

# One expected schedule: (workflow_id, trigger_node_id, config, is_builtin).
type ExpectedSchedule = tuple[str, str, dict[str, Any], bool]


def _extract_expected_schedules(
    rows: list[tuple[Any, ...]],
) -> dict[str, ExpectedSchedule]:
    """Build a lookup of expected schedule IDs from trigger arrays.

    Args:
        rows: List of (workflow_id_str, triggers_array) or
            (workflow_id_str, triggers_array, is_builtin) tuples. ``is_builtin``
            defaults to False when not provided.

    Returns:
        Dict mapping each schedule ID to
        (workflow_id, trigger_node_id, config, is_builtin).

    """
    lookup: dict[str, ExpectedSchedule] = {}

    for row in rows:
        workflow_id_str, triggers = row[0], row[1]
        is_builtin = row[2] if len(row) >= _ROW_LEN_WITH_IS_BUILTIN else False
        for trigger in triggers:
            if trigger.get("type") != NodeType.SCHEDULED_TRIGGER:
                continue
            node_id = trigger.get("id")
            if not node_id:
                continue
            schedule_id = build_schedule_id(workflow_id_str, node_id)
            lookup[schedule_id] = (workflow_id_str, node_id, trigger.get("parameters", {}), is_builtin)

    return lookup


async def _load_expected_schedules(
    session_factory: async_sessionmaker[AsyncSession],
) -> dict[str, ExpectedSchedule]:
    """Load expected Temporal schedule IDs from currently published workflows."""
    triggers_col = WorkflowVersion.workflow_definition["triggers"]
    async with session_factory() as session:
        result = await session.exec(
            select(Workflow.id, triggers_col, Workflow.is_builtin)
            .join(WorkflowVersion, WorkflowVersion.id == Workflow.published_version_id)  # type: ignore[arg-type]
            .where(
                Workflow.published_version_id.is_not(None),  # type: ignore[union-attr]
                func.jsonb_path_exists(
                    WorkflowVersion.workflow_definition,
                    literal_column("'$.triggers[*] ? (@.type == \"scheduled_trigger\")'::jsonpath"),
                ),
            )
        )
        rows = [
            (str(row[0]), row[1], row[2] if len(row) >= _ROW_LEN_WITH_IS_BUILTIN else False) for row in result.all()
        ]
    return _extract_expected_schedules(rows)


async def _fetch_actual_schedules() -> tuple[ScheduledTriggerService, Client, set[str]] | None:
    """Connect and list Temporal schedules, or skip this cycle on timeout."""
    service = ScheduledTriggerService()
    try:
        async with asyncio.timeout(_RECONCILE_TEMPORAL_TIMEOUT_SECONDS):
            client = await service.get_client()
    except TimeoutError:
        logger.warning("schedule_reconciliation_skipped", reason="Temporal client timed out")
        return None

    if client is None:
        logger.warning("schedule_reconciliation_skipped", reason="Temporal unavailable")
        return None

    try:
        async with asyncio.timeout(_RECONCILE_TEMPORAL_TIMEOUT_SECONDS):
            actual_ids = await service.list_all_schedules(client)
    except TimeoutError:
        logger.warning("schedule_reconciliation_skipped", reason="Temporal list timed out")
        return None
    return service, client, actual_ids


async def _find_misrouted_builtin_schedules(
    client: Client,
    lookup: dict[str, ExpectedSchedule],
    present_ids: set[str],
) -> dict[str, ScheduleState] | None:
    """Find existing builtin schedules whose action is not on the background queue.

    A schedule listing does not include the task queue, so each existing
    builtin schedule is described. A schedule that cannot be described is
    left for a later cycle.

    Returns:
        The schedules to re-route, mapped to their current state so the
        update can keep it, or None when Temporal timed out.

    """
    builtin_ids = sorted(sid for sid in present_ids if lookup[sid][3])
    if not builtin_ids:
        return {}

    try:
        async with asyncio.timeout(_RECONCILE_TEMPORAL_TIMEOUT_SECONDS):
            descriptions = await asyncio.gather(
                *(client.get_schedule_handle(sid).describe() for sid in builtin_ids),
                return_exceptions=True,
            )
    except TimeoutError:
        logger.warning("schedule_reconciliation_skipped", reason="Temporal describe timed out")
        return None

    background_queue = get_settings().background_task_queue
    misrouted: dict[str, ScheduleState] = {}
    for sid, description in zip(builtin_ids, descriptions, strict=True):
        if isinstance(description, BaseException):
            logger.warning("schedule_reconciliation_describe_failed", schedule_id=sid, exc_info=description)
            continue
        action = description.schedule.action
        if isinstance(action, ScheduleActionStartWorkflow) and action.task_queue != background_queue:
            misrouted[sid] = description.schedule.state
    return misrouted


async def _create_schedule(
    service: ScheduledTriggerService,
    entry: ExpectedSchedule,
    state: ScheduleState | None = None,
) -> str:
    """Create or update a single schedule from a ``_load_expected_schedules`` lookup entry.

    ``state`` is the current state of an existing schedule; it is kept when
    the schedule is re-routed. A missing schedule has none.
    """
    workflow_id, trigger_node_id, config, is_builtin = entry
    return await service.create_schedule(workflow_id, trigger_node_id, config, is_builtin=is_builtin, state=state)


async def _apply_schedule_delta(
    service: ScheduledTriggerService,
    client: Client,
    lookup: dict[str, ExpectedSchedule],
    upsert_list: list[str],
    orphan_list: list[str],
    kept_states: dict[str, ScheduleState],
) -> list[object] | None:
    """Create or update the given schedules and delete orphans, or skip on timeout.

    ``kept_states`` holds the current state of each existing schedule in
    ``upsert_list``, so that its update keeps that state.
    """
    try:
        async with asyncio.timeout(_RECONCILE_TEMPORAL_TIMEOUT_SECONDS):
            return list(
                await asyncio.gather(
                    *(_create_schedule(service, lookup[sid], kept_states.get(sid)) for sid in upsert_list),
                    *(ScheduledTriggerService.delete_schedule(client, sid) for sid in orphan_list),
                    return_exceptions=True,
                )
            )
    except TimeoutError:
        logger.warning("schedule_reconciliation_skipped", reason="Temporal mutate timed out")
        return None


def _log_failures(event: str, schedule_ids: list[str], results: list[object]) -> None:
    """Log one warning per schedule whose create, re-route or delete raised."""
    for sid, outcome in zip(schedule_ids, results, strict=True):
        if isinstance(outcome, Exception):
            logger.warning(event, schedule_id=sid, exc_info=outcome)


async def reconcile_scheduled_triggers(
    session_factory: async_sessionmaker[AsyncSession] | None,
) -> None:
    """Diff-based reconciliation of Temporal Schedules against published workflows.

    Called by the PeriodicWorker each cycle.  Resilient to individual
    schedule failures — one broken schedule does not block the rest.
    """
    if session_factory is None:
        return

    fetched = await _fetch_actual_schedules()
    if fetched is None:
        return
    service, client, actual_ids = fetched

    # Load expected *after* list so a republish that landed during
    # connect/list is not deleted as an orphan.
    lookup = await _load_expected_schedules(session_factory)
    expected_ids = set(lookup)
    missing = expected_ids - actual_ids
    orphans = actual_ids - expected_ids
    misrouted = await _find_misrouted_builtin_schedules(client, lookup, expected_ids & actual_ids)
    if misrouted is None:
        return

    if not missing and not orphans and not misrouted:
        logger.debug(
            "schedule_reconciliation_noop",
            expected=len(expected_ids),
            actual=len(actual_ids),
        )
        return

    missing_list = sorted(missing)
    orphan_list = sorted(orphans)
    misrouted_list = sorted(misrouted)
    upsert_list = missing_list + misrouted_list
    all_results = await _apply_schedule_delta(service, client, lookup, upsert_list, orphan_list, misrouted)
    if all_results is None:
        return
    create_results = all_results[: len(missing_list)]
    reroute_results = all_results[len(missing_list) : len(upsert_list)]
    delete_results = all_results[len(upsert_list) :]

    created = sum(1 for r in create_results if not isinstance(r, Exception))
    _log_failures("schedule_reconciliation_create_failed", missing_list, create_results)

    rerouted = sum(1 for r in reroute_results if not isinstance(r, Exception))
    _log_failures("schedule_reconciliation_reroute_failed", misrouted_list, reroute_results)

    deleted = sum(1 for r in delete_results if r is True)
    _log_failures("schedule_reconciliation_delete_failed", orphan_list, delete_results)

    logger.info(
        "schedule_reconciliation_completed",
        expected=len(expected_ids),
        actual=len(actual_ids),
        created=created,
        rerouted=rerouted,
        deleted=deleted,
        create_errors=len(missing_list) - created,
        reroute_errors=len(misrouted_list) - rerouted,
        delete_errors=len(orphan_list) - deleted,
    )


@lru_cache(maxsize=1)
def get_schedule_reconciliation_worker() -> PeriodicWorker:
    """Create the periodic schedule reconciliation worker."""
    settings = get_settings()
    return PeriodicWorker(
        name="schedule-reconciliation",
        interval_seconds=settings.schedule_reconciliation_interval_seconds,
        session_factory=AsyncSessionLocal,
        callback=reconcile_scheduled_triggers,
        coordinate=True,
    )

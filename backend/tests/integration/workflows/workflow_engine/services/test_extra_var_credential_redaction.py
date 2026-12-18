"""Credential-backed extra_vars stay redacted from the engine record to the API.

Runs the real engine path for an AAP node (record input, resolve the bound
Secret Value credential, dispatch), then the real ActivitySyncService against
PostgreSQL through a Temporal handle whose queries are answered by the
workflow's own query handlers. The resolved secret must reach the activity
dispatch, and must not reach the stored activity row, the executions activities
API, or any audit event dispatched by the sync.
"""

import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker
from sqlalchemy.orm import Session
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.workflow_core.utils.credential_scrubber import REDACTED
from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import ActivitySyncService
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution
from tests.helpers.aap_bound_extra_vars import (
    AAP_BOUND_VARS_DEFINITIONS,
    BOUND_CREDENTIAL_ID,
    BOUND_SECRET,
    NODE_ID,
    build_orchestrator,
    completed_activity_update,
    run_aap_node,
    workflow_backed_handle,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("test_workflow_definition", AAP_BOUND_VARS_DEFINITIONS, indirect=True)
async def test_bound_extra_var_never_reaches_activity_row_api_or_audit(
    test_workflow_definition: dict[str, Any],
    test_execution: Execution,
    test_db_session_factory: async_sessionmaker[AsyncSession],
    jwt_client: AsyncClient,
) -> None:
    wf = build_orchestrator()
    dispatched = await run_aap_node(wf, test_workflow_definition)

    # The secret really travelled to the activity, in the side channel only.
    assert len(dispatched) == 1
    assert dispatched[0]["_resolved_extra_var_credentials"] == {"var2": BOUND_SECRET}
    assert "var2" not in dispatched[0]["extra_vars"]

    handle = workflow_backed_handle(wf)
    monitor = ActivitySyncService(
        MagicMock(get_workflow_handle=MagicMock(return_value=handle)), test_db_session_factory, AsyncMock()
    )
    audit_events: list[object] = []
    real_dispatch = AuditEventDispatcher.dispatch

    def capture_dispatch(event: object, session: Session | None = None) -> None:
        audit_events.append(event)
        real_dispatch(event, session)

    with patch.object(AuditEventDispatcher, "dispatch", side_effect=capture_dispatch):
        metadata = await monitor._initialize_monitoring(test_execution.id)
        metadata.pending_activity_updates[1] = completed_activity_update()
        metadata.pending_sync_event_ids.add(1)
        await monitor._sync_activities_to_db(metadata, handle)

    # Stored activity row and execution.
    async with test_db_session_factory() as reader:
        row = (
            await reader.exec(
                select(ActivityExecution).where(
                    ActivityExecution.execution_id == test_execution.id,
                    ActivityExecution.activity_name == NODE_ID,
                )
            )
        ).one()
        execution = await reader.get(Execution, test_execution.id)
    assert row.status == ActivityStatus.COMPLETED
    assert row.input_data["extra_vars"] == {"other": "plain", "var2": REDACTED}
    assert row.input_data["extra_var_credentials"] == {"var2": BOUND_CREDENTIAL_ID}
    assert row.output_data is not None
    assert row.output_data["artifacts"] == {"echo": REDACTED}
    assert execution is not None
    for stored in (row.input_data, row.output_data, row.error_details, execution.input_data):
        assert BOUND_SECRET not in json.dumps(stored, default=str)

    # Executions activities API.
    response = await jwt_client.get(f"/api/v1/executions/{test_execution.id}/activities")
    assert response.status_code == 200
    assert BOUND_SECRET not in response.text
    api_row = next(r for r in response.json()["resources"] if r["activity_name"] == NODE_ID)
    assert api_row["input_data"]["extra_vars"]["var2"] == REDACTED

    # Audit events dispatched by the sync (NodeExecutedEvent on the terminal transition).
    assert audit_events
    for event in audit_events:
        assert BOUND_SECRET not in repr(event), f"secret leaked into {type(event).__name__}"

"""Credential-backed extra_vars stay redacted across the engine-to-sync join.

Runs the real engine path for an AAP node (record input, resolve the bound
Secret Value credential, dispatch), then feeds the completed activity through
``ActivitySyncService._process_single_activity_sync`` with a Temporal handle
whose queries are answered by the workflow's own query handlers. No database
or API: the activity row is a real ``ActivityExecution`` instance updated in
place, exactly as the sync would before committing it.
"""

import json
from typing import Any
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

from syntara.workflow_core.models import NodeType
from syntara.workflow_core.utils.credential_scrubber import REDACTED
from syntara.workflow_runtime.engines.temporal.services.activity_sync_service import (
    ActivitySyncService,
    ExecutionMonitorMetadata,
)
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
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
@pytest.mark.parametrize("definition", AAP_BOUND_VARS_DEFINITIONS)
async def test_sync_writes_bound_extra_var_redacted_to_activity_row(definition: dict[str, Any]) -> None:
    wf = build_orchestrator()
    dispatched = await run_aap_node(wf, definition)

    # The secret really travelled to the activity, in the side channel only.
    assert len(dispatched) == 1
    assert dispatched[0]["_resolved_extra_var_credentials"] == {"var2": BOUND_SECRET}
    assert "var2" not in dispatched[0]["extra_vars"]

    execution_id = uuid4()
    row = ActivityExecution(
        execution_id=execution_id,
        activity_name=NODE_ID,
        node_type=NodeType(definition["nodes"][0]["type"]),
        status=ActivityStatus.PENDING,
        input_data={},
    )
    metadata = ExecutionMonitorMetadata(
        execution_id=execution_id,
        last_processed_event_id=0,
        activity_definitions_map={},
        activity_index_map={NODE_ID: 0},
        pending_activity_updates={},
    )

    result = await ActivitySyncService(MagicMock(), MagicMock(), MagicMock())._process_single_activity_sync(
        metadata, workflow_backed_handle(wf), completed_activity_update(), {NODE_ID: row}, MagicMock()
    )

    assert result is not None
    synced, _old_values, is_new = result
    assert synced is row
    assert not is_new
    assert row.status == ActivityStatus.COMPLETED
    assert row.input_data["extra_vars"] == {"other": "plain", "var2": REDACTED}
    assert row.input_data["extra_var_credentials"] == {"var2": BOUND_CREDENTIAL_ID}
    assert "_resolved_extra_var_credentials" not in row.input_data
    assert row.output_data is not None
    assert row.output_data["artifacts"] == {"echo": REDACTED}
    for stored in (row.input_data, row.output_data, row.error_details):
        assert BOUND_SECRET not in json.dumps(stored, default=str)

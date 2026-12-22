"""E2E: Approval inside a loop — reject once, then approve, then Done runs.

Matches workflows where Done is wired to both the loop ``complete`` port and an
in-body branch (for example ``approval → approved``), so a rejection during an
earlier iteration must not permanently skip Done.

Run with:
    make test-e2e
"""

from collections.abc import Callable
from uuid import UUID

import pytest
from orchestrator_test_sdk.e2e import unique_name
from orchestrator_test_sdk.e2e.helpers import poll_execution, poll_for_pending_approval
from syntara_api_client.api import SyntaraApiRegistry
from syntara_api_client.models import (
    ExecutionCreate,
    WorkflowCreate,
    WorkflowDefinition,
    WorkflowRead,
)
from syntara_api_client.models.activity_data_output_data_type_0 import ActivityDataOutputDataType0
from syntara_api_client.models.approval_decision_request import ApprovalDecisionRequest
from syntara_api_client.models.approval_decision_status import ApprovalDecisionStatus
from syntara_api_client.models.execution_read import ExecutionRead
from syntara_api_client.models.execution_status import ExecutionStatus

pytestmark = [pytest.mark.e2e]

_APPROVAL_POLL_TIMEOUT = 90
_EXECUTION_POLL_TIMEOUT = 120


def _loop_approval_shared_done_workflow(name: str) -> WorkflowDefinition:
    """do_while loop until approval is granted; Done on complete and approved ports."""
    return WorkflowDefinition.from_dict(
        {
            "name": name,
            "schema_version": "2.1.0",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "loop",
                    "name": "Retry until approved",
                    "type": "loop",
                    "parameters": {
                        "type": "do_while",
                        "condition": '${a1.decision} != "approved"',
                        "max_iterations": 5,
                    },
                },
                {
                    "id": "a1",
                    "name": "Gate",
                    "type": "approval",
                    "parameters": {},
                },
                {
                    "id": "approved_body",
                    "name": "Approved body",
                    "type": "script_bash",
                    "parameters": {"code": 'echo "approved body"'},
                },
                {
                    "id": "rejected_body",
                    "name": "Rejected body",
                    "type": "script_bash",
                    "parameters": {"code": 'echo "rejected body"'},
                },
                {
                    "id": "after_loop",
                    "name": "After loop",
                    "type": "script_bash",
                    "parameters": {"code": 'echo "loop done"'},
                },
            ],
            "edges": [
                {"from": "trigger", "to": "loop"},
                {"from": "loop", "to": "a1", "from_port": "iterate"},
                {"from": "loop", "to": "after_loop", "from_port": "complete"},
                {"from": "a1", "to": "after_loop", "from_port": "approved"},
                {"from": "a1", "to": "approved_body", "from_port": "approved"},
                {"from": "a1", "to": "rejected_body", "from_port": "rejected"},
                {"from": "approved_body", "to": "loop", "to_port": "iterate"},
                {"from": "rejected_body", "to": "loop", "to_port": "iterate"},
            ],
        }
    )


def _activity_status_map(execution: ExecutionRead) -> dict[str, str]:
    return {a.activity_id: a.status for a in (execution.activities or [])}


def _loop_iteration_count(execution: ExecutionRead) -> int | None:
    for activity in execution.activities or []:
        if activity.activity_id != "loop":
            continue
        output_data = activity.output_data
        if not isinstance(output_data, ActivityDataOutputDataType0):
            continue
        count = output_data.to_dict().get("iteration_count")
        if isinstance(count, int) and not isinstance(count, bool):
            return count
    return None


class TestApprovalRejectThenApproveInLoop:
    """Reject then approve inside a loop must still run Done on loop exit."""

    def test_reject_then_approve_runs_after_loop_and_loop_completed(
        self,
        syntara_api: SyntaraApiRegistry,
        workflow_factory: Callable[[WorkflowCreate], WorkflowRead],
        first_project_id: UUID,
    ) -> None:
        name = unique_name("e2e-loop-reject-then-approve")
        workflow = workflow_factory(
            WorkflowCreate(
                name=name,
                description="E2E: reject once then approve inside do_while loop",
                workflow_definition=_loop_approval_shared_done_workflow(name),
                project_id=first_project_id,
            )
        )

        execution = syntara_api.executions.create(
            body=ExecutionCreate(workflow_id=workflow.id, trigger_node_id="trigger")
        ).assert_and_get()
        exec_id = UUID(str(execution.id))

        first = poll_for_pending_approval(syntara_api, exec_id, timeout=_APPROVAL_POLL_TIMEOUT)
        assert first.approval_node_id == "a1"
        assert first.loop_iteration_path == [0]
        syntara_api.approvals.decide(
            approval_id=UUID(str(first.id)),
            body=ApprovalDecisionRequest(status=ApprovalDecisionStatus.REJECTED),
        ).assert_and_get()

        second = poll_for_pending_approval(syntara_api, exec_id, timeout=_APPROVAL_POLL_TIMEOUT)
        assert second.approval_node_id == "a1"
        assert second.loop_iteration_path == [1]
        assert second.id != first.id
        syntara_api.approvals.decide(
            approval_id=UUID(str(second.id)),
            body=ApprovalDecisionRequest(status=ApprovalDecisionStatus.APPROVED),
        ).assert_and_get()

        final = poll_execution(syntara_api, str(exec_id), timeout=_EXECUTION_POLL_TIMEOUT)
        assert final.status == ExecutionStatus.COMPLETED, (
            f"Expected COMPLETED, got {final.status}: {final.error_details}"
        )

        activities = _activity_status_map(final)
        assert activities.get("loop") == "completed", f"loop should complete, not skip: {activities}"
        assert activities.get("loop") != "skipped"
        assert activities.get("after_loop") == "completed", f"Done successor must run after loop exit: {activities}"
        assert activities.get("rejected_body") == "completed"
        assert activities.get("approved_body") == "completed"

        iteration_count = _loop_iteration_count(final)
        assert iteration_count is not None, f"loop output missing iteration_count: {final.activities}"
        assert iteration_count >= 2, f"Expected at least two loop iterations, got {iteration_count!r}"

    def test_approve_on_first_iteration_still_runs_after_loop_regression(
        self,
        syntara_api: SyntaraApiRegistry,
        workflow_factory: Callable[[WorkflowCreate], WorkflowRead],
        first_project_id: UUID,
    ) -> None:
        """Guards the happy path when Done is shared with the approved port."""
        name = unique_name("e2e-loop-approve-first-shared-done")
        workflow = workflow_factory(
            WorkflowCreate(
                name=name,
                description="E2E: first-iteration approve with shared Done wiring",
                workflow_definition=_loop_approval_shared_done_workflow(name),
                project_id=first_project_id,
            )
        )

        execution = syntara_api.executions.create(
            body=ExecutionCreate(workflow_id=workflow.id, trigger_node_id="trigger")
        ).assert_and_get()
        exec_id = UUID(str(execution.id))

        pending = poll_for_pending_approval(syntara_api, exec_id, timeout=_APPROVAL_POLL_TIMEOUT)
        syntara_api.approvals.decide(
            approval_id=UUID(str(pending.id)),
            body=ApprovalDecisionRequest(status=ApprovalDecisionStatus.APPROVED),
        ).assert_and_get()

        final = poll_execution(syntara_api, str(exec_id), timeout=_EXECUTION_POLL_TIMEOUT)
        assert final.status == ExecutionStatus.COMPLETED, (
            f"Expected COMPLETED, got {final.status}: {final.error_details}"
        )

        activities = _activity_status_map(final)
        assert activities.get("loop") == "completed"
        assert activities.get("after_loop") == "completed"

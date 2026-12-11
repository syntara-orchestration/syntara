"""Dispatch gate for AAP workflow nodes on the Execution Plane.

The Execution Plane is the only supported executor for
``aap_workflow_job_template``: every new execution dispatches to the EP
activity unconditionally. Histories recorded before the switch must keep
scheduling the legacy in-process activity so Temporal replay matches
(Activity type + ID).
"""

from types import SimpleNamespace
from typing import cast

import pytest
from temporalio import workflow as temporal_workflow

from syntara.workflow_core.graph import ActivityNode
from syntara.workflow_core.models import ActivityName, NodeType
from syntara.workflow_runtime.engines.temporal import dynamic_workflow
from syntara.workflow_runtime.engines.temporal.dynamic_workflow import OrchestratorWorkflow

EXECUTION_ID = "00000000-0000-0000-0000-000000000001"
CREATED_BY = "00000000-0000-0000-0000-000000000002"


def _workflow() -> OrchestratorWorkflow:
    workflow = OrchestratorWorkflow.__new__(OrchestratorWorkflow)
    workflow.execution_id = EXECUTION_ID
    workflow._created_by_user_id = CREATED_BY
    workflow._runtime_settings = {}
    return workflow


def _node(node_type: str) -> ActivityNode:
    return cast("ActivityNode", SimpleNamespace(type=node_type))


def test_new_executions_dispatch_aap_workflow_nodes_to_the_execution_plane() -> None:
    """New executions use the EP activity unconditionally."""
    workflow = _workflow()

    assert (
        workflow._resolve_executor_activity_name(NodeType.AAP_WORKFLOW_JOB_TEMPLATE)
        == ActivityName.AAP_WORKFLOW_JOB_TEMPLATE_EP
    )
    assert workflow._runs_on_execution_plane(_node(NodeType.AAP_WORKFLOW_JOB_TEMPLATE)) is True
    assert workflow._executor_extra_args(NodeType.AAP_WORKFLOW_JOB_TEMPLATE, "node") == [
        EXECUTION_ID,
        "node",
        CREATED_BY,
    ]


def test_pre_patch_replay_keeps_the_legacy_in_process_activity(monkeypatch: pytest.MonkeyPatch) -> None:
    """Histories from before the switch keep the in-process executor path."""
    monkeypatch.setattr(dynamic_workflow, "_use_aap_workflow_ep_dispatch", lambda: False)
    workflow = _workflow()

    # No override: the executor map's legacy activity is used, matching the
    # Activity type recorded in pre-patch histories.
    assert workflow._resolve_executor_activity_name(NodeType.AAP_WORKFLOW_JOB_TEMPLATE) is None
    assert (
        OrchestratorWorkflow._EXECUTOR_ACTIVITY_MAP[NodeType.AAP_WORKFLOW_JOB_TEMPLATE]
        == ActivityName.AAP_WORKFLOW_JOB_TEMPLATE
    )
    assert workflow._runs_on_execution_plane(_node(NodeType.AAP_WORKFLOW_JOB_TEMPLATE)) is False
    assert workflow._executor_extra_args(NodeType.AAP_WORKFLOW_JOB_TEMPLATE, "node") == [
        EXECUTION_ID,
        CREATED_BY,
    ]


def test_outside_a_workflow_the_gate_is_open(monkeypatch: pytest.MonkeyPatch) -> None:
    """Outside a workflow context (unit tests, tooling) dispatch is unconditional."""
    monkeypatch.setattr(temporal_workflow, "in_workflow", lambda: False)
    monkeypatch.setattr(temporal_workflow, "patched", lambda *_: True)

    assert dynamic_workflow._use_aap_workflow_ep_dispatch() is True


def test_dispatch_is_unconditional_inside_patched_histories(monkeypatch: pytest.MonkeyPatch) -> None:
    """A patched history dispatches to EP; no runtime setting can change that."""
    monkeypatch.setattr(temporal_workflow, "in_workflow", lambda: True)
    monkeypatch.setattr(temporal_workflow, "patched", lambda *_: True)

    assert dynamic_workflow._use_aap_workflow_ep_dispatch() is True


def test_patch_marker_alone_gates_in_workflow_dispatch(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pre-patch histories are the only case that keeps the in-process activity."""
    monkeypatch.setattr(temporal_workflow, "in_workflow", lambda: True)
    monkeypatch.setattr(temporal_workflow, "patched", lambda *_: False)

    assert dynamic_workflow._use_aap_workflow_ep_dispatch() is False


def test_other_node_types_are_unaffected_by_the_dispatch_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    """Script nodes dispatch to the Execution Plane regardless of the gate."""
    monkeypatch.setattr(dynamic_workflow, "_use_aap_workflow_ep_dispatch", lambda: False)
    workflow = _workflow()

    assert workflow._runs_on_execution_plane(_node(NodeType.SCRIPT_BASH)) is True
    assert workflow._resolve_executor_activity_name(NodeType.SCRIPT_BASH) is None

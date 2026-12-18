"""Unit tests for retry pre-validation."""

from typing import Any
from unittest.mock import Mock
from uuid import uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflows.exceptions import ExecutionNotFoundError
from syntara.workflows.models.activity_execution import ActivityStatus
from syntara.workflows.models.execution import ExecutionStatus
from syntara.workflows.services.retry_validation import (
    collect_downstream_node_ids,
    validate_retry_from_failure,
)
from syntara.workflows.utils.loop_iteration_names import strip_all_iteration_suffixes, strip_iteration_suffix

TRIGGERS: list[dict[str, Any]] = [{"id": "trigger_1", "type": "manual_trigger", "parameters": {}}]
NODES: list[dict[str, Any]] = [
    {"id": "step_1", "type": "script_bash", "parameters": {"code": "echo hi"}, "position": {"x": 0}},
    {"id": "step_2", "type": "script_bash", "parameters": {"code": "exit 1"}, "position": {"x": 1}},
    {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}, "position": {"x": 2}},
]
EDGES: list[dict[str, Any]] = [
    {"from": "trigger_1", "to": "step_1"},
    {"from": "step_1", "to": "step_2"},
    {"from": "step_2", "to": "step_3"},
]


def _definition(
    nodes: list[dict[str, Any]] | None = None, triggers: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    return {
        "triggers": triggers if triggers is not None else TRIGGERS,
        "nodes": nodes if nodes is not None else NODES,
        "edges": EDGES,
    }


def _loop_definition() -> dict[str, Any]:
    return {
        "triggers": TRIGGERS,
        "nodes": [
            {"id": "loop_1", "type": "loop", "parameters": {}},
            {"id": "body_step", "type": "script_bash", "parameters": {"code": "exit 1"}},
        ],
        "edges": [
            {"from": "trigger_1", "to": "loop_1"},
            {"from": "loop_1", "to": "body_step"},
        ],
    }


def test_strip_iteration_suffix() -> None:
    assert strip_iteration_suffix("step_2#iter-3") == "step_2"
    assert strip_iteration_suffix("step_2") == "step_2"


def test_strip_all_iteration_suffixes() -> None:
    assert strip_all_iteration_suffixes("outer#iter-1#iter-0") == "outer"
    assert strip_all_iteration_suffixes("step_2#iter-3") == "step_2"
    assert strip_all_iteration_suffixes("step_2") == "step_2"


def test_collect_downstream_inclusive() -> None:
    assert collect_downstream_node_ids(_definition(), ["step_2"]) == {"step_2", "step_3"}


def _mock_session(*results: tuple[Any, str]) -> AsyncSession:
    session = Mock(spec=AsyncSession)
    exec_results: list[Mock] = []
    for payload, method in results:
        result = Mock()
        if method == "one":
            result.one_or_none.return_value = payload
        else:
            result.all.return_value = payload
        exec_results.append(result)

    async def _exec(*args: object, **kwargs: object) -> Mock:
        return exec_results.pop(0)

    session.exec.side_effect = _exec
    return session


def _make_execution(status: ExecutionStatus) -> Mock:
    execution = Mock()
    execution.id = uuid4()
    execution.status = status
    execution.workflow_version_id = uuid4()
    return execution


def _make_activity(name: str, *, temporal_activity_id: str | None = None, iteration: int | None = None) -> Mock:
    activity = Mock()
    activity.activity_name = name
    activity.temporal_activity_id = temporal_activity_id or name
    activity.iteration = iteration
    activity.status = ActivityStatus.FAILED
    return activity


def _make_completed_activity(
    name: str,
    output: dict[str, Any] | None = None,
    *,
    temporal_activity_id: str | None = None,
    iteration: int | None = None,
) -> Mock:
    activity = Mock()
    activity.activity_name = name
    activity.temporal_activity_id = temporal_activity_id or name
    activity.iteration = iteration
    activity.status = ActivityStatus.COMPLETED
    activity.output_data = output if output is not None else {"result": "ok"}
    return activity


def _make_version(version: int, nodes: list[dict[str, Any]] | None = None) -> Mock:
    record = Mock()
    record.version = version
    record.workflow_definition = _definition(nodes=nodes)
    return record


@pytest.mark.asyncio
async def test_validate_retry_missing_execution() -> None:
    session = _mock_session((None, "one"))
    execution_id = uuid4()
    with pytest.raises(ExecutionNotFoundError):
        await validate_retry_from_failure(session, execution_id, ["step_2"])


@pytest.mark.asyncio
async def test_validate_retry_rejects_non_retryable_state() -> None:
    execution = _make_execution(ExecutionStatus.COMPLETED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is False
    assert "completed" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejects_unknown_failure_point() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["nope"])
    assert verdict.eligible is False
    assert "nope" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejection_does_not_report_result_counts() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["nope"])

    assert verdict.eligible is False
    assert verdict.step_count_by_eligible_point == {}
    assert verdict.total_step_count == 0
    assert verdict.retained_result_count == 0


@pytest.mark.asyncio
async def test_validate_retry_passes_clean_path() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is True
    assert verdict.reason is None
    assert verdict.eligible_point_ids == ["step_2"]
    assert verdict.step_count_by_eligible_point == {"step_2": 2}
    assert verdict.total_step_count == 2
    assert verdict.retained_result_count == 1


@pytest.mark.asyncio
async def test_validate_retry_ignores_later_definition_changes() -> None:
    """Retry always uses the retained version — later saves never affect it (SDP R10)."""
    execution = _make_execution(ExecutionStatus.COMPLETED_WITH_ERRORS)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2#iter-1")], "all"),
        ([], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_rejects_sanitized_upstream_output() -> None:
    """Persisted [REDACTED] output referenced downstream rejects; unreferenced markers pass."""
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = [
        dict(n, parameters={**n.get("parameters", {}), "input_ref": "${step_1.token}"}) if n["id"] == "step_2" else n
        for n in NODES
    ]

    def _session_for(outputs: list[Mock]) -> AsyncSession:
        snapshot = _make_version(1, nodes=ref_nodes)
        return _mock_session(
            (execution, "one"),
            ([_make_activity("step_2")], "all"),
            (outputs, "all"),
            (snapshot, "one"),
        )

    verdict = await validate_retry_from_failure(
        _session_for(
            [
                _make_completed_activity("step_1", {"token": "[REDACTED]"}),
                _make_completed_activity("step_3", {"note": "[REDACTED]"}),
            ]
        ),
        execution.id,
        ["step_2"],
    )
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]
    assert "step_1" in (verdict.reason or "")
    assert verdict.sanitized_replacements == {"step_2": ["step_1"]}

    clean = await validate_retry_from_failure(
        _session_for([_make_completed_activity("step_1", {"token": "abc123"})]),
        execution.id,
        ["step_2"],
    )
    assert clean.eligible is True
    assert clean.sanitized_node_ids == []
    assert clean.sanitized_replacements == {}


@pytest.mark.asyncio
async def test_invalid_execution_state_does_not_report_sanitized_retry_nodes() -> None:
    execution = _make_execution(ExecutionStatus.RUNNING)
    ref_nodes = [
        dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.token}"})
        if node["id"] == "step_2"
        else node
        for node in NODES
    ]
    session = _field_session(execution, ref_nodes, [_make_completed_activity("step_1", {"token": "[REDACTED]"})])

    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])

    assert verdict.eligible is False
    assert "running" in (verdict.reason or "")
    assert verdict.sanitized_node_ids == []


@pytest.mark.asyncio
async def test_invalid_selection_does_not_report_sanitized_retry_nodes() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = [
        dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.token}"})
        if node["id"] in {"step_2", "step_3"}
        else node
        for node in NODES
    ]
    session = _field_session(execution, ref_nodes, [_make_completed_activity("step_1", {"token": "[REDACTED]"})])

    verdict = await validate_retry_from_failure(session, execution.id, ["step_3"])

    assert verdict.eligible is False
    assert "neither failed nor eligible replacements" in (verdict.reason or "")
    assert verdict.sanitized_node_ids == []


@pytest.mark.asyncio
async def test_override_cannot_bypass_sanitized_guard() -> None:
    """A fresh-value override must not suppress the sanitized-output rejection.

    An override for the very parameter that would receive a redacted output is
    a plausible way to try to "fix" the data, so the guard is checked with the
    override supplied. It still rejects: taint detection runs before and
    independently of the override guard, so supplying a clean value changes
    nothing. The override is a legal target here (step_2 is a failed node that
    re-executes), so this isolates the sanitized guard rather than the
    override guard.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = [
        dict(n, parameters={**n.get("parameters", {}), "input_ref": "${step_1.token}"}) if n["id"] == "step_2" else n
        for n in NODES
    ]
    snapshot = _make_version(1, nodes=ref_nodes)

    def _session() -> AsyncSession:
        return _mock_session(
            (execution, "one"),
            ([_make_activity("step_2")], "all"),
            ([_make_completed_activity("step_1", {"token": "[REDACTED]"})], "all"),
            (snapshot, "one"),
        )

    # Explicit selection downstream of the sanitized node, with a valid override
    # supplying a fresh value for exactly the parameter that reads it.
    with_override = await validate_retry_from_failure(
        _session(),
        execution.id,
        ["step_2"],
        {"step_2": {"input_ref": "fresh-token"}},
    )
    without_override = await validate_retry_from_failure(_session(), execution.id, ["step_2"])

    assert with_override.eligible is False
    assert with_override.sanitized_node_ids == ["step_1"]
    assert with_override.sanitized_replacements == {"step_2": ["step_1"]}
    # The override must not change the verdict or its reason in any way.
    assert with_override.reason == without_override.reason
    assert with_override.eligible_point_ids == without_override.eligible_point_ids

    # Default path: the sanitized node is auto-included so it re-runs and
    # regenerates the raw output, and the failed downstream node remains an
    # override target even though it is no longer a starting point.
    default_with_override = await validate_retry_from_failure(
        _session(),
        execution.id,
        [],
        {"step_2": {"input_ref": "fresh-token"}},
    )
    assert default_with_override.eligible is True
    assert default_with_override.eligible_point_ids == ["step_1"]
    assert default_with_override.auto_included_node_ids == ["step_1"]


@pytest.mark.asyncio
async def test_override_rejected_for_failed_node_that_will_not_re_execute() -> None:
    """A failed node outside the re-run set cannot be overridden.

    Both steps failed but the caller retries only the last one, so overriding the
    earlier failed step would be accepted and then silently discarded. It is
    rejected instead.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    snapshot = _make_version(1)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2"), _make_activity("step_3")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (snapshot, "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_3"], {"step_2": {"code": "exit 2"}})

    assert verdict.eligible is False
    assert "step_2" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_default_selection_auto_includes_sanitized_dependency() -> None:
    """SDP AC-15/R9a Q4: default selection auto-moves the start point to the sanitized node."""
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = [
        dict(n, parameters={**n.get("parameters", {}), "input_ref": "${step_1.token}"}) if n["id"] == "step_2" else n
        for n in NODES
    ]
    snapshot = _make_version(1, nodes=ref_nodes)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1", {"token": "[REDACTED]"})], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, [])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_1"]
    assert verdict.auto_included_node_ids == ["step_1"]
    assert verdict.sanitized_node_ids == []
    assert verdict.sanitized_replacements == {"step_2": ["step_1"]}
    assert verdict.step_count_by_eligible_point == {"step_1": 3}
    assert verdict.total_step_count == 3


@pytest.mark.asyncio
async def test_validate_retry_default_selection_cascades_through_chained_dependencies() -> None:
    """Auto-inclusion repeats until no sanitized dependency remains (multi-level chain)."""
    execution = _make_execution(ExecutionStatus.FAILED)
    step_0 = {"id": "step_0", "type": "script_bash", "parameters": {"code": "echo hi"}}
    step_1 = {
        "id": "step_1",
        "type": "script_bash",
        "parameters": {"code": "echo hi", "input_ref": "${step_0.value}"},
    }
    step_2 = {
        "id": "step_2",
        "type": "script_bash",
        "parameters": {"code": "exit 1", "input_ref": "${step_1.token}"},
    }
    step_3 = {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}}
    nodes = [step_0, step_1, step_2, step_3]
    edges = [
        {"from": "trigger_1", "to": "step_0"},
        {"from": "step_0", "to": "step_1"},
        {"from": "step_1", "to": "step_2"},
        {"from": "step_2", "to": "step_3"},
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = edges
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        (
            [
                _make_completed_activity("step_0", {"value": "[REDACTED]"}),
                _make_completed_activity("step_1", {"token": "[REDACTED]"}),
            ],
            "all",
        ),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, [])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_0", "step_1"]
    assert verdict.auto_included_node_ids == ["step_0", "step_1"]
    assert verdict.sanitized_replacements == {"step_2": ["step_0", "step_1"]}
    assert verdict.step_count_by_eligible_point == {"step_0": 4, "step_1": 3}
    assert verdict.total_step_count == 4


def _chained_sanitized_session(execution: Mock) -> AsyncSession:
    """step_0 -> step_1 -> failed step_2, with both upstream outputs redacted."""
    step_0 = {"id": "step_0", "type": "script_bash", "parameters": {"code": "echo hi"}}
    step_1 = {
        "id": "step_1",
        "type": "script_bash",
        "parameters": {"code": "echo hi", "input_ref": "${step_0.value}"},
    }
    step_2 = {
        "id": "step_2",
        "type": "script_bash",
        "parameters": {"code": "exit 1", "input_ref": "${step_1.token}"},
    }
    step_3 = {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}}
    snapshot = _make_version(1, nodes=[step_0, step_1, step_2, step_3])
    snapshot.workflow_definition["edges"] = [
        {"from": "trigger_1", "to": "step_0"},
        {"from": "step_0", "to": "step_1"},
        {"from": "step_1", "to": "step_2"},
        {"from": "step_2", "to": "step_3"},
    ]
    return _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        (
            [
                _make_completed_activity("step_0", {"value": "[REDACTED]"}),
                _make_completed_activity("step_1", {"token": "[REDACTED]"}),
            ],
            "all",
        ),
        (snapshot, "one"),
    )


@pytest.mark.asyncio
async def test_explicit_replacement_auto_includes_chained_sanitized_ancestors() -> None:
    """Selecting a mid-chain replacement still pulls in further sanitized ancestors."""
    execution = _make_execution(ExecutionStatus.FAILED)
    verdict = await validate_retry_from_failure(_chained_sanitized_session(execution), execution.id, ["step_1"])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_0", "step_1"]
    assert verdict.auto_included_node_ids == ["step_0"]
    assert verdict.sanitized_node_ids == []
    assert verdict.sanitized_replacements == {"step_2": ["step_0", "step_1"]}


@pytest.mark.asyncio
async def test_explicit_failed_node_reports_immediate_sanitized_taint() -> None:
    """Rejecting an explicit failed node lists the injectable sanitized node, not the full chain."""
    execution = _make_execution(ExecutionStatus.FAILED)
    verdict = await validate_retry_from_failure(_chained_sanitized_session(execution), execution.id, ["step_2"])
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]
    assert verdict.auto_included_node_ids == []
    assert verdict.sanitized_replacements == {"step_2": ["step_0", "step_1"]}
    assert "step_1" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_accepts_explicit_sanitized_replacement() -> None:
    """Selecting the sanitized replacement retries that path instead of rejecting."""
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = [
        dict(n, parameters={**n.get("parameters", {}), "input_ref": "${step_1.token}"}) if n["id"] == "step_2" else n
        for n in NODES
    ]
    snapshot = _make_version(1, nodes=ref_nodes)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1", {"token": "[REDACTED]"})], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_1"])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_1"]
    assert verdict.auto_included_node_ids == []
    assert verdict.sanitized_node_ids == []
    assert verdict.sanitized_replacements == {"step_2": ["step_1"]}


@pytest.mark.asyncio
async def test_explicit_replacement_does_not_expand_another_selected_failure() -> None:
    """A selected replacement must not widen an unrelated failed branch's retry scope."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = [
        {"id": "step_a", "type": "script_bash", "parameters": {"code": "echo a"}},
        {
            "id": "failed_a",
            "type": "script_bash",
            "parameters": {"code": "exit 1", "input_ref": "${step_a.token}"},
        },
        {"id": "step_b", "type": "script_bash", "parameters": {"code": "echo b"}},
        {
            "id": "failed_b",
            "type": "script_bash",
            "parameters": {"code": "exit 1", "input_ref": "${step_b.token}"},
        },
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = [
        {"from": "trigger_1", "to": "step_a"},
        {"from": "step_a", "to": "failed_a"},
        {"from": "trigger_1", "to": "step_b"},
        {"from": "step_b", "to": "failed_b"},
    ]
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("failed_a"), _make_activity("failed_b")], "all"),
        (
            [
                _make_completed_activity("step_a", {"token": "[REDACTED]"}),
                _make_completed_activity("step_b", {"token": "[REDACTED]"}),
            ],
            "all",
        ),
        (snapshot, "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a", "failed_b"])

    assert verdict.eligible is False
    assert verdict.eligible_point_ids == ["failed_b", "step_a"]
    assert verdict.sanitized_node_ids == ["step_b"]
    assert verdict.auto_included_node_ids == []
    assert "step_b" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_explicit_both_replacements_retry_both_sanitized_branches() -> None:
    """Selecting both sanitized replacements retries each branch and does not expand extras."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = [
        {"id": "step_a", "type": "script_bash", "parameters": {"code": "echo a"}},
        {
            "id": "failed_a",
            "type": "script_bash",
            "parameters": {"code": "exit 1", "input_ref": "${step_a.token}"},
        },
        {"id": "step_b", "type": "script_bash", "parameters": {"code": "echo b"}},
        {
            "id": "failed_b",
            "type": "script_bash",
            "parameters": {"code": "exit 1", "input_ref": "${step_b.token}"},
        },
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = [
        {"from": "trigger_1", "to": "step_a"},
        {"from": "step_a", "to": "failed_a"},
        {"from": "trigger_1", "to": "step_b"},
        {"from": "step_b", "to": "failed_b"},
    ]
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("failed_a"), _make_activity("failed_b")], "all"),
        (
            [
                _make_completed_activity("step_a", {"token": "[REDACTED]"}),
                _make_completed_activity("step_b", {"token": "[REDACTED]"}),
            ],
            "all",
        ),
        (snapshot, "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a", "step_b"])

    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_a", "step_b"]
    assert verdict.auto_included_node_ids == []
    assert verdict.sanitized_node_ids == []


@pytest.mark.asyncio
async def test_explicit_replacement_with_unaffected_failure_stays_eligible() -> None:
    """A sanitized replacement plus an unrelated failed node with no sanitized deps both run."""
    execution = _make_execution(ExecutionStatus.FAILED)
    step_x = {"id": "step_x", "type": "script_bash", "parameters": {"code": "echo hi"}}
    step_a = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1", "input_ref": "${step_x.token}"}}
    step_b = {"id": "step_b", "type": "script_bash", "parameters": {"code": "exit 1"}}
    nodes = [step_x, step_a, step_b]
    edges = [
        {"from": "trigger_1", "to": "step_x"},
        {"from": "step_x", "to": "step_a"},
        {"from": "trigger_1", "to": "step_b"},
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = edges
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_a"), _make_activity("step_b")], "all"),
        ([_make_completed_activity("step_x", {"token": "[REDACTED]"})], "all"),
        (snapshot, "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_x", "step_b"])

    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_b", "step_x"]
    assert verdict.auto_included_node_ids == []
    assert verdict.sanitized_node_ids == []
    assert verdict.sanitized_replacements == {"step_a": ["step_x"]}


@pytest.mark.asyncio
async def test_validate_retry_explicit_replacement_does_not_force_other_failures() -> None:
    """Two failed branches: the sanitized replacement is selectable independently."""
    execution = _make_execution(ExecutionStatus.FAILED)
    step_x = {"id": "step_x", "type": "script_bash", "parameters": {"code": "echo hi"}}
    step_a = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1", "input_ref": "${step_x.token}"}}
    step_b = {"id": "step_b", "type": "script_bash", "parameters": {"code": "exit 1"}}
    nodes = [step_x, step_a, step_b]
    edges = [
        {"from": "trigger_1", "to": "step_x"},
        {"from": "step_x", "to": "step_a"},
        {"from": "trigger_1", "to": "step_b"},
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = edges

    def _session() -> AsyncSession:
        return _mock_session(
            (execution, "one"),
            ([_make_activity("step_a"), _make_activity("step_b")], "all"),
            ([_make_completed_activity("step_x", {"token": "[REDACTED]"})], "all"),
            (snapshot, "one"),
        )

    only_sanitized = await validate_retry_from_failure(_session(), execution.id, ["step_x"])
    assert only_sanitized.eligible is True
    assert only_sanitized.eligible_point_ids == ["step_x"]
    assert only_sanitized.auto_included_node_ids == []

    only_other = await validate_retry_from_failure(_session(), execution.id, ["step_b"])
    assert only_other.eligible is True
    assert only_other.eligible_point_ids == ["step_b"]
    assert only_other.auto_included_node_ids == []


@pytest.mark.asyncio
async def test_eligible_points_excludes_failed_points_superseded_by_auto_inclusion() -> None:
    """Failed points downstream of an auto-included sanitized node are superseded; sanitized nodes stay."""
    from syntara.workflows.services.retry_validation import _eligible_points

    definition = _definition()
    # No auto-inclusion: eligible set is the requested selection unchanged.
    assert _eligible_points(definition, {"step_2"}, set()) == {"step_2"}
    # step_2 is strictly downstream of auto-included step_1: superseded.
    assert _eligible_points(definition, {"step_1", "step_2"}, {"step_1"}) == {"step_1"}
    # Explicit sanitized replacement also supersedes the failed downstream node.
    assert _eligible_points(definition, {"step_1", "step_2"}, set(), failed_ids={"step_2"}) == {"step_1"}


@pytest.mark.asyncio
async def test_validate_retry_replacements_scoped_to_affected_failed_nodes() -> None:
    """sanitized_replacements only names failed nodes that actually depend on a sanitized node.

    Computed per failed node in isolation, independent of what was requested
    (Bill Wei, 2026-09-24): the mapping should let the UI disallow selecting
    step_a specifically, while step_b (unaffected) stays selectable.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    step_x = {"id": "step_x", "type": "script_bash", "parameters": {"code": "echo hi"}}
    step_a = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1", "input_ref": "${step_x.token}"}}
    step_b = {"id": "step_b", "type": "script_bash", "parameters": {"code": "exit 1"}}
    nodes = [step_x, step_a, step_b]
    edges = [
        {"from": "trigger_1", "to": "step_x"},
        {"from": "step_x", "to": "step_a"},
        {"from": "trigger_1", "to": "step_b"},
    ]
    snapshot = _make_version(1, nodes=nodes)
    snapshot.workflow_definition["edges"] = edges
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_a"), _make_activity("step_b")], "all"),
        ([_make_completed_activity("step_x", {"token": "[REDACTED]"})], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, [])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_b", "step_x"]
    assert verdict.auto_included_node_ids == ["step_x"]
    assert verdict.sanitized_replacements == {"step_a": ["step_x"]}


@pytest.mark.asyncio
async def test_template_reference_forms() -> None:
    """Field paths extracted precisely; whole-namespace refs yield empty paths; prefixes safe."""
    from syntara.workflows.utils.template_refs import find_template_refs as _all_template_refs

    assert _all_template_refs("${step_1.output}") == [("step_1", ("output",))]
    assert _all_template_refs("prefix ${step_1} suffix") == [("step_1", ())]
    assert _all_template_refs({"nested": ["${step_1.items[0]}"]}) == [("step_1", ("items", 0))]
    assert _all_template_refs("${step_1.items.1}") == [("step_1", ("items", 1))]
    assert _all_template_refs("${step_10.output}") == [("step_10", ("output",))]
    assert _all_template_refs("no refs here") == []


@pytest.mark.asyncio
async def test_paths_overlap() -> None:
    """Overlap means one field path is a prefix of the other."""
    from syntara.workflows.utils.template_refs import paths_overlap as _paths_overlap

    assert _paths_overlap(("token",), ("token",)) is True
    assert _paths_overlap((), ("token",)) is True
    assert _paths_overlap(("a",), ("a", "b")) is True
    assert _paths_overlap(("a", "b"), ("a",)) is True
    assert _paths_overlap(("status_code",), ("password",)) is False
    assert _paths_overlap(("items", 0), ("items", 1)) is False


@pytest.mark.asyncio
async def test_validate_retry_ignores_sanitized_unread_on_retry_path() -> None:
    """A redacted output referenced only by an already-completed node does not block."""
    execution = _make_execution(ExecutionStatus.FAILED)
    step_0 = {"id": "step_0", "type": "script_bash", "parameters": {"input_ref": "${step_1.token}"}}
    nodes = [step_0, *NODES]
    edges = [{"from": "trigger_1", "to": "step_0"}, {"from": "step_0", "to": "step_1"}, *EDGES[1:]]
    version = _make_version(1, nodes=nodes)
    version.workflow_definition["edges"] = edges
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_0"), _make_completed_activity("step_1", {"token": "[REDACTED]"})], "all"),
        (version, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is True
    assert verdict.sanitized_node_ids == []


def _nodes_with_refs(refs: dict[str, str]) -> list[dict[str, Any]]:
    """NODES variant with template refs merged into step parameters."""
    out: list[dict[str, Any]] = []
    for node in NODES:
        params = dict(node.get("parameters", {}))
        if node["id"] in refs:
            params["input_ref"] = refs[node["id"]]
        out.append({**node, "parameters": params})
    return out


def _field_session(
    execution: Mock,
    nodes: list[dict[str, Any]],
    completed: list[Mock],
    edges: list[dict[str, Any]] | None = None,
) -> AsyncSession:
    """Mock session with a single retained version and given completed outputs."""
    version = _make_version(1, nodes=nodes)
    if edges is not None:
        version.workflow_definition["edges"] = edges
    return _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        (completed, "all"),
        (version, "one"),
    )


@pytest.mark.asyncio
async def test_validate_retry_allows_clean_field_despite_marker_elsewhere() -> None:
    """A marker on an unreferenced field does not block a clean-field reference."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = _nodes_with_refs({"step_2": "${step_1.status_code}"})
    outputs = [_make_completed_activity("step_1", {"status_code": 200, "password": "[REDACTED]"})]
    session = _field_session(execution, nodes, outputs)
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is True
    assert verdict.sanitized_node_ids == []


@pytest.mark.asyncio
async def test_validate_retry_dotted_index_matches_taint() -> None:
    """Dotted list indices resolve like the runtime (regression: str/int mismatch)."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = _nodes_with_refs({"step_2": "${step_1.items.1}"})
    outputs = [_make_completed_activity("step_1", {"items": ["ok", "[REDACTED]"]})]
    verdict = await validate_retry_from_failure(_field_session(execution, nodes, outputs), execution.id, ["step_2"])
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]


def _converge_definition() -> dict[str, Any]:
    branch_a = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1"}}
    branch_b = {"id": "step_b", "type": "script_bash", "parameters": {"code": "echo ok"}}
    conv = {"id": "conv_1", "type": "converge", "parameters": {}}
    after = {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}}
    return {
        "triggers": TRIGGERS,
        "nodes": [branch_a, branch_b, conv, after],
        "edges": [
            {"from": "trigger_1", "to": "step_a"},
            {"from": "trigger_1", "to": "step_b"},
            {"from": "step_a", "to": "conv_1"},
            {"from": "step_b", "to": "conv_1"},
            {"from": "conv_1", "to": "step_3"},
        ],
    }


def _loop_converge_definition() -> dict[str, Any]:
    loop = {"id": "loop_1", "type": "loop", "parameters": {}}
    body = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1"}}
    converge = {"id": "conv_1", "type": "converge", "parameters": {}}
    return {
        "triggers": TRIGGERS,
        "nodes": [loop, body, converge],
        "edges": [
            {"from": "trigger_1", "to": "loop_1"},
            {"from": "loop_1", "to": "step_a"},
            {"from": "step_a", "to": "conv_1"},
        ],
    }


def _converge_session(execution: Mock, converge_status: str) -> AsyncSession:
    snapshot = _make_version(1)
    snapshot.workflow_definition = _converge_definition()
    completed = [_make_completed_activity("step_b")]
    if converge_status == "completed":
        completed.append(_make_completed_activity("conv_1"))
        failed = [_make_activity("step_a")]
    else:
        failed = [_make_activity("step_a"), _make_activity("conv_1")]
    return _mock_session(
        (execution, "one"),
        (failed, "all"),
        (completed, "all"),
        (snapshot, "one"),
    )


@pytest.mark.asyncio
async def test_validate_retry_rejects_failure_under_completed_converge() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _converge_session(execution, "completed")
    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])
    assert verdict.eligible is False
    assert "conv_1" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_allows_later_loop_failure_when_earlier_converge_completed() -> None:
    """A completed converge from iteration 0 must not block a failure in iteration 1."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _run_session(
        execution,
        _loop_converge_definition(),
        failed=[_make_activity("step_a#iter-1", temporal_activity_id="step_a_iter_1", iteration=1)],
        completed=[_make_completed_activity("conv_1", temporal_activity_id="conv_1_iter_0", iteration=0)],
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])

    assert verdict.eligible is True
    assert verdict.reason is None


@pytest.mark.asyncio
async def test_validate_retry_rejects_loop_failure_when_same_iteration_converge_completed() -> None:
    """A converge completed in the failed occurrence's iteration still blocks retry."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _run_session(
        execution,
        _loop_converge_definition(),
        failed=[_make_activity("step_a#iter-1", temporal_activity_id="step_a_iter_1", iteration=1)],
        completed=[_make_completed_activity("conv_1#iter-1", temporal_activity_id="conv_1_iter_1", iteration=1)],
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])

    assert verdict.eligible is False
    assert "conv_1" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejects_loop_failure_when_outer_converge_completed() -> None:
    """A converge outside the loop is shared by all iteration paths."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _run_session(
        execution,
        _loop_converge_definition(),
        failed=[_make_activity("step_a#iter-1", temporal_activity_id="step_a_iter_1", iteration=1)],
        completed=[_make_completed_activity("conv_1", temporal_activity_id="conv_1", iteration=None)],
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])

    assert verdict.eligible is False
    assert "conv_1" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_allows_base_selection_when_only_some_failed_iterations_reached_converge() -> None:
    """Base-node selection remains useful if any failed occurrence still needs retry."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _run_session(
        execution,
        _loop_converge_definition(),
        failed=[
            _make_activity("step_a", temporal_activity_id="step_a_iter_0", iteration=0),
            _make_activity("step_a#iter-1", temporal_activity_id="step_a_iter_1", iteration=1),
        ],
        completed=[_make_completed_activity("conv_1", temporal_activity_id="conv_1_iter_0", iteration=0)],
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])

    assert verdict.eligible is True
    assert verdict.reason is None


@pytest.mark.asyncio
async def test_missing_snapshot_node_reason_precedes_completed_converge_reason() -> None:
    """A missing retained-version node should report the actionable version error."""
    execution = _make_execution(ExecutionStatus.FAILED)
    snapshot = _make_version(1)
    snapshot.workflow_definition = {
        "triggers": TRIGGERS,
        "nodes": [{"id": "conv_1", "type": "converge", "parameters": {}}],
        "edges": [{"from": "missing_step", "to": "conv_1"}],
    }
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("missing_step")], "all"),
        ([_make_completed_activity("conv_1")], "all"),
        (snapshot, "one"),
    )

    verdict = await validate_retry_from_failure(session, execution.id, ["missing_step"])

    assert verdict.eligible is False
    assert "not nodes in the executed workflow version: missing_step" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_allows_failure_under_failed_converge() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _converge_session(execution, "failed")
    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])
    assert verdict.eligible is True


def _run_session(
    execution: Mock,
    definition: dict[str, Any],
    *,
    failed: list[Mock] | None = None,
    completed: list[Mock] | None = None,
) -> AsyncSession:
    """Mock session serving one definition as the retained version."""
    snapshot = _make_version(1)
    snapshot.workflow_definition = definition
    return _mock_session(
        (execution, "one"),
        (failed if failed is not None else [_make_activity("step_2")], "all"),
        (completed if completed is not None else [], "all"),
        (snapshot, "one"),
    )


@pytest.mark.asyncio
async def test_validate_retry_empty_selection_defaults_to_all_failed() -> None:
    """SDP R11/AC-15: empty selection means 'all currently failed nodes', not an error."""
    execution = _make_execution(ExecutionStatus.FAILED)
    verdict = await validate_retry_from_failure(_run_session(execution, _definition()), execution.id, [])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_2"]
    assert verdict.auto_included_node_ids == []


@pytest.mark.asyncio
async def test_validate_retry_keeps_loop_control_as_a_failed_start_point() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    for selection in (["loop_1"], []):
        verdict = await validate_retry_from_failure(
            _run_session(execution, _loop_definition(), failed=[_make_activity("loop_1")]),
            execution.id,
            selection,
        )
        assert verdict.eligible is True
        assert verdict.eligible_point_ids == ["loop_1"]


@pytest.mark.asyncio
async def test_validate_retry_rejects_empty_selection_with_no_failed_nodes() -> None:
    """Defaulting still rejects when there are no failed nodes at all to default to."""
    execution = _make_execution(ExecutionStatus.FAILED)
    verdict = await validate_retry_from_failure(_run_session(execution, _definition(), failed=[]), execution.id, [])
    assert verdict.eligible is False
    assert "no failed nodes" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejects_iteration_suffixed_selection() -> None:
    """Loop-iteration ids are rejected explicitly instead of a misleading unknown-node error."""
    execution = _make_execution(ExecutionStatus.FAILED)
    verdict = await validate_retry_from_failure(_run_session(execution, _definition()), execution.id, ["step_2#iter-1"])
    assert verdict.eligible is False
    assert "base node" in (verdict.reason or "")
    assert verdict.eligible_point_ids == ["step_2"]


@pytest.mark.asyncio
async def test_validate_retry_suggests_base_id_for_nested_iteration_selection() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)

    verdict = await validate_retry_from_failure(
        _run_session(execution, _definition()), execution.id, ["step_2#iter-1#iter-2"]
    )

    assert verdict.eligible is False
    assert verdict.eligible_point_ids == ["step_2"]


@pytest.mark.asyncio
async def test_validate_retry_flags_side_branch_taint() -> None:
    """A completed side branch referenced from the retry path is flagged."""
    execution = _make_execution(ExecutionStatus.FAILED)
    side = {"id": "side", "type": "script_bash", "parameters": {"code": "echo side"}}
    step_3 = {"id": "step_3", "type": "script_bash", "parameters": {"input_ref": "${side.token}"}}
    nodes = [side, *NODES[:-1], step_3]
    edges = [
        {"from": "trigger_1", "to": "side"},
        {"from": "trigger_1", "to": "step_1"},
        {"from": "step_1", "to": "step_2"},
        {"from": "step_2", "to": "step_3"},
    ]
    completed = [_make_completed_activity("side", {"token": "[REDACTED]"})]
    verdict = await validate_retry_from_failure(
        _field_session(execution, nodes, completed, edges), execution.id, ["step_2"]
    )
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["side"]


@pytest.mark.asyncio
async def test_validate_retry_rejects_whole_namespace_taint() -> None:
    """A bare ${node} reference taints on any marker under that node."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = _nodes_with_refs({"step_2": "prefix ${step_1} suffix"})
    completed = [_make_completed_activity("step_1", {"nested": {"deep": "[REDACTED]"}})]
    verdict = await validate_retry_from_failure(_field_session(execution, nodes, completed), execution.id, ["step_2"])
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]


@pytest.mark.asyncio
async def test_validate_retry_indexed_reference_intersection() -> None:
    """Indexed refs intersect indexed taint; sibling indices do not."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = _nodes_with_refs({"step_2": "${step_1.items[1]}"})
    outputs = [_make_completed_activity("step_1", {"items": ["ok", "[REDACTED]"]})]
    verdict = await validate_retry_from_failure(_field_session(execution, nodes, outputs), execution.id, ["step_2"])
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]

    sibling_nodes = _nodes_with_refs({"step_2": "${step_1.items[0]}"})
    clean = await validate_retry_from_failure(
        _field_session(execution, sibling_nodes, outputs), execution.id, ["step_2"]
    )
    assert clean.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_rejects_missing_version() -> None:
    """A gone retained version yields a reason, not a crash."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([], "all"),
        (None, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is False
    assert "original workflow version" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_mixed_converge_tier_allows() -> None:
    """A failed converge at the nearest tier keeps candidates even with a completed one beside it."""
    execution = _make_execution(ExecutionStatus.FAILED)
    conv_ok = {"id": "conv_ok", "type": "converge", "parameters": {}}
    conv_bad = {"id": "conv_bad", "type": "converge", "parameters": {}}
    after = {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}}
    definition = {
        "triggers": TRIGGERS,
        "nodes": [
            {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1"}},
            conv_ok,
            conv_bad,
            after,
        ],
        "edges": [
            {"from": "trigger_1", "to": "step_a"},
            {"from": "step_a", "to": "conv_ok"},
            {"from": "step_a", "to": "conv_bad"},
            {"from": "conv_ok", "to": "step_3"},
            {"from": "conv_bad", "to": "step_3"},
        ],
    }
    snapshot = _make_version(1)
    snapshot.workflow_definition = definition
    completed = [_make_completed_activity("conv_ok")]
    failed = [_make_activity("step_a"), _make_activity("conv_bad")]
    session = _mock_session((execution, "one"), (failed, "all"), (completed, "all"), (snapshot, "one"))
    verdict = await validate_retry_from_failure(session, execution.id, ["step_a"])
    assert verdict.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_multi_iteration_taint_flags_node() -> None:
    """Any tainted iteration taints the node (no last-write-wins)."""
    execution = _make_execution(ExecutionStatus.FAILED)
    iter_clean = _make_completed_activity("step_1#iter-0", {"token": "abc"})
    iter_tainted = _make_completed_activity("step_1#iter-1", {"token": "[REDACTED]"})
    nodes = _nodes_with_refs({"step_2": "${step_1.token}"})
    version = _make_version(1, nodes=nodes)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([iter_clean, iter_tainted], "all"),
        (version, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"])
    assert verdict.eligible is False
    assert verdict.sanitized_node_ids == ["step_1"]


@pytest.mark.asyncio
async def test_validate_retry_ignores_none_output() -> None:
    """Completed activities with null outputs cannot carry taint."""
    execution = _make_execution(ExecutionStatus.FAILED)
    null_out = _make_completed_activity("step_1")
    null_out.output_data = None
    nodes = _nodes_with_refs({"step_2": "${step_1.token}"})
    verdict = await validate_retry_from_failure(_field_session(execution, nodes, [null_out]), execution.id, ["step_2"])
    assert verdict.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_normalizes_and_dedupes_selection() -> None:
    """Selections dedupe and strip whitespace."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, [" step_2 ", "step_2"])
    assert verdict.eligible is True
    assert verdict.eligible_point_ids == ["step_2"]


@pytest.mark.asyncio
async def test_validate_retry_ignores_self_reference() -> None:
    """A node referencing only itself does not flag anything."""
    execution = _make_execution(ExecutionStatus.FAILED)
    nodes = _nodes_with_refs({"step_1": "${step_1.token}"})
    outputs = [_make_completed_activity("step_1", {"token": "[REDACTED]"})]
    verdict = await validate_retry_from_failure(_field_session(execution, nodes, outputs), execution.id, ["step_2"])
    assert verdict.eligible is True
    assert verdict.sanitized_node_ids == []


def _parallel_definition() -> dict[str, Any]:
    """Two independent branches converging back into a shared tail."""
    branch_a = {"id": "step_a", "type": "script_bash", "parameters": {"code": "exit 1"}}
    branch_b = {"id": "step_b", "type": "script_bash", "parameters": {"code": "exit 1"}}
    conv = {"id": "conv_1", "type": "converge", "parameters": {}}
    after = {"id": "step_3", "type": "script_bash", "parameters": {"code": "echo done"}}
    return {
        "triggers": TRIGGERS,
        "nodes": [branch_a, branch_b, conv, after],
        "edges": [
            {"from": "trigger_1", "to": "step_a"},
            {"from": "trigger_1", "to": "step_b"},
            {"from": "step_a", "to": "conv_1"},
            {"from": "step_b", "to": "conv_1"},
            {"from": "conv_1", "to": "step_3"},
        ],
    }


@pytest.mark.asyncio
async def test_validate_retry_step_count_single_point() -> None:
    """SDP R11a: step count is the total steps that will execute, not just the failed one."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_1")], "all"),
        ([], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_1"])
    assert verdict.eligible is True
    assert verdict.step_count_by_eligible_point == {"step_1": 3}
    assert verdict.total_step_count == 3


@pytest.mark.asyncio
async def test_validate_retry_step_count_dedupes_shared_tail() -> None:
    """Per-point counts are independent; the total dedupes the shared converge/tail (SDP R11a/AC-2)."""
    execution = _make_execution(ExecutionStatus.FAILED)
    snapshot = _make_version(1)
    snapshot.workflow_definition = _parallel_definition()
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_a"), _make_activity("step_b")], "all"),
        ([], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_a", "step_b"])
    assert verdict.eligible is True
    assert verdict.step_count_by_eligible_point == {"step_a": 3, "step_b": 3}
    assert verdict.total_step_count == 4


# --- Input parameter overrides (SDP AC-14 / R10c) --------------------------------


@pytest.mark.asyncio
async def test_validate_retry_accepts_override_for_starting_node() -> None:
    """An override naming an existing parameter of a starting node is valid."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_2": {"code": "echo fixed"}})
    assert verdict.eligible is True
    assert verdict.reason is None
    assert verdict.eligible_point_ids == ["step_2"]


@pytest.mark.asyncio
async def test_validate_retry_rejects_override_with_unknown_parameter_key() -> None:
    """AC-14: input keys must not change, so an unknown key rejects."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_2": {"not_a_param": "x"}})
    assert verdict.eligible is False
    assert "not_a_param" in (verdict.reason or "")
    assert "code" in (verdict.reason or "")
    assert verdict.eligible_point_ids == ["step_2"]
    assert verdict.step_count_by_eligible_point == {"step_2": 2}
    assert verdict.total_step_count == 2


@pytest.mark.asyncio
async def test_validate_retry_rejects_override_for_non_starting_node() -> None:
    """Only actual starting points may be overridden — step_3 is downstream and runs anyway."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_3": {"code": "x"}})
    assert verdict.eligible is False
    assert "step_3" in (verdict.reason or "")
    assert "step_2" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejects_override_when_version_missing() -> None:
    """With the retained version gone there is no parameter list to check against."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (None, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_2": {"code": "x"}})
    assert verdict.eligible is False
    assert "workflow version no longer exists" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_rejects_extra_vars_override_for_bound_variable() -> None:
    """A retry may not re-add a literal for a variable bound to a credential.

    The overlap is rejected at validation time with a clear message instead of
    failing later inside the activity's config validation.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    cred_id = str(uuid4())
    nodes = [
        {
            "id": "step_2",
            "type": "aap_job_template",
            "parameters": {
                "job_template_id": 8,
                "extra_vars": {"other": "plain"},
                "extra_var_credentials": {"var2": cred_id},
            },
        }
    ]
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1, nodes=nodes), "one"),
    )
    verdict = await validate_retry_from_failure(
        session, execution.id, ["step_2"], {"step_2": {"extra_vars": {"var2": "literal", "other": "keep"}}}
    )
    assert verdict.eligible is False
    assert "bound to credentials" in (verdict.reason or "")
    assert "var2" in (verdict.reason or "")


def _bound_variable_session(execution: Mock, cred_id: str) -> AsyncSession:
    """Session for a failed AAP node whose retained parameters bind var2 to a credential."""
    nodes = [
        {
            "id": "step_2",
            "type": "aap_job_template",
            "parameters": {
                "job_template_id": 8,
                "extra_vars": {"other": "plain"},
                "extra_var_credentials": {"var2": cred_id},
            },
        }
    ]
    return _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1, nodes=nodes), "one"),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "supplied_bindings",
    [
        pytest.param({"var2": "550e8400-e29b-41d4-a716-446655440009"}, id="rebound-to-other-credential"),
        pytest.param({}, id="binding-removed"),
        pytest.param({"var3": "550e8400-e29b-41d4-a716-446655440009"}, id="different-variable"),
    ],
)
async def test_validate_retry_rejects_changed_extra_var_credentials(supplied_bindings: dict[str, str]) -> None:
    """A retry cannot rebind a variable: that would skip the save-time credential:use check."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _bound_variable_session(execution, str(uuid4()))

    verdict = await validate_retry_from_failure(
        session, execution.id, ["step_2"], {"step_2": {"extra_var_credentials": supplied_bindings}}
    )

    assert verdict.eligible is False
    assert "extra_var_credentials" in (verdict.reason or "")
    assert "edit the workflow" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_accepts_identical_extra_var_credentials() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    cred_id = str(uuid4())
    session = _bound_variable_session(execution, cred_id)

    verdict = await validate_retry_from_failure(
        session, execution.id, ["step_2"], {"step_2": {"extra_var_credentials": {"var2": cred_id}}}
    )

    assert verdict.eligible is True, verdict.reason


@pytest.mark.asyncio
async def test_validate_retry_rejects_extra_vars_literal_alongside_identical_bindings() -> None:
    """Resupplying the stored map does not open a gap for a literal on the bound variable."""
    execution = _make_execution(ExecutionStatus.FAILED)
    cred_id = str(uuid4())
    session = _bound_variable_session(execution, cred_id)

    verdict = await validate_retry_from_failure(
        session,
        execution.id,
        ["step_2"],
        {"step_2": {"extra_var_credentials": {"var2": cred_id}, "extra_vars": {"var2": "literal"}}},
    )

    assert verdict.eligible is False
    assert "bound to credentials" in (verdict.reason or "")
    assert "var2" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_accepts_extra_vars_override_without_bound_variable() -> None:
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _bound_variable_session(execution, str(uuid4()))

    verdict = await validate_retry_from_failure(
        session, execution.id, ["step_2"], {"step_2": {"extra_vars": {"other": "changed"}}}
    )

    assert verdict.eligible is True, verdict.reason


@pytest.mark.asyncio
async def test_validate_retry_rejects_override_for_node_without_parameters() -> None:
    """A node with no inputs in the retained version cannot take an override.

    Overrides may change a value, never introduce a parameter, so a node whose
    retained definition declares no inputs rejects rather than having one added
    for a single run.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    bare_nodes = [dict(n, parameters={}) if n["id"] == "step_2" else n for n in NODES]
    snapshot = _make_version(1, nodes=bare_nodes)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_2": {"code": "x"}})
    assert verdict.eligible is False
    assert "step_2" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_empty_overrides_never_reject() -> None:
    """Most retries change nothing, so an empty/absent override map must stay valid."""
    execution = _make_execution(ExecutionStatus.FAILED)
    no_overrides: tuple[dict[str, dict[str, Any]] | None, ...] = (None, {})
    for overrides in no_overrides:
        session = _mock_session(
            (execution, "one"),
            ([_make_activity("step_2")], "all"),
            ([_make_completed_activity("step_1")], "all"),
            (_make_version(1), "one"),
        )
        verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], overrides)
        assert verdict.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_override_rejected_on_auto_included_sanitized_node() -> None:
    """A sanitized node pulled in automatically is never an override target.

    It is a starting point, so it re-executes to regenerate raw output, but the
    caller never selected it and never targeted it, so its inputs are not
    editable. Only failed nodes are.
    """
    execution = _make_execution(ExecutionStatus.FAILED)
    ref_nodes = _nodes_with_refs({"step_2": "${step_1.token}"})
    snapshot = _make_version(1, nodes=ref_nodes)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1", {"token": "[REDACTED]"})], "all"),
        (snapshot, "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, [], {"step_1": {"code": "echo fresh"}})
    assert verdict.eligible is False
    assert "step_1" in (verdict.reason or "")


@pytest.mark.asyncio
async def test_validate_retry_noop_override_is_accepted() -> None:
    """An empty per-node override is a no-op and must not fail the retry."""
    execution = _make_execution(ExecutionStatus.FAILED)
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_2")], "all"),
        ([_make_completed_activity("step_1")], "all"),
        (_make_version(1), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_2"], {"step_2": {}})
    assert verdict.eligible is True


@pytest.mark.asyncio
async def test_validate_retry_builds_adjacency_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """One edge-list traversal per validation, however many walks consume it.

    Guards against regressing to per-call rebuilds: the converge-mootness check,
    the sanitized expansion loop, the per-failed-node replacement scan, the
    eligible-point walk, and the step counts all share one successors map.
    """
    import syntara.workflows.services.retry_validation as rv

    builds = 0
    real_build = rv.build_successors

    def counting_build(definition: dict[str, Any]) -> dict[str, set[str]]:
        nonlocal builds
        builds += 1
        return real_build(definition)

    monkeypatch.setattr(rv, "build_successors", counting_build)

    execution = _make_execution(ExecutionStatus.FAILED)
    # Two failed nodes forces the per-failed-node replacement scan to run twice.
    session = _mock_session(
        (execution, "one"),
        ([_make_activity("step_a"), _make_activity("step_b")], "all"),
        ([_make_completed_activity("trigger_1")], "all"),
        (_make_version(1, nodes=_parallel_definition()["nodes"]), "one"),
    )
    verdict = await validate_retry_from_failure(session, execution.id, ["step_a", "step_b"])

    assert verdict.eligible is True
    assert builds == 1, f"adjacency rebuilt {builds} times; expected exactly 1"

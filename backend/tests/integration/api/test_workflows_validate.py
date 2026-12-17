"""Contract tests for POST /api/v1/workflows/validate endpoint."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import pytest
from sqlmodel import select

from syntara.authz.engine import AuthzRequest, AuthzResult
from syntara.authz.models import Project
from syntara.workflows.models import Workflow, WorkflowVersion
from tests.helpers.workflow import create_minimal_workflow_definition
from tests.integration.api.conftest import make_project_user

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.authz.evaluator import AuthzEvaluator
    from syntara.core.models import User


@pytest.mark.asyncio
async def test_validate_valid_definition(jwt_client: AsyncClient) -> None:
    """Valid workflow definition returns 200 with valid=True."""
    payload = {
        "workflow_definition": create_minimal_workflow_definition(
            name="test-workflow",
            description="A test workflow",
            activity_id="task1",
            activity_type="script_python",
        ),
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 200
    data = response.json()
    assert data["is_valid"] is True
    assert data["findings"] == []
    assert data["error_count"] == 0
    assert data["warning_count"] == 0


@pytest.mark.asyncio
async def test_contextual_verify_reports_child_contract_errors_without_creating_a_version(
    jwt_client: AsyncClient,
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Builder Verify reports published child-contract errors without saving its candidate."""
    project_id = UUID(test_project_id)

    async def add_workflow(
        name: str,
        definition: dict[str, Any],
        *,
        published: bool,
    ) -> Workflow:
        workflow = Workflow(
            name=f"{name}-{uuid4().hex[:8]}",
            created_by=test_user.id,
            project_id=project_id,
            current_version=1,
            is_enabled=False,
        )
        test_db_session.add(workflow)
        await test_db_session.flush()
        version = WorkflowVersion(
            workflow_id=workflow.id,
            version=1,
            schema_version="2.0.0",
            workflow_definition=definition,
            created_by=test_user.id,
        )
        test_db_session.add(version)
        await test_db_session.flush()
        if published:
            workflow.published_version_id = version.id
            workflow.is_enabled = True
            await test_db_session.flush()
        return workflow

    child_definition = {
        "schema_version": "2.0.0",
        "name": "Published child",
        "triggers": [
            {
                "id": "child_entry",
                "type": "subworkflow_trigger",
                "parameters": {
                    "input_schema": {
                        "type": "object",
                        "properties": {"release_tag": {"type": "string"}},
                        "required": ["release_tag"],
                    },
                    "output_schema": {
                        "type": "object",
                        "properties": {"release_url": {"type": "string"}},
                    },
                },
            }
        ],
        "nodes": [],
        "edges": [],
    }
    unpublished_child_definition = {
        "schema_version": "2.0.0",
        "name": "Unpublished child",
        "triggers": [{"id": "child_entry", "type": "subworkflow_trigger", "parameters": {}}],
        "nodes": [],
        "edges": [],
    }
    baseline_parent_definition = {
        "schema_version": "2.0.0",
        "name": "Parent",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [{"id": "task", "type": "script", "parameters": {"code": "pass", "language": "python"}}],
        "edges": [{"from": "manual", "to": "task"}],
    }
    published_child = await add_workflow("published-child", child_definition, published=True)
    unpublished_child = await add_workflow("unpublished-child", unpublished_child_definition, published=False)
    parent = await add_workflow("parent", baseline_parent_definition, published=True)
    await test_db_session.commit()

    async def allow_child_read(
        _session: AsyncSession,
        _evaluator: AuthzEvaluator,
        _request: AuthzRequest,
    ) -> AuthzResult:
        return AuthzResult(
            allowed=True,
            denied=False,
            matched_policy="test-allow",
            denial_reason="",
            denied_by="",
            effective_policies=[],
        )

    monkeypatch.setattr("syntara.workflows.services.workflow_service.authorize", allow_child_read)

    candidate_definition = {
        "schema_version": "2.1.0",
        "name": "Parent draft",
        "description": "Candidate used by contextual Verify",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "call_missing_input",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(published_child.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {},
                },
            },
            {
                "id": "call_unpublished",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(unpublished_child.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {},
                },
            },
            {
                "id": "call_stale_output",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(published_child.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {"release_tag": "2026.12-demo"},
                },
            },
            {
                "id": "deploy",
                "type": "script_python",
                "parameters": {"code": 'print("${call_stale_output.outputs.removed_url}")'},
            },
        ],
        "edges": [
            {"from": "manual", "to": "call_missing_input"},
            {"from": "manual", "to": "call_unpublished"},
            {"from": "manual", "to": "call_stale_output"},
            {"from": "call_stale_output", "to": "deploy"},
        ],
    }

    response = await jwt_client.post(
        f"/api/v1/workflows/{parent.id}/validate",
        json={"workflow_definition": candidate_definition},
    )

    assert response.status_code == 422
    findings = response.json()["validation_result"]["findings"]
    assert {(finding["node_id"], finding["field_path"]) for finding in findings} == {
        ("call_missing_input", "parameters.input_mapping.release_tag"),
        ("call_unpublished", "parameters.workflow_id"),
        ("call_stale_output", "outputs.removed_url"),
    }
    assert all(finding["severity"] == "error" for finding in findings)

    await test_db_session.refresh(parent)
    saved_versions = await test_db_session.exec(select(WorkflowVersion).where(WorkflowVersion.workflow_id == parent.id))
    assert parent.current_version == 1
    assert parent.published_version_id is not None
    assert len(saved_versions.all()) == 1


@pytest.mark.asyncio
async def test_contextual_verify_does_not_disclose_unreadable_child_contract(
    jwt_client: AsyncClient,
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A parent reader without child read access receives only an unavailable finding."""
    project_id = UUID(test_project_id)
    child = Workflow(
        name=f"restricted-child-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=project_id,
        current_version=1,
        is_enabled=False,
    )
    parent = Workflow(
        name=f"verify-parent-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=project_id,
        current_version=1,
        is_enabled=False,
    )
    test_db_session.add(child)
    test_db_session.add(parent)
    await test_db_session.flush()
    child_version = WorkflowVersion(
        workflow_id=child.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": "Restricted child",
            "triggers": [
                {
                    "id": "child_entry",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "input_schema": {
                            "type": "object",
                            "properties": {"secret_release_key": {"type": "string"}},
                            "required": ["secret_release_key"],
                        }
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        },
        created_by=test_user.id,
    )
    parent_version = WorkflowVersion(
        workflow_id=parent.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": "Verify parent",
            "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
            "nodes": [],
            "edges": [],
        },
        created_by=test_user.id,
    )
    test_db_session.add(child_version)
    test_db_session.add(parent_version)
    await test_db_session.flush()
    child.published_version_id = child_version.id
    parent.published_version_id = parent_version.id
    child.is_enabled = True
    parent.is_enabled = True
    await test_db_session.commit()

    async def deny_child_read(
        _session: AsyncSession,
        _evaluator: AuthzEvaluator,
        _request: AuthzRequest,
    ) -> AuthzResult:
        return AuthzResult(
            allowed=False,
            denied=True,
            matched_policy="",
            denial_reason="denied for test",
            denied_by="test",
            effective_policies=[],
        )

    monkeypatch.setattr("syntara.workflows.services.workflow_service.authorize", deny_child_read)
    candidate = {
        "schema_version": "2.0.0",
        "name": "Verify parent draft",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "call_child",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(child.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {},
                },
            }
        ],
        "edges": [{"from": "manual", "to": "call_child"}],
    }

    response = await jwt_client.post(
        f"/api/v1/workflows/{parent.id}/validate",
        json={"workflow_definition": candidate},
    )

    assert response.status_code == 422
    findings = response.json()["validation_result"]["findings"]
    assert len(findings) == 1
    assert findings[0]["message"] == "The selected child workflow is no longer available."
    assert "secret_release_key" not in response.text
    assert "no published version" not in response.text.lower()


@pytest.mark.asyncio
@pytest.mark.parametrize("malformed_nodes", ["not-a-list", [17]])
async def test_contextual_verify_returns_schema_findings_for_malformed_nodes(
    jwt_client: AsyncClient,
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
    malformed_nodes: object,
) -> None:
    """Malformed drafts keep structured schema findings instead of failing reference checks."""
    parent = Workflow(
        name=f"malformed-verify-parent-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=UUID(test_project_id),
        current_version=1,
        is_enabled=False,
    )
    test_db_session.add(parent)
    await test_db_session.flush()
    version = WorkflowVersion(
        workflow_id=parent.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": "Valid stored workflow",
            "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
            "nodes": [],
            "edges": [],
        },
        created_by=test_user.id,
    )
    test_db_session.add(version)
    await test_db_session.flush()
    parent.published_version_id = version.id
    parent.is_enabled = True
    await test_db_session.commit()

    response = await jwt_client.post(
        f"/api/v1/workflows/{parent.id}/validate",
        json={
            "workflow_definition": {
                "schema_version": "2.0.0",
                "name": "Malformed draft",
                "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
                "nodes": malformed_nodes,
                "edges": [],
            }
        },
    )

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    findings = data["validation_result"]["findings"]
    assert findings
    assert all(finding["severity"] == "error" for finding in findings)


@pytest.mark.asyncio
async def test_validate_empty_triggers_rejected(jwt_client: AsyncClient) -> None:
    """Definition with empty triggers is rejected by Pydantic (min_length=1)."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "incomplete",
            "triggers": [],
            "nodes": [],
            "edges": [],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    assert data["validation_result"]["is_valid"] is False


@pytest.mark.asyncio
async def test_validate_invalid_edge_reference(jwt_client: AsyncClient) -> None:
    """Edge referencing non-existent node returns 422 with error including node_id."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "bad-edges",
            "description": "Workflow with invalid edges",
            "triggers": [{"id": "trigger1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "node1",
                    "name": "Node 1",
                    "type": "script_python",
                    "parameters": {"code": "print('hi')"},
                },
            ],
            "edges": [{"from": "trigger1", "to": "nonexistent_node"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    assert data["retryable"] is False
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    edge_errors = [e for e in vr["findings"] if "nonexistent_node" in e["message"]]
    assert len(edge_errors) == 1
    assert edge_errors[0]["node_id"] == "nonexistent_node"


@pytest.mark.asyncio
async def test_validate_cycle_detection(jwt_client: AsyncClient) -> None:
    """Cyclic workflow definition returns 422 with cycle error."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "cyclic-workflow",
            "description": "Has a cycle",
            "triggers": [{"id": "trigger1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "node_a",
                    "name": "Node A",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "node_b",
                    "name": "Node B",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
            ],
            "edges": [
                {"from": "trigger1", "to": "node_a"},
                {"from": "node_a", "to": "node_b"},
                {"from": "node_b", "to": "node_a"},
            ],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    cycle_errors = [e for e in vr["findings"] if "cycle" in e["message"].lower()]
    assert len(cycle_errors) == 1


@pytest.mark.asyncio
async def test_validate_invalid_schema_version(jwt_client: AsyncClient) -> None:
    """Invalid schema_version is rejected by Pydantic with a 422 validation error."""
    payload = {
        "workflow_definition": {
            "schema_version": "1.0",
            "name": "old-version",
            "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [],
            "edges": [],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    assert data["validation_result"]["is_valid"] is False


@pytest.mark.asyncio
async def test_validate_no_persistence(jwt_client: AsyncClient) -> None:
    """Calling validate does not create a Workflow or WorkflowVersion in the database."""
    list_before = await jwt_client.get("/api/v1/workflows")
    count_before = len(list_before.json().get("resources", []))

    payload = {
        "workflow_definition": create_minimal_workflow_definition(
            name="should-not-persist",
            description="This should not be saved",
        ),
    }
    validate_response = await jwt_client.post("/api/v1/workflows/validate", json=payload)
    assert validate_response.status_code == 200

    list_after = await jwt_client.get("/api/v1/workflows")
    count_after = len(list_after.json().get("resources", []))

    assert count_after == count_before


@pytest.mark.asyncio
async def test_validate_response_schema(jwt_client: AsyncClient) -> None:
    """Response contains all required fields with correct types."""
    payload = {
        "workflow_definition": create_minimal_workflow_definition(
            name="schema-check",
            description="Check response schema",
        ),
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 200
    data = response.json()
    assert "is_valid" in data
    assert "error_count" in data
    assert "warning_count" in data
    assert "findings" in data
    assert isinstance(data["is_valid"], bool)
    assert isinstance(data["findings"], list)
    assert isinstance(data["error_count"], int)
    assert isinstance(data["warning_count"], int)


@pytest.mark.asyncio
async def test_validate_orphaned_node_error(jwt_client: AsyncClient) -> None:
    """Node unreachable from any trigger is an error that makes the definition invalid."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "orphan-workflow",
            "description": "Has an orphaned node",
            "triggers": [{"id": "trigger1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "connected_node",
                    "name": "Connected",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "orphaned_node",
                    "name": "Orphaned",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
            ],
            "edges": [{"from": "trigger1", "to": "connected_node"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    orphan_errors = [e for e in vr["findings"] if e.get("node_id") == "orphaned_node"]
    assert len(orphan_errors) == 1


@pytest.mark.asyncio
async def test_validate_converge_no_predecessors(jwt_client: AsyncClient) -> None:
    """Converge node with no incoming edges is rejected."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "converge-no-preds",
            "description": "Converge with no branches",
            "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "task_a",
                    "name": "Task A",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {"id": "conv", "name": "Converge", "type": "converge", "parameters": {}},
            ],
            "edges": [{"from": "t1", "to": "task_a"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    converge_errors = [e for e in vr["findings"] if "conv" in e["message"] and "no incoming" in e["message"]]
    assert len(converge_errors) == 1


@pytest.mark.asyncio
async def test_validate_converge_single_predecessor_error(jwt_client: AsyncClient) -> None:
    """Converge node with 1 predecessor is rejected."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "converge-one-pred",
            "description": "Converge with single branch",
            "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "task_a",
                    "name": "Task A",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {"id": "conv", "name": "Converge", "type": "converge", "parameters": {}},
            ],
            "edges": [
                {"from": "t1", "to": "task_a"},
                {"from": "task_a", "to": "conv"},
            ],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    converge_errors = [e for e in vr["findings"] if "only 1 incoming" in e["message"]]
    assert len(converge_errors) == 1
    assert converge_errors[0]["node_id"] == "conv"


@pytest.mark.asyncio
async def test_validate_converge_n_required_exceeds_branches(jwt_client: AsyncClient) -> None:
    """Converge with n_required > branch count is rejected."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "converge-bad-n-required",
            "description": "n_required too large",
            "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "task_a",
                    "name": "Task A",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "task_b",
                    "name": "Task B",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "conv",
                    "name": "Converge",
                    "type": "converge",
                    "parameters": {"strategy": "any", "n_required": 5},
                },
            ],
            "edges": [
                {"from": "t1", "to": "task_a"},
                {"from": "t1", "to": "task_b"},
                {"from": "task_a", "to": "conv"},
                {"from": "task_b", "to": "conv"},
            ],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    n_req_errors = [e for e in vr["findings"] if "n_required" in e["message"]]
    assert len(n_req_errors) == 1


@pytest.mark.asyncio
async def test_validate_converge_valid(jwt_client: AsyncClient) -> None:
    """Well-formed converge node passes validation."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "converge-valid",
            "description": "Valid converge",
            "triggers": [{"id": "t1", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "task_a",
                    "name": "Task A",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "task_b",
                    "name": "Task B",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                },
                {
                    "id": "conv",
                    "name": "Converge",
                    "type": "converge",
                    "parameters": {"strategy": "any", "n_required": 1},
                },
            ],
            "edges": [
                {"from": "t1", "to": "task_a"},
                {"from": "t1", "to": "task_b"},
                {"from": "task_a", "to": "conv"},
                {"from": "task_b", "to": "conv"},
            ],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 200
    data = response.json()
    assert data["is_valid"] is True
    assert data["findings"] == []


@pytest.mark.asyncio
async def test_validate_invalid_iana_timezone(jwt_client: AsyncClient) -> None:
    """Invalid IANA timezone on a scheduled trigger returns 422 with a scheduled-trigger finding.

    Builder's handleVerify calls POST /workflows/validate; invalid timezones
    must fail here (not only on publish) so verify and publish share one
    semantic contract.
    """
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "scheduled-invalid-tz",
            "triggers": [
                {
                    "id": "sched_1",
                    "type": "scheduled_trigger",
                    "parameters": {
                        "schedule_type": "cron",
                        "cron": "0 9 * * *",
                        "timezone": "Invalid/Not_A_Real_Zone",
                    },
                }
            ],
            "nodes": [
                {
                    "id": "n1",
                    "name": "Node 1",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                }
            ],
            "edges": [{"from": "sched_1", "to": "n1"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    assert data["retryable"] is False
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    scheduled = [e for e in vr["findings"] if "scheduled trigger config" in e["message"]]
    assert len(scheduled) == 1
    assert scheduled[0]["node_id"] == "sched_1"
    assert scheduled[0]["field_path"] == "parameters.timezone"


@pytest.mark.asyncio
async def test_validate_invalid_iso8601_interval(jwt_client: AsyncClient) -> None:
    """Invalid ISO 8601 interval on a scheduled trigger returns 422 with a scheduled-trigger finding.

    Interval was previously an unconstrained string that only failed later in
    publish's Temporal schedule conversion, so verify (this endpoint) must reject
    it up front too.
    """
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "scheduled-invalid-interval",
            "triggers": [
                {
                    "id": "sched_1",
                    "type": "scheduled_trigger",
                    "parameters": {
                        "schedule_type": "interval",
                        "interval": "not-an-interval",
                    },
                }
            ],
            "nodes": [
                {
                    "id": "n1",
                    "name": "Node 1",
                    "type": "script_python",
                    "parameters": {"code": "pass"},
                }
            ],
            "edges": [{"from": "sched_1", "to": "n1"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    scheduled = [e for e in vr["findings"] if "scheduled trigger config" in e["message"]]
    assert len(scheduled) == 1
    assert scheduled[0]["node_id"] == "sched_1"
    assert scheduled[0]["field_path"] == "parameters.interval"


class TestValidateProjectScopedUser:
    """Project-scoped users can call POST /workflows/validate without workflow:create.

    Before the fix, ``/workflows/validate`` was gated by a PermissionChecker
    that could never resolve a project scope from the request body (it has
    no ``project_id``/``workflow_id``), so it silently required a
    system-wide grant that project-scoped-only users never have — this is
    what produced "Not authorized to perform create on workflow" for
    Builder users with only project-scoped roles.
    """

    @pytest.mark.asyncio
    async def test_project_scoped_user_can_validate(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        auth_as: Callable[[User], None],
    ) -> None:
        """A user with only a project-scoped role (no system-wide grant) can validate."""
        project = Project(name=f"validate-test-{uuid4().hex[:8]}", description="")
        test_db_session.add(project)
        await test_db_session.commit()
        await test_db_session.refresh(project)

        user = await user_factory(
            username=f"proj-user-{uuid4().hex[:6]}", email=f"proj-user-{uuid4().hex[:6]}@test.com"
        )
        await make_project_user(test_db_session, user, project)
        auth_as(user)

        payload = {
            "workflow_definition": create_minimal_workflow_definition(
                name="project-scoped-validate",
                description="Validated by a project-scoped-only user",
            ),
        }

        response = await auth_client.post("/api/v1/workflows/validate", json=payload)

        assert response.status_code == 200
        data = response.json()
        assert data["is_valid"] is True
        assert data["findings"] == []
        assert data["error_count"] == 0
        assert data["warning_count"] == 0


@pytest.mark.asyncio
async def test_validate_webhook_empty_service_accounts_rejected(jwt_client: AsyncClient) -> None:
    """Webhook trigger with an empty authorized_service_account_ids list fails Verify."""
    payload = {
        "workflow_definition": {
            "schema_version": "2.1.0",
            "name": "webhook-empty-sa",
            "description": "Imported webhook with no in-project service accounts",
            "triggers": [
                {
                    "id": "snow_trigger",
                    "type": "webhook_trigger",
                    "parameters": {
                        "webhook_path": "snow-incident-scn5",
                        "authorized_service_account_ids": [],
                    },
                }
            ],
            "nodes": [
                {
                    "id": "log_payload",
                    "name": "Log incident",
                    "type": "script_python",
                    "parameters": {"code": "print('hi')"},
                },
            ],
            "edges": [{"from": "snow_trigger", "to": "log_payload"}],
        },
    }

    response = await jwt_client.post("/api/v1/workflows/validate", json=payload)

    assert response.status_code == 422
    data = response.json()
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    vr = data["validation_result"]
    assert vr["is_valid"] is False
    sa_errors = [
        finding
        for finding in vr["findings"]
        if finding.get("field_path") == "parameters.authorized_service_account_ids"
    ]
    assert len(sa_errors) == 1
    assert sa_errors[0]["node_id"] == "snow_trigger"


@pytest.mark.asyncio
async def test_contextual_verify_malformed_body_returns_problem_json(
    jwt_client: AsyncClient,
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: str,
) -> None:
    """must: a malformed body on /{workflow_id}/validate returns RFC 9457 problem+json.

    This only holds because the contextual route is registered on _validate_router
    (route_class=_ValidationRoute); otherwise a RequestValidationError would fall through to
    FastAPI's default {detail: [...]} while OpenAPI documents the 422 as problem+json.
    """
    parent = Workflow(
        name=f"malformed-body-parent-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=UUID(test_project_id),
        current_version=1,
        is_enabled=False,
    )
    test_db_session.add(parent)
    await test_db_session.flush()
    version = WorkflowVersion(
        workflow_id=parent.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={
            "schema_version": "2.0.0",
            "name": "Valid stored workflow",
            "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
            "nodes": [],
            "edges": [],
        },
        created_by=test_user.id,
    )
    test_db_session.add(version)
    await test_db_session.flush()
    parent.published_version_id = version.id
    parent.is_enabled = True
    await test_db_session.commit()

    response = await jwt_client.post(
        f"/api/v1/workflows/{parent.id}/validate",
        json={"workflow_definition": "not-an-object"},
    )

    assert response.status_code == 422
    assert response.headers["content-type"].startswith("application/problem+json")
    data = response.json()
    assert data["type"] == "https://api.example.com/errors/validation-error"
    assert data["code"] == "WORKFLOW_DEFINITION_INVALID"
    assert data["validation_result"]["is_valid"] is False

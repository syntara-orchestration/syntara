"""Integration tests for retry_from_failure endpoints."""

import copy
import uuid
from collections.abc import Awaitable, Callable, Generator
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import status
from httpx import AsyncClient
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.models import Policy, Project, Role, RoleAssignment
from syntara.core.models import User
from syntara.credentials.models.credential import Credential
from syntara.credentials.models.credential_type import CredentialType
from syntara.workflow_core.models import NodeType
from syntara.workflow_runtime.engines.models.responses import WorkflowStartResponse
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import TemporalExecutionService
from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus
from syntara.workflows.models.execution import Execution, ExecutionMode, ExecutionStatus
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from tests.helpers.user_reference import assert_user_reference
from tests.integration.helpers.error_data import assert_error_data

GRAPH_NODES: list[dict[str, Any]] = [
    {"id": "trigger_manual", "name": "Manual trigger", "type": "manual_trigger", "parameters": {}},
    {"id": "step_1", "name": "step-1", "type": "script_bash", "parameters": {"code": "echo hi"}},
    {"id": "step_2", "name": "step-2", "type": "script_bash", "parameters": {"code": "exit 1"}},
    {"id": "step_3", "name": "step-3", "type": "script_bash", "parameters": {"code": "echo done"}},
]
GRAPH_EDGES = [
    {"from": "trigger_manual", "to": "step_1"},
    {"from": "step_1", "to": "step_2"},
    {"from": "step_2", "to": "step_3"},
]


@pytest.fixture
def mock_temporal_service(session_app) -> Generator[Mock, None, None]:
    """Override temporal service dependency with a mock."""
    from syntara.workflows.executions_router import get_temporal_execution_service

    mock_service = Mock(spec=TemporalExecutionService)

    new_execution_id = str(uuid.uuid4())
    mock_service.start_workflow = AsyncMock(
        return_value=WorkflowStartResponse(
            execution_id=new_execution_id,
            workflow_id="wf-mock",
            temporal_workflow_id=f"temporal-{new_execution_id}",
            temporal_run_id=f"run-{new_execution_id}",
            status="RUNNING",
            started_at="2026-01-01T00:00:00Z",
        )
    )

    async def override_get_temporal_service() -> Mock:
        return mock_service

    session_app.dependency_overrides[get_temporal_execution_service] = override_get_temporal_service

    yield mock_service

    session_app.dependency_overrides.pop(get_temporal_execution_service, None)


async def _set_version_definition(
    session: AsyncSession,
    workflow: Workflow,
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]] | None = None,
) -> WorkflowVersion:
    """Point the workflow's current version at a small graph definition."""
    result = await session.exec(
        select(WorkflowVersion).where(
            WorkflowVersion.workflow_id == workflow.id,
            WorkflowVersion.version == workflow.current_version,
        )
    )
    version = result.one()
    version.workflow_definition = {
        "schema_version": "2.0.0",
        "name": workflow.name,
        "triggers": [{"id": "trigger_manual", "name": "Manual trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": nodes,
        "edges": edges if edges is not None else GRAPH_EDGES,
    }
    session.add(version)
    await session.commit()
    await session.refresh(version)
    return version


async def _create_execution(
    session: AsyncSession,
    workflow: Workflow,
    user: User,
    *,
    execution_status: ExecutionStatus = ExecutionStatus.FAILED,
) -> Execution:
    """Create a test execution record."""
    result = await session.exec(
        select(WorkflowVersion.id).where(
            WorkflowVersion.workflow_id == workflow.id,
            WorkflowVersion.version == workflow.current_version,
        )
    )
    version_id = result.one()

    execution = Execution(
        workflow_id=workflow.id,
        workflow_version_id=version_id,
        temporal_workflow_id=f"temporal-{uuid.uuid4()}",
        status=execution_status,
        created_by=user.id,
        input_data={"key": "value"},
        labels={},
        project_id=workflow.project_id,
        mode=ExecutionMode.STANDARD,
        trigger_node_id="trigger_manual",
    )
    session.add(execution)
    await session.commit()
    await session.refresh(execution)
    return execution


async def _add_failed_activity(session: AsyncSession, execution: Execution, node_id: str = "step_2") -> None:
    """Record a failed activity for a node."""
    session.add(
        ActivityExecution(
            execution_id=execution.id,
            activity_name=node_id,
            node_type=NodeType.SCRIPT_BASH,
            temporal_activity_id=f"temporal-activity-{uuid.uuid4()}",
            status=ActivityStatus.FAILED,
            error_details="boom",
        )
    )
    await session.commit()


async def _add_completed_activity(
    session: AsyncSession,
    execution: Execution,
    node_id: str,
    output: dict[str, Any] | None = None,
    node_type: NodeType = NodeType.SCRIPT_BASH,
) -> None:
    """Record a completed activity with stored output for a node."""
    session.add(
        ActivityExecution(
            execution_id=execution.id,
            activity_name=node_id,
            node_type=node_type,
            temporal_activity_id=f"temporal-activity-{uuid.uuid4()}",
            status=ActivityStatus.COMPLETED,
            output_data=output if output is not None else {"result": "ok"},
        )
    )
    await session.commit()


CONVERGE_NODES = [
    {"id": "step_a", "name": "branch-a", "type": "script_bash", "parameters": {"code": "exit 1"}},
    {"id": "step_b", "name": "branch-b", "type": "script_bash", "parameters": {"code": "echo ok"}},
    {"id": "conv_1", "name": "join", "type": "converge", "parameters": {}},
    {"id": "step_3", "name": "after", "type": "script_bash", "parameters": {"code": "echo done"}},
]
CONVERGE_EDGES = [
    {"from": "trigger_manual", "to": "step_a"},
    {"from": "trigger_manual", "to": "step_b"},
    {"from": "step_a", "to": "conv_1"},
    {"from": "step_b", "to": "conv_1"},
    {"from": "conv_1", "to": "step_3"},
]


async def _converge_execution(
    session: AsyncSession, workflow: Workflow, user: User, converge_status: ActivityStatus
) -> Execution:
    """Execution with a failed branch; converge completed or failed."""
    await _set_version_definition(session, workflow, CONVERGE_NODES, CONVERGE_EDGES)
    execution = await _create_execution(session, workflow, user)
    await _add_failed_activity(session, execution, "step_a")
    await _add_completed_activity(session, execution, "step_b")
    session.add(
        ActivityExecution(
            execution_id=execution.id,
            activity_name="conv_1",
            node_type=NodeType.CONVERGE,
            temporal_activity_id=f"temporal-activity-{uuid.uuid4()}",
            status=converge_status,
        )
    )
    await session.commit()
    return execution


async def _save_new_version(
    session: AsyncSession,
    workflow: Workflow,
    user: User,
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]] | None = None,
) -> None:
    """Save a new current version with the given nodes (snapshot stays behind)."""
    test_db_user_id = user.id
    session.add(
        WorkflowVersion(
            workflow_id=workflow.id,
            version=workflow.current_version + 1,
            schema_version="2.0.0",
            workflow_definition={
                "schema_version": "2.0.0",
                "name": workflow.name,
                "triggers": [
                    {"id": "trigger_manual", "name": "Manual trigger", "type": "manual_trigger", "parameters": {}}
                ],
                "nodes": nodes,
                "edges": edges if edges is not None else GRAPH_EDGES,
            },
            created_by=test_db_user_id,
            updated_by=test_db_user_id,
        )
    )
    workflow.current_version += 1
    session.add(workflow)
    await session.commit()


async def _eligible_execution(session: AsyncSession, workflow: Workflow, user: User) -> Execution:
    """Execution eligible for retry: FAILED + failed step_2 + matching definition."""
    await _set_version_definition(session, workflow, GRAPH_NODES)
    execution = await _create_execution(session, workflow, user)
    await _add_failed_activity(session, execution)
    return execution


async def _make_execution_user(
    session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    *,
    workflow_update_project: str | None = None,
    credential_use_project: str | None = None,
) -> User:
    """Create a run-only user, optionally granting workflow update / credential use."""
    suffix = uuid4().hex[:8]
    user = await user_factory(
        username=f"retry-runner-{suffix}",
        email=f"retry-runner-{suffix}@example.com",
    )
    policy_name = f"retry-execution-run-{uuid4().hex[:8]}"
    role_name = f"retry-execution-runner-{uuid4().hex[:8]}"
    statements: list[dict[str, Any]] = [{"effect": "allow", "actions": ["execution:run"], "scope": "any"}]
    if workflow_update_project is not None:
        statements.append(
            {
                "effect": "allow",
                "actions": ["workflow:update"],
                "scope": "project",
                "project": workflow_update_project,
            }
        )
    if credential_use_project is not None:
        statements.append(
            {
                "effect": "allow",
                "actions": ["credential:use"],
                "scope": "project",
                "project": credential_use_project,
            }
        )
    session.add(
        Policy(
            name=policy_name,
            statements=statements,
            labels={},
        )
    )
    session.add(Role(name=role_name, policy_names=[policy_name], labels={}))
    await session.flush()
    session.add(RoleAssignment(principal_id=user.id, role_name=role_name))
    await session.commit()
    return user


async def _create_project_credential(
    session: AsyncSession,
    *,
    project_id: uuid.UUID,
    created_by: uuid.UUID,
    name_prefix: str,
) -> Credential:
    """Create a credential type + credential in the given project."""
    cred_type = CredentialType(
        name=f"{name_prefix}-type-{uuid4().hex[:8]}",
        description="test",
        inputs={"fields": [], "required": []},
        injectors={"extra_vars": {}, "env": {}, "file": {}},
        managed=False,
    )
    session.add(cred_type)
    await session.flush()
    credential = Credential(
        name=f"{name_prefix}-{uuid4().hex[:8]}",
        credential_type_id=cred_type.id,
        project_id=project_id,
        created_by=created_by,
        labels={},
    )
    session.add(credential)
    await session.commit()
    await session.refresh(credential)
    return credential


async def _eligible_http_execution(
    session: AsyncSession,
    workflow: Workflow,
    user: User,
    *,
    credential_id: uuid.UUID,
) -> Execution:
    """FAILED execution whose retry target has a credential_id parameter key."""
    nodes = [
        {"id": "trigger_manual", "name": "Manual trigger", "type": "manual_trigger", "parameters": {}},
        {
            "id": "step_2",
            "name": "http-step",
            "type": "http_request",
            "parameters": {
                "method": "GET",
                "url": "http://example.invalid/fail",
                "credential_id": str(credential_id),
            },
        },
    ]
    edges = [{"from": "trigger_manual", "to": "step_2"}]
    await _set_version_definition(session, workflow, nodes, edges)
    execution = await _create_execution(session, workflow, user)
    session.add(
        ActivityExecution(
            execution_id=execution.id,
            activity_name="step_2",
            node_type=NodeType.HTTP_REQUEST,
            temporal_activity_id=f"temporal-activity-{uuid.uuid4()}",
            status=ActivityStatus.FAILED,
            error_details="boom",
        )
    )
    await session.commit()
    return execution


@pytest.mark.asyncio
class TestPreviewRetryFromFailure:
    """Integration tests for GET /executions/{execution_id}/retry_from_failure_preview.

    Without retry_point_ids, the preview exercises the default (all currently failed nodes).
    Passing repeated retry_point_ids previews the selected subset with exact shared-path counts.
    """

    async def test_preview_pass(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        await _add_completed_activity(test_db_session, execution, "trigger_manual", node_type=NodeType.MANUAL_TRIGGER)

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["reason"] is None
        assert data["eligible_point_ids"] == ["step_2"]
        assert data["step_count_by_eligible_point"] == {"step_2": 2}
        assert data["total_step_count"] == 2
        assert data["retained_result_count"] == 1

    async def test_preview_uses_explicit_selection_to_calculate_subset_counts(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        await _add_failed_activity(test_db_session, execution, "step_1")
        await _add_completed_activity(test_db_session, execution, "trigger_manual", node_type=NodeType.MANUAL_TRIGGER)

        response = await auth_client.get(
            f"/api/v1/executions/{execution.id}/retry_from_failure_preview",
            params={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["eligible_point_ids"] == ["step_2"]
        assert data["step_count_by_eligible_point"] == {"step_2": 2}
        assert data["total_step_count"] == 2
        assert data["retained_result_count"] == 1

    async def test_preview_empty_selection_defaults_to_all_failed(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """SDP R11/AC-15: an empty selection is the default (all currently failed nodes), not an error."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["eligible_point_ids"] == ["step_2"]
        assert data["auto_included_node_ids"] == []
        assert data["sanitized_replacements"] == {}

    async def test_preview_selected_branches_deduplicates_shared_steps_and_counts_retained_results(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        nodes = [
            {"id": "branch_a", "name": "Branch A", "type": "script_bash", "parameters": {}},
            {"id": "branch_b", "name": "Branch B", "type": "script_bash", "parameters": {}},
            {"id": "shared", "name": "Shared", "type": "script_bash", "parameters": {}},
            {"id": "tail", "name": "Tail", "type": "script_bash", "parameters": {}},
            {"id": "retained", "name": "Retained", "type": "script_bash", "parameters": {}},
        ]
        edges = [
            {"from": "trigger_manual", "to": "branch_a"},
            {"from": "trigger_manual", "to": "branch_b"},
            {"from": "trigger_manual", "to": "retained"},
            {"from": "branch_a", "to": "shared"},
            {"from": "branch_b", "to": "shared"},
            {"from": "shared", "to": "tail"},
        ]
        await _set_version_definition(test_db_session, test_workflow, nodes, edges)
        execution = await _create_execution(test_db_session, test_workflow, test_user)
        await _add_failed_activity(test_db_session, execution, "branch_a")
        await _add_failed_activity(test_db_session, execution, "branch_b")
        await _add_completed_activity(test_db_session, execution, "retained")

        response = await auth_client.get(
            f"/api/v1/executions/{execution.id}/retry_from_failure_preview",
            params=[("retry_point_ids", "branch_a"), ("retry_point_ids", "branch_b")],
        )

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["eligible_point_ids"] == ["branch_a", "branch_b"]
        assert data["step_count_by_eligible_point"] == {"branch_a": 3, "branch_b": 3}
        assert data["total_step_count"] == 4
        assert data["retained_result_count"] == 1

    async def test_preview_rejects_non_retryable_state(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        execution.status = ExecutionStatus.COMPLETED
        test_db_session.add(execution)
        await test_db_session.commit()

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is False
        assert "completed" in data["reason"]

    async def test_preview_ignores_later_definition_changes(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """SDP R10: retry is pinned to the retained version; later saves never affect it."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        # Save a NEW version with an upstream change and an inserted node; the execution
        # snapshot stays on the old one, so this must have zero effect on eligibility.
        gate = {"id": "step_1b", "name": "gate", "type": "script_bash", "parameters": {"code": "echo gate"}}
        gate_edges = [
            {"from": "trigger_manual", "to": "step_1"},
            {"from": "step_1", "to": "step_1b"},
            {"from": "step_1b", "to": "step_2"},
            {"from": "step_2", "to": "step_3"},
        ]
        changed = [
            dict(node, parameters={"code": "exit 0"}) if node["id"] == "step_1" else node for node in GRAPH_NODES
        ]
        await _save_new_version(test_db_session, test_workflow, test_user, [changed[0], gate, *changed[1:]], gate_edges)

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True

    async def test_preview_default_selection_auto_includes_sanitized_dependency(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """SDP AC-15/R9a Q4: with the default selection, a sanitized dependency is auto-included, not rejected."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        await _add_completed_activity(test_db_session, execution, "step_1", {"token": "[REDACTED]", "stderr": ""})
        result = await test_db_session.exec(
            select(WorkflowVersion).where(
                WorkflowVersion.workflow_id == test_workflow.id,
                WorkflowVersion.version == test_workflow.current_version,
            )
        )
        version = result.one()
        definition = dict(version.workflow_definition)
        definition["nodes"] = [
            dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.token}"})
            if node.get("id") == "step_2"
            else node
            for node in definition.get("nodes", [])
        ]
        version.workflow_definition = definition
        test_db_session.add(version)
        await test_db_session.commit()

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["eligible_point_ids"] == ["step_1"]
        assert data["auto_included_node_ids"] == ["step_1"]
        assert data["step_count_by_eligible_point"] == {"step_1": 3}
        assert data["sanitized_node_ids"] == []
        assert data["sanitized_replacements"] == {"step_2": ["step_1"]}

    async def test_preview_accepts_explicit_sanitized_replacement(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """Selecting the sanitized replacement retries that path instead of rejecting."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        await _add_completed_activity(test_db_session, execution, "step_1", {"token": "[REDACTED]", "stderr": ""})
        result = await test_db_session.exec(
            select(WorkflowVersion).where(
                WorkflowVersion.workflow_id == test_workflow.id,
                WorkflowVersion.version == test_workflow.current_version,
            )
        )
        version = result.one()
        definition = dict(version.workflow_definition)
        definition["nodes"] = [
            dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.token}"})
            if node.get("id") == "step_2"
            else node
            for node in definition.get("nodes", [])
        ]
        version.workflow_definition = definition
        test_db_session.add(version)
        await test_db_session.commit()

        response = await auth_client.get(
            f"/api/v1/executions/{execution.id}/retry_from_failure_preview",
            params=[("retry_point_ids", "step_1")],
        )

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["eligible_point_ids"] == ["step_1"]
        assert data["auto_included_node_ids"] == []
        assert data["sanitized_replacements"] == {"step_2": ["step_1"]}

    async def test_preview_rejects_failure_under_completed_converge(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _converge_execution(test_db_session, test_workflow, test_user, ActivityStatus.COMPLETED)

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is False
        assert "conv_1" in data["reason"]

    async def test_preview_allows_failure_under_failed_converge(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _converge_execution(test_db_session, test_workflow, test_user, ActivityStatus.FAILED)

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        assert response.json()["eligible"] is True

    async def test_preview_allows_clean_field_despite_marker_elsewhere(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        nodes = [
            dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.status_code}"})
            if node.get("id") == "step_2"
            else node
            for node in GRAPH_NODES
        ]
        await _set_version_definition(test_db_session, test_workflow, nodes)
        execution = await _create_execution(test_db_session, test_workflow, test_user)
        await _add_failed_activity(test_db_session, execution, "step_2")
        await _add_completed_activity(
            test_db_session, execution, "step_1", {"status_code": 200, "password": "[REDACTED]", "stderr": ""}
        )

        response = await auth_client.get(f"/api/v1/executions/{execution.id}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is True
        assert data["sanitized_node_ids"] == []

    async def test_preview_missing_execution_returns_404(self, auth_client: AsyncClient) -> None:
        response = await auth_client.get(f"/api/v1/executions/{uuid.uuid4()}/retry_from_failure_preview")

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert_error_data(
            response,
            error_type="https://api.example.com/errors/resource-not-found",
            title="Execution Not Found",
            detail="The requested execution was not found",
            code="EXECUTION_NOT_FOUND",
            retryable=False,
        )


@pytest.mark.asyncio
class TestRetryExecution:
    """Integration tests for POST /executions/{execution_id}/retry_from_failure."""

    async def test_retry_success(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        test_user: User,
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_201_CREATED
        data = response.json()
        assert data["status"] == "pending"
        assert data["retried_from_execution_id"] == str(execution.id)
        assert_user_reference(data["created_by"], test_user)
        version_result = await test_db_session.exec(
            select(WorkflowVersion.id).where(
                WorkflowVersion.workflow_id == test_workflow.id,
                WorkflowVersion.version == test_workflow.current_version,
            )
        )
        assert data["workflow_version_id"] == str(version_result.one())

        mock_temporal_service.start_workflow.assert_called_once()
        _, kwargs = mock_temporal_service.start_workflow.call_args
        assert kwargs["workflow_metadata"]["retry"]["retry_from_execution_id"] == str(execution.id)
        assert kwargs["workflow_metadata"]["retry"]["eligible_point_ids"] == ["step_2"]

    async def test_retry_without_overrides_requires_only_execution_run(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        auth_as: Callable[[User], None],
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """A run-only user can retry when they do not override workflow inputs."""
        run_only_user = await _make_execution_user(test_db_session, user_factory)
        execution = await _eligible_execution(test_db_session, test_workflow, run_only_user)
        auth_as(run_only_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_201_CREATED
        mock_temporal_service.start_workflow.assert_called_once()

    async def test_retry_input_overrides_require_workflow_update_permission(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        auth_as: Callable[[User], None],
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """A run-only user cannot override inputs or create a retry execution."""
        run_only_user = await _make_execution_user(test_db_session, user_factory)
        execution = await _eligible_execution(test_db_session, test_workflow, run_only_user)
        auth_as(run_only_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"], "input_parameter_overrides": {"step_2": {"code": "exit 0"}}},
        )

        assert response.status_code == status.HTTP_403_FORBIDDEN
        assert response.json()["detail"] == "Not authorized to perform update on workflow"
        mock_temporal_service.start_workflow.assert_not_called()
        retries = await test_db_session.exec(
            select(Execution).where(Execution.retried_from_execution_id == execution.id)
        )
        assert retries.first() is None

    async def test_workflow_editor_can_override_inputs_for_retry_only(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        auth_as: Callable[[User], None],
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """AC-14: workflow editors can override existing inputs for this retry without saving the definition."""
        project_name = (
            await test_db_session.exec(select(Project.name).where(Project.id == test_workflow.project_id))
        ).one()
        # This role grants execution:run and workflow:update only; it has no step permission.
        editor = await _make_execution_user(
            test_db_session,
            user_factory,
            workflow_update_project=project_name,
        )
        execution = await _eligible_execution(test_db_session, test_workflow, editor)
        snapshot_result = await test_db_session.exec(
            select(WorkflowVersion).where(WorkflowVersion.id == execution.workflow_version_id)
        )
        snapshot = snapshot_result.one()
        original_definition = copy.deepcopy(snapshot.workflow_definition)
        override = {"step_2": {"code": "echo retry-only"}}
        auth_as(editor)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"], "input_parameter_overrides": override},
        )

        assert response.status_code == status.HTTP_201_CREATED
        assert response.json()["workflow_version_id"] == str(execution.workflow_version_id)
        mock_temporal_service.start_workflow.assert_called_once()
        _, kwargs = mock_temporal_service.start_workflow.call_args
        assert kwargs["workflow_metadata"]["retry"]["input_parameter_overrides"] == override
        assert kwargs["workflow_def"] == original_definition

        await test_db_session.refresh(test_workflow)
        await test_db_session.refresh(snapshot)
        assert test_workflow.current_version == 1
        assert snapshot.workflow_definition == original_definition
        versions = await test_db_session.exec(
            select(WorkflowVersion).where(WorkflowVersion.workflow_id == test_workflow.id)
        )
        assert len(versions.all()) == 1

    async def test_retry_credential_override_requires_credential_use(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        user_factory: Callable[..., Awaitable[User]],
        auth_as: Callable[[User], None],
        test_user: User,
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """Swapping credential_id on retry requires credential:use, same as saving a workflow."""
        project_name = (
            await test_db_session.exec(select(Project.name).where(Project.id == test_workflow.project_id))
        ).one()
        low = await _create_project_credential(
            test_db_session,
            project_id=test_workflow.project_id,
            created_by=test_user.id,
            name_prefix="low",
        )
        high = await _create_project_credential(
            test_db_session,
            project_id=test_workflow.project_id,
            created_by=test_user.id,
            name_prefix="high",
        )
        editor_without_use = await _make_execution_user(
            test_db_session,
            user_factory,
            workflow_update_project=project_name,
        )
        execution = await _eligible_http_execution(
            test_db_session, test_workflow, editor_without_use, credential_id=low.id
        )
        auth_as(editor_without_use)

        denied = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={
                "retry_point_ids": ["step_2"],
                "input_parameter_overrides": {
                    "step_2": {
                        "credential_id": str(high.id),
                        "url": "http://example.invalid/ok",
                    }
                },
            },
        )

        assert denied.status_code == status.HTTP_403_FORBIDDEN
        assert denied.json()["detail"] == "Not authorized to use one or more credentials in this workflow"
        mock_temporal_service.start_workflow.assert_not_called()

        editor_with_use = await _make_execution_user(
            test_db_session,
            user_factory,
            workflow_update_project=project_name,
            credential_use_project=project_name,
        )
        auth_as(editor_with_use)
        allowed = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={
                "retry_point_ids": ["step_2"],
                "input_parameter_overrides": {"step_2": {"credential_id": str(high.id)}},
            },
        )
        assert allowed.status_code == status.HTTP_201_CREATED
        mock_temporal_service.start_workflow.assert_called_once()

    async def test_retry_uses_retained_version_not_current(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        test_user: User,
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """SDP R10: retry runs the version retained from the original run, never a later save."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        original_version_id = execution.workflow_version_id
        changed = [
            dict(node, parameters={"code": "exit 0"}) if node["id"] == "step_1" else node for node in GRAPH_NODES
        ]
        await _save_new_version(test_db_session, test_workflow, test_user, changed)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_201_CREATED
        data = response.json()
        assert data["workflow_version_id"] == str(original_version_id)

        mock_temporal_service.start_workflow.assert_called_once()
        _, kwargs = mock_temporal_service.start_workflow.call_args
        retryed_step_1 = next(node for node in kwargs["workflow_def"]["nodes"] if node["id"] == "step_1")
        assert retryed_step_1["parameters"]["code"] == "echo hi"

    async def test_retry_rejected_state_returns_409(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        execution.status = ExecutionStatus.RUNNING
        test_db_session.add(execution)
        await test_db_session.commit()

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_409_CONFLICT
        data = response.json()
        assert_error_data(
            response,
            error_type="https://api.example.com/errors/resource-conflict",
            title="Execution Not Retryable From Failure",
            detail=data["detail"],
            code="EXECUTION_NOT_RETRYABLE_FROM_FAILURE",
            retryable=False,
        )

    async def test_retry_missing_execution_returns_404(self, auth_client: AsyncClient) -> None:
        response = await auth_client.post(
            f"/api/v1/executions/{uuid.uuid4()}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_404_NOT_FOUND

    async def test_retry_carries_input_parameter_overrides_to_temporal(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        test_user: User,
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """SDP AC-14/R10c: validated overrides reach the engine; plain retries carry none."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"], "input_parameter_overrides": {"step_2": {"code": "echo fixed"}}},
        )

        assert response.status_code == status.HTTP_201_CREATED
        mock_temporal_service.start_workflow.assert_called_once()
        _, kwargs = mock_temporal_service.start_workflow.call_args
        retry_ctx = kwargs["workflow_metadata"]["retry"]
        assert retry_ctx["eligible_point_ids"] == ["step_2"]
        assert retry_ctx["input_parameter_overrides"] == {"step_2": {"code": "echo fixed"}}
        # The definition itself is untouched: the retry still runs the retained nodes.
        restarted_step_2 = next(n for n in kwargs["workflow_def"]["nodes"] if n["id"] == "step_2")
        assert restarted_step_2["parameters"]["code"] == "exit 1"

    async def test_retry_rejects_override_with_unknown_parameter_returns_409(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """AC-14: input keys must not change, so an unknown key is rejected, not silently added."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"], "input_parameter_overrides": {"step_2": {"nope": "x"}}},
        )

        assert response.status_code == status.HTTP_409_CONFLICT
        data = response.json()
        assert data["code"] == "EXECUTION_NOT_RETRYABLE_FROM_FAILURE"
        assert "nope" in data["detail"]

    async def test_retry_without_overrides_sends_empty_override_map(
        self,
        auth_client: AsyncClient,
        test_db_session: AsyncSession,
        test_user: User,
        test_workflow: Workflow,
        mock_temporal_service: Mock,
    ) -> None:
        """The key is always present so the engine does not need a None branch."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_201_CREATED
        _, kwargs = mock_temporal_service.start_workflow.call_args
        assert kwargs["workflow_metadata"]["retry"]["input_parameter_overrides"] == {}

    async def test_retry_rejects_unknown_failure_point_returns_409(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """The retry endpoint re-validates an explicit selection before creating a run."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_3"]},
        )

        assert response.status_code == status.HTTP_409_CONFLICT
        data = response.json()
        assert data["code"] == "EXECUTION_NOT_RETRYABLE_FROM_FAILURE"
        assert "step_3" in data["detail"]

    async def test_retry_rejects_explicit_selection_downstream_of_sanitized_returns_409(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """SDP AC-15/R9a explicit path: naming a point downstream of a sanitized step rejects.

        The default selection auto-includes the sanitized step instead (covered by
        test_preview_default_selection_auto_includes_sanitized_dependency), so this explicit
        rejection can only be exercised through the retry endpoint.
        """
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)
        await _add_completed_activity(test_db_session, execution, "step_1", {"token": "[REDACTED]", "stderr": ""})
        result = await test_db_session.exec(
            select(WorkflowVersion).where(
                WorkflowVersion.workflow_id == test_workflow.id,
                WorkflowVersion.version == test_workflow.current_version,
            )
        )
        version = result.one()
        definition = dict(version.workflow_definition)
        definition["nodes"] = [
            dict(node, parameters={**node.get("parameters", {}), "input_ref": "${step_1.token}"})
            if node.get("id") == "step_2"
            else node
            for node in definition.get("nodes", [])
        ]
        version.workflow_definition = definition
        test_db_session.add(version)
        await test_db_session.commit()

        response = await auth_client.post(
            f"/api/v1/executions/{execution.id}/retry_from_failure",
            json={"retry_point_ids": ["step_2"]},
        )

        assert response.status_code == status.HTTP_409_CONFLICT
        data = response.json()
        assert data["code"] == "EXECUTION_NOT_RETRYABLE_FROM_FAILURE"
        assert "step_1" in data["detail"]

    async def test_preview_rejects_unknown_explicit_retry_point(
        self, auth_client: AsyncClient, test_db_session: AsyncSession, test_user: User, test_workflow: Workflow
    ) -> None:
        """An explicit preview selection is validated against the source execution's failures."""
        execution = await _eligible_execution(test_db_session, test_workflow, test_user)

        response = await auth_client.get(
            f"/api/v1/executions/{execution.id}/retry_from_failure_preview",
            params={"retry_point_ids": "step_3"},
        )

        assert response.status_code == status.HTTP_200_OK
        data = response.json()
        assert data["eligible"] is False
        assert data["eligible_point_ids"] == ["step_3"]
        assert "step_3" in data["reason"]

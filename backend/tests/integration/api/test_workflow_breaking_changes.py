"""Integration tests for SubWorkflow breaking changes detection API."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import uuid4

import pytest

from syntara.workflows.models import Workflow

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from httpx import AsyncClient
    from sqlmodel.ext.asyncio.session import AsyncSession

    from syntara.core.models import User


async def _create_and_publish_version_with_output_schema(
    jwt_client: AsyncClient,
    project_id: str,
    properties: dict[str, Any],
    required: list[str] | None = None,
) -> tuple[str, int]:
    """Create and publish a workflow version with output_schema."""
    workflow_name = f"child-contract-{uuid4().hex[:8]}"
    definition: dict[str, Any] = {
        "schema_version": "2.0.0",
        "name": workflow_name,
        "triggers": [
            {
                "id": "subworkflow_trigger",
                "type": "subworkflow_trigger",
                "parameters": {
                    "output_mapping": dict.fromkeys(required or [], "${produce.stdout}"),
                    "output_schema": {
                        "type": "object",
                        "properties": properties,
                        **({"required": required} if required else {}),
                    },
                },
            }
        ],
        "nodes": [
            {
                "id": "produce",
                "type": "script",
                "parameters": {"language": "bash", "code": "echo output"},
            }
        ],
        "edges": [{"from": "subworkflow_trigger", "to": "produce"}],
    }

    response = await jwt_client.post(
        "/api/v1/workflows",
        json={"name": workflow_name, "project_id": project_id, "workflow_definition": definition},
    )
    assert response.status_code == 201
    workflow_id = str(response.json()["id"])
    version = 1

    response = await jwt_client.post(f"/api/v1/workflows/{workflow_id}/versions/{version}/publish", json={})
    assert response.status_code == 200

    return workflow_id, version


async def _create_unpublished_workflow(jwt_client: AsyncClient, project_id: str) -> str:
    """Create a draft workflow without publishing it."""
    workflow_name = f"unpublished-child-{uuid4().hex[:8]}"
    response = await jwt_client.post(
        "/api/v1/workflows",
        json={
            "name": workflow_name,
            "project_id": project_id,
            "workflow_definition": {
                "schema_version": "2.0.0",
                "name": workflow_name,
                "triggers": [{"id": "start", "type": "manual_trigger", "parameters": {}}],
                "nodes": [],
                "edges": [],
            },
        },
    )
    assert response.status_code == 201
    return str(response.json()["id"])


class TestCheckBreakingChanges:
    """Test the check-breaking-changes endpoint."""

    @pytest.mark.asyncio
    async def test_no_breaking_changes_when_no_published_version(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """A candidate has no breaking changes when the workflow has no published version."""
        # Compare a candidate definition before publishing its first version.
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {
                            "type": "object",
                            "properties": {
                                "artifact_url": {"type": "string"},
                            },
                        },
                    },
                }
            ],
            "nodes": [],
            "edges": [{"from": "parent_start", "to": "invoke_child"}],
        }

        # Check breaking changes
        workflow_id = await _create_unpublished_workflow(jwt_client, str(test_workflow.project_id))
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": definition},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["has_breaking_changes"] is False
        assert len(data["triggers"]) == 0

    @pytest.mark.asyncio
    async def test_rejects_malformed_trigger_collection(self, jwt_client: AsyncClient, test_workflow: Workflow) -> None:
        workflow_id = await _create_unpublished_workflow(jwt_client, str(test_workflow.project_id))
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": {"schema_version": "2.0.0", "triggers": None, "nodes": [], "edges": []}},
        )

        assert response.status_code == 422

    @pytest.mark.asyncio
    async def test_detects_removed_output(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """Detect when an output field is removed."""
        # Create and publish a version with output_schema
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            jwt_client,
            str(test_workflow.project_id),
            {
                "artifact_url": {"type": "string"},
                "build_id": {"type": "number"},
                "deployment_status": {"type": "string"},
            },
            required=["artifact_url"],
        )

        # Compare the candidate definition with the published contract.
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {
                            "type": "object",
                            "properties": {
                                "artifact_url": {"type": "string"},
                                # build_id removed
                                "deployment_status": {"type": "string"},
                            },
                            "required": ["artifact_url"],
                        },
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }

        # Check breaking changes
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": definition},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["has_breaking_changes"] is True
        assert len(data["triggers"]) == 1

        trigger_changes = data["triggers"][0]
        assert trigger_changes["trigger_id"] == "subworkflow_trigger"
        assert len(trigger_changes["changes"]) == 1

        change = trigger_changes["changes"][0]
        assert change["change_type"] == "removed_output"
        assert change["field_path"] == "build_id"

    @pytest.mark.asyncio
    async def test_detects_type_change(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """Detect when a field's type changes."""
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            jwt_client,
            str(test_workflow.project_id),
            {
                "artifact_url": {"type": "string"},
                "build_id": {"type": "number"},
                "deployment_status": {"type": "string"},
            },
            required=["artifact_url"],
        )

        # Compare the candidate definition with the published contract.
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {
                            "type": "object",
                            "properties": {
                                "artifact_url": {"type": "string"},
                                "build_id": {"type": "number"},
                                "deployment_status": {"type": "object"},  # Changed from string
                            },
                            "required": ["artifact_url"],
                        },
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }

        # Check breaking changes
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": definition},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["has_breaking_changes"] is True

        change = data["triggers"][0]["changes"][0]
        assert change["change_type"] == "type_change"
        assert change["field_path"] == "deployment_status"
        assert change["old_type"] == "string"
        assert change["new_type"] == "object"

    @pytest.mark.asyncio
    async def test_detects_new_required_output(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """Detect when a new required field is added."""
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            jwt_client,
            str(test_workflow.project_id),
            {
                "artifact_url": {"type": "string"},
                "build_id": {"type": "number"},
                "deployment_status": {"type": "string"},
            },
            required=["artifact_url"],
        )

        # Compare the candidate definition with the published contract.
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {
                            "type": "object",
                            "properties": {
                                "artifact_url": {"type": "string"},
                                "build_id": {"type": "number"},
                                "deployment_status": {"type": "string"},
                                "new_required_field": {"type": "string"},  # New field
                            },
                            "required": ["artifact_url", "new_required_field"],  # Now required
                        },
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }

        # Check breaking changes
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": definition},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["has_breaking_changes"] is True

        change = data["triggers"][0]["changes"][0]
        assert change["change_type"] == "new_required_output"
        assert change["field_path"] == "new_required_field"

    @pytest.mark.asyncio
    async def test_no_breaking_changes_for_optional_field_addition(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """Adding a new optional field is not a breaking change."""
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            jwt_client,
            str(test_workflow.project_id),
            {
                "artifact_url": {"type": "string"},
                "build_id": {"type": "number"},
                "deployment_status": {"type": "string"},
            },
            required=["artifact_url"],
        )

        # Compare the candidate definition with the published contract.
        definition: dict[str, Any] = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {
                            "type": "object",
                            "properties": {
                                "artifact_url": {"type": "string"},
                                "build_id": {"type": "number"},
                                "deployment_status": {"type": "string"},
                                "new_optional_field": {"type": "string"},  # New optional field
                            },
                            "required": ["artifact_url"],
                        },
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }

        # Check breaking changes
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": definition},
        )

        assert response.status_code == 200
        data = response.json()
        assert data["has_breaking_changes"] is False
        assert len(data["triggers"]) == 0

    @pytest.mark.asyncio
    async def test_404_when_workflow_not_found(self, jwt_client: AsyncClient) -> None:
        """Return 404 when workflow does not exist."""
        response = await jwt_client.post(
            f"/api/v1/workflows/{uuid4()}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": {"schema_version": "2.0.0", "triggers": [], "nodes": [], "edges": []}},
        )
        assert response.status_code == 404

    @pytest.mark.asyncio
    @pytest.mark.asyncio
    async def test_lists_published_parent_references(
        self,
        jwt_client: AsyncClient,
        test_workflow: Workflow,
    ) -> None:
        """The output contract review identifies published parents that will use the next child version."""
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            jwt_client,
            str(test_workflow.project_id),
            {"artifact_url": {"type": "string"}, "build_id": {"type": "number"}},
        )
        parent_definition = {
            "schema_version": "2.0.0",
            "name": "Parent referencing child",
            "triggers": [{"id": "parent_start", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "invoke_child",
                    "type": "sub_workflow",
                    "name": "Invoke child",
                    "parameters": {
                        "workflow_id": workflow_id,
                        "trigger_node_id": "subworkflow_trigger",
                        "input_mapping": {},
                    },
                }
            ],
            "edges": [{"from": "parent_start", "to": "invoke_child"}],
        }
        parent_response = await jwt_client.post(
            "/api/v1/workflows",
            json={
                "name": "Parent referencing child",
                "project_id": str(test_workflow.project_id),
                "workflow_definition": parent_definition,
            },
        )
        assert parent_response.status_code == 201
        parent = parent_response.json()
        publish_response = await jwt_client.post(f"/api/v1/workflows/{parent['id']}/versions/1/publish", json={})
        assert publish_response.status_code == 200

        changed_definition = {
            "schema_version": "2.0.0",
            "name": "Child",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {"type": "object", "properties": {"artifact_url": {"type": "string"}}}
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }
        response = await jwt_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": changed_definition},
        )

        assert response.status_code == 200
        result = response.json()
        assert result["has_breaking_changes"] is True
        assert len(result["parent_workflows"]) == 1
        reference = result["parent_workflows"][0]
        assert reference["workflow_id"] == parent["id"]
        assert reference["workflow_name"] == parent["name"]
        assert reference["step_name"] == "Invoke child"
        assert "child_version_id" not in reference

    @pytest.mark.asyncio
    async def test_output_contract_review_lists_only_visible_parent_details(
        self,
        admin_client: AsyncClient,
        auth_as: Callable[[User], None],
        test_db_session: AsyncSession,
        test_user: User,
        test_workflow: Workflow,
        user_factory: Callable[..., Awaitable[User]],
    ) -> None:
        """Contract review parent details are scoped to visibility; totals stay in Used-By."""
        from syntara.authz.models import RoleAssignment
        from syntara.authz.models.project import Project
        from syntara.workflows.models import WorkflowVersion

        project_id = test_workflow.project_id
        workflow_id, _ = await _create_and_publish_version_with_output_schema(
            admin_client,
            str(project_id),
            {"artifact_url": {"type": "string"}, "build_id": {"type": "number"}},
        )
        visible_name = f"visible-parent-{uuid4().hex[:8]}"
        visible_definition = {
            "schema_version": "2.0.0",
            "name": visible_name,
            "triggers": [{"id": "parent_start", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "invoke_child",
                    "name": "Invoke child",
                    "type": "sub_workflow",
                    "parameters": {
                        "workflow_id": workflow_id,
                        "trigger_node_id": "subworkflow_trigger",
                        "input_mapping": {},
                    },
                }
            ],
            "edges": [{"from": "parent_start", "to": "invoke_child"}],
        }
        visible_response = await admin_client.post(
            "/api/v1/workflows",
            json={"name": visible_name, "project_id": str(project_id), "workflow_definition": visible_definition},
        )
        assert visible_response.status_code == 201
        visible_id = visible_response.json()["id"]
        assert (
            await admin_client.post(f"/api/v1/workflows/{visible_id}/versions/1/publish", json={})
        ).status_code == 200

        hidden_project = Project(name=f"hidden-{uuid4().hex[:8]}", created_by=test_user.id)
        test_db_session.add(hidden_project)
        await test_db_session.flush()
        hidden_id = uuid4()
        hidden_name = f"hidden-parent-{uuid4().hex[:8]}"
        test_db_session.add(
            Workflow(id=hidden_id, name=hidden_name, created_by=test_user.id, project_id=hidden_project.id)
        )
        await test_db_session.flush()
        hidden_version_id = uuid4()
        test_db_session.add(
            WorkflowVersion(
                id=hidden_version_id,
                workflow_id=hidden_id,
                version=1,
                schema_version="2.0.0",
                workflow_definition={
                    **visible_definition,
                    "name": hidden_name,
                },
                created_by=test_user.id,
            )
        )
        await test_db_session.flush()
        hidden_parent = await test_db_session.get(Workflow, hidden_id)
        assert hidden_parent is not None
        hidden_parent.is_enabled = True
        hidden_parent.published_version_id = hidden_version_id
        await test_db_session.commit()

        scoped = await user_factory(username=f"scoped-{uuid4().hex[:6]}", email=f"scoped-{uuid4().hex[:6]}@example.com")
        test_db_session.add(RoleAssignment(principal_id=scoped.id, project_id=project_id, role_name="project-user"))
        await test_db_session.commit()
        auth_as(scoped)

        candidate = {
            "schema_version": "2.0.0",
            "triggers": [
                {
                    "id": "subworkflow_trigger",
                    "type": "subworkflow_trigger",
                    "parameters": {
                        "output_schema": {"type": "object", "properties": {"artifact_url": {"type": "string"}}}
                    },
                }
            ],
            "nodes": [],
            "edges": [],
        }
        response = await admin_client.post(
            f"/api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes",
            json={"workflow_definition": candidate},
        )

        assert response.status_code == 200
        parent_references = response.json()["parent_workflows"]
        assert [reference["workflow_id"] for reference in parent_references] == [visible_id]
        assert parent_references[0]["workflow_name"] == visible_name
        assert str(hidden_id) not in response.text
        assert hidden_name not in response.text

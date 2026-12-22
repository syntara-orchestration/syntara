"""Integration tests for project-scoped, published Sub-workflow references."""

from collections.abc import Mapping
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.authz.engine import AuthzResult, clear_authz_cache
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models.project import Project
from syntara.core.models import User
from syntara.service_accounts.models.service_account import ServiceAccount
from syntara.workflows.exceptions import WorkflowNotPublishedError, WorkflowPublishValidationError
from syntara.workflows.models import Workflow
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationResult, ValidationSeverity
from syntara.workflows.models.workflow import WorkflowCreate
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.services.workflow_service import WorkflowService
from syntara.workflows.validators import validate_subworkflow_project_references


def _definition_with_subworkflow(
    child_workflow_id: UUID | None,
    *,
    trigger_node_id: str = "child_entry",
    input_mapping: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a valid-shaped definition containing one selected child workflow."""
    return {
        "schema_version": "2.0.0",
        "name": "parent-workflow",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "call_child",
                "name": "Call child",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(child_workflow_id) if child_workflow_id is not None else "",
                    "trigger_node_id": trigger_node_id,
                    "input_mapping": input_mapping or {},
                },
            }
        ],
        "edges": [{"from": "manual", "to": "call_child"}],
    }


def _definition_without_subworkflow() -> dict[str, Any]:
    """Build a valid definition for creating a parent before adding a child call."""
    return {
        "schema_version": "2.0.0",
        "name": "parent-workflow",
        "triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "script",
                "name": "Script",
                "type": "script",
                "parameters": {"language": "python", "code": "pass"},
            }
        ],
        "edges": [{"from": "manual", "to": "script"}],
    }


def _definition_with_subworkflow_output_references(
    child_workflow_id: UUID,
    references: list[str],
) -> dict[str, Any]:
    """Build a parent definition whose downstream condition uses child outputs."""
    definition = _definition_with_subworkflow(child_workflow_id)
    definition["nodes"].append(
        {
            "id": "consume_output",
            "name": "Consume child output",
            "type": "condition",
            "parameters": {"condition": " and ".join(f"${{{reference}}}" for reference in references)},
        }
    )
    definition["edges"].append({"from": "call_child", "to": "consume_output"})
    return definition


def _definition_with_dependencies(
    entry_trigger_id: str,
    references: list[tuple[str, UUID, str]],
    *,
    additional_trigger_ids: list[str] | None = None,
) -> dict[str, Any]:
    trigger_ids = [entry_trigger_id, *(additional_trigger_ids or [])]
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": trigger_id, "type": "subworkflow_trigger", "parameters": {}} for trigger_id in trigger_ids],
        "nodes": [
            {
                "id": node_id,
                "type": "sub_workflow",
                "parameters": {"workflow_id": str(child_id), "trigger_node_id": child_trigger_id},
            }
            for node_id, child_id, child_trigger_id in references
        ],
        "edges": [{"from": entry_trigger_id, "to": node_id} for node_id, _, _ in references],
    }


async def _replace_published_definition(
    session: AsyncSession,
    workflow: Workflow,
    definition: dict[str, Any],
) -> None:
    assert workflow.published_version_id is not None
    version = await session.get(WorkflowVersion, workflow.published_version_id)
    assert version is not None
    version.workflow_definition = definition
    await session.flush()


async def _create_child_workflow(
    session: AsyncSession,
    user: User,
    project_id: UUID,
    *,
    published: bool = True,
    trigger_node_id: str = "child_entry",
    trigger_type: str = "subworkflow_trigger",
    input_schema: dict[str, Any] | None = None,
    output_schema: dict[str, Any] | None = None,
    additional_triggers: list[dict[str, Any]] | None = None,
) -> Workflow:
    child = Workflow(
        name=f"child-{uuid4().hex[:8]}",
        created_by=user.id,
        project_id=project_id,
        current_version=1,
        is_enabled=False,
    )
    session.add(child)
    await session.flush()

    if published:
        trigger_parameters = {}
        if input_schema is not None:
            trigger_parameters["input_schema"] = input_schema
        if output_schema is not None:
            trigger_parameters["output_schema"] = output_schema
        triggers = [{"id": trigger_node_id, "type": trigger_type, "parameters": trigger_parameters}]
        triggers.extend(additional_triggers or [])
        version = WorkflowVersion(
            workflow_id=child.id,
            version=1,
            schema_version="2.0.0",
            workflow_definition={
                "schema_version": "2.0.0",
                "name": child.name,
                "triggers": triggers,
                "nodes": [],
                "edges": [],
            },
            created_by=user.id,
        )
        session.add(version)
        await session.flush()
        child.published_version_id = version.id
        child.is_enabled = True
        await session.flush()

    return child


def _valid_workflow_validator() -> MagicMock:
    validator = MagicMock()
    validator.collect_findings.return_value = ValidationResult(
        is_valid=True,
        error_count=0,
        warning_count=0,
        findings=[],
    )
    # Reconciliation: create/create-version now also await collect_execution_target_findings
    # (devel) alongside the feature's _validate_project_workflow_references. Expose it as an
    # async no-op so the awaited call returns an awaitable, not a bare MagicMock.
    validator.collect_execution_target_findings = AsyncMock(return_value=[])
    return validator


@pytest.mark.asyncio
async def test_subworkflow_reference_in_same_project_passes_validation(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(test_db_session, test_user, test_project_id)

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow(child.id),
        test_project_id,
    )

    assert findings == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source_expression", "expected_detail"),
    [
        ("${removed_step.stdout}", "references unknown step 'removed_step'"),
        (
            "${build.removed_output}",
            "references unavailable child output 'removed_output' on step 'build'",
        ),
    ],
)
async def test_stale_subworkflow_output_mapping_source_fails_save_and_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
    source_expression: str,
    expected_detail: str,
) -> None:
    workflow_definition = {
        "schema_version": "2.1.0",
        "name": "stale-output-mapping",
        "triggers": [
            {
                "id": "child_entry",
                "type": "subworkflow_trigger",
                "parameters": {
                    "output_schema": {
                        "type": "object",
                        "properties": {"release_url": {"type": "string"}},
                    },
                    "output_mapping": {"release_url": source_expression},
                },
            }
        ],
        "nodes": [
            {
                "id": "build",
                "name": "Build",
                "type": "script_python",
                "parameters": {"code": "print('build')"},
            }
        ],
        "edges": [{"from": "child_entry", "to": "build"}],
    }
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch("syntara.workflows.services.workflow_service.WebhookTriggerService") as webhook_service,
    ):
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        workflow, version, validation_result = await service.create_workflow(
            name=f"stale-output-mapping-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=workflow_definition,
            project_id=test_project_id,
        )

        assert workflow.has_validation_issues is True
        assert validation_result.error_count == 1
        mapping_findings = [
            finding
            for finding in validation_result.findings
            if finding.field_path == "parameters.output_mapping.release_url"
            and finding.severity == ValidationSeverity.error
        ]
        assert len(mapping_findings) == 1
        assert expected_detail in mapping_findings[0].message

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=workflow.id, version=version.version)

    assert exc_info.value.validation_result.error_count == 1
    publish_mapping_findings = [
        finding
        for finding in exc_info.value.validation_result.findings
        if finding.field_path == "parameters.output_mapping.release_url"
        and finding.severity == ValidationSeverity.error
    ]
    assert len(publish_mapping_findings) == 1
    assert expected_detail in publish_mapping_findings[0].message


@pytest.mark.asyncio
async def test_missing_child_workflow_reference_returns_error_finding(
    test_db_session: AsyncSession,
    test_project_id: UUID,
) -> None:
    missing_child_id = uuid4()

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow(missing_child_id),
        test_project_id,
    )

    assert len(findings) == 1
    finding = findings[0]
    assert finding.severity == ValidationSeverity.error
    assert finding.category == ValidationCategory.invalid_reference
    assert finding.node_id == "call_child"
    assert finding.field_path == "parameters.workflow_id"
    assert finding.message == "The selected child workflow is no longer available."


@pytest.mark.asyncio
async def test_direct_self_reference_is_a_cycle_finding(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry")
    definition = _definition_with_dependencies("entry", [("call_self", workflow.id, "entry")])

    findings = await validate_subworkflow_project_references(
        test_db_session,
        definition,
        test_project_id,
        workflow_id=workflow.id,
    )

    cycle_findings = [finding for finding in findings if "dependency cycle" in finding.message.lower()]
    assert len(cycle_findings) == 1
    assert cycle_findings[0].severity == ValidationSeverity.error
    assert cycle_findings[0].node_id == "call_self"
    assert cycle_findings[0].field_path == "parameters.workflow_id"


@pytest.mark.asyncio
async def test_transitive_cycle_is_detected_through_the_selected_child_trigger(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow_a = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_a")
    workflow_b = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_b")
    await _replace_published_definition(
        test_db_session,
        workflow_b,
        _definition_with_dependencies("entry_b", [("call_a", workflow_a.id, "entry_a")]),
    )
    definition_a = _definition_with_dependencies("entry_a", [("call_b", workflow_b.id, "entry_b")])
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
    ):
        version, validation_result = await service.create_workflow_version(
            workflow_a,
            definition_a,
            "Add a cyclic child dependency",
        )

        cycle_findings = [
            finding for finding in validation_result.findings if "dependency cycle" in finding.message.lower()
        ]
        assert version is not None
        assert len(cycle_findings) == 1
        assert cycle_findings[0].severity == ValidationSeverity.error
        assert cycle_findings[0].node_id == "call_a"
        assert "entry_a" in cycle_findings[0].message
        assert "entry_b" in cycle_findings[0].message

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=workflow_a.id, version=version.version)

    assert any("dependency cycle" in finding.message.lower() for finding in exc_info.value.validation_result.findings)


@pytest.mark.asyncio
async def test_shared_child_workflow_does_not_create_a_cycle(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow_a = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_a")
    workflow_b = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_b")
    workflow_c = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_c")
    await _replace_published_definition(
        test_db_session,
        workflow_b,
        _definition_with_dependencies("entry_b", [("call_c", workflow_c.id, "entry_c")]),
    )
    definition_a = _definition_with_dependencies(
        "entry_a",
        [("call_b", workflow_b.id, "entry_b"), ("call_c", workflow_c.id, "entry_c")],
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        definition_a,
        test_project_id,
        workflow_id=workflow_a.id,
    )

    assert not [finding for finding in findings if "dependency cycle" in finding.message.lower()]


@pytest.mark.asyncio
async def test_diamond_dependency_graph_is_not_misclassified_as_a_cycle(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Two independent branches may converge on one published child workflow."""
    workflow_a = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_a")
    workflow_b = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_b")
    workflow_c = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_c")
    workflow_d = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_d")
    await _replace_published_definition(
        test_db_session,
        workflow_b,
        _definition_with_dependencies("entry_b", [("call_d_from_b", workflow_d.id, "entry_d")]),
    )
    await _replace_published_definition(
        test_db_session,
        workflow_c,
        _definition_with_dependencies("entry_c", [("call_d_from_c", workflow_d.id, "entry_d")]),
    )
    definition_a = _definition_with_dependencies(
        "entry_a",
        [("call_b", workflow_b.id, "entry_b"), ("call_c", workflow_c.id, "entry_c")],
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        definition_a,
        test_project_id,
        workflow_id=workflow_a.id,
    )

    assert not [finding for finding in findings if "dependency cycle" in finding.message.lower()]


@pytest.mark.asyncio
async def test_cycle_check_ignores_an_unreachable_child_trigger_branch(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow_a = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        trigger_node_id="entry_a",
        additional_triggers=[{"id": "alternate_a", "type": "subworkflow_trigger", "parameters": {}}],
    )
    workflow_b = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_b")
    await _replace_published_definition(
        test_db_session,
        workflow_b,
        _definition_with_dependencies("entry_b", [("call_a", workflow_a.id, "alternate_a")]),
    )
    definition_a = _definition_with_dependencies(
        "entry_a",
        [("call_b", workflow_b.id, "entry_b")],
        additional_trigger_ids=["alternate_a"],
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        definition_a,
        test_project_id,
        workflow_id=workflow_a.id,
    )

    assert not [finding for finding in findings if "dependency cycle" in finding.message.lower()]


@pytest.mark.asyncio
async def test_cross_project_subworkflow_reference_returns_error_finding(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    other_project = Project(name=f"other-project-{uuid4().hex[:8]}")
    test_db_session.add(other_project)
    await test_db_session.flush()
    child = await _create_child_workflow(test_db_session, test_user, other_project.id)

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow(child.id),
        test_project_id,
    )

    assert len(findings) == 1
    finding = findings[0]
    assert finding.severity == "error"
    assert finding.category == ValidationCategory.invalid_reference
    assert finding.node_id == "call_child"
    assert finding.field_path == "parameters.workflow_id"
    assert "same Project" in finding.message


@pytest.mark.asyncio
async def test_incomplete_subworkflow_selection_is_saved_with_validation_findings(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    service = WorkflowService(test_db_session, test_user)
    incomplete_definition = _definition_with_subworkflow(None, trigger_node_id="")
    request = WorkflowCreate.model_validate(
        {
            "name": f"incomplete-parent-{uuid4().hex[:8]}",
            "workflow_definition": incomplete_definition,
            "project_id": test_project_id,
        }
    )
    assert isinstance(request.workflow_definition, dict)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
    ):
        workflow, version, validation_result = await service.create_workflow(
            name=request.name,
            description=None,
            labels={},
            workflow_definition=request.workflow_definition,
            project_id=test_project_id,
        )

    assert version is not None
    assert workflow.has_validation_issues is True
    assert validation_result.error_count == 2
    assert [finding.field_path for finding in validation_result.findings] == [
        "parameters.workflow_id",
        "parameters.trigger_node_id",
    ]


@pytest.mark.asyncio
async def test_cross_project_reference_is_reported_when_saved_and_blocks_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    other_project = Project(name=f"other-project-{uuid4().hex[:8]}")
    test_db_session.add(other_project)
    await test_db_session.flush()
    child = await _create_child_workflow(test_db_session, test_user, other_project.id)
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
    ):
        parent, _initial_version, _initial_validation = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_without_subworkflow(),
            project_id=test_project_id,
        )

        version, validation_result = await service.create_workflow_version(
            parent,
            _definition_with_subworkflow(child.id),
            "Add cross-project sub-workflow reference",
        )

        assert version is not None
        assert parent.has_validation_issues is True
        assert validation_result.error_count == 1
        assert validation_result.findings[0].node_id == "call_child"
        assert validation_result.findings[0].field_path == "parameters.workflow_id"

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=parent.id, version=version.version)

    assert exc_info.value.validation_result.error_count == 1
    assert exc_info.value.validation_result.findings[0].category == ValidationCategory.invalid_reference


@pytest.mark.asyncio
async def test_same_project_reference_can_be_saved_and_published(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        trigger_node_id="primary_entry",
        input_schema={
            "type": "object",
            "properties": {"primary_input": {"type": "string"}},
            "required": ["primary_input"],
        },
        additional_triggers=[
            {
                "id": "selected_entry",
                "type": "subworkflow_trigger",
                "parameters": {
                    "input_schema": {
                        "type": "object",
                        "properties": {"environment": {"type": "string"}},
                        "required": ["environment"],
                    }
                },
            }
        ],
    )
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
    ):
        parent, version, validation_result = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_with_subworkflow(
                child.id,
                trigger_node_id="selected_entry",
                input_mapping={"environment": "staging"},
            ),
            project_id=test_project_id,
        )

        assert parent.has_validation_issues is False
        assert validation_result.error_count == 0

        webhook_service = MagicMock()
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        with patch("syntara.workflows.services.workflow_service.WebhookTriggerService", webhook_service):
            published_workflow, published_version, _warning = await service.publish_workflow_version(
                workflow_id=parent.id,
                version=version.version,
            )

    assert published_workflow.published_version_id == published_version.id
    assert published_workflow.is_enabled is True


@pytest.mark.asyncio
async def test_reference_to_declared_child_output_has_no_finding(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "release": {
                    "type": "object",
                    "properties": {"artifact_url": {"type": "string"}},
                    "additionalProperties": False,
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            ["call_child.outputs.release.artifact_url"],
        ),
        test_project_id,
    )

    assert findings == []


@pytest.mark.asyncio
async def test_declared_nested_output_expression_is_accepted_on_save_and_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "release": {
                    "type": "object",
                    "properties": {"artifact_url": {"type": "string"}},
                    "additionalProperties": False,
                }
            },
        },
    )
    parent_definition = _definition_with_subworkflow(child.id)
    parent_definition["nodes"].append(
        {
            "id": "consume_output",
            "name": "Consume child output",
            "type": "script_python",
            "parameters": {
                "code": 'print("${call_child.outputs.release.artifact_url}")',
            },
        }
    )
    parent_definition["edges"].append({"from": "call_child", "to": "consume_output"})
    parent_definition["schema_version"] = "2.1.0"
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch("syntara.workflows.services.workflow_service.WebhookTriggerService") as webhook_service,
    ):
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        parent, version, validation_result = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=parent_definition,
            project_id=test_project_id,
        )

        assert parent.has_validation_issues is False
        assert validation_result.error_count == 0
        assert validation_result.warning_count == 0

        published_workflow, published_version, _warning = await service.publish_workflow_version(
            workflow_id=parent.id,
            version=version.version,
        )

    assert published_workflow.published_version_id == published_version.id
    assert published_workflow.is_enabled is True


@pytest.mark.asyncio
async def test_declared_output_references_in_script_code_are_validated(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "release": {
                    "type": "object",
                    "properties": {"url": {"type": "string"}},
                    "additionalProperties": False,
                }
            },
        },
    )
    parent_definition = _definition_with_subworkflow(child.id)
    parent_definition["nodes"].append(
        {
            "id": "consume_output",
            "name": "Consume child output in script",
            "type": "script",
            "parameters": {
                "language": "python",
                "code": ('print("${call_child.outputs.release.url}")\nprint("${call_child.outputs.release.tag}")'),
            },
        }
    )
    parent_definition["edges"].append({"from": "call_child", "to": "consume_output"})

    findings = await validate_subworkflow_project_references(test_db_session, parent_definition, test_project_id)

    assert len(findings) == 1
    assert findings[0].severity == ValidationSeverity.error
    assert findings[0].node_id == "call_child"
    assert findings[0].field_path == "outputs.release.tag"


@pytest.mark.asyncio
async def test_undeclared_child_output_references_each_produce_errors(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "still_present": {
                    "type": "object",
                    "properties": {"value": {"type": "string"}},
                    "additionalProperties": False,
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            [
                "call_child.outputs.removed_a.value",
                "call_child.outputs.still_present.value",
                "call_child.outputs.removed_b",
            ],
        ),
        test_project_id,
    )

    assert len(findings) == 2
    assert all(finding.severity == ValidationSeverity.error for finding in findings)
    assert [finding.message for finding in findings] == [
        "Parent references child output 'removed_a.value' which is not declared by the selected Subworkflow Trigger",
        "Parent references child output 'removed_b' which is not declared by the selected Subworkflow Trigger",
    ]
    assert all(finding.node_id == "call_child" for finding in findings)
    assert [finding.field_path for finding in findings] == [
        "outputs.removed_a.value",
        "outputs.removed_b",
    ]


@pytest.mark.asyncio
async def test_undeclared_child_output_error_on_save_blocks_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={"type": "object", "properties": {}},
    )
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch("syntara.workflows.services.workflow_service.WebhookTriggerService") as webhook_service,
    ):
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        parent, version, validation_result = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_with_subworkflow_output_references(
                child.id,
                ["call_child.outputs.removed_step.value"],
            ),
            project_id=test_project_id,
        )

        assert validation_result.error_count == 1
        assert validation_result.warning_count == 0
        assert validation_result.findings[0].message == (
            "Parent references child output 'removed_step.value' which is not declared "
            "by the selected Subworkflow Trigger"
        )

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=parent.id, version=version.version)

    assert exc_info.value.validation_result.error_count == 1
    assert exc_info.value.validation_result.findings[0].field_path == "outputs.removed_step.value"
    assert parent.published_version_id is None


@pytest.mark.asyncio
async def test_nested_dynamic_child_output_paths_follow_declared_schema(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "labels": {
                    "type": "object",
                    "additionalProperties": {"type": "string"},
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            [
                "call_child.outputs.labels.release",
                "call_child.outputs.labels.region",
            ],
        ),
        test_project_id,
    )

    assert findings == []


@pytest.mark.asyncio
async def test_composed_child_output_schema_applies_any_of_and_all_of_constraints(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "payload": {
                    "type": "object",
                    "anyOf": [{"type": "object"}],
                    "allOf": [
                        {
                            "type": "object",
                            "properties": {"declared": {"type": "string"}},
                            "additionalProperties": False,
                        }
                    ],
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            ["call_child.outputs.payload.declared", "call_child.outputs.payload.undeclared"],
        ),
        test_project_id,
    )

    assert len(findings) == 1
    assert findings[0].severity == ValidationSeverity.error
    assert findings[0].field_path == "outputs.payload.undeclared"


@pytest.mark.asyncio
async def test_child_output_validation_uses_selected_trigger_schema(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={"type": "object", "properties": {"selected": {"type": "string"}}},
        additional_triggers=[
            {
                "id": "other_entry",
                "type": "subworkflow_trigger",
                "parameters": {"output_schema": {"type": "object", "properties": {"other": {"type": "string"}}}},
            }
        ],
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            ["call_child.outputs.selected", "call_child.outputs.other"],
        ),
        test_project_id,
    )

    assert len(findings) == 1
    assert findings[0].field_path == "outputs.other"


@pytest.mark.asyncio
async def test_nested_child_output_path_rejects_missing_property_in_closed_object(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "release": {
                    "type": "object",
                    "properties": {"url": {"type": "string"}},
                    "additionalProperties": False,
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            ["call_child.outputs.release.tag"],
        ),
        test_project_id,
    )

    assert len(findings) == 1
    assert findings[0].field_path == "outputs.release.tag"


@pytest.mark.asyncio
async def test_array_child_output_paths_follow_item_schema(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {
                "artifacts": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"url": {"type": "string"}},
                        "additionalProperties": False,
                    },
                }
            },
        },
    )

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow_output_references(
            child.id,
            [
                "call_child.outputs.artifacts.0.url",
                "call_child.outputs.artifacts.0.tag",
                "call_child.outputs.artifacts.url",
            ],
        ),
        test_project_id,
    )

    assert len(findings) == 2
    assert [finding.field_path for finding in findings] == [
        "outputs.artifacts.0.tag",
        "outputs.artifacts.url",
    ]
    assert all(finding.severity == ValidationSeverity.error for finding in findings)


@pytest.mark.asyncio
async def test_missing_required_child_inputs_are_errors_on_save_and_block_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        input_schema={
            "type": "object",
            "properties": {"target_host": {"type": "string"}, "region": {"type": "string"}},
            "required": ["target_host", "region"],
        },
    )
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch("syntara.workflows.services.workflow_service.WebhookTriggerService") as webhook_service,
    ):
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        parent, version, validation_result = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_with_subworkflow(child.id),
            project_id=test_project_id,
        )

        assert parent.has_validation_issues is True
        assert validation_result.error_count == 2
        assert validation_result.warning_count == 0
        assert [finding.field_path for finding in validation_result.findings] == [
            "parameters.input_mapping.target_host",
            "parameters.input_mapping.region",
        ]
        assert [finding.message for finding in validation_result.findings] == [
            "The selected child workflow requires input 'target_host', not provided in input_mapping",
            "The selected child workflow requires input 'region', not provided in input_mapping",
        ]

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=parent.id, version=version.version)

    assert exc_info.value.validation_result.error_count == 2
    assert [finding.field_path for finding in exc_info.value.validation_result.findings] == [
        "parameters.input_mapping.target_host",
        "parameters.input_mapping.region",
    ]


@pytest.mark.asyncio
async def test_builder_validation_reports_child_contract_errors_without_saving_a_version(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Verify returns the same contract blockers as save/publish without writing a version."""
    published_child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        input_schema={
            "type": "object",
            "properties": {"release_tag": {"type": "string"}},
            "required": ["release_tag"],
        },
        output_schema={"type": "object", "properties": {"release_url": {"type": "string"}}},
    )
    unpublished_child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        published=False,
    )
    parent = Workflow(
        name=f"parent-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=test_project_id,
        current_version=1,
        is_enabled=False,
    )
    test_db_session.add(parent)
    await test_db_session.flush()
    versions_before = await test_db_session.exec(
        select(WorkflowVersion.id).where(WorkflowVersion.workflow_id == parent.id)
    )
    assert versions_before.all() == []

    definition = {
        "schema_version": "2.1.0",
        "name": parent.name,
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
                "name": "Deploy",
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
    service = WorkflowService(test_db_session, test_user, opa_client=MagicMock())

    with (
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch(
            "syntara.workflows.services.workflow_service.authorize",
            new_callable=AsyncMock,
            return_value=AuthzResult(
                allowed=True,
                denied=False,
                matched_policy="test-allow-workflow-read",
                denial_reason="",
                denied_by="",
                effective_policies=[],
            ),
        ),
    ):
        validation_result = await service.validate_workflow_for_builder(parent.id, definition)

    assert validation_result.error_count == 3
    assert validation_result.warning_count == 0
    assert {(finding.node_id, finding.field_path) for finding in validation_result.findings} == {
        ("call_missing_input", "parameters.input_mapping.release_tag"),
        ("call_unpublished", "parameters.workflow_id"),
        ("call_stale_output", "outputs.removed_url"),
    }
    versions_after = await test_db_session.exec(
        select(WorkflowVersion.id).where(WorkflowVersion.workflow_id == parent.id)
    )
    assert versions_after.all() == []
    assert parent.current_version == 1
    assert parent.published_version_id is None


@pytest.mark.asyncio
async def test_parent_subworkflow_input_rejects_incompatible_upstream_declared_output(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    producer = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        output_schema={
            "type": "object",
            "properties": {"release": {"type": "object", "properties": {"id": {"type": "string"}}}},
        },
    )
    consumer = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        input_schema={"type": "object", "properties": {"build_id": {"type": "number"}}},
    )
    parent_definition = {
        "schema_version": "2.0.0",
        "name": "typed-parent",
        "triggers": [{"id": "parent_entry", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {
                "id": "invoke_release",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(producer.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {},
                },
            },
            {
                "id": "consume_release",
                "type": "sub_workflow",
                "parameters": {
                    "workflow_id": str(consumer.id),
                    "trigger_node_id": "child_entry",
                    "input_mapping": {"build_id": "${invoke_release.outputs.release.id}"},
                },
            },
        ],
        "edges": [
            {"from": "parent_entry", "to": "invoke_release"},
            {"from": "invoke_release", "to": "consume_release"},
        ],
    }

    findings = await validate_subworkflow_project_references(test_db_session, parent_definition, test_project_id)

    type_findings = [finding for finding in findings if finding.field_path == "parameters.input_mapping.build_id"]
    assert len(type_findings) == 1
    assert type_findings[0].severity == ValidationSeverity.error
    assert type_findings[0].category == ValidationCategory.schema_violation
    assert type_findings[0].node_id == "consume_release"
    assert "source type 'string'" in type_findings[0].message
    assert "expects 'number'" in type_findings[0].message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("child_state", "child_trigger_id", "child_trigger_type", "selected_trigger_id", "expected_field_path"),
    [
        ("unpublished", "child_entry", "subworkflow_trigger", "child_entry", "parameters.workflow_id"),
        ("published", "available_entry", "subworkflow_trigger", "missing_entry", "parameters.trigger_node_id"),
        ("published", "child_entry", "manual_trigger", "child_entry", "parameters.trigger_node_id"),
    ],
)
async def test_unavailable_child_invocation_errors_on_save_and_blocks_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
    child_state: str,
    child_trigger_id: str,
    child_trigger_type: str,
    selected_trigger_id: str,
    expected_field_path: str,
) -> None:
    child = await _create_child_workflow(
        test_db_session,
        test_user,
        test_project_id,
        published=child_state == "published",
        trigger_node_id=child_trigger_id,
        trigger_type=child_trigger_type,
    )
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
        patch("syntara.workflows.services.workflow_service.WebhookTriggerService") as webhook_service,
    ):
        webhook_service.return_value.sync_webhook_triggers = AsyncMock()
        parent, _initial_version, _initial_validation = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_without_subworkflow(),
            project_id=test_project_id,
        )

        version, validation_result = await service.create_workflow_version(
            parent,
            _definition_with_subworkflow(child.id, trigger_node_id=selected_trigger_id),
            "Add unavailable sub-workflow reference",
        )

        assert version is not None
        assert parent.has_validation_issues is True
        assert validation_result.error_count == 1
        assert validation_result.warning_count == 0
        assert validation_result.findings[0].severity == ValidationSeverity.error
        assert validation_result.findings[0].field_path == expected_field_path

        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=parent.id, version=version.version)

    assert exc_info.value.validation_result.error_count == 1
    assert exc_info.value.validation_result.findings[0].field_path == expected_field_path
    assert parent.published_version_id is None


@pytest.mark.asyncio
async def test_invocation_schema_uses_published_version_and_filters_trigger_types(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow = Workflow(
        name=f"invocation-schema-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=test_project_id,
        current_version=2,
        is_enabled=False,
    )
    test_db_session.add(workflow)
    await test_db_session.flush()

    published_definition = {
        "triggers": [
            {"id": "manual", "type": "manual_trigger", "parameters": {}},
            {
                "id": "child_entry",
                "name": "Child Entry",
                "type": "subworkflow_trigger",
                "parameters": {
                    "input_schema": {
                        "type": "object",
                        "properties": {"username": {"type": "string"}},
                        "required": ["username"],
                    }
                },
            },
            {"id": "child_entry_empty", "type": "subworkflow_trigger", "parameters": {}},
        ]
    }
    published_version = WorkflowVersion(
        workflow_id=workflow.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition=published_definition,
        name="Release 1",
        created_by=test_user.id,
    )
    draft_version = WorkflowVersion(
        workflow_id=workflow.id,
        version=2,
        schema_version="2.0.0",
        workflow_definition={
            "triggers": [
                {
                    "id": "draft_only",
                    "name": "Draft Only",
                    "type": "subworkflow_trigger",
                    "parameters": {"input_schema": {"type": "object", "properties": {"draft": {"type": "boolean"}}}},
                }
            ]
        },
        created_by=test_user.id,
    )
    test_db_session.add_all([published_version, draft_version])
    await test_db_session.flush()
    workflow.published_version_id = published_version.id
    workflow.is_enabled = True
    await test_db_session.flush()

    result = await WorkflowService(test_db_session, test_user).get_workflow_invocation_schema(workflow)

    assert result.workflow_id == workflow.id
    assert result.published_version_id == published_version.id
    assert result.published_version == 1
    assert result.published_version_name == "Release 1"
    assert result.published_version_created_at == published_version.created_at
    assert result.is_eligible is True
    assert [trigger.trigger_node_id for trigger in result.triggers] == ["child_entry", "child_entry_empty"]
    assert result.triggers[0].input_schema == {
        "type": "object",
        "properties": {"username": {"type": "string"}},
        "required": ["username"],
    }
    assert result.triggers[1].input_schema == {}


@pytest.mark.asyncio
async def test_invocation_schema_rejects_workflow_without_published_version(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow = Workflow(
        name=f"unpublished-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=test_project_id,
        current_version=1,
        is_enabled=False,
    )

    with pytest.raises(WorkflowNotPublishedError):
        await WorkflowService(test_db_session, test_user).get_workflow_invocation_schema(workflow)


@pytest.mark.asyncio
async def test_published_workflow_without_subworkflow_trigger_has_empty_invocation_schema(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    workflow = Workflow(
        name=f"no-subworkflow-trigger-{uuid4().hex[:8]}",
        created_by=test_user.id,
        project_id=test_project_id,
        current_version=1,
        is_enabled=False,
    )
    test_db_session.add(workflow)
    await test_db_session.flush()

    version = WorkflowVersion(
        workflow_id=workflow.id,
        version=1,
        schema_version="2.0.0",
        workflow_definition={"triggers": [{"id": "manual", "type": "manual_trigger", "parameters": {}}]},
        created_by=test_user.id,
    )
    test_db_session.add(version)
    await test_db_session.flush()
    workflow.published_version_id = version.id
    workflow.is_enabled = True
    await test_db_session.flush()

    result = await WorkflowService(test_db_session, test_user).get_workflow_invocation_schema(workflow)

    assert result.published_version_id == version.id
    assert result.published_version == 1
    assert result.is_eligible is False
    assert result.triggers == []


@pytest.mark.asyncio
async def test_direct_self_reference_is_saved_as_draft_but_blocks_publish(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    """A direct self-reference saves as a draft (permissive save) but is rejected at publish.

    Mirrors the Verify/Publish split: save stays permissive
    (``create_workflow_version`` does not raise and persists the version), while
    ``validate_self_referencing_subworkflows`` blocks the publish and names the offending step.
    """
    service = WorkflowService(test_db_session, test_user)

    with (
        patch(
            "syntara.workflows.services.workflow_service.workflow_validator",
            _valid_workflow_validator(),
        ),
        patch(
            "syntara.workflows.services.workflow_service.get_system_continue_on_failure",
            new_callable=AsyncMock,
            return_value=False,
        ),
    ):
        parent, _initial_version, _initial_validation = await service.create_workflow(
            name=f"parent-{uuid4().hex[:8]}",
            description=None,
            labels={},
            workflow_definition=_definition_without_subworkflow(),
            project_id=test_project_id,
        )

        # Draft save of a step that targets the parent itself must remain permissive (no raise).
        version, _validation_result = await service.create_workflow_version(
            parent,
            _definition_with_subworkflow(parent.id),
            "Introduce a direct self-reference",
        )
        assert version is not None

        # Publish is the authoritative gate and rejects the direct self-reference.
        with pytest.raises(WorkflowPublishValidationError) as exc_info:
            await service.publish_workflow_version(workflow_id=parent.id, version=version.version)

    findings = exc_info.value.validation_result.findings
    assert any(
        finding.category == ValidationCategory.cycle_detected and finding.node_id == "call_child"
        for finding in findings
    )


@pytest.mark.asyncio
async def test_cross_project_reference_is_indistinguishable_from_missing_on_verify(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    # Verify path (read callback set): a cross-Project child must look exactly like a missing or
    # permission-denied one, so a caller with only parent workflow:read cannot probe whether a UUID
    # exists in another Project. The distinct same-Project message is kept only on save/publish.
    other_project = Project(name=f"other-project-{uuid4().hex[:8]}")
    test_db_session.add(other_project)
    await test_db_session.flush()
    child = await _create_child_workflow(test_db_session, test_user, other_project.id)

    async def allow_all(_target_id: UUID, _project_id: UUID, _labels: Mapping[str, str]) -> bool:
        return True

    findings = await validate_subworkflow_project_references(
        test_db_session,
        _definition_with_subworkflow(child.id),
        test_project_id,
        can_read_target_workflow=allow_all,
    )

    assert len(findings) == 1
    finding = findings[0]
    assert finding.node_id == "call_child"
    assert finding.message == "The selected child workflow is no longer available."
    assert "same Project" not in finding.message


@pytest.mark.asyncio
async def test_cycle_through_unreadable_transitive_child_is_not_disclosed_on_verify(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    # parent(P) -> readable A -> unreadable B -> A (a cycle through B). On the Verify path B must
    # never be loaded, traversed, or named: no finding may disclose B's id or its trigger id. When B
    # is readable, the same cycle IS reported (proving the walk still works with access).
    workflow_a = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_a")
    workflow_b = await _create_child_workflow(test_db_session, test_user, test_project_id, trigger_node_id="entry_b")
    await _replace_published_definition(
        test_db_session,
        workflow_a,
        _definition_with_dependencies("entry_a", [("call_b", workflow_b.id, "entry_b")]),
    )
    await _replace_published_definition(
        test_db_session,
        workflow_b,
        _definition_with_dependencies("entry_b", [("call_a", workflow_a.id, "entry_a")]),
    )
    parent_id = uuid4()
    parent_definition = _definition_with_dependencies("entry_p", [("call_a", workflow_a.id, "entry_a")])

    async def deny_b(target_id: UUID, _project_id: UUID, _labels: Mapping[str, str]) -> bool:
        return target_id != workflow_b.id

    denied_findings = await validate_subworkflow_project_references(
        test_db_session,
        parent_definition,
        test_project_id,
        workflow_id=parent_id,
        can_read_target_workflow=deny_b,
    )
    denied_blob = " ".join(f"{f.message} {f.node_id} {f.field_path}" for f in denied_findings)
    assert str(workflow_b.id) not in denied_blob
    assert "entry_b" not in denied_blob

    async def allow_all(_target_id: UUID, _project_id: UUID, _labels: Mapping[str, str]) -> bool:
        return True

    allowed_findings = await validate_subworkflow_project_references(
        test_db_session,
        parent_definition,
        test_project_id,
        workflow_id=parent_id,
        can_read_target_workflow=allow_all,
    )
    assert any("dependency cycle" in f.message.lower() and "entry_b" in f.message for f in allowed_findings)


def _verify_webhook_sa_definition(service_account_id: str) -> dict[str, Any]:
    """A well-formed webhook-trigger definition that binds one authorized service account."""
    return {
        "schema_version": "2.1.0",
        "triggers": [
            {
                "id": "snow_trigger",
                "type": "webhook_trigger",
                "parameters": {
                    "webhook_path": "verify-hook",
                    "authorized_service_account_ids": [service_account_id],
                },
            }
        ],
        "nodes": [{"id": "node-1", "type": "task", "parameters": {}}],
        "edges": [{"from": "snow_trigger", "to": "node-1"}],
    }


async def _create_global_service_account(session: AsyncSession, user: User) -> ServiceAccount:
    account = ServiceAccount(
        id=uuid4(),
        name=f"sa-{uuid4().hex[:8]}",
        client_id=f"nx_sa_{uuid4().hex[:16]}",
        hashed_secret="$argon2id$v=19$m=65536,t=3,p=4$test",  # noqa: S106
        project_id=None,
        created_by=user.id,
    )
    session.add(account)
    await session.flush()
    return account


@pytest.mark.asyncio
@pytest.mark.usefixtures("ensure_runtime_settings")
async def test_builder_verify_requires_service_account_read_for_bound_accounts(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Verify enforces service-account read authorization on bound trigger accounts.

    Regression guard: ``validate_workflow_for_builder`` must forward the caller identity and the
    evaluator into reference validation. Without that, the service-account read check runs with no
    identity and Verify raises for every bound account, even for a caller allowed to read it.
    """
    account = await _create_global_service_account(test_db_session, test_user)
    definition = _verify_webhook_sa_definition(str(account.id))
    workflow_id = uuid4()
    test_db_session.add(
        Workflow(
            id=workflow_id,
            name=f"verify-{workflow_id.hex[:8]}",
            created_by=test_user.id,
            project_id=test_project_id,
        )
    )
    await test_db_session.flush()

    allow_evaluator = MagicMock()
    allow_evaluator.evaluate.return_value = {"allow": True}
    authorized = WorkflowService(test_db_session, test_user, allow_evaluator)
    # Authorized caller can read the bound account: Verify completes without raising.
    result = await authorized.validate_workflow_for_builder(workflow_id, definition)
    assert isinstance(result, ValidationResult)

    clear_authz_cache()
    deny_evaluator = MagicMock()
    deny_evaluator.evaluate.return_value = {"allow": False, "deny": True}
    unauthorized = WorkflowService(test_db_session, test_user, deny_evaluator)
    # Caller who cannot read the bound account: Verify raises instead of silently passing.
    with pytest.raises(AuthorizationDeniedError):
        await unauthorized.validate_workflow_for_builder(workflow_id, definition)


def _verify_webhook_no_sa_definition() -> dict[str, Any]:
    """Same webhook-trigger shape as ``_verify_webhook_sa_definition`` with no bound accounts."""
    return {
        "schema_version": "2.1.0",
        "triggers": [
            {
                "id": "snow_trigger",
                "type": "webhook_trigger",
                "parameters": {
                    "webhook_path": "verify-hook",
                    "authorized_service_account_ids": [],
                },
            }
        ],
        "nodes": [{"id": "node-1", "type": "task", "parameters": {}}],
        "edges": [{"from": "snow_trigger", "to": "node-1"}],
    }


async def _persist_workflow_with_version(
    session: AsyncSession,
    user: User,
    project_id: UUID,
    definition: dict[str, Any],
) -> Workflow:
    """Persist a project workflow whose current version holds ``definition``.

    Built directly (not through the service) so the persisted baseline is
    established without running service-account authorization at setup time.
    """
    workflow = Workflow(
        id=uuid4(),
        name=f"verify-baseline-{uuid4().hex[:8]}",
        created_by=user.id,
        project_id=project_id,
        current_version=1,
    )
    session.add(workflow)
    await session.flush()
    session.add(
        WorkflowVersion(
            workflow_id=workflow.id,
            version=1,
            schema_version="2.1.0",
            workflow_definition=definition,
            created_by=user.id,
        )
    )
    await session.flush()
    return workflow


@pytest.mark.asyncio
@pytest.mark.usefixtures("ensure_runtime_settings")
async def test_builder_verify_uses_persisted_baseline_for_service_account_bindings(
    test_db_session: AsyncSession,
    test_user: User,
    test_project_id: UUID,
) -> None:
    """Verify authorizes only service-account bindings that are new vs the persisted version.

    Mirrors the create/update/publish contract: unchanged bindings on an existing
    workflow are preserved even for a caller who cannot read them, while newly
    introduced or changed bindings still require ``service_account:read``. The
    comparison baseline is the current persisted version, never the submitted
    candidate definition.
    """
    account_a = await _create_global_service_account(test_db_session, test_user)
    account_b = await _create_global_service_account(test_db_session, test_user)
    bound_a = _verify_webhook_sa_definition(str(account_a.id))
    bound_b = _verify_webhook_sa_definition(str(account_b.id))
    no_binding = _verify_webhook_no_sa_definition()

    # Persisted baseline: the current version already binds account A.
    workflow = await _persist_workflow_with_version(test_db_session, test_user, test_project_id, bound_a)

    deny_evaluator = MagicMock()
    deny_evaluator.evaluate.return_value = {"allow": False, "deny": True}
    deny_service = WorkflowService(test_db_session, test_user, deny_evaluator)

    # Unchanged binding (account A) + no read permission: not rejected.
    clear_authz_cache()
    unchanged_result = await deny_service.validate_workflow_for_builder(workflow.id, bound_a)
    assert isinstance(unchanged_result, ValidationResult)

    # Removed binding + no read permission: not rejected (no new bindings).
    clear_authz_cache()
    removed_result = await deny_service.validate_workflow_for_builder(workflow.id, no_binding)
    assert isinstance(removed_result, ValidationResult)

    # Changed to a new binding (account B) the caller cannot read: rejected.
    clear_authz_cache()
    with pytest.raises(AuthorizationDeniedError):
        await deny_service.validate_workflow_for_builder(workflow.id, bound_b)

    # Changed to a new binding (account B) the caller can read: accepted.
    allow_evaluator = MagicMock()
    allow_evaluator.evaluate.return_value = {"allow": True}
    allow_service = WorkflowService(test_db_session, test_user, allow_evaluator)
    clear_authz_cache()
    changed_allowed_result = await allow_service.validate_workflow_for_builder(workflow.id, bound_b)
    assert isinstance(changed_allowed_result, ValidationResult)

    # Missing authorization context on a genuinely new binding: fail closed.
    clear_authz_cache()
    no_authz_service = WorkflowService(test_db_session, test_user)
    with pytest.raises(AuthorizationDeniedError):
        await no_authz_service.validate_workflow_for_builder(workflow.id, bound_b)

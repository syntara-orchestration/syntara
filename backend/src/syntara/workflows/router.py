"""Workflow API endpoints."""

import json
import re
from collections.abc import Callable, Coroutine
from io import BytesIO
from typing import Annotated, Any, overload
from uuid import UUID

from fastapi import Depends, HTTPException, Query, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import StreamingResponse
from fastapi.routing import APIRoute
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession
from starlette.responses import Response

from syntara.auth import get_current_user
from syntara.authz.dependencies import PermissionChecker, VisibilityFilter
from syntara.authz.engine import VisibilityResult
from syntara.core.database.session import get_db
from syntara.core.models import User
from syntara.core.syntara_router import NO_PERMISSION, SyntaraRouter
from syntara.workflow_runtime.execution import WorkflowExecutionService
from syntara.workflows.error_handlers import (
    WorkflowPublishTriggerRemovalConfirmationProblem,
    WorkflowReferencedConfirmationProblem,
    build_validation_problem_response,
)
from syntara.workflows.exceptions import WorkflowDefinitionInvalidError
from syntara.workflows.executions_router import get_temporal_execution_service
from syntara.workflows.models import (
    BreakingChange,
    BreakingChangesResponse,
    DetailedValidationProblemDetail,
    PublishVersionRequest,
    PublishWorkflowVersionResponse,
    TriggerBreakingChanges,
    ValidationCategory,
    ValidationFinding,
    ValidationResult,
    ValidationSeverity,
    Workflow,
    WorkflowCreate,
    WorkflowInvocationSchemaRead,
    WorkflowListParams,
    WorkflowListResponse,
    WorkflowRead,
    WorkflowReadWithVersion,
    WorkflowUpdate,
    WorkflowUsedByCountsResponse,
    WorkflowUsedByListParams,
    WorkflowUsedByResponse,
    WorkflowValidateRequest,
    WorkflowVersion,
    WorkflowVersionListParams,
    WorkflowVersionListResponse,
    WorkflowVersionRead,
    WorkflowVersionUpdate,
)
from syntara.workflows.models.execution import ExecutionRead, TestExecutionCreate
from syntara.workflows.models.workflow_definition import WorkflowDefinition
from syntara.workflows.services.execution_service import ExecutionService
from syntara.workflows.services.workflow_service import WorkflowService
from syntara.workflows.utils.schema_diff import (
    detect_workflow_contract_changes,
    filter_breaking_workflow_contract_changes,
)
from syntara.workflows.validators import get_system_continue_on_failure, workflow_validator


def _has_validation_issues(result: ValidationResult) -> bool:
    """Return True when the validation result has errors or warnings."""
    return result.error_count > 0 or result.warning_count > 0


_SUBWORKFLOW_CONTRACT_CHANGE_EXAMPLES = {
    "noChanges": {
        "summary": "The candidate preserves the published output contract",
        "value": {
            "has_breaking_changes": False,
            "triggers": [],
            "has_contract_changes": False,
            "contract_changes": [],
            "parent_workflows": [],
        },
    },
    "breakingOutputRemoval": {
        "summary": "A required public output was removed",
        "value": {
            "has_breaking_changes": True,
            "triggers": [
                {
                    "trigger_id": "incident_intake",
                    "trigger_name": "Incident intake",
                    "changes": [
                        {
                            "change_type": "removed_output",
                            "field_path": "incident.status",
                            "old_type": "string",
                            "description": "Removed public output: incident.status",
                            "is_breaking": True,
                        }
                    ],
                }
            ],
            "has_contract_changes": True,
            "contract_changes": [
                {
                    "trigger_id": "incident_intake",
                    "trigger_name": "Incident intake",
                    "changes": [
                        {
                            "change_type": "removed_output",
                            "field_path": "incident.status",
                            "old_type": "string",
                            "description": "Removed public output: incident.status",
                            "is_breaking": True,
                        }
                    ],
                }
            ],
            "parent_workflows": [
                {
                    "workflow_id": "484e8e3b-93bc-4dc8-bcab-f73f55589ab0",
                    "workflow_name": "Incident escalation",
                    "workflow_version": 12,
                    "step_id": "run_incident_review",
                    "step_name": "Run incident review",
                }
            ],
        },
    },
    "nonBreakingOutputAddition": {
        "summary": "An optional public output was added",
        "value": {
            "has_breaking_changes": False,
            "triggers": [],
            "has_contract_changes": True,
            "contract_changes": [
                {
                    "trigger_id": "incident_intake",
                    "trigger_name": "Incident intake",
                    "changes": [
                        {
                            "change_type": "added_output",
                            "field_path": "incident.priority",
                            "new_type": "string",
                            "description": "Added optional output: incident.priority",
                            "is_breaking": False,
                        }
                    ],
                }
            ],
            "parent_workflows": [
                {
                    "workflow_id": "484e8e3b-93bc-4dc8-bcab-f73f55589ab0",
                    "workflow_name": "Incident escalation",
                    "workflow_version": 12,
                    "step_id": "run_incident_review",
                    "step_name": "Run incident review",
                }
            ],
        },
    },
}

_SUBWORKFLOW_CONTRACT_CHANGE_REQUEST_EXAMPLES = {
    "candidateOutputContract": {
        "summary": "Candidate definition declaring a public output",
        "value": {
            "workflow_definition": {
                "schema_version": "2.0.0",
                "name": "Incident intake",
                "triggers": [
                    {
                        "id": "incident_intake",
                        "type": "subworkflow_trigger",
                        "name": "Incident intake",
                        "parameters": {
                            "output_schema": {
                                "type": "object",
                                "properties": {"status_code": {"type": "integer"}},
                                "required": ["status_code"],
                            },
                            "output_mapping": {"status_code": "${check_status.status_code}"},
                        },
                    }
                ],
                "nodes": [
                    {
                        "id": "check_status",
                        "type": "http_request",
                        "parameters": {"method": "GET", "url": "https://example.com"},
                    }
                ],
                "edges": [{"from": "incident_intake", "to": "check_status"}],
            }
        },
    }
}


class _ValidationRoute(APIRoute):
    """Converts RequestValidationError into RFC 9457 problem details on 422."""

    def get_route_handler(self) -> Callable[..., Coroutine[Any, Any, Response]]:
        original = super().get_route_handler()

        async def handler(request: Request) -> Response:
            try:
                return await original(request)
            except RequestValidationError as exc:
                issues: list[str] = []
                for e in exc.errors():
                    path_parts = [str(p) for p in e["loc"]]
                    if path_parts and path_parts[0] == "body":
                        path_parts = path_parts[1:]
                    issues.append(f"{' -> '.join(path_parts)}: {e['msg']}")

                findings = [
                    ValidationFinding(
                        severity=ValidationSeverity.error,
                        category=ValidationCategory.schema_violation,
                        message=msg,
                    )
                    for msg in issues
                ]
                result = ValidationResult.from_findings(findings)
                return build_validation_problem_response(request, result)

        return handler


router = SyntaraRouter(prefix="/workflows", tags=["Workflows"])

_wf_perm_read = PermissionChecker(
    "workflow",
    "read",
    resource_model=Workflow,
    resource_id_param="workflow_id",
)
_wf_perm_update = PermissionChecker(
    "workflow",
    "update",
    resource_model=Workflow,
    resource_id_param="workflow_id",
)
_wf_perm_delete = PermissionChecker(
    "workflow",
    "delete",
    resource_model=Workflow,
    resource_id_param="workflow_id",
)
_wf_perm_create = PermissionChecker(
    "workflow",
    "create",
    body_project_field="project_id",
)

WORKFLOW_NOT_FOUND: str = "Workflow not found"


async def _populate_published_version_number(
    workflow_read: WorkflowRead, workflow: Workflow, version: WorkflowVersion, db: AsyncSession
) -> None:
    """Set published_version_number on a single WorkflowRead."""
    if workflow.published_version_id is None:
        return
    if version.id == workflow.published_version_id:
        workflow_read.published_version_number = version.version
    else:
        result = await db.exec(
            select(WorkflowVersion.version).where(WorkflowVersion.id == workflow.published_version_id)
        )
        workflow_read.published_version_number = result.one_or_none()


@overload
async def _build_workflow_with_version_response(
    workflow: Workflow,
    version: WorkflowVersion,
    service: WorkflowService,
) -> WorkflowReadWithVersion: ...


@overload
async def _build_workflow_with_version_response(
    workflow: Workflow,
    version: WorkflowVersion,
    service: WorkflowService,
    *,
    validation_result: "ValidationResult | None",
) -> WorkflowReadWithVersion: ...


@overload
async def _build_workflow_with_version_response(
    workflow: Workflow,
    version: WorkflowVersion,
    service: WorkflowService,
    *,
    warning: str,
) -> PublishWorkflowVersionResponse: ...


async def _build_workflow_with_version_response(
    workflow: Workflow,
    version: WorkflowVersion,
    service: WorkflowService,
    *,
    warning: str | None = None,
    validation_result: "ValidationResult | None" = None,
) -> WorkflowReadWithVersion | PublishWorkflowVersionResponse:
    workflow_read = await service.to_read(workflow)
    await _populate_published_version_number(workflow_read, workflow, version, service.session)
    ever_published, pub_ts = await service.get_publish_context([version.id])
    base = workflow_read.model_dump()
    version_read = await service.to_version_read(version, workflow.published_version_id, ever_published, pub_ts)
    base["version"] = version_read.model_dump()
    if validation_result is not None and _has_validation_issues(validation_result):
        base["validation_result"] = validation_result.model_dump(mode="json")
    if warning is not None:
        base["warning"] = warning
        return PublishWorkflowVersionResponse.model_validate(base)
    return WorkflowReadWithVersion.model_validate(base)


def _definition_to_dict(wf_def: WorkflowDefinition | dict[str, Any]) -> dict[str, Any]:
    """Convert a WorkflowDefinition or raw dict to a plain dict for the service layer.

    Uses exclude_defaults=True to match the normalization in
    _create_version_record (change detection) and to strip None values
    that break the downstream JSON Schema validator (unevaluatedProperties).
    """
    if isinstance(wf_def, dict):
        return wf_def
    return wf_def.model_dump(mode="json", exclude_defaults=True)


# ============================================================================
# Dependency Injection Providers
# ============================================================================


def get_workflow_service(
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    request: Request,
) -> WorkflowService:
    """Dependency provider for WorkflowService.

    FastAPI will call this function automatically, injecting all dependencies.
    This centralizes WorkflowService creation across all endpoints.
    """
    return WorkflowService(db, current_user, request.app.state.authz_evaluator)


def get_execution_service(
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
    temporal_service: Annotated[
        WorkflowExecutionService | None,
        Depends(get_temporal_execution_service),
    ],
) -> ExecutionService:
    """Dependency provider for ExecutionService.

    FastAPI will call this function automatically, injecting all dependencies.
    """
    return ExecutionService(db, current_user, temporal_service=temporal_service)


# ============================================================================
# Workflow endpoints
# ============================================================================


_validate_router = SyntaraRouter(route_class=_ValidationRoute)


@_validate_router.post(
    "/validate",
    summary="Validate workflow definition",
    response_model=ValidationResult,
    dependencies=[NO_PERMISSION],
    operation_id="validate_workflow_definition",
    response_description="Validation result",
    responses={422: {"model": DetailedValidationProblemDetail, "description": "Unprocessable Content"}},
)
async def validate_workflow_definition(
    request: WorkflowValidateRequest,
    current_user: Annotated[User, Depends(get_current_user)],  # noqa: ARG001
) -> ValidationResult:
    """Validate a workflow definition without saving it.

    Requires authentication but no specific workflow/project permission:
    validation is a stateless, side-effect-free check of caller-supplied
    data with no workflow_id or project_id in scope to authorize against.
    """
    system_cof = await get_system_continue_on_failure()
    result = workflow_validator.collect_findings(
        request.workflow_definition,
        system_continue_on_failure=system_cof,
    )
    if not result.is_valid:
        raise WorkflowDefinitionInvalidError(result)
    return result


@_validate_router.post(
    "/{workflow_id}/validate",
    summary="Validate an existing workflow definition in project context",
    response_model=ValidationResult,
    dependencies=[Depends(_wf_perm_read)],
    operation_id="validate_workflow_definition_in_context",
    response_description="Validation result including referenced workflow contracts",
    responses={422: {"model": DetailedValidationProblemDetail, "description": "Unprocessable Content"}},
)
async def validate_workflow_definition_in_context(
    workflow_id: UUID,
    request: WorkflowValidateRequest,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> ValidationResult:
    """Validate a Builder draft without saving it, including published child contracts."""
    result = await service.validate_workflow_for_builder(workflow_id, request.workflow_definition)
    if not result.is_valid:
        raise WorkflowDefinitionInvalidError(result)
    return result


router.include_router(_validate_router)


@router.post(
    "",
    summary="Create workflow",
    response_model=WorkflowRead,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(_wf_perm_create)],
    operation_id="create_workflow",
    response_description="Workflow created",
)
async def create_workflow(
    request: WorkflowCreate,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowRead:
    """Create a new workflow with initial version."""
    workflow, _, result = await service.create_workflow(
        name=request.name,
        description=request.description,
        labels=request.labels,
        workflow_definition=_definition_to_dict(request.workflow_definition),
        project_id=request.project_id,
        is_import=request.is_import,
    )
    read = await service.to_read(workflow)
    if _has_validation_issues(result):
        read.validation_result = result
    return read


@router.get(
    "",
    summary="List workflows",
    operation_id="list_workflows",
    response_description="List of workflows",
)
async def list_workflows(
    request: Request,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    params: Annotated[WorkflowListParams, Query()],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("workflow", "read"))],
) -> WorkflowListResponse:
    """List workflows the current user has read access to.

    Supports filtering using query parameters with standard operators:
    - created_by: Filter by creator user ID (created_by=uuid)
    - is_enabled: Filter by enabled status (is_enabled=true|false)
    - labels: Filter by labels using bracket notation (labels[environment]=production)

    Uses cursor-based pagination for scalability and consistency.
    """
    result = await service.list_workflows_cursor(
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        query_params_items=request.query_params.items(),
        include_total=params.include_total,
        allowed_projects=visibility.to_allowed_projects(),
    )
    await service.populate_published_version_numbers(result.resources)
    return result


@router.get(
    "/used_by_counts",
    summary="Batch Used-By totals for multiple workflows",
    operation_id="get_workflow_used_by_counts",
    response_description="Used-By totals for the requested workflows the caller may read",
)
async def get_workflow_used_by_counts(
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("workflow", "read"))],
    workflow_ids: Annotated[
        list[UUID],
        Query(
            max_length=100,
            description=(
                "Workflow ids to fetch Used-By totals for (max 100). Ids outside the caller's "
                "visibility are omitted from the response."
            ),
        ),
    ],
) -> WorkflowUsedByCountsResponse:
    """Return the Used-By total for each requested workflow the caller may read.

    Totals count distinct published parents across all projects (matching the Used-By badge),
    so a workflow list can show per-row counts with one request instead of one call per row.
    """
    return await service.count_published_parents_batch(
        workflow_ids,
        allowed_projects=visibility.to_allowed_projects(),
    )


@router.get(
    "/{workflow_id}",
    summary="Get workflow",
    dependencies=[Depends(_wf_perm_read)],
    operation_id="get_workflow",
    response_description="Workflow details",
    response_model=WorkflowReadWithVersion,
)
async def get_workflow(
    workflow_id: UUID,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowReadWithVersion:
    """Get a workflow by ID including its current active version."""
    workflow, current_version = await service.get_workflow_with_version(workflow_id)
    return await _build_workflow_with_version_response(workflow, current_version, service)


@router.get(
    "/{workflow_id}/invocation_schema",
    summary="Get workflow invocation schema",
    description=(
        "Returns the invocation contract from the workflow's latest published version. The response includes "
        "each Subworkflow Trigger's input schema and declared public output schema; it does not expose draft "
        "schemas or internal child step outputs. Requires read access to the workflow. If the workflow has no "
        "published version, the endpoint returns 404. A published workflow without a Subworkflow Trigger returns "
        "200 with `is_eligible` set to false and an empty `triggers` list."
    ),
    dependencies=[Depends(_wf_perm_read)],
    operation_id="get_workflow_invocation_schema",
    response_description="Invocation metadata and Subworkflow Trigger schemas from the latest published version",
    response_model=WorkflowInvocationSchemaRead,
    openapi_extra={
        "responses": {
            "200": {
                "content": {
                    "application/json": {
                        "examples": {
                            "eligibleWorkflow": {
                                "summary": "Published workflow with a declared public output contract",
                                "value": {
                                    "workflow_id": "6c7085a1-5f73-47f1-8f63-728a40b055f6",
                                    "published_version_id": "7a0594be-a081-4756-98cf-480f0a2a51a7",
                                    "published_version": 4,
                                    "published_version_name": "Incident intake",
                                    "published_version_created_at": "2026-11-21T14:20:00Z",
                                    "is_eligible": True,
                                    "triggers": [
                                        {
                                            "trigger_node_id": "incident_intake",
                                            "name": "Incident intake",
                                            "input_schema": {
                                                "type": "object",
                                                "properties": {"incident_id": {"type": "string"}},
                                                "required": ["incident_id"],
                                            },
                                            "output_schema": {
                                                "type": "object",
                                                "properties": {
                                                    "incident": {
                                                        "type": "object",
                                                        "properties": {
                                                            "id": {"type": "string"},
                                                            "status": {"type": "string"},
                                                        },
                                                        "required": ["id", "status"],
                                                    }
                                                },
                                                "required": ["incident"],
                                            },
                                        }
                                    ],
                                },
                            },
                            "ineligibleWorkflow": {
                                "summary": "Published workflow without a Subworkflow Trigger",
                                "value": {
                                    "workflow_id": "6c7085a1-5f73-47f1-8f63-728a40b055f6",
                                    "published_version_id": "7a0594be-a081-4756-98cf-480f0a2a51a7",
                                    "published_version": 4,
                                    "published_version_name": "Manual workflow",
                                    "published_version_created_at": "2026-11-21T14:20:00Z",
                                    "is_eligible": False,
                                    "triggers": [],
                                },
                            },
                        }
                    }
                }
            }
        }
    },
)
async def get_workflow_invocation_schema(
    workflow_id: UUID,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowInvocationSchemaRead:
    """Get the invocation contract from a workflow's latest published version.

    Only Subworkflow Trigger schemas are returned. The endpoint returns 404 when the workflow has no published
    version; a published workflow with no Subworkflow Trigger is returned as ineligible with an empty trigger list.
    """
    workflow = await service.get_workflow_by_id(workflow_id)
    if workflow.published_version_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Workflow has no published version")
    return await service.get_workflow_invocation_schema(workflow)


@router.patch(
    "/{workflow_id}",
    summary="Update workflow",
    dependencies=[Depends(_wf_perm_update)],
    operation_id="update_workflow",
    response_description="Updated workflow",
)
async def update_workflow(
    workflow_id: UUID,
    request: WorkflowUpdate,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowReadWithVersion:
    """Update workflow.

    Supports both metadata-only updates and workflow definition updates:
    - Metadata only (name, description, labels): Updates without creating new version
    - With workflow_definition: Validates definition, compares with current version, creates new WorkflowVersion
      only if definition differs (change detection optimization)
    """
    workflow, current_version, validation_result = await service.update_workflow(
        workflow_id=workflow_id,
        name=request.name,
        description=request.description,
        labels=request.labels,
        project_id=request.project_id,
        workflow_definition=_definition_to_dict(request.workflow_definition)
        if request.workflow_definition is not None
        else None,
        change_description=request.change_description,
        expected_version=request.expected_version,
    )
    return await _build_workflow_with_version_response(
        workflow, current_version, service, validation_result=validation_result
    )


@router.delete(
    "/{workflow_id}",
    summary="Delete workflow",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(_wf_perm_delete)],
    operation_id="delete_workflow",
    response_description="Workflow deleted",
    responses={
        status.HTTP_409_CONFLICT: {
            "model": WorkflowReferencedConfirmationProblem,
            "description": (
                "Conflict. When the workflow is referenced by published parents the body is a "
                "WorkflowReferencedConfirmationProblem (carrying referencing_count); resend with "
                "confirm=true to delete. Other conflicts (for example active executions blocking "
                "deletion) use the generic problem shape."
            ),
        },
        status.HTTP_502_BAD_GATEWAY: {
            "description": "Bad Gateway",
            "content": {
                "application/problem+json": {
                    "schema": {"$ref": "#/components/schemas/ErrorData"},
                    "example": {
                        "type": "https://api.example.com/errors/provider-error",
                        "title": "Provider Error",
                        "detail": "An upstream provider rejected the request or returned an invalid response",
                        "code": "PROVIDER_ERROR",
                        "retryable": False,
                    },
                }
            },
        },
        status.HTTP_503_SERVICE_UNAVAILABLE: {
            "description": "Service Unavailable",
            "content": {
                "application/problem+json": {
                    "schema": {"$ref": "#/components/schemas/ErrorData"},
                    "example": {
                        "type": "https://api.example.com/errors/service-unavailable",
                        "title": "Service Unavailable",
                        "detail": "The service is temporarily unavailable. Try again later",
                        "code": "SERVICE_UNAVAILABLE",
                        "retryable": True,
                    },
                }
            },
        },
    },
)
async def delete_workflow(
    workflow_id: UUID,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    *,
    confirm: Annotated[
        bool,
        Query(
            description=(
                "Confirm deletion when the workflow is referenced by published parent workflows. "
                "Without it, such a deletion returns 409 so the caller can warn first."
            ),
        ),
    ] = False,
) -> None:
    """Permanently delete a workflow and cascade-delete all its versions and executions.

    If the workflow is referenced by published parents, deletion requires ``confirm=true``;
    otherwise it returns 409 with the count of referencing parents (no parent details).
    """
    await service.delete_workflow(workflow_id, confirm=confirm)


@router.post(
    "/{workflow_id}/test",
    response_model=ExecutionRead,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(_wf_perm_update)],
    operation_id="test_workflow_node",
    summary="Test a single node in a workflow",
    response_description="Test execution created",
)
async def test_workflow_node(
    workflow_id: UUID,
    request: TestExecutionCreate,
    execution_service: Annotated[ExecutionService, Depends(get_execution_service)],
) -> ExecutionRead:
    """Test a single node in a workflow with mocked predecessor outputs."""
    return await execution_service.create_test_execution(
        workflow_id=workflow_id,
        target_node_id=request.target_node_id,
        pre_resolved_nodes=request.pre_resolved_nodes,
        trigger_inputs=request.trigger_inputs,
        execute_target=request.execute_target,
        trigger_node_id=request.trigger_node_id,
    )


# ============================================================================
# Workflow version endpoints
# ----------------------------------------------------------------------------
# NOTE: WorkflowVersion entities are READ-ONLY and system-managed.
# Versions are created automatically via PATCH /workflows/{id} with workflow_definition.
# No POST endpoint for manual version creation - this ensures version integrity.
# ============================================================================


@router.get(
    "/{workflow_id}/versions",
    summary="List workflow versions",
    dependencies=[Depends(_wf_perm_read)],
    operation_id="list_workflow_versions",
    response_description="Workflow version history",
)
async def list_workflow_versions(
    workflow_id: UUID,
    request: Request,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    params: Annotated[WorkflowVersionListParams, Query()],
) -> WorkflowVersionListResponse:
    """List versions for a workflow with cursor-based pagination."""
    return await service.list_workflow_versions_cursor(
        workflow_id=workflow_id,
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        query_params_items=request.query_params.items(),
        include_total=params.include_total,
    )


@router.get(
    "/{workflow_id}/used_by",
    summary="List published workflows that reference this workflow",
    dependencies=[Depends(_wf_perm_read)],
    operation_id="list_workflow_used_by",
    response_description="Published parent workflows that reference this workflow",
)
async def list_workflow_used_by(
    workflow_id: UUID,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    params: Annotated[WorkflowUsedByListParams, Query()],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("workflow", "read"))],
) -> WorkflowUsedByResponse:
    """List published workflows whose published version references this workflow (Used-By).

    ``referencing_parent_count`` is every distinct published parent across all projects; ``resources``
    is the page of parents the caller may view. Access requires read permission on this workflow.
    """
    # _wf_perm_read authorizes the action but does not assert the target exists (an admin may read
    # any id), so confirm existence here to return 404 for an unknown workflow instead of an empty page.
    await service.get_workflow_by_id(workflow_id)
    return await service.list_published_parents(
        child_workflow_id=workflow_id,
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        trigger_node_ids=params.trigger_node_ids,
        allowed_projects=visibility.to_allowed_projects(),
    )


@router.get(
    "/{workflow_id}/versions/{version}",
    summary="Get workflow version",
    dependencies=[Depends(_wf_perm_read)],
    operation_id="get_workflow_version",
    response_description="Workflow version details",
)
async def get_workflow_version(
    workflow_id: UUID,
    version: int,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowVersionRead:
    """Get a specific workflow version."""
    db = service.session
    workflow_result = await db.exec(
        select(Workflow).filter(Workflow.id == workflow_id)  # type: ignore[arg-type]
    )
    workflow = workflow_result.one_or_none()

    if not workflow:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=WORKFLOW_NOT_FOUND,
        )

    result = await db.exec(
        select(WorkflowVersion).filter(
            WorkflowVersion.workflow_id == workflow_id,  # type: ignore[arg-type]
            WorkflowVersion.version == version,  # type: ignore[arg-type]
        )
    )
    workflow_version = result.one_or_none()

    if not workflow_version:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Version {version} not found for this workflow",
        )

    ever_published, pub_ts = await service.get_publish_context([workflow_version.id])

    return await service.to_version_read(workflow_version, workflow.published_version_id, ever_published, pub_ts)


@router.post(
    "/{workflow_id}/check_subworkflow_output_contract_changes",
    summary="Check for Sub-workflow output contract changes before publishing",
    description=(
        "Check a candidate workflow definition for Sub-workflow output contract changes.\n\n"
        "Compares the submitted candidate definition against the currently published version and reports changes "
        "grouped by Subworkflow Trigger. The response includes all contract changes, a separate breaking-change "
        "subset, and visible published parent workflow steps that reference affected triggers.\n\n"
        "Removing an output or trigger, changing an output type or constraint, and adding a required output can be "
        "breaking. Adding an optional output, making an output optional, or changing its source mapping is "
        "nonbreaking.\n\n"
        "The endpoint does not save or publish the candidate definition."
    ),
    response_model=BreakingChangesResponse,
    dependencies=[Depends(_wf_perm_read)],
    operation_id="check_subworkflow_output_contract_changes",
    response_description="All detected output contract changes and the breaking subset",
    openapi_extra={
        "requestBody": {
            "description": (
                "Candidate workflow definition to compare with the currently published output contracts. "
                "The candidate is not saved or published."
            ),
            "content": {
                "application/json": {
                    "examples": _SUBWORKFLOW_CONTRACT_CHANGE_REQUEST_EXAMPLES,
                }
            },
        },
        "responses": {
            "200": {
                "content": {
                    "application/json": {
                        "examples": _SUBWORKFLOW_CONTRACT_CHANGE_EXAMPLES,
                    }
                }
            }
        },
    },
)
async def check_subworkflow_output_contract_changes(
    workflow_id: UUID,
    request: WorkflowValidateRequest,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("workflow", "read"))],
) -> BreakingChangesResponse:
    """Check a candidate workflow definition for Sub-workflow output contract changes.

    Compares the submitted candidate definition against the currently published version and
    reports changes grouped by Subworkflow Trigger. The response includes all contract changes,
    a separate breaking-change subset, and visible published parent workflow steps that reference
    affected triggers. Removing an output or trigger, changing an output type or constraint, and
    adding a required output can be breaking. Adding an optional output, making an output optional,
    or changing its source mapping is nonbreaking. The endpoint does not save or publish the candidate
    definition.
    """
    workflow = await service.get_workflow_by_id(workflow_id)

    # Get the currently published definition (if any)
    old_definition = None
    if workflow.published_version_id:
        result = await service.session.execute(
            select(WorkflowVersion.workflow_definition).where(WorkflowVersion.id == workflow.published_version_id)
        )
        published_def = result.scalar_one_or_none()
        if published_def:
            old_definition = published_def

    # Detect breaking changes
    new_definition = request.workflow_definition
    if not isinstance(new_definition.get("triggers"), list):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="workflow_definition.triggers must be an array",
        )
    contract_changes_by_trigger = detect_workflow_contract_changes(old_definition, new_definition)
    changes_by_trigger = filter_breaking_workflow_contract_changes(contract_changes_by_trigger)

    def trigger_name_for(trigger_id: str) -> str | None:
        for definition in (new_definition, old_definition):
            triggers = definition.get("triggers", []) if isinstance(definition, dict) else []
            if not isinstance(triggers, list):
                continue
            for trigger in triggers:
                if isinstance(trigger, dict) and trigger.get("id") == trigger_id:
                    return trigger.get("name") if isinstance(trigger.get("name"), str) else None
        return None

    def build_trigger_changes(changes_by_id: dict[str, list[dict[str, Any]]]) -> list[TriggerBreakingChanges]:
        return [
            TriggerBreakingChanges(
                trigger_id=trigger_id,
                trigger_name=trigger_name_for(trigger_id),
                changes=[BreakingChange(**change) for change in changes_list],
            )
            for trigger_id, changes_list in changes_by_id.items()
        ]

    triggers_with_changes = build_trigger_changes(changes_by_trigger)
    all_contract_changes = build_trigger_changes(contract_changes_by_trigger)
    parent_workflows = (
        await service.get_published_parent_references(
            workflow.id,
            workflow.project_id,
            visibility.to_allowed_projects(),
            set(contract_changes_by_trigger),
        )
        if all_contract_changes
        else []
    )

    return BreakingChangesResponse(
        has_breaking_changes=len(triggers_with_changes) > 0,
        triggers=triggers_with_changes,
        has_contract_changes=len(all_contract_changes) > 0,
        contract_changes=all_contract_changes,
        parent_workflows=parent_workflows,
    )


@router.post(
    "/{workflow_id}/versions/{version}/publish",
    summary="Publish workflow version",
    response_model=PublishWorkflowVersionResponse,
    dependencies=[Depends(_wf_perm_update)],
    operation_id="publish_workflow_version",
    response_description="Published workflow version",
    responses={
        status.HTTP_409_CONFLICT: {
            "model": WorkflowPublishTriggerRemovalConfirmationProblem,
            "description": (
                "Conflict. When publishing removes a Subworkflow Trigger invoked by published "
                "parents the body is a WorkflowPublishTriggerRemovalConfirmationProblem (carrying "
                "affected_count); resend with confirm=true. Other conflicts (version conflict, "
                "publish validation) use the generic problem shape."
            ),
        }
    },
)
async def publish_workflow_version(
    workflow_id: UUID,
    version: int,
    request: PublishVersionRequest,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
    *,
    confirm: Annotated[
        bool,
        Query(
            description=(
                "Confirm publishing when it removes a Subworkflow Trigger still invoked by published "
                "parent workflows. Without it, such a publish returns 409 so the caller can warn first."
            ),
        ),
    ] = False,
) -> PublishWorkflowVersionResponse:
    """Publish a specific workflow version.

    If publishing removes a Subworkflow Trigger that published parents invoke, it requires
    ``confirm=true``; otherwise it returns 409 with the count of affected parents (no parent details).
    """
    workflow, published_version, warning = await service.publish_workflow_version(
        workflow_id=workflow_id,
        version=version,
        name=request.name,
        change_description=request.change_description,
        workflow_definition=_definition_to_dict(request.workflow_definition)
        if request.workflow_definition is not None
        else None,
        expected_version=request.expected_version,
        confirm=confirm,
    )
    return await _build_workflow_with_version_response(workflow, published_version, service, warning=warning)


@router.post(
    "/{workflow_id}/unpublish",
    summary="Unpublish workflow",
    dependencies=[Depends(_wf_perm_update)],
    operation_id="unpublish_workflow",
    response_description="Unpublished workflow",
)
async def unpublish_workflow(
    workflow_id: UUID,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowRead:
    """Unpublish the currently published workflow version."""
    workflow = await service.unpublish_workflow(workflow_id=workflow_id)
    return await service.to_read(workflow)


@router.post(
    "/{workflow_id}/versions/{version}/restore",
    summary="Restore workflow version",
    dependencies=[Depends(_wf_perm_update)],
    operation_id="restore_workflow_version",
    response_description="Restored workflow version",
)
async def restore_workflow_version(
    workflow_id: UUID,
    version: int,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowReadWithVersion:
    """Restore a previous workflow version as a new draft."""
    workflow, restored_version = await service.restore_workflow_version(
        workflow_id=workflow_id,
        version=version,
    )
    return await _build_workflow_with_version_response(workflow, restored_version, service)


def _sanitize_filename(name: str) -> str:
    """Sanitize a string for use as a filename."""
    safe = re.sub(r"[^\w\-.]", "_", name, flags=re.ASCII)
    return safe[:200] or "workflow"


@router.get(
    "/{workflow_id}/versions/{version}/export",
    summary="Export workflow version",
    dependencies=[Depends(_wf_perm_read)],
    operation_id="export_workflow_version",
    response_class=StreamingResponse,
    responses={
        200: {"content": {"application/json": {}}, "description": "Workflow version definition as JSON file"},
        404: {"description": WORKFLOW_NOT_FOUND},
    },
)
async def export_workflow_version(
    workflow_id: UUID,
    version: int,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> StreamingResponse:
    """Export a workflow version definition as a downloadable JSON file."""
    workflow, version_record = await service.get_version_for_export(
        workflow_id=workflow_id,
        version=version,
    )

    safe_name = _sanitize_filename(workflow.name)
    filename = f"{safe_name}-v{version}.json"
    content = json.dumps(version_record.workflow_definition, indent=2)

    return StreamingResponse(
        BytesIO(content.encode("utf-8")),
        media_type="application/json",
        headers={"content-disposition": f'attachment; filename="{filename}"'},
    )


@router.patch(
    "/{workflow_id}/versions/{version}",
    summary="Update workflow version metadata",
    dependencies=[Depends(_wf_perm_update)],
    operation_id="update_workflow_version_metadata",
    response_description="Updated workflow version",
    responses={
        404: {"description": WORKFLOW_NOT_FOUND},
    },
)
async def update_workflow_version_metadata(
    workflow_id: UUID,
    version: int,
    request: WorkflowVersionUpdate,
    service: Annotated[WorkflowService, Depends(get_workflow_service)],
) -> WorkflowVersionRead:
    """Update a workflow version's metadata (name, change_description)."""
    workflow = await service.get_workflow_by_id(workflow_id)
    updated = await service.update_version_metadata(
        workflow_id=workflow_id,
        version=version,
        name=request.name,
        change_description=request.change_description,
        fields_set=request.model_fields_set,
    )
    ever_published, pub_ts = await service.get_publish_context([updated.id])
    return await service.to_version_read(updated, workflow.published_version_id, ever_published, pub_ts)

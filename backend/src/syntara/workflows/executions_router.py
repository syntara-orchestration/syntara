"""Execution API endpoints."""

from typing import Annotated
from uuid import UUID

import structlog
from fastapi import Depends, Query, Request, Response, status
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio.service import RPCError

from syntara.auth import get_current_user
from syntara.authz.dependencies import PermissionChecker, VisibilityFilter, get_authz_evaluator
from syntara.authz.engine import AuthzRequest, VisibilityResult, authorize
from syntara.authz.exceptions import AuthorizationDeniedError
from syntara.authz.models.project import Project
from syntara.core.database.session import get_db
from syntara.core.models import User
from syntara.core.syntara_router import NO_PERMISSION, SyntaraRouter
from syntara.workflow_runtime.execution import (
    WorkflowExecutionService,
    create_workflow_execution_service,
)
from syntara.workflows.models import (
    ActivitySignalPayload,
    ChildExecutionListParams,
    ExecutionListParams,
    SignalResponse,
)
from syntara.workflows.models.activity_execution import ActivityExecutionListResponse
from syntara.workflows.models.execution import (
    Execution,
    ExecutionCreate,
    ExecutionListResponse,
    ExecutionRead,
    RetryFailureRequest,
    RetryFromFailureValidationResponse,
)
from syntara.workflows.models.query_params import ActivityListParams, ExecutionIncludeParams
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.services.execution_service import ExecutionService

logger = structlog.stdlib.get_logger(__name__)

router = SyntaraRouter(prefix="/executions", tags=["Executions"])

_exec_perm_read = PermissionChecker(
    "execution",
    "read",
    resource_model=Execution,
    resource_id_param="execution_id",
)
_exec_perm_run = PermissionChecker(
    "execution",
    "run",
    resource_model=Execution,
    resource_id_param="execution_id",
)


# ============================================================================
# Dependency Injection Providers
# ============================================================================


async def get_temporal_execution_service() -> WorkflowExecutionService | None:
    """Dependency provider for Temporal execution service.

    FastAPI will call this function automatically when a route depends on it.
    Returns None if Temporal is unavailable (graceful degradation for testing).

    Returns:
        WorkflowExecutionService if available, None otherwise

    """
    try:
        return await create_workflow_execution_service()
    except (RPCError, OSError, RuntimeError) as e:
        logger.warning("Temporal service unavailable", error=str(e))
        return None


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
    This centralizes ExecutionService creation across all endpoints.

    Args:
        db: Database session (injected by FastAPI)
        current_user: Current authenticated user
        temporal_service: Temporal service (injected by FastAPI, may be None)

    Returns:
        ExecutionService configured with database and optional Temporal integration

    """
    return ExecutionService(db, current_user, temporal_service=temporal_service)


@router.get(
    "",
    operation_id="list_executions",
    summary="List executions",
    description="Retrieve executions with filtering, sorting, and cursor-based pagination.",
)
async def list_executions(
    request: Request,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    params: Annotated[ExecutionListParams, Query()],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("execution", "read"))],
) -> ExecutionListResponse:
    """List executions with filtering, sorting, and pagination.

    Supports filtering using query parameters with standard operators:
    - workflow_id: Filter by workflow ID (workflow_id=uuid)
    - created_by: Filter by creator user ID (created_by=uuid)
    - status: Filter by execution status (status=pending|running|completed|failed|cancelled)
    - mode: Filter by execution mode (mode=standard|test|debug)
    - labels: Filter by labels using bracket notation (labels[environment]=production)

    Uses cursor-based pagination for scalability and consistency.

    Args:
        request: FastAPI request object containing query parameters
        service: Execution service (injected by FastAPI)
        params: Query parameters for pagination and filtering
        visibility: Resolved visibility for the current user

    Returns:
        ExecutionListResponse with executions, pagination metadata, and optional total

    """
    # Use unified list method with query parameters
    return await service.list_executions(
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        query_params_items=request.query_params.items(),
        include_total=params.include_total,
        allowed_projects=visibility.to_allowed_projects(),
    )


@router.post(
    "",
    status_code=status.HTTP_201_CREATED,
    operation_id="create_execution",
    summary="Create execution",
    description="Start a new workflow execution.",
    dependencies=[NO_PERMISSION],
)
async def create_execution(
    request: ExecutionCreate,
    http_request: Request,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    current_user: Annotated[User, Depends(get_current_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ExecutionRead:
    """Create and start a new workflow execution.

    This endpoint follows a two-phase creation process:
    1. Start Temporal workflow FIRST (external system validation)
    2. Create database record ONLY after Temporal accepts workflow

    This ensures no orphaned database records if Temporal rejects the workflow.

    Args:
        request: Execution creation request with workflow_id and input_data
        http_request: FastAPI request for authz evaluator access
        service: Execution service (injected by FastAPI)
        current_user: Current authenticated user
        db: Database session for permission checks

    Returns:
        Created execution with status=PENDING

    Raises:
        HTTPException: 404 if workflow not found
        HTTPException: 400 if workflow is disabled
        HTTPException: 503 if Temporal unavailable
        HTTPException: 500 if Temporal workflow start fails

    """
    # Check execution:run permission, using the workflow's project for scoping
    from syntara.workflows.models.workflow import Workflow  # noqa: PLC0415

    wf_result = await db.exec(select(Workflow.project_id).where(Workflow.id == request.workflow_id))
    wf_project_id = wf_result.first()
    resource_project = ""
    if wf_project_id:
        proj_result = await db.exec(select(Project.name).where(Project.id == wf_project_id))
        resource_project = proj_result.first() or ""

    evaluator = get_authz_evaluator(http_request)
    authz_result = await authorize(
        db,
        evaluator,
        AuthzRequest(
            user_id=current_user.id,
            action="run",
            resource_type="execution",
            resource_id="",
            resource_project=resource_project,
            user_labels=current_user.labels,
            user_metadata=current_user.authz_metadata,
        ),
    )
    if not authz_result.allowed:
        logger.info(
            "Authorization denied",
            user_id=str(current_user.id),
            resource_type="execution",
            action="run",
            denied_by=authz_result.denied_by,
        )
        msg = "Not authorized to perform run on execution"
        raise AuthorizationDeniedError(msg)

    logger.info(
        "Creating execution for workflow",
        workflow_id=request.workflow_id,
        user_id=current_user.id,
    )

    execution: ExecutionRead = await service.create_execution(
        workflow_id=request.workflow_id,
        input_data=request.input_data,
        trigger_node_id=request.trigger_node_id,
        use_published=request.use_published,
    )
    return execution


@router.get(
    "/{execution_id}",
    operation_id="get_execution",
    summary="Get execution",
    description="Retrieve details of a specific execution with optional includes.",
    dependencies=[Depends(_exec_perm_read)],
)
async def get_execution(
    execution_id: UUID,
    include_params: Annotated[ExecutionIncludeParams, Query()],
    service: Annotated[ExecutionService, Depends(get_execution_service)],
) -> ExecutionRead:
    """Get an execution by ID.

    Args:
        execution_id: Execution ID
        include_params: Include parameters (validated by Pydantic)
        service: Execution service (injected by FastAPI)

    Returns:
        Execution details with current status, timestamps, and error details if failed

    Raises:
        HTTPException: 404 if execution not found

    """
    include_set = include_params.get_include_set()
    return await service.get_execution(execution_id, include=include_set)


@router.post(
    "/{execution_id}/cancel",
    operation_id="cancel_execution",
    summary="Cancel execution",
    description="Request cancellation of a running workflow execution. "
    "The status update to CANCELLED happens asynchronously.",
    status_code=status.HTTP_202_ACCEPTED,
    response_class=Response,
    response_description="Cancellation request accepted",
    dependencies=[Depends(_exec_perm_run)],
)
async def cancel_execution(
    execution_id: UUID,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
) -> None:
    """Cancel a running workflow execution."""
    logger.info("Cancelling execution", execution_id=execution_id)
    await service.cancel_execution(execution_id)


@router.post(
    "/{execution_id}/retry",
    operation_id="retry_execution",
    summary="Retry execution",
    description="Retry a completed workflow execution. Creates a new execution "
    "using the same workflow version, inputs, and trigger as the original.",
    status_code=status.HTTP_201_CREATED,
    response_model=ExecutionRead,
    response_description="New execution created from retry",
    dependencies=[Depends(_exec_perm_run)],
)
async def retry_execution(
    execution_id: UUID,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
) -> ExecutionRead:
    """Retry a completed workflow execution."""
    logger.info("Retrying execution", execution_id=execution_id)
    return await service.retry_execution(execution_id)


@router.get(
    "/{execution_id}/retry_from_failure_preview",
    operation_id="retry_from_failure_preview",
    summary="Preview retry from failure",
    description="Report whether an execution can be retried from its failure points, and what would re-run. "
    "An optional retry_point_ids query parameter previews a selected subset; when omitted, the preview uses "
    "all currently failed nodes. Returns the eligible retry points, the re-run step count for each, the "
    "deduplicated total, and completed results retained outside the retry paths. Purely informational: the "
    "retry endpoint independently re-validates the selection and any input parameter overrides. "
    "Never mutates any state.",
    response_model=RetryFromFailureValidationResponse,
    response_description="Retry preview",
    dependencies=[Depends(_exec_perm_run)],
)
async def retry_from_failure_preview(
    execution_id: UUID,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    retry_point_ids: Annotated[
        list[str] | None,
        Query(
            description=(
                "Optional failure points to preview. Repeat the parameter to preview a subset; "
                "omitting it previews all currently failed points."
            )
        ),
    ] = None,
) -> RetryFromFailureValidationResponse:
    """Preview what a retry from failure would do, without mutating state."""
    logger.info("Previewing retry from failure", execution_id=execution_id, retry_point_ids=retry_point_ids)
    return await service.preview_retry_from_failure(execution_id, retry_point_ids)


@router.post(
    "/{execution_id}/retry_from_failure",
    operation_id="retry_from_failure",
    summary="Retry from failure",
    description="Retry a failed execution from the given failure points, optionally overriding "
    "input parameters of the starting nodes for this run only. "
    "Independently repeats all validation checks, then creates a new execution "
    "linked to the source and triggers a Temporal run carrying retry context.",
    status_code=status.HTTP_201_CREATED,
    response_model=ExecutionRead,
    response_description="New execution created from retry",
    dependencies=[Depends(_exec_perm_run)],
)
async def retry_from_failure(
    execution_id: UUID,
    body: RetryFailureRequest,
    request: Request,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    current_user: Annotated[User, Depends(get_current_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> ExecutionRead:
    """Retry a failed execution from failure points."""
    # AC-14: changing resolved inputs is a workflow edit, scoped to the
    # workflow associated with the original execution. A retry without values
    # to override still requires only execution:run.
    if any(body.input_parameter_overrides.values()):
        workflow_context_result = await db.exec(
            select(Execution.workflow_id, Workflow.labels, Project.name)
            .join(Workflow, col(Workflow.id) == col(Execution.workflow_id))
            .outerjoin(Project, col(Project.id) == col(Workflow.project_id))
            .where(Execution.id == execution_id)
        )
        workflow_context = workflow_context_result.first()
        if workflow_context is not None:
            workflow_id, workflow_labels, resource_project = workflow_context
            authz_result = await authorize(
                db,
                get_authz_evaluator(request),
                AuthzRequest(
                    user_id=current_user.id,
                    action="update",
                    resource_type="workflow",
                    resource_id=str(workflow_id),
                    resource_project=resource_project or "",
                    resource_labels=dict(workflow_labels or {}),
                    user_labels=current_user.labels,
                    user_metadata=current_user.authz_metadata,
                ),
            )
            if not authz_result.allowed:
                logger.info(
                    "Authorization denied",
                    user_id=str(current_user.id),
                    resource_type="workflow",
                    action="update",
                    resource_id=str(workflow_id),
                    denied_by=authz_result.denied_by,
                )
                msg = "Not authorized to perform update on workflow"
                raise AuthorizationDeniedError(msg)

    logger.info("Retrying execution from failure", execution_id=execution_id)
    return await service.retry_from_failure(execution_id, body.retry_point_ids, body.input_parameter_overrides)


@router.get(
    "/{execution_id}/activities",
    operation_id="list_execution_activities",
    summary="List activity executions",
    description="Retrieve activity executions for a workflow execution.",
    dependencies=[Depends(_exec_perm_read)],
)
async def list_execution_activities(
    request: Request,
    execution_id: UUID,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    params: Annotated[ActivityListParams, Query()],
) -> ActivityExecutionListResponse:
    """List activities for a workflow execution with cursor-based pagination.

    Returns persisted activity data from database. Activities are synced from Temporal
    and stored to enable querying after Temporal's retention period expires.

    Args:
        request: FastAPI request object containing query parameters
        execution_id: Execution ID
        service: Execution service (injected by FastAPI)
        params: Query parameters for pagination and filtering

    Returns:
        ActivityExecutionListResponse with activities and pagination metadata

    Raises:
        HTTPException: 404 if execution not found

    """
    logger.info("Listing activities for execution", execution_id=execution_id)

    return await service.list_execution_activities(
        execution_id=execution_id,
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        query_params_items=request.query_params.items(),
        include_total=params.include_total,
    )


@router.get(
    "/{execution_id}/children",
    operation_id="list_child_executions",
    summary="List child executions",
    description=(
        "Returns child workflow execution records spawned by this parent execution. Use this endpoint to inspect "
        "nested run status and correlate each child with the parent Sub-workflow node that started it. The optional "
        "`node_id` filter selects one parent node; a `for_each` node can have multiple child executions, one per "
        "iteration. Results use standard execution pagination and are limited to child executions in projects "
        "visible to the caller. Read permission on the parent execution is required."
    ),
    dependencies=[Depends(_exec_perm_read)],
    response_description="Paginated child workflow execution records",
    openapi_extra={
        "responses": {
            "200": {
                "content": {
                    "application/json": {
                        "examples": {
                            "childExecution": {
                                "summary": "Failed child execution with include_total=true",
                                "value": {
                                    "total": 1,
                                    "resources": [
                                        {
                                            "id": "d0fd8be6-bb54-42d9-a6d3-8bd168f97108",
                                            "workflow_id": "6c7085a1-5f73-47f1-8f63-728a40b055f6",
                                            "workflow_version_id": "7a0594be-a081-4756-98cf-480f0a2a51a7",
                                            "workflow_name": "Incident enrichment",
                                            "workflow_version": 4,
                                            "project_id": "a868a8b1-65ae-4c41-ad5b-a2dd452de1e2",
                                            "temporal_workflow_id": (
                                                "child-execution-d0fd8be6-bb54-42d9-a6d3-8bd168f97108"
                                            ),
                                            "status": "failed",
                                            "created_at": "2026-11-23T10:15:00Z",
                                            "completed_at": "2026-11-23T10:15:08Z",
                                            "updated_at": "2026-11-23T10:15:08Z",
                                            "input_data": {"incident_id": "INC-4821"},
                                            "error_details": (
                                                "Sub-workflow output contract failed: required public output "
                                                "'status' was not produced."
                                            ),
                                            "trigger_node_id": "child_entry",
                                            "trigger_type": "subworkflow_trigger",
                                        }
                                    ],
                                },
                            }
                        }
                    }
                }
            }
        }
    },
)
async def list_child_executions(
    execution_id: UUID,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
    visibility: Annotated[VisibilityResult, Depends(VisibilityFilter("execution", "read"))],
    params: Annotated[ChildExecutionListParams, Query()],
) -> ExecutionListResponse:
    """List child (sub-workflow) executions for a parent execution.

    Access requires read permission on the parent execution (``_exec_perm_read``);
    returned children are additionally scoped to the caller's visible projects.
    Optional ``node_id`` scopes results to a single parent Sub-workflow node
    (a ``for_each`` node spawns one child execution per iteration). Uses the
    standard execution-list pagination; ordering is deterministic (created_at
    with an id tiebreaker).
    """
    return await service.list_child_executions(
        execution_id,
        node_id=params.node_id,
        limit=params.limit,
        cursor=params.cursor,
        sort=params.sort,
        include_total=params.include_total,
        allowed_projects=visibility.to_allowed_projects(),
    )


@router.post(
    "/{execution_id}/activities/{activity_id}/signal",
    operation_id="signal_activity",
    summary="Send signal to activity in workflow",
    description="Send a signal to a specific activity within a running workflow execution.",
    dependencies=[Depends(_exec_perm_run)],
)
async def signal_activity(
    execution_id: UUID,
    activity_id: str,
    payload: ActivitySignalPayload,
    service: Annotated[ExecutionService, Depends(get_execution_service)],
) -> SignalResponse:
    """Send a signal to a specific activity in a workflow execution.

    This endpoint allows external systems to send arbitrary signals to
    activities that are waiting for external events. The activity must be
    designed to handle signals via the workflow's signal handler.

    Args:
        execution_id: Execution ID
        activity_id: Activity ID from workflow definition
        payload: Signal payload containing signal_data
        service: Execution service (injected by FastAPI)

    Returns:
        Signal response confirming delivery

    Raises:
        HTTPException: 404 if execution not found
        HTTPException: 503 if Temporal unavailable
        HTTPException: 500 if signal fails

    """
    logger.info(
        "Sending signal to activity in execution",
        activity_id=activity_id,
        execution_id=execution_id,
    )

    await service.handle_activity_callback(
        execution_id=execution_id,
        activity_id=activity_id,
        signal_data=payload.signal_data,
    )
    return SignalResponse(
        status="signal_sent",
        message=f"Signal sent to activity {activity_id}",
    )

"""Execution service layer for business logic.

This service encapsulates execution-related business logic, separating it from
HTTP/API concerns in the FastAPI endpoints.
"""

from collections.abc import Iterable
from datetime import UTC, datetime
from time import monotonic
from typing import TYPE_CHECKING, Any, NamedTuple
from uuid import UUID, uuid4

import jsonschema
import structlog
from referencing.exceptions import Unresolvable
from sqlalchemy.orm import selectinload
from sqlalchemy.sql import Select
from sqlmodel import and_, col, func, select
from sqlmodel.ext.asyncio.session import AsyncSession
from sqlmodel.sql._expression_select_cls import SelectOfScalar
from temporalio.exceptions import ApplicationError

from syntara.agent_orchestrator.services.invocation_service import InvocationService
from syntara.audit.dispatcher import AuditEventDispatcher
from syntara.audit.emitter import request_id_context_var
from syntara.authz.engine import AllowedProjectsResult
from syntara.authz.models import Project
from syntara.core.config.base import get_settings
from syntara.core.exceptions import SafeValueError
from syntara.core.jsonb_limits import validate_jsonb_size
from syntara.core.models import User
from syntara.core.services import BaseService
from syntara.core.services.extensions import ConvertResourceMixin, EnrichQueryMixin
from syntara.core.services.user_reference_resolution import UserReferenceResolverMixin
from syntara.execution_plane.cancellation import cancel_execution_plane_work_for_execution
from syntara.execution_plane.target_validation import validate_execution_targets_for_execution
from syntara.metrics.dependencies import get_metrics_recorder
from syntara.metrics.emission import emit_completion_metrics
from syntara.metrics.interface_tag import interface_context_var
from syntara.metrics.types import ComponentLabel, MetricType
from syntara.workflow_core.models import PORT_ROUTED_NODE_TYPES, NodeType, resolve_trigger_node
from syntara.workflow_core.validation import apply_schema_defaults
from syntara.workflow_runtime.execution import WorkflowExecutionService
from syntara.workflow_runtime.signals import resolve_signal_failure_message
from syntara.workflow_runtime.utils.workflow_metadata import build_workflow_metadata, resolve_user_display_name
from syntara.workflows.audit.execution_lifecycle import ExecutionAction, ExecutionLifecycleEvent
from syntara.workflows.exceptions import (
    ExecutionInTerminalStateError,
    ExecutionNotFoundError,
    ExecutionNotRetryableError,
    ExecutionNotRetryableFromFailureError,
    TemporalUnavailableError,
    TriggerValidationError,
    WorkflowConcurrencyLimitError,
    WorkflowNotFoundError,
    WorkflowNotPublishedError,
)
from syntara.workflows.form_trigger import (
    FormDefinitionMetadata,
    record_form_trigger_submission,
    validate_form_trigger_submission,
)
from syntara.workflows.models.activity_execution import (
    ActivityExecution,
    ActivityExecutionListResponse,
)
from syntara.workflows.models.execution import (
    TERMINAL_EXECUTION_STATUSES,
    ActivityData,
    Execution,
    ExecutionInclude,
    ExecutionListResponse,
    ExecutionMode,
    ExecutionRead,
    ExecutionStatus,
    PreResolvedNodeOutput,
    RetryFromFailureValidationResponse,
    RetryKind,
)
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_definition import WorkflowDefinition
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.services.invocation_cancellation import cancel_invocations_for_execution
from syntara.workflows.services.retry_validation import RetryValidation, validate_retry_from_failure

if TYPE_CHECKING:
    from sqlalchemy import ColumnElement

    from syntara.metrics.recorder import MetricsRecorder

logger = structlog.stdlib.get_logger(__name__)

MAX_CALLBACK_ERROR_MSG_LENGTH = 500


class NormalizedTriggerInput(NamedTuple):
    """Normalized trigger input, with form metadata when applicable."""

    input_data: dict[str, Any]
    form_definition_metadata: FormDefinitionMetadata | None


async def count_active_executions(session: "AsyncSession") -> int:
    """Return the number of non-terminal, non-deleted executions.

    Used by the concurrency gate in both ExecutionService and
    ScheduledExecutionLauncher to avoid duplicating the query.

    Note — TOCTOU: this count and the subsequent execution creation are not
    serialised inside a single transaction. Concurrent requests can both read
    the same count, both pass the gate, and both start new workflows, briefly
    exceeding the configured limit.  For a soft cap this is acceptable; if
    stricter enforcement is needed, serialise with SELECT ... FOR UPDATE or an
    advisory lock scoped to the namespace.
    """
    active_count = await session.scalar(
        select(func.count())
        .select_from(Execution)
        .where(
            col(Execution.status).not_in(TERMINAL_EXECUTION_STATUSES),
        )
    )
    return active_count or 0


class ExecutionsEnrichQueryMixin(EnrichQueryMixin):
    """Eager-load workflow and workflow_version relationships so list queries include the name and version number."""

    def enrich(  # type: ignore[override]
        self, query: Select[tuple[Execution]] | SelectOfScalar[tuple[Execution]]
    ) -> Select[tuple[Execution]] | SelectOfScalar[tuple[Execution]]:
        """Add selectinload for workflow and workflow_version to the query.

        Only applies when the root entity is Execution (skips ActivityExecution queries).
        """
        if any(col.get("entity") is Execution for col in query.column_descriptions):
            return query.options(
                selectinload(Execution.workflow_version),  # type: ignore[arg-type]
                selectinload(Execution.workflow),  # type: ignore[arg-type]
            )
        return query


class ExecutionsConvertResourceMixin(ConvertResourceMixin):
    """Execution-specific resource conversion to ExecutionRead format."""

    def __init__(self, include: set[ExecutionInclude] | None = None) -> None:
        """Initialize ExecutionsConvertResourceMixin with optional include parameter."""
        super().__init__()
        self.include = include

    def convert_resource(self, resource: Execution) -> ExecutionRead:  # type: ignore[override]
        """Convert Execution to ExecutionRead format."""
        wv = resource.workflow_version
        version_number = getattr(wv, "version", None) if wv else None
        version_name = getattr(wv, "name", None) if wv else None
        version_created_at = getattr(wv, "created_at", None) if wv else None
        wf = resource.workflow
        wf_name = getattr(wf, "name", None) if wf else None
        result = ExecutionRead(
            id=resource.id,
            workflow_id=resource.workflow_id,
            workflow_version_id=resource.workflow_version_id,
            workflow_name=wf_name,
            workflow_version=version_number,
            workflow_version_name=version_name,
            workflow_version_created_at=version_created_at,
            project_id=resource.project_id,
            temporal_workflow_id=resource.temporal_workflow_id,
            status=resource.status,
            created_by=resource.created_by,
            created_at=resource.created_at,
            completed_at=resource.completed_at,
            updated_at=resource.updated_at,
            updated_by=resource.updated_by,
            input_data=resource.input_data,
            trigger_node_id=resource.trigger_node_id,
            error_details=resource.error_details,
            labels=resource.labels,
            approval_pending=resource.approval_pending,
            mode=resource.mode,
            execution_metadata=resource.execution_metadata,
            retried_from_execution_id=resource.retried_from_execution_id,
            trigger_type=resource.trigger_type,
            interface=resource.interface,
        )

        if self.include and len(self.include) > 0:
            if ExecutionInclude.WORKFLOW_DEFINITION in self.include:
                result.workflow_definition = WorkflowDefinition.model_construct(
                    **resource.workflow_version.workflow_definition
                )

            # Only include activities if explicitly requested
            if ExecutionInclude.ACTIVITIES in self.include:
                result.activities = [
                    ActivityData(
                        activity_id=activity.activity_name,
                        status=activity.status.value if activity.status else "unknown",
                        error_details=activity.error_details,
                        output_data=activity.output_data,
                        started_at=activity.started_at,
                        completed_at=activity.completed_at,
                        iteration=activity.iteration,
                    )
                    for activity in resource.activities
                ]

        return result


class ExecutionService(UserReferenceResolverMixin, BaseService):
    """Service for execution business logic.

    This service encapsulates all execution-related business operations,
    including creation, status management, and Temporal integration.
    """

    def __init__(
        self,
        session: AsyncSession,
        user: User,
        temporal_service: WorkflowExecutionService | None = None,
    ) -> None:
        """Initialize service with database session.

        Args:
            session: Database session for queries
            user: Current authenticated user
            temporal_service: Optional Temporal execution service for workflow operations

        """
        super().__init__(
            session,
            user,
            enrich_query_mixin=ExecutionsEnrichQueryMixin(),
            convert_resource_mixin=ExecutionsConvertResourceMixin(),
        )
        self.temporal_service = temporal_service

    @staticmethod
    def _emit_lifecycle_event(
        *,
        execution_id: UUID,
        workflow_id: UUID,
        workflow_name: str,
        action: ExecutionAction,
        mode: str | None = None,
        error_type: str | None = None,
    ) -> None:
        AuditEventDispatcher.dispatch(
            ExecutionLifecycleEvent(
                execution_id=execution_id,
                workflow_id=workflow_id,
                workflow_name=workflow_name,
                action=action,
                mode=mode,
                error_type=error_type,
            )
        )

    @staticmethod
    def _apply_trigger_schema_defaults(
        trigger_node: dict[str, Any],
        input_data: dict[str, Any],
    ) -> None:
        """Apply input_schema defaults and validate trigger input data.

        Extracts the trigger's ``input_schema``, fills in missing default
        values, then validates the result against *input_data* directly.

        Args:
            trigger_node: Trigger node dict from the workflow definition.
            input_data: Mutable input dict — modified in place.

        Raises:
            TriggerValidationError: If input_data fails schema validation.

        """
        input_schema = trigger_node.get("parameters", {}).get("input_schema")
        if not input_schema:
            return

        trigger_type = trigger_node.get("type", "")
        trigger_node_id = trigger_node.get("id")
        target = input_data

        try:
            apply_schema_defaults(target, input_schema)
        except jsonschema.ValidationError as e:
            logger.warning(
                "Trigger input validation failed",
                trigger_node_id=trigger_node_id,
                trigger_type=trigger_type,
                field_path=e.json_path,
                constraint=e.validator,
            )
            msg = f"Trigger input validation failed at {e.json_path}: {e.validator} constraint violated"
            raise TriggerValidationError(msg) from e
        except (jsonschema.SchemaError, jsonschema.exceptions.UnknownType) as e:
            logger.exception(
                "Invalid JSON Schema configured for trigger",
                trigger_node_id=trigger_node_id,
                trigger_type=trigger_type,
            )
            msg = "Trigger has an invalid JSON Schema configuration"
            raise TriggerValidationError(msg) from e
        except Unresolvable as e:
            logger.exception(
                "JSON Schema contains blocked $ref reference",
                trigger_node_id=trigger_node_id,
                trigger_type=trigger_type,
            )
            msg = "Trigger schema contains blocked $ref reference"
            raise TriggerValidationError(msg) from e

    @staticmethod
    def _normalize_trigger_input(
        trigger_node: dict[str, Any],
        input_data: dict[str, Any],
        *,
        workflow_id: UUID | None = None,
    ) -> NormalizedTriggerInput:
        """Validate and normalize trigger input, then enforce its JSONB size limit.

        Defaults and normalization can push input over the 1 MiB limit, so
        recheck it here before sending it to Temporal or storing it.

        Form Triggers use their typed form definition. Other trigger types keep
        the existing JSON Schema defaults and validation behavior.
        """
        form_definition_metadata: FormDefinitionMetadata | None = None
        if trigger_node.get("type") == NodeType.FORM_TRIGGER:
            input_data, form_definition_metadata = validate_form_trigger_submission(
                trigger_node, input_data, workflow_id=workflow_id
            )
        else:
            ExecutionService._apply_trigger_schema_defaults(trigger_node, input_data)

        input_data = validate_jsonb_size(input_data, field_name="input_data")
        return NormalizedTriggerInput(input_data=input_data, form_definition_metadata=form_definition_metadata)

    async def create_execution(
        self,
        workflow_id: UUID,
        input_data: dict[str, Any],
        trigger_node_id: str,
        *,
        use_published: bool = False,
    ) -> ExecutionRead:
        """Create and start a new workflow execution.

        This follows a two-phase creation process:
        1. Start Temporal workflow FIRST (external system validation)
        2. Create database record ONLY after Temporal accepts workflow

        This ensures no orphaned database records if Temporal rejects the workflow.

        Args:
            workflow_id: ID of workflow to execute
            input_data: Input parameters for the workflow
            trigger_node_id: Trigger node ID to start from
            use_published: If True, use the published version instead of current version

        Returns:
            Created execution with status=PENDING

        Raises:
            WorkflowNotFoundError: If workflow not found
            WorkflowNotPublishedError: If use_published=True and no published version
            FormDataValidationError: If a Form Trigger submission is invalid
            TriggerValidationError: If trigger input or configuration is invalid
            Exception: If Temporal workflow start fails

        """
        # Capture service-entry times for the full execution-creation interval.
        execution_creation_started_at = datetime.now(UTC)
        execution_creation_started_monotonic = monotonic()

        logger.info("Creating execution for workflow by user", workflow_id=workflow_id, user_id=self.user.id)

        recorder = get_metrics_recorder()
        component = ComponentLabel.EXECUTION_SERVICE

        # Step 1: Validate workflow exists and resolve version
        if use_published:
            version_join = WorkflowVersion.id == Workflow.published_version_id
        else:
            version_join = and_(  # type: ignore[assignment]
                WorkflowVersion.workflow_id == Workflow.id,
                WorkflowVersion.version == Workflow.current_version,
            )
        result = await self.session.exec(
            select(Workflow, WorkflowVersion)
            .join(WorkflowVersion, version_join)  # type: ignore[arg-type]
            .where(Workflow.id == workflow_id)
        )
        row = result.first()

        if row is None:
            if use_published:
                wf_check = await self.session.exec(select(Workflow).where(Workflow.id == workflow_id))
                if wf_check.first() is not None:
                    raise WorkflowNotPublishedError(workflow_id)
            raise WorkflowNotFoundError(workflow_id)

        workflow, workflow_version = row

        logger.info(
            "Workflow validated",
            workflow_name=workflow.name,
            version=workflow_version.version,
            schema_version=workflow_version.schema_version,
        )

        # Step 2: Resolve trigger node and validate/normalize trigger input
        workflow_def = workflow_version.workflow_definition
        trigger_node_id, trigger_node = resolve_trigger_node(workflow_def, trigger_node_id)
        normalized = self._normalize_trigger_input(trigger_node, input_data, workflow_id=workflow_id)
        await validate_execution_targets_for_execution(workflow_def)

        execution = await self._start_temporal_and_create_execution(
            workflow=workflow,
            workflow_version=workflow_version,
            input_data=normalized.input_data,
            trigger_node_id=trigger_node_id,
            recorder=recorder,
            component=component,
        )

        if normalized.form_definition_metadata is not None:
            record_form_trigger_submission(
                recorder=recorder,
                user=self.user,
                submission_started=execution_creation_started_monotonic,
                submitted_at=execution_creation_started_at,
                workflow_id=workflow.id,
                workflow_name=workflow.name,
                execution_id=execution.id,
                trigger_node_id=trigger_node_id,
                form_definition_metadata=normalized.form_definition_metadata,
            )

        return execution

    async def _start_temporal_and_create_execution(
        self,
        *,
        workflow: Workflow,
        workflow_version: WorkflowVersion,
        input_data: dict[str, Any],
        trigger_node_id: str,
        recorder: "MetricsRecorder",
        component: ComponentLabel,
        retried_from_execution_id: UUID | None = None,
        eligible_point_ids: list[str] | None = None,
        input_parameter_overrides: dict[str, dict[str, Any]] | None = None,
    ) -> ExecutionRead:
        """Start a Temporal workflow and persist the execution record.

        Shared by create_execution, retry_execution, and retry_from_failure to
        avoid duplication. Starts Temporal first, then creates the DB record.
        On DB commit failure, attempts to cancel the orphaned Temporal workflow.
        """
        # Enforce application-level concurrency cap before touching Temporal.
        # Uses a DB count of non-terminal executions — accurate across API server
        # restarts and cheaper than a Temporal round-trip.
        settings = get_settings()
        limit = settings.max_concurrent_workflows
        if limit > 0:
            active = await count_active_executions(self.session)
            if active >= limit:
                raise WorkflowConcurrencyLimitError(limit=limit, active=active)

        # Build workflow context for expression resolution.
        # Uses the reserved "workflow_context" namespace per the handbook proposal (P3).
        # "now" and "today" are NOT included here — they are resolved dynamically by the
        # workflow engine at each node execution so they reflect the current wall-clock time.
        # Users who need the execution start time can reference ${workflow_context.execution.created_at}.
        pre_generated_execution_id = str(uuid4())
        now = datetime.now(UTC)
        workflow_author = await resolve_user_display_name(self.session, workflow.created_by)
        workflow_metadata = build_workflow_metadata(
            workflow_name=workflow.name,
            workflow_id=workflow.id,
            workflow_version=workflow_version.version,
            workflow_published=workflow.published_version_id is not None,
            workflow_author=workflow_author,
            project_id=workflow.project_id,
            execution_id=pre_generated_execution_id,
            execution_mode="standard",
            created_by=self.user.display_name,
            created_by_user_id=str(self.user.id),
            created_at=now.isoformat(),
            workflow_version_id=workflow_version.id,
            retry_from_execution_id=(
                str(retried_from_execution_id) if eligible_point_ids is not None and retried_from_execution_id else None
            ),
            eligible_point_ids=eligible_point_ids,
            input_parameter_overrides=input_parameter_overrides,
        )

        # Start Temporal workflow FIRST (if temporal_service is available)
        if self.temporal_service is not None:
            logger.info("Starting Temporal workflow for execution...")
            with recorder.time(
                MetricType.WORKFLOW_START_LATENCY,
                labels={"component": component.value},
            ):
                temporal_result = await self.temporal_service.start_workflow(
                    workflow_def=workflow_version.workflow_definition,
                    workflow_name=workflow.name,
                    input_data=input_data,
                    workflow_id=str(workflow.id),
                    request_id=request_id_context_var.get(),
                    trigger_node_id=trigger_node_id,
                    workflow_metadata=workflow_metadata,
                    execution_id=pre_generated_execution_id,
                    is_builtin=workflow.is_builtin,
                )
            temporal_workflow_id = temporal_result.temporal_workflow_id
            execution_id = UUID(temporal_result.execution_id)
            logger.info(
                "Temporal workflow started",
                temporal_workflow_id=temporal_result.temporal_workflow_id,
                temporal_run_id=temporal_result.temporal_run_id,
                execution_id=execution_id,
            )
        else:
            # For testing without Temporal, use the pre-generated ID
            execution_id = UUID(pre_generated_execution_id)
            temporal_workflow_id = f"exec-{execution_id}"
            logger.warning(
                "No Temporal service available, using stub workflow ID",
                temporal_workflow_id=temporal_workflow_id,
            )

        # Create execution record in database ONLY after Temporal accepts workflow
        _, trigger_node = resolve_trigger_node(workflow_version.workflow_definition, trigger_node_id)

        # Build execution_metadata for retry-from-failure executions
        execution_metadata = None
        if eligible_point_ids is not None:
            execution_metadata = {"eligible_point_ids": eligible_point_ids}

        execution = Execution(
            id=execution_id,
            workflow_id=workflow.id,
            workflow_version_id=workflow_version.id,
            project_id=workflow.project_id,
            temporal_workflow_id=temporal_workflow_id,
            status=ExecutionStatus.PENDING,
            input_data=input_data,
            trigger_node_id=trigger_node_id,
            retried_from_execution_id=retried_from_execution_id,
            execution_metadata=execution_metadata,
            trigger_type=trigger_node.get("type"),
            interface=interface_context_var.get(),
            created_by=self.user.id,
            updated_by=self.user.id,
        )

        self.session.add(execution)
        try:
            await self.session.commit()
        except Exception as exc:
            self._emit_lifecycle_event(
                execution_id=execution.id,
                workflow_id=workflow.id,
                workflow_name=workflow.name,
                action=ExecutionAction.STARTED,
                mode=ExecutionMode.STANDARD.value,
                error_type=type(exc).__name__,
            )
            if self.temporal_service is not None:
                try:
                    await self.temporal_service.cancel_workflow(temporal_workflow_id=temporal_workflow_id)
                    logger.warning(
                        "Cancelled orphaned Temporal workflow after DB commit failure",
                        temporal_workflow_id=temporal_workflow_id,
                        execution_id=str(execution_id),
                    )
                except Exception:
                    logger.exception(
                        "Failed to cancel orphaned Temporal workflow after DB commit failure",
                        temporal_workflow_id=temporal_workflow_id,
                        execution_id=str(execution_id),
                    )
            raise

        logger.info(
            "Execution created successfully",
            execution_id=execution.id,
            temporal_workflow_id=execution.temporal_workflow_id,
        )

        recorder.record(
            MetricType.WORKFLOW_STATUS,
            value=1,
            labels={
                "workflow_id": str(workflow.id),
                "execution_id": str(execution.id),
                "status": "started",
                "workflow_type": workflow.name,
            },
        )
        recorder.increment("total_workflows")

        self._emit_lifecycle_event(
            execution_id=execution.id,
            workflow_id=workflow.id,
            workflow_name=workflow.name,
            action=ExecutionAction.STARTED,
            mode=ExecutionMode.STANDARD.value,
        )

        return await self._to_read(execution)

    async def create_execution_by_name(
        self,
        workflow_name: str,
        input_data: dict[str, Any],
        project_name: str,
    ) -> ExecutionRead:
        """Look up a workflow by name within a project and start an execution.

        Convenience method for builtin workflows where the caller knows
        the workflow name but not the ID. Automatically selects the first
        trigger from the published workflow definition.

        Args:
            workflow_name: Name of the workflow (e.g., "Document Conversion")
            input_data: Input parameters for the workflow trigger
            project_name: Project name to scope the lookup

        Returns:
            Created execution with status=PENDING

        Raises:
            WorkflowNotFoundError: If no workflow with this name exists

        """
        query = (
            select(Workflow, WorkflowVersion)
            .join(
                WorkflowVersion,
                WorkflowVersion.id == Workflow.published_version_id,  # type: ignore[arg-type]
            )
            .where(
                col(Workflow.name) == workflow_name,
                Workflow.project_id
                == select(Project.id)
                .where(
                    Project.name == project_name,
                )
                .scalar_subquery(),
            )
        )

        result = await self.session.exec(query)
        row = result.first()
        if row is None:
            raise WorkflowNotFoundError(workflow_name=workflow_name)

        workflow, workflow_version = row
        triggers = workflow_version.workflow_definition.get("triggers", [])
        if not triggers or not triggers[0].get("id"):
            msg = f"Builtin workflow '{workflow_name}' has no triggers"
            raise SafeValueError(msg)

        return await self.create_execution(
            workflow_id=workflow.id,
            input_data=input_data,
            trigger_node_id=triggers[0]["id"],
            use_published=True,
        )

    @staticmethod
    def _validate_pre_resolved_nodes(
        pre_resolved_nodes: dict[str, "PreResolvedNodeOutput"],
        target_node_id: str,
        node_ids: set[str],
        all_nodes: list[dict[str, Any]],
        workflow_def: dict[str, Any],
        *,
        execute_target: bool = True,
    ) -> None:
        """Validate pre_resolved_nodes against the workflow definition."""
        trigger_ids = {t["id"] for t in workflow_def.get("triggers", []) if "id" in t}
        invalid_pre_resolved = set(pre_resolved_nodes.keys()) - node_ids
        if invalid_pre_resolved:
            trigger_refs = invalid_pre_resolved & trigger_ids
            non_trigger_refs = invalid_pre_resolved - trigger_ids
            parts = []
            if trigger_refs:
                parts.append(f"trigger nodes cannot be pre-resolved: {sorted(trigger_refs)}")
            if non_trigger_refs:
                parts.append(f"unknown node IDs: {sorted(non_trigger_refs)}")
            msg = f"pre_resolved_nodes contains invalid entries: {'; '.join(parts)}"
            raise SafeValueError(msg)

        if execute_target and target_node_id in pre_resolved_nodes:
            msg = (
                f"target_node_id '{target_node_id}' must not appear in "
                "pre_resolved_nodes — it would be skipped instead of executed"
            )
            raise SafeValueError(msg)

        # The engine routes these by port; a mock without next_port would make it
        # schedule every successor instead of following one branch.
        for node_id, node_output in pre_resolved_nodes.items():
            node_def = next((n for n in all_nodes if n.get("id") == node_id), None)
            if (
                node_def
                and node_def.get("type") in PORT_ROUTED_NODE_TYPES
                and (not node_output.control or "next_port" not in node_output.control)
            ):
                msg = (
                    f"Pre-resolved node '{node_id}' is a {node_def['type']} node "
                    "and requires control.next_port for routing"
                )
                raise SafeValueError(msg)

    async def create_test_execution(
        self,
        workflow_id: UUID,
        target_node_id: str,
        pre_resolved_nodes: dict[str, "PreResolvedNodeOutput"],
        trigger_inputs: dict[str, Any],
        *,
        execute_target: bool = True,
        trigger_node_id: str,
    ) -> ExecutionRead:
        """Create and start a test execution for a single node.

        Test executions use mocked outputs for predecessor nodes and stop after the target node completes.

        Args:
            workflow_id: ID of workflow to execute
            target_node_id: The node to execute for real
            pre_resolved_nodes: Mock outputs for predecessor nodes
            trigger_inputs: Input data for the trigger node
            execute_target: When False, run predecessors but skip the target node
            trigger_node_id: Trigger node ID to start from

        Returns:
            Created execution with mode=TEST and status=PENDING

        Raises:
            WorkflowNotFoundError: If workflow not found
            SafeValueError: If target_node_id not found in workflow definition
            FormDataValidationError: If Form Trigger inputs are invalid
            TriggerValidationError: If a Form Trigger configuration is invalid
            Exception: If Temporal workflow start fails

        """
        logger.info(
            "Creating test execution for workflow",
            workflow_id=workflow_id,
            user_id=self.user.id,
            target_node_id=target_node_id,
        )

        recorder = get_metrics_recorder()
        component = ComponentLabel.EXECUTION_SERVICE

        # Step 1: Validate workflow exists (is_enabled intentionally not checked —
        # users may test nodes in disabled/draft workflows during development)
        result = await self.session.exec(
            select(Workflow, WorkflowVersion)
            .join(
                WorkflowVersion,
                and_(
                    WorkflowVersion.workflow_id == Workflow.id,
                    WorkflowVersion.version == Workflow.current_version,
                ),
            )
            .where(Workflow.id == workflow_id)
        )
        row = result.first()

        if row is None:
            raise WorkflowNotFoundError(workflow_id)

        workflow, workflow_version = row

        logger.info(
            "Workflow validated for test execution",
            workflow_name=workflow.name,
            version=workflow_version.version,
            schema_version=workflow_version.schema_version,
        )

        # Step 2: Validate target_node_id exists in workflow definition
        workflow_def = workflow_version.workflow_definition
        all_nodes = workflow_def.get("nodes", [])
        node_ids = {node["id"] for node in all_nodes if "id" in node}

        if target_node_id not in node_ids:
            msg = (
                f"Target node '{target_node_id}' not found in workflow. "
                f"Available nodes: {sorted(node_ids)}. "
                "Note: trigger nodes are not valid test targets."
            )
            raise SafeValueError(msg)

        self._validate_pre_resolved_nodes(
            pre_resolved_nodes,
            target_node_id,
            node_ids,
            all_nodes,
            workflow_def,
            execute_target=execute_target,
        )

        # The trigger remains the workflow entry point during a node test, so
        # normalize Form Trigger inputs before they reach the trigger activity.
        # Keep unknown trigger IDs on their existing Temporal-service error path.
        test_trigger_node = next(
            (trigger for trigger in workflow_def.get("triggers", []) if trigger.get("id") == trigger_node_id),
            None,
        )
        if test_trigger_node is not None and test_trigger_node.get("type") == NodeType.FORM_TRIGGER:
            trigger_inputs = self._normalize_trigger_input(
                test_trigger_node,
                trigger_inputs,
                workflow_id=workflow_id,
            ).input_data

        # Convert PreResolvedNodeOutput objects to dicts for Temporal and metadata
        pre_resolved_dicts = {node_id: output.model_dump() for node_id, output in pre_resolved_nodes.items()}

        # When execute_target is False, add the target to pre_resolved so it's
        # skipped by Temporal while predecessors still run. The target will still
        # be scheduled and "complete" (returning pre-resolved output immediately),
        # which triggers stop_after_nodes and prevents successor execution.
        if not execute_target and target_node_id not in pre_resolved_dicts:
            pre_resolved_dicts[target_node_id] = {"output": {}, "control": None}

        # Step 3: Build workflow context for expression resolution (test mode).
        # "now" and "today" are resolved dynamically per-node by the workflow engine.
        pre_generated_execution_id = str(uuid4())
        now = datetime.now(UTC)
        workflow_author = await resolve_user_display_name(self.session, workflow.created_by)
        workflow_metadata = build_workflow_metadata(
            workflow_name=workflow.name,
            workflow_id=workflow.id,
            workflow_version=workflow_version.version,
            workflow_published=workflow.published_version_id is not None,
            workflow_author=workflow_author,
            project_id=workflow.project_id,
            execution_id=pre_generated_execution_id,
            execution_mode="test",
            created_by=self.user.display_name,
            created_by_user_id=str(self.user.id),
            created_at=now.isoformat(),
            workflow_version_id=workflow_version.id,
        )

        # Step 4: Start Temporal workflow with test parameters (if temporal_service is available)
        if self.temporal_service is not None:
            logger.info("Starting Temporal workflow for test execution...")
            with recorder.time(
                MetricType.WORKFLOW_START_LATENCY,
                labels={"component": component.value},
            ):
                temporal_result = await self.temporal_service.start_workflow(
                    workflow_def=workflow_def,
                    workflow_name=workflow.name,
                    input_data=trigger_inputs,
                    workflow_id=str(workflow.id),
                    request_id=request_id_context_var.get(),
                    trigger_node_id=trigger_node_id,
                    pre_resolved_outputs=pre_resolved_dicts,
                    stop_after_nodes=[target_node_id],
                    include_node_results=True,  # Include results in response for test executions
                    workflow_metadata=workflow_metadata,
                    execution_id=pre_generated_execution_id,
                )
            temporal_workflow_id = temporal_result.temporal_workflow_id
            execution_id = UUID(temporal_result.execution_id)
            logger.info(
                "Temporal test workflow started",
                temporal_workflow_id=temporal_result.temporal_workflow_id,
                temporal_run_id=temporal_result.temporal_run_id,
                execution_id=execution_id,
            )
        else:
            # For testing without Temporal, use the pre-generated ID
            execution_id = UUID(pre_generated_execution_id)
            temporal_workflow_id = f"test-exec-{execution_id}"
            logger.warning(
                "No Temporal service available, using stub workflow ID", temporal_workflow_id=temporal_workflow_id
            )

        # Step 4: Create execution record in database with TEST mode
        test_trigger_type: str | None = None
        for trigger in workflow_def.get("triggers", []):
            if trigger.get("type") in {t.value for t in NodeType if t.value.endswith("_trigger")}:
                test_trigger_type = trigger.get("type")
                break

        execution = Execution(
            id=execution_id,
            workflow_id=workflow.id,
            workflow_version_id=workflow_version.id,
            project_id=workflow.project_id,
            temporal_workflow_id=temporal_workflow_id,
            status=ExecutionStatus.PENDING,
            mode=ExecutionMode.TEST,
            input_data=trigger_inputs,
            trigger_node_id=trigger_node_id,
            trigger_type=test_trigger_type,
            interface=interface_context_var.get(),
            execution_metadata={
                "target_node_id": target_node_id,
                "pre_resolved_nodes": pre_resolved_dicts,
                "execute_target": execute_target,
            },
            created_by=self.user.id,
            updated_by=self.user.id,
        )

        self.session.add(execution)
        await self.session.commit()

        logger.info(
            "Test execution created successfully",
            execution_id=execution.id,
            temporal_workflow_id=execution.temporal_workflow_id,
            mode="test",
        )

        recorder.record(
            MetricType.WORKFLOW_STATUS,
            value=1,
            labels={
                "workflow_id": str(workflow.id),
                "execution_id": str(execution.id),
                "status": "started",
                "workflow_type": workflow.name,
                "execution_mode": "test",
            },
        )

        # Intentionally omitting total_workflows/active_workflows gauge increments
        # to avoid skewing production metrics with test executions

        return await self._to_read(execution)

    async def _to_read(self, execution: Execution, include: set[ExecutionInclude] | None = None) -> ExecutionRead:
        """Convert an Execution to its response model, with user references resolved.

        Every ExecutionRead this service hands out is built here, so no endpoint can
        return one with unresolved created_by/updated_by.
        """
        mixin = ExecutionsConvertResourceMixin(include) if include is not None else self.convert_resource_mixin
        read: ExecutionRead = mixin.convert_resource(execution)
        await self.resolve_user_references([read])
        return read

    async def get_execution(self, execution_id: UUID, *, include: set[ExecutionInclude] | None = None) -> ExecutionRead:
        """Get an execution by ID.

        Args:
            execution_id: Execution ID
            include: Optional set of related data to include (workflow_definition, activities)

        Returns:
            ExecutionRead object

        Raises:
            ExecutionNotFoundError: If execution not found

        """
        # Build query with conditional eager loading based on include parameter
        query = (
            select(Execution)
            .where(Execution.id == execution_id)
            .options(selectinload(Execution.workflow))  # type: ignore[arg-type]
            .options(selectinload(Execution.workflow_version))  # type: ignore[arg-type]
        )

        # Eagerly load activities if activities is requested
        if include and ExecutionInclude.ACTIVITIES in include:
            query = query.options(selectinload(Execution.activities))  # type: ignore[arg-type]

        result = await self.session.exec(query)
        execution = result.one_or_none()

        if execution is None:
            raise ExecutionNotFoundError(execution_id)

        await self._emit_completion_metrics(execution)

        return await self._to_read(execution, include if include is not None else set())

    async def list_executions(
        self,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        query_params_items: Iterable[tuple[str, str]] | None = None,
        *,
        include_total: bool = False,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> "ExecutionListResponse":
        """List executions with filtering, sorting, and pagination.

        Args:
            limit: Maximum number of executions to return (default 20)
            cursor: Cursor token for pagination
            sort: Sort parameter (e.g., "created_at", "-status")
            query_params_items: Raw query parameter items from request (for filtering)
            include_total: Whether to include total count in response
            allowed_projects: Optional project scope filter for authorization

        Returns:
            ExecutionListResponse with executions, pagination metadata, and optional total

        """
        # Use unified list_resources method with overridden methods
        return await self.list_resources(
            model=Execution,
            response_type=ExecutionListResponse,
            limit=limit,
            cursor=cursor,
            sort=sort or "-created_at",  # Default DESC sort if none provided
            query_params_items=query_params_items,
            include_total=include_total,
            allowed_projects=allowed_projects,
        )

    async def list_child_executions(
        self,
        parent_execution_id: UUID,
        node_id: str | None = None,
        *,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        include_total: bool = False,
        allowed_projects: AllowedProjectsResult | None = None,
    ) -> ExecutionListResponse:
        """List child (sub-workflow) executions spawned by a parent execution.

        Read-only lookup that reuses the already-persisted parent-child
        relationship: a child execution records ``parent_execution_id`` and
        ``parent_node_id`` in its ``execution_metadata`` when the Sub-workflow
        setup activity creates it. No new data is written.

        The ``execution_metadata`` match is pushed into the shared ``list_resources``
        pipeline as ``extra_predicates`` (a JSONB filter applied directly to the
        paginated and COUNT queries), so each page's database work is bounded by the
        page size rather than materializing every matching child id into an
        unbounded ``IN (...)`` restriction. The endpoint still inherits cursor
        pagination, project-visibility scoping, eager-loaded workflow metadata, and
        the automatic ``id`` sort tiebreaker that makes ordering deterministic —
        including ``for_each`` children created in the same instant. This keeps
        ``parent_execution_id`` / ``parent_node_id`` out of the model-wide
        ``__filterable_fields__`` (they are not exposed as public list filters).

        Args:
            parent_execution_id: Parent execution whose children to list. It is
                matched against the string stored in each child's
                ``execution_metadata``.
            node_id: Optional parent Sub-workflow node id, to scope results to a
                single node. A ``for_each`` node spawns one child per iteration.
            limit: Maximum number of children per page.
            cursor: Cursor token for pagination.
            sort: Sort parameter (defaults to ``created_at`` ascending).
            include_total: Whether to include the total count.
            allowed_projects: Optional project scope filter for authorization.

        Returns:
            ExecutionListResponse of child executions.

        Raises:
            ExecutionNotFoundError: If the parent execution does not exist.

        """
        # Verify the parent execution exists (mirrors ``list_execution_activities``);
        # a children lookup for an unknown parent is a 404, not an empty page.
        parent_result = await self.session.exec(select(Execution).where(Execution.id == parent_execution_id))
        if parent_result.one_or_none() is None:
            raise ExecutionNotFoundError(parent_execution_id)

        predicates: list[ColumnElement[bool]] = [
            col(Execution.execution_metadata)["parent_execution_id"].astext == str(parent_execution_id)
        ]
        if node_id is not None:
            predicates.append(col(Execution.execution_metadata)["parent_node_id"].astext == node_id)

        return await self.list_resources(
            model=Execution,
            response_type=ExecutionListResponse,
            limit=limit,
            cursor=cursor,
            sort=sort or "created_at",
            include_total=include_total,
            allowed_projects=allowed_projects,
            extra_predicates=predicates,
        )

    async def list_execution_activities(
        self,
        execution_id: UUID,
        limit: int = 20,
        cursor: str | None = None,
        sort: str | None = None,
        query_params_items: Iterable[tuple[str, str]] | None = None,
        *,
        include_total: bool = False,
    ) -> ActivityExecutionListResponse:
        """List activities for an execution with cursor-based pagination.

        Activities are automatically synced to the database in real-time by the
        ActivitySyncService running in the Temporal worker. This method queries
        the database for the current state with pagination support.

        Args:
            execution_id: Execution ID
            limit: Maximum number of activities to return (default 20)
            cursor: Cursor token for pagination
            sort: Sort parameter (e.g., "created_at", "-created_at")
            query_params_items: Raw query parameter items from request (for filtering)
            include_total: Whether to include total count in response

        Returns:
            ActivityExecutionListResponse with activities and pagination metadata

        Raises:
            ExecutionNotFoundError: If execution not found

        """
        # Verify execution exists
        exec_result = await self.session.exec(select(Execution).where(Execution.id == execution_id))
        if exec_result.one_or_none() is None:
            raise ExecutionNotFoundError(execution_id)

        # Inject execution_id as a filter param alongside any caller-supplied params
        execution_filter = [("execution_id", str(execution_id))]
        if query_params_items:
            execution_filter.extend(query_params_items)

        # The internal control_data field is excluded from the public model schema
        # and serialization.
        return await self.list_resources(
            model=ActivityExecution,
            response_type=ActivityExecutionListResponse,
            response_type_converter=lambda activity: activity,
            limit=limit,
            cursor=cursor,
            sort=sort or "-created_at",
            query_params_items=execution_filter,
            include_total=include_total,
        )

    async def _emit_completion_metrics(self, execution: Execution) -> None:
        """Emit workflow and activity metrics on first terminal-state read.

        Delegates to ``emission.emit_completion_metrics`` which owns the
        dedup set, terminal-state check and all metric recording.
        """
        recorder = get_metrics_recorder()
        await emit_completion_metrics(self.session, execution, recorder)

    async def handle_activity_callback(
        self,
        execution_id: UUID,
        activity_id: str,
        signal_data: dict[str, Any],
    ) -> None:
        """Handle an external callback for an async-completion activity.

        Routes the callback to either complete or fail the Temporal activity
        based on the signal_data status field.

        Args:
            execution_id: Execution ID
            activity_id: Activity ID from workflow definition
            signal_data: Callback payload (must contain "status" field)

        Raises:
            ExecutionNotFoundError: If execution not found
            TemporalUnavailableError: If Temporal service unavailable

        """
        execution = await self.get_execution(execution_id)

        if self.temporal_service is None:
            operation = "activity callback"
            raise TemporalUnavailableError(operation)

        logger.info(
            "Handling activity callback",
            activity_id=activity_id,
            execution_id=execution_id,
            temporal_workflow_id=execution.temporal_workflow_id,
            status=signal_data.get("status"),
        )

        status = signal_data.get("status")
        if status == "failed":
            error_msg, error_type, has_error_detail = resolve_signal_failure_message(signal_data.get("error"))
            error_msg = error_msg[:MAX_CALLBACK_ERROR_MSG_LENGTH]
            # Keep ErrorType prefix when a real message exists; empty fallback is already actionable.
            application_message = f"{error_type}: {error_msg}" if has_error_detail else error_msg

            error = ApplicationError(
                application_message,
                type=error_type,
                non_retryable=True,
            )
            await self.temporal_service.fail_async_activity(
                temporal_workflow_id=execution.temporal_workflow_id,
                activity_id=activity_id,
                error=error,
            )
        elif status == "cancelled":
            reason = signal_data.get("reason", "Invocation cancelled")
            msg = f"InvocationCancelledError: {reason}"[:MAX_CALLBACK_ERROR_MSG_LENGTH]
            error = ApplicationError(
                msg,
                type="InvocationCancelledError",
                non_retryable=True,
            )
            await self.temporal_service.fail_async_activity(
                temporal_workflow_id=execution.temporal_workflow_id,
                activity_id=activity_id,
                error=error,
            )
        else:
            # Fail-open: any non-"failed"/non-"cancelled" status (including "approved",
            # "rejected", "completed") completes the activity. The workflow routes based
            # on the output data (e.g., approval decision), not the Temporal activity state.
            await self.temporal_service.complete_async_activity(
                temporal_workflow_id=execution.temporal_workflow_id,
                activity_id=activity_id,
                result={"output": signal_data},
            )

        logger.info(
            "Activity callback handled",
            activity_id=activity_id,
            execution_id=execution_id,
            status=status,
        )

    async def cancel_execution(self, execution_id: UUID) -> None:
        """Cancel a running workflow execution.

        Requests Temporal to cancel the workflow. The actual status update
        to CANCELLED happens asynchronously via activity_sync_service.

        Args:
            execution_id: Execution ID to cancel

        Raises:
            ExecutionNotFoundError: If execution not found
            ExecutionInTerminalStateError: If execution is in a terminal state
            TemporalUnavailableError: If Temporal service is unavailable

        """
        query = (
            select(Execution).where(Execution.id == execution_id).options(selectinload(Execution.workflow))  # type: ignore[arg-type]
        )
        result = await self.session.exec(query)
        execution = result.one_or_none()

        if execution is None:
            raise ExecutionNotFoundError(execution_id)

        if execution.status in TERMINAL_EXECUTION_STATUSES:
            raise ExecutionInTerminalStateError(
                execution_id=execution_id,
                status=execution.status.value,
                operation="cancel",
            )

        if self.temporal_service is None:
            operation = "workflow cancellation"
            raise TemporalUnavailableError(operation)

        logger.info(
            "Requesting workflow cancellation",
            execution_id=execution_id,
            temporal_workflow_id=execution.temporal_workflow_id,
            current_status=execution.status.value,
        )

        try:
            await self.temporal_service.cancel_workflow(temporal_workflow_id=execution.temporal_workflow_id)
        except Exception as exc:
            self._emit_lifecycle_event(
                execution_id=execution.id,
                workflow_id=execution.workflow_id,
                workflow_name=execution.workflow.name,
                action=ExecutionAction.CANCELLED,
                mode=execution.mode.value,
                error_type=type(exc).__name__,
            )
            raise

        # Best-effort: cancel any in-flight Execution Plane work linked to
        # this execution.  Execution Plane work use async-completion, so the
        # Temporal cancellation above does not reach work running externally.
        try:
            await cancel_execution_plane_work_for_execution(execution_id)
        except Exception:
            logger.exception(
                "Best-effort Execution Plane work cancellation failed",
                execution_id=execution_id,
            )

        # Best-effort: cancel any in-flight agentic invocations linked to
        # this execution.  Agentic activities use async-completion so the
        # Temporal cancel above does not reach the running agent process.
        try:
            # InvocationService owns the rest: it marks each invocation CANCELLED
            # and cancels the builtin workflow running it.  It is constructed
            # here rather than inside the bridge module so temporal_service --
            # this service's dependency -- does not have to travel through a
            # module that never uses it.
            await cancel_invocations_for_execution(
                self.session,
                execution_id,
                InvocationService(self.session, self.user, temporal_service=self.temporal_service),
            )
        except Exception:
            logger.exception(
                "Best-effort invocation cancellation failed",
                execution_id=execution_id,
            )

        self._emit_lifecycle_event(
            execution_id=execution.id,
            workflow_id=execution.workflow_id,
            workflow_name=execution.workflow.name,
            action=ExecutionAction.CANCELLED,
            mode=execution.mode.value,
        )

    def _record_retry_request(self, retry_kind: str, outcome: str) -> None:
        """Record retry request metric (fire-and-forget).

        Args:
            retry_kind: Type of retry (standard, from_failure)
            outcome: Request outcome (accepted, rejected, or error)

        """
        try:
            recorder = get_metrics_recorder()
            recorder.record(
                MetricType.WORKFLOW_RETRY_REQUESTS,
                value=1,
                labels={
                    "retry_kind": retry_kind,
                    "outcome": outcome,
                },
            )
        except Exception:  # noqa: BLE001
            logger.debug("Failed to record retry request metric", exc_info=True)

    def _resolve_retry_trigger_node(
        self,
        workflow_definition: dict[str, Any],
        trigger_node_id: str,
        retry_kind: RetryKind,
    ) -> str:
        """Resolve a retry trigger and record malformed definitions as rejected."""
        try:
            resolved_trigger_node_id, _ = resolve_trigger_node(workflow_definition, trigger_node_id)
        except SafeValueError:
            self._record_retry_request(retry_kind.value, "rejected")
            raise
        return resolved_trigger_node_id

    @staticmethod
    async def _get_failed_step_types(session: AsyncSession, execution_id: UUID) -> list[str]:
        """Extract and normalize failed step types from execution activities.

        Returns normalized, deduplicated, sorted list of failed node types.
        Bounded to maximum 50 entries. Uses existing node-type vocabulary.

        Args:
            session: Database session
            execution_id: Source execution ID

        Returns:
            List of failed step type names (e.g., ['http_request', 'llm_call'])

        """
        from syntara.workflows.models.activity_execution import ActivityExecution, ActivityStatus  # noqa: PLC0415

        result = await session.exec(
            select(ActivityExecution)
            .where(ActivityExecution.execution_id == execution_id)
            .where(ActivityExecution.status == ActivityStatus.FAILED)
        )
        failed_activities = result.all()

        failed_types: set[str] = set()
        for activity in failed_activities:
            if activity.node_type is not None:
                failed_types.add(activity.node_type.value)

        # Sort deterministically and bound to 50 entries
        return sorted(failed_types)[:50]

    async def retry_execution(self, execution_id: UUID) -> ExecutionRead:
        """Retry a completed execution, re-running with the same version and inputs.

        Creates a new execution that copies workflow_version_id, input_data, and
        trigger_node_id from the original. The new execution records its lineage
        via retried_from_execution_id.

        Args:
            execution_id: ID of the execution to retry

        Returns:
            The newly created execution with status=PENDING

        Raises:
            ExecutionNotFoundError: If execution not found
            ExecutionNotRetryableError: If execution is not in a terminal state or is a test run

        """
        # Step 1: Fetch original execution with workflow relationship
        query = (
            select(Execution).where(Execution.id == execution_id).options(selectinload(Execution.workflow))  # type: ignore[arg-type]
        )
        result = await self.session.exec(query)
        original = result.one_or_none()

        if original is None:
            self._record_retry_request(RetryKind.STANDARD.value, "rejected")
            raise ExecutionNotFoundError(execution_id)

        # Step 2: Validate retryability
        if original.status not in TERMINAL_EXECUTION_STATUSES:
            self._record_retry_request(RetryKind.STANDARD.value, "rejected")
            raise ExecutionNotRetryableError(
                execution_id, f"execution is in {original.status.value} state (must be terminal)"
            )

        if original.mode == ExecutionMode.TEST:
            self._record_retry_request(RetryKind.STANDARD.value, "rejected")
            raise ExecutionNotRetryableError(execution_id, "test executions cannot be retried")

        # Step 3: Fetch the workflow version used by the original execution
        version_result = await self.session.exec(
            select(WorkflowVersion).where(WorkflowVersion.id == original.workflow_version_id)
        )
        workflow_version = version_result.one_or_none()
        if workflow_version is None:
            self._record_retry_request(RetryKind.STANDARD.value, "rejected")
            raise ExecutionNotRetryableError(execution_id, "original workflow version no longer exists")

        logger.info(
            "Retrying execution",
            original_execution_id=execution_id,
            workflow_id=original.workflow_id,
            workflow_version_id=workflow_version.id,
        )

        # Step 5: Resolve trigger node from the original version's definition
        workflow_def = workflow_version.workflow_definition
        if original.trigger_node_id is None:
            self._record_retry_request(RetryKind.STANDARD.value, "rejected")
            msg = "Cannot retry execution: original execution has no trigger_node_id recorded"
            raise SafeValueError(msg)
        trigger_node_id = self._resolve_retry_trigger_node(
            workflow_def,
            original.trigger_node_id,
            RetryKind.STANDARD,
        )

        recorder = get_metrics_recorder()
        component = ComponentLabel.EXECUTION_SERVICE

        try:
            new_execution = await self._start_temporal_and_create_execution(
                workflow=original.workflow,
                workflow_version=workflow_version,
                input_data=original.input_data,
                trigger_node_id=trigger_node_id,
                recorder=recorder,
                component=component,
                retried_from_execution_id=original.id,
            )
        except Exception:
            # Infrastructure failures are distinct from ineligible requests.
            self._record_retry_request(RetryKind.STANDARD.value, "error")
            raise

        self._record_retry_request(RetryKind.STANDARD.value, "accepted")
        try:
            from syntara.audit.emitter import request_id_context_var  # noqa: PLC0415
            from syntara.workflows.audit.retry_requested import WorkflowRetryRequestedEvent  # noqa: PLC0415

            AuditEventDispatcher.dispatch(
                WorkflowRetryRequestedEvent(
                    execution_id=new_execution.id,
                    source_execution_id=execution_id,
                    retry_kind=RetryKind.STANDARD.value,
                    request_id=request_id_context_var.get(),
                )
            )
        except Exception:  # noqa: BLE001
            logger.warning("Failed to emit retry telemetry after persistence", exc_info=True)

        return new_execution

    @staticmethod
    def _to_preview_response(validation: RetryValidation) -> RetryFromFailureValidationResponse:
        """Map the internal validation verdict onto the preview response model."""
        return RetryFromFailureValidationResponse(
            eligible=validation.eligible,
            reason=validation.reason,
            eligible_point_ids=validation.eligible_point_ids,
            sanitized_node_ids=validation.sanitized_node_ids,
            auto_included_node_ids=validation.auto_included_node_ids,
            sanitized_replacements=validation.sanitized_replacements,
            step_count_by_eligible_point=validation.step_count_by_eligible_point,
            total_step_count=validation.total_step_count,
            retained_result_count=validation.retained_result_count,
        )

    async def preview_retry_from_failure(
        self, execution_id: UUID, retry_point_ids: list[str] | None = None
    ) -> RetryFromFailureValidationResponse:
        """Report whether this execution can be retried, and what would re-run.

        Backs ``GET /executions/{id}/retry-from-failure-preview``. Takes no
        input overrides. When ``retry_point_ids`` is omitted, reports the
        default — every currently failed node. When supplied, reports the
        validated selection and exact counts for that subset, including
        deduplicating shared downstream steps.

        Never mutates any state. The same validation chain runs again inside
        :meth:`retry_from_failure` for the actual selection, so this preview
        can never be the authority on whether a retry will succeed.

        Raises:
            ExecutionNotFoundError: If the source execution is gone.

        """
        validation = await validate_retry_from_failure(self.session, execution_id, retry_point_ids or [])
        logger.info(
            "Retry preview",
            execution_id=execution_id,
            retry_point_ids=retry_point_ids,
            eligible=validation.eligible,
            reason=validation.reason,
            eligible_point_count=len(validation.eligible_point_ids),
            retained_result_count=validation.retained_result_count,
        )
        return self._to_preview_response(validation)

    async def retry_from_failure(
        self,
        execution_id: UUID,
        retry_point_ids: list[str],
        input_parameter_overrides: dict[str, dict[str, Any]] | None = None,
    ) -> ExecutionRead:
        """Retry an execution from failure points.

        Independently repeats the full validation chain before doing any work
        — never assumes the validate endpoint was called first. On success,
        creates a new execution linked to the source via
        ``retried_from_execution_id`` (the same lineage field used by plain
        retries) running the exact workflow version *retained from the
        original run* — later edits to the definition never affect a retry
        (R10) — and triggers a Temporal run carrying
        ``retry_from_execution_id``, the eligible retry points, and any
        validated input parameter overrides for the engine's node
        classification and parameter application.

        Args:
            execution_id: ID of the source (failed) execution
            retry_point_ids: Retry points to resume from; a subset may be
                passed when multiple parallel branches failed
            input_parameter_overrides: Per-starting-node input parameter
                overrides for this run only (SDP AC-14/R10c). Validated, never
                persisted to the definition.

        Returns:
            The newly created execution with status=PENDING

        Raises:
            ExecutionNotFoundError: If the source execution is gone
            ExecutionNotRetryableFromFailureError: If validation rejects the retry

        """
        # Re-validates the actual selection rather than trusting any earlier preview:
        # the preview reports the default (all failed nodes) and cannot speak for a
        # subset or for the supplied overrides.
        try:
            validation = await validate_retry_from_failure(
                self.session, execution_id, retry_point_ids, input_parameter_overrides
            )
        except ExecutionNotFoundError:
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise

        if not validation.eligible:
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise ExecutionNotRetryableFromFailureError(execution_id, validation.reason or "retry validation failed")
        logger.info(
            "Retry validation",
            execution_id=execution_id,
            eligible=validation.eligible,
            eligible_point_ids=validation.eligible_point_ids,
            override_node_ids=sorted(input_parameter_overrides or {}),
        )

        # Loaded again rather than returned by the validator, which keeps its
        # own instance internal. The row is needed for the fields below, and the
        # load doubles as the deletion check: deleting a project cascades to its
        # executions, so the source can vanish between validation and here.
        # The execution status is deliberately NOT re-checked. Validation already
        # asserted it, and every status write in the codebase is guarded against
        # leaving a terminal state, so a FAILED/COMPLETED_WITH_ERRORS row cannot
        # transition before the retry is dispatched.
        result = await self.session.exec(select(Execution).where(Execution.id == execution_id))
        source = result.one_or_none()
        if source is None:  # Deleted between validation and retry
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise ExecutionNotFoundError(execution_id)

        workflow_result = await self.session.exec(select(Workflow).where(Workflow.id == source.workflow_id))
        workflow = workflow_result.one_or_none()
        if workflow is None:
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise ExecutionNotFoundError(execution_id)

        snapshot_result = await self.session.exec(
            select(WorkflowVersion).where(WorkflowVersion.id == source.workflow_version_id)
        )
        snapshot_version = snapshot_result.one_or_none()
        if snapshot_version is None:
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise ExecutionNotRetryableFromFailureError(execution_id, "original workflow version no longer exists")

        if source.trigger_node_id is None:
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "rejected")
            raise ExecutionNotRetryableFromFailureError(
                execution_id, "source execution has no trigger_node_id recorded"
            )
        trigger_node_id = self._resolve_retry_trigger_node(
            snapshot_version.workflow_definition,
            source.trigger_node_id,
            RetryKind.FROM_FAILURE,
        )

        validated_overrides = input_parameter_overrides or {}
        logger.info(
            "Retrying execution from failure",
            source_execution_id=execution_id,
            workflow_id=source.workflow_id,
            eligible_point_ids=validation.eligible_point_ids,
            override_node_ids=sorted(validated_overrides),
            created_by=str(self.user.id),
        )

        recorder = get_metrics_recorder()
        component = ComponentLabel.EXECUTION_SERVICE

        try:
            new_execution = await self._start_temporal_and_create_execution(
                workflow=workflow,
                workflow_version=snapshot_version,
                input_data=source.input_data,
                trigger_node_id=trigger_node_id,
                recorder=recorder,
                component=component,
                retried_from_execution_id=source.id,
                eligible_point_ids=validation.eligible_point_ids,
                input_parameter_overrides=validated_overrides,
            )
        except Exception:
            # Infrastructure failures are distinct from ineligible requests.
            self._record_retry_request(RetryKind.FROM_FAILURE.value, "error")
            raise

        self._record_retry_request(RetryKind.FROM_FAILURE.value, "accepted")
        try:
            from syntara.audit.emitter import request_id_context_var  # noqa: PLC0415
            from syntara.workflows.audit.retry_requested import WorkflowRetryRequestedEvent  # noqa: PLC0415

            failed_step_types = await self._get_failed_step_types(self.session, execution_id)
            node_count = (
                len(snapshot_version.workflow_definition.get("nodes", []))
                if snapshot_version.workflow_definition
                else 0
            )

            AuditEventDispatcher.dispatch(
                WorkflowRetryRequestedEvent(
                    execution_id=new_execution.id,
                    source_execution_id=execution_id,
                    retry_kind=RetryKind.FROM_FAILURE.value,
                    node_count=node_count,
                    failed_step_types=failed_step_types,
                    request_id=request_id_context_var.get(),
                )
            )
        except Exception:  # noqa: BLE001
            logger.warning("Failed to emit retry telemetry after persistence", exc_info=True)

        return new_execution

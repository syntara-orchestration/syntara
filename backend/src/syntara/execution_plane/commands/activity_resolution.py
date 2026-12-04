"""Runtime-context resolution for Execution Plane command activities."""

from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol, cast
from uuid import UUID

from pydantic import ValidationError
from sqlalchemy.orm import selectinload
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.utils import execution_plane_supported_node_types, execution_plane_work_item_id
from syntara.workflow_core.models import ActivityName, APIExecutorParameters, ExecutionTargetProfile, NodeType
from syntara.workflow_runtime.engines.temporal.services.temporal_execution_service import (
    TemporalExecutionService,
)
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import (
    matches_loop_iteration_id,
    strip_loop_iteration_suffixes,
)
from syntara.workflows.models.activity_execution import ActivityExecution
from syntara.workflows.models.execution import Execution
from syntara.workflows.models.workflow_definition import WorkflowDefinition, WorkflowNode

if TYPE_CHECKING:
    from syntara.workflows.models.workflow_version import WorkflowVersion


@dataclass(frozen=True)
class RuntimeActivityIdentity:
    """The runtime identities propagated by a Temporal activity."""

    execution_id: UUID
    temporal_activity_id: str
    canvas_node_id: str


@dataclass(frozen=True)
class CompletionResolution:
    """The identities required to deliver a Temporal activity completion."""

    execution: Execution
    node: WorkflowNode
    temporal_activity_id: str


@dataclass(frozen=True)
class TerminalCompletionResolution:
    """A correlated activity that cannot be resolved to a workflow node."""

    execution: Execution
    temporal_activity_id: str
    error: str


@dataclass(frozen=True)
class CanvasNodeResolution:
    """A canvas-node lookup result for a validated workflow definition."""

    node: WorkflowNode | None


CompletionResolutionResult = CompletionResolution | TerminalCompletionResolution | None


class CompletionResolutionStrategy(Protocol):
    """Resolve a completion callback without requiring a persisted activity."""

    async def resolve(
        self,
        context: AOCommandContext,
        work_item_id: UUID,
        runtime_context: Mapping[str, object] | None,
    ) -> CompletionResolutionResult:
        """Return the completion identities, or None when uncorrelated."""
        ...


@dataclass(frozen=True)
class CredentialResolution:
    """The identities required to authorize a workload credential."""

    execution: Execution
    node: WorkflowNode
    temporal_activity_is_terminal: bool


class CredentialResolutionStrategy(Protocol):
    """Resolve a credential callback using Temporal as the activity-state source."""

    async def resolve(
        self,
        context: AOCommandContext,
        work_item_id: UUID,
        runtime_context: Mapping[str, object] | None,
    ) -> CredentialResolution | None:
        """Return the credential identities, or None when uncorrelated."""
        ...


class CompletionRuntimeContextResolutionStrategy:
    """Resolve completion callbacks from their runtime identities."""

    async def resolve(
        self,
        context: AOCommandContext,
        work_item_id: UUID,
        runtime_context: Mapping[str, object] | None,
    ) -> CompletionResolutionResult:
        """Resolve by the correlated execution and Temporal activity IDs."""
        identity = _runtime_activity_identity(work_item_id, runtime_context)
        if identity is None:
            return None

        execution = await _load_execution(context.session, identity.execution_id)
        if execution is None:
            return None
        legacy = runtime_context is not None and "canvas_node_id" not in runtime_context
        canvas_node = _canvas_node(execution, identity.canvas_node_id)
        if legacy:
            node = await _resolve_canvas_node(context.session, execution, identity, canvas_node, legacy=True)
            if node is None:
                return None
        elif canvas_node is None:
            return TerminalCompletionResolution(
                execution=execution,
                temporal_activity_id=identity.temporal_activity_id,
                error="Workflow definition could not be validated",
            )
        elif canvas_node.node is None:
            return TerminalCompletionResolution(
                execution=execution,
                temporal_activity_id=identity.temporal_activity_id,
                error=f"Workflow node '{identity.canvas_node_id}' was not found",
            )
        else:
            node = canvas_node.node
        return CompletionResolution(
            execution=execution,
            node=node,
            temporal_activity_id=identity.temporal_activity_id,
        )


class CredentialRuntimeContextResolutionStrategy:
    """Resolve credential callbacks from their runtime and Temporal identities."""

    async def resolve(
        self,
        context: AOCommandContext,
        work_item_id: UUID,
        runtime_context: Mapping[str, object] | None,
    ) -> CredentialResolution | None:
        """Resolve an active activity from its workflow node and Temporal history."""
        identity = _runtime_activity_identity(work_item_id, runtime_context)
        if identity is None:
            return None

        execution = await _load_execution(context.session, identity.execution_id)
        if execution is None:
            return None
        node = await _resolve_canvas_node(
            context.session,
            execution,
            identity,
            _canvas_node(execution, identity.canvas_node_id),
            legacy=runtime_context is not None and "canvas_node_id" not in runtime_context,
        )
        if node is None:
            return None

        terminal = await _temporal_activity_is_terminal(
            context.temporal_service,
            execution,
            identity.temporal_activity_id,
            node,
        )
        if terminal is None:
            return None
        return CredentialResolution(
            execution=execution,
            node=node,
            temporal_activity_is_terminal=terminal,
        )


def _runtime_activity_identity(
    work_item_id: UUID,
    runtime_context: Mapping[str, object] | None,
) -> RuntimeActivityIdentity | None:
    """Validate the runtime identities carried by an Execution Plane command."""
    execution_id = runtime_context.get("execution_id") if runtime_context is not None else None
    temporal_activity_id = runtime_context.get("temporal_activity_id") if runtime_context is not None else None
    legacy = runtime_context is not None and "canvas_node_id" not in runtime_context
    canvas_node_id = (
        runtime_context.get("canvas_node_id", temporal_activity_id) if runtime_context is not None else None
    )
    if (
        not isinstance(execution_id, str)
        or not isinstance(temporal_activity_id, str)
        or not isinstance(canvas_node_id, str)
    ):
        return None
    try:
        execution_uuid = UUID(execution_id)
    except ValueError:
        return None
    if work_item_id != execution_plane_work_item_id(execution_uuid, temporal_activity_id):
        return None
    if not legacy and strip_loop_iteration_suffixes(temporal_activity_id) != canvas_node_id:
        return None
    return RuntimeActivityIdentity(
        execution_id=execution_uuid,
        temporal_activity_id=temporal_activity_id,
        canvas_node_id=canvas_node_id,
    )


async def _load_execution(session: AsyncSession, execution_uuid: UUID) -> Execution | None:
    execution_result = await session.exec(
        select(Execution).where(col(Execution.id) == execution_uuid).options(selectinload(Execution.workflow_version))  # type: ignore[arg-type]
    )
    return execution_result.one_or_none()


def _canvas_node(execution: Execution, canvas_node_id: str) -> CanvasNodeResolution | None:
    definition = _validated_definition(execution)
    if definition is None:
        return None
    node = next((candidate for candidate in definition.nodes if candidate.id == canvas_node_id), None)
    return CanvasNodeResolution(node=node)


def _validated_definition(execution: Execution) -> WorkflowDefinition | None:
    workflow_version = cast("WorkflowVersion | None", execution.workflow_version)
    if workflow_version is None:
        return None
    try:
        definition = WorkflowDefinition.model_validate(workflow_version.workflow_definition)
    except ValidationError:
        return None
    return definition


async def _resolve_canvas_node(
    session: AsyncSession,
    execution: Execution,
    identity: RuntimeActivityIdentity,
    canvas_node: CanvasNodeResolution | None,
    *,
    legacy: bool,
) -> WorkflowNode | None:
    """Use persisted activity evidence for old loop callbacks lacking a canvas ID."""
    if canvas_node is not None and canvas_node.node is not None:
        return canvas_node.node
    if not legacy:
        return None
    activity = await session.get(
        ActivityExecution, execution_plane_work_item_id(execution.id, identity.temporal_activity_id)
    )
    if (
        activity is None
        or activity.execution_id != execution.id
        or activity.temporal_activity_id != identity.temporal_activity_id
    ):
        return None
    definition = _validated_definition(execution)
    if definition is None:
        return None
    candidates = [
        candidate
        for candidate in definition.nodes
        if candidate.type == activity.node_type.value
        and matches_loop_iteration_id(activity.activity_name, candidate.id)
        and matches_loop_iteration_id(identity.temporal_activity_id, candidate.id)
    ]
    return candidates[0] if len(candidates) == 1 else None


async def _temporal_activity_is_terminal(
    temporal_service: TemporalExecutionService | None,
    execution: Execution,
    temporal_activity_id: str,
    node: WorkflowNode,
) -> bool | None:
    """Return a Temporal activity's terminal state, or None when it cannot be found."""
    if temporal_service is None:
        return None
    node_type = NodeType(node.type)
    is_ep_http = (
        node_type == NodeType.HTTP_REQUEST
        and isinstance(node.parameters, APIExecutorParameters)
        and isinstance(node.parameters.execution_profile, ExecutionTargetProfile)
    )
    if node_type not in execution_plane_supported_node_types() and not is_ep_http:
        return None
    # AAP workflow nodes dispatch to the Execution Plane under their own
    # activity, which does not share the node type's name. Executions started
    # before the dispatch switch scheduled the legacy in-process activity, so
    # histories may carry either name.
    expected_activity_names = (
        {ActivityName.AAP_WORKFLOW_JOB_TEMPLATE_EP, ActivityName.AAP_WORKFLOW_JOB_TEMPLATE}
        if node_type is NodeType.AAP_WORKFLOW_JOB_TEMPLATE
        else {ActivityName[node_type.name]}
    )
    workflow_handle = temporal_service.temporal_client.get_workflow_handle(execution.temporal_workflow_id)
    history = await workflow_handle.fetch_history()

    scheduled_event_id = next(
        (
            event.event_id
            for event in history.events
            if (attrs := event.activity_task_scheduled_event_attributes) is not None
            and attrs.activity_id == temporal_activity_id
            and attrs.activity_type is not None
            and attrs.activity_type.name in {name.value for name in expected_activity_names}
        ),
        None,
    )
    if scheduled_event_id is None:
        return None

    terminal = False
    for event in history.events:
        started = event.activity_task_started_event_attributes
        if started is not None and started.scheduled_event_id == scheduled_event_id:
            terminal = False

        terminal_attributes = (
            event.activity_task_completed_event_attributes,
            event.activity_task_failed_event_attributes,
            event.activity_task_timed_out_event_attributes,
            event.activity_task_canceled_event_attributes,
        )
        if any(attrs is not None and attrs.scheduled_event_id == scheduled_event_id for attrs in terminal_attributes):
            terminal = True
    return terminal

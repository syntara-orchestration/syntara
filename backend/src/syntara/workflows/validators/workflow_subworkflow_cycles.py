"""Cycle detection for published Sub-workflow dependencies."""

from collections import defaultdict, deque
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflow_core.models import NodeType, SubWorkflowExecutorParameters
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationFinding, ValidationSeverity
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion

WorkflowContext = tuple[UUID | None, str]


@dataclass(frozen=True)
class _DependencyReference:
    node_id: str | None
    workflow_id: UUID
    trigger_id: str


@dataclass(frozen=True)
class _DependencyEdge:
    target: WorkflowContext
    node_id: str | None


def _trigger_ids(definition: Mapping[str, Any]) -> list[str]:
    triggers = definition.get("triggers")
    if not isinstance(triggers, list):
        return []
    return [
        trigger_id
        for trigger in triggers
        if isinstance(trigger, Mapping) and isinstance((trigger_id := trigger.get("id")), str)
    ]


def _reachable_node_ids(definition: Mapping[str, Any], trigger_id: str) -> set[str]:
    raw_edges = definition.get("edges")
    if not isinstance(raw_edges, list):
        return set()

    successors: dict[str, list[str]] = defaultdict(list)
    for edge in raw_edges:
        if isinstance(edge, Mapping) and isinstance(edge.get("from"), str) and isinstance(edge.get("to"), str):
            successors[edge["from"]].append(edge["to"])

    reachable = {trigger_id}
    pending = deque([trigger_id])
    while pending:
        current = pending.popleft()
        for successor in successors.get(current, []):
            if successor not in reachable:
                reachable.add(successor)
                pending.append(successor)
    return reachable


def _reachable_subworkflow_references(
    definition: Mapping[str, Any],
    trigger_id: str,
) -> list[_DependencyReference]:
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return []

    reachable = _reachable_node_ids(definition, trigger_id)
    references: list[_DependencyReference] = []
    for node in nodes:
        if not isinstance(node, Mapping) or node.get("type") != NodeType.SUB_WORKFLOW:
            continue
        node_id = node.get("id") if isinstance(node.get("id"), str) else None
        if node_id is None or node_id not in reachable:
            continue

        parameters = node.get("parameters")
        if not isinstance(parameters, Mapping):
            continue
        workflow_id = parameters.get("workflow_id")
        trigger_node_id = parameters.get("trigger_node_id")
        if not isinstance(workflow_id, str) or not isinstance(trigger_node_id, str) or not trigger_node_id:
            continue
        try:
            target_id = SubWorkflowExecutorParameters.parse_workflow_id(workflow_id)
        except ValueError:
            continue
        references.append(_DependencyReference(node_id, target_id, trigger_node_id))
    return references


async def _load_published_workflows(
    session: AsyncSession,
    workflow_ids: set[UUID],
    project_id: UUID,
    can_read_target_workflow: Callable[[UUID, UUID, Mapping[str, str]], Awaitable[bool]] | None = None,
) -> tuple[dict[UUID, tuple[UUID | None, Mapping[str, Any]]], dict[UUID | None, str]]:
    if not workflow_ids:
        return {}, {}

    workflow_result = await session.exec(
        select(Workflow).where(col(Workflow.id).in_(workflow_ids), Workflow.project_id == project_id)
    )
    workflows = {workflow.id: workflow for workflow in workflow_result.all()}
    if can_read_target_workflow is not None:
        # Read-check transitive children too: never load or traverse a workflow the caller cannot
        # read, so cycle findings can never disclose an unreadable workflow's definition, triggers,
        # or step ids. A cycle visible only through an unreadable child is deferred to publish,
        # which runs with full access.
        workflows = {
            loaded_id: loaded_workflow
            for loaded_id, loaded_workflow in workflows.items()
            if await can_read_target_workflow(loaded_id, project_id, loaded_workflow.labels or {})
        }
    version_ids = {workflow.published_version_id for workflow in workflows.values()}
    version_ids.discard(None)
    if not version_ids:
        return {}, {}

    version_result = await session.exec(select(WorkflowVersion).where(col(WorkflowVersion.id).in_(version_ids)))
    versions = {version.id: version for version in version_result.all()}
    published: dict[UUID, tuple[UUID | None, Mapping[str, Any]]] = {}
    names: dict[UUID | None, str] = {}
    for workflow_id, workflow in workflows.items():
        version_id = workflow.published_version_id
        version = versions.get(version_id) if version_id is not None else None
        if (
            version is None
            or version.workflow_id != workflow_id
            or not isinstance(version.workflow_definition, Mapping)
        ):
            continue
        published[workflow_id] = (workflow.project_id, version.workflow_definition)
        names[workflow_id] = workflow.name
    return published, names


def _has_selected_subworkflow_trigger(definition: Mapping[str, Any], trigger_id: str) -> bool:
    triggers = definition.get("triggers")
    if not isinstance(triggers, list):
        return False
    return any(
        isinstance(trigger, Mapping)
        and trigger.get("id") == trigger_id
        and trigger.get("type") == NodeType.SUBWORKFLOW_TRIGGER
        for trigger in triggers
    )


async def _lookup_root_workflow_name(session: AsyncSession, workflow_id: UUID, project_id: UUID) -> str | None:
    """Return the root workflow's display name (the draft definition being validated does not carry it)."""
    result = await session.exec(
        select(Workflow.name).where(Workflow.id == workflow_id, Workflow.project_id == project_id)
    )
    name = result.first()
    return name if isinstance(name, str) else None


async def _initial_workflow_names(
    session: AsyncSession, workflow_id: UUID | None, project_id: UUID
) -> dict[UUID | None, str]:
    """Seed the workflow-id -> name map with the root workflow's name, when it has one."""
    if workflow_id is None:
        return {}
    name = await _lookup_root_workflow_name(session, workflow_id, project_id)
    return {workflow_id: name} if name is not None else {}


def _collect_trigger_names(
    definitions: Mapping[UUID, tuple[UUID | None, Mapping[str, Any]]],
) -> dict[WorkflowContext, str]:
    """Map each (workflow, trigger) context to the trigger's display name, falling back to its id."""
    trigger_names: dict[WorkflowContext, str] = {}
    for context_workflow_id, (_project_id, definition) in definitions.items():
        raw_triggers = definition.get("triggers")
        if not isinstance(raw_triggers, list):
            continue
        for trigger in raw_triggers:
            if not isinstance(trigger, Mapping):
                continue
            trigger_id = trigger.get("id")
            if not isinstance(trigger_id, str):
                continue
            trigger_label = trigger.get("name")
            trigger_names[(context_workflow_id, trigger_id)] = (
                trigger_label if isinstance(trigger_label, str) and trigger_label else trigger_id
            )
    return trigger_names


async def _build_dependency_graph(
    session: AsyncSession,
    workflow_definition: Mapping[str, Any],
    project_id: UUID,
    workflow_id: UUID | None,
    *,
    excluded_workflow_ids: set[UUID] | None = None,
    can_read_target_workflow: Callable[[UUID, UUID, Mapping[str, str]], Awaitable[bool]] | None = None,
) -> tuple[
    dict[WorkflowContext, list[_DependencyEdge]],
    list[WorkflowContext],
    dict[UUID | None, str],
    dict[WorkflowContext, str],
]:
    root_contexts = [(workflow_id, trigger_id) for trigger_id in _trigger_ids(workflow_definition)]
    definitions: dict[UUID, tuple[UUID | None, Mapping[str, Any]]] = {}
    if workflow_id is not None:
        definitions[workflow_id] = (project_id, workflow_definition)

    # Human-readable names so cycle findings read "wf-A → wf-B → wf-A" rather than raw UUIDs.
    # Child names come from the loaded Workflow rows; the root's name is looked up once (the draft
    # definition does not carry it). Any name that cannot be resolved falls back to the id.
    workflow_names = await _initial_workflow_names(session, workflow_id, project_id)

    graph: dict[WorkflowContext, list[_DependencyEdge]] = {}
    pending = deque((context, workflow_definition) for context in root_contexts)
    while pending:
        contexts: list[tuple[WorkflowContext, Mapping[str, Any]]] = []
        seen_in_batch: set[WorkflowContext] = set()
        while pending:
            context, definition = pending.popleft()
            if context not in graph and context not in seen_in_batch:
                contexts.append((context, definition))
                seen_in_batch.add(context)

        references_by_context = {
            context: _reachable_subworkflow_references(definition, context[1]) for context, definition in contexts
        }
        target_ids = {
            reference.workflow_id
            for references in references_by_context.values()
            for reference in references
            if reference.workflow_id != workflow_id and reference.workflow_id not in (excluded_workflow_ids or set())
        }
        newly_loaded, newly_names = await _load_published_workflows(
            session, target_ids - definitions.keys(), project_id, can_read_target_workflow=can_read_target_workflow
        )
        definitions.update(newly_loaded)
        workflow_names.update(newly_names)

        for context, _ in contexts:
            graph[context] = []
            for reference in references_by_context[context]:
                target = definitions.get(reference.workflow_id)
                if target is None:
                    continue
                target_project_id, target_definition = target
                if target_project_id != project_id or not _has_selected_subworkflow_trigger(
                    target_definition, reference.trigger_id
                ):
                    continue

                target_context = (reference.workflow_id, reference.trigger_id)
                graph[context].append(_DependencyEdge(target_context, reference.node_id))
                if target_context not in graph:
                    pending.append((target_context, target_definition))

    return graph, root_contexts, workflow_names, _collect_trigger_names(definitions)


def _cycle_findings(
    graph: Mapping[WorkflowContext, list[_DependencyEdge]],
    roots: list[WorkflowContext],
    workflow_names: Mapping[UUID | None, str] | None = None,
    trigger_names: Mapping[WorkflowContext, str] | None = None,
) -> list[ValidationFinding]:
    workflow_names = workflow_names or {}
    trigger_names = trigger_names or {}
    colors: dict[WorkflowContext, int] = {}
    findings: dict[tuple[str | None, tuple[WorkflowContext, ...]], ValidationFinding] = {}

    for root in roots:
        if colors.get(root, 0) != 0:
            continue

        active_path = [root]
        active_positions = {root: 0}
        stack: list[tuple[WorkflowContext, int]] = [(root, 0)]
        colors[root] = 1
        while stack:
            context, edge_index = stack[-1]
            edges = graph.get(context, [])
            if edge_index >= len(edges):
                stack.pop()
                active_path.pop()
                active_positions.pop(context)
                colors[context] = 2
                continue

            edge = edges[edge_index]
            stack[-1] = (context, edge_index + 1)
            target_color = colors.get(edge.target, 0)
            if target_color == 1:
                cycle_start = active_positions[edge.target]
                cycle = (*active_path[cycle_start:], edge.target)
                key = (edge.node_id, cycle)
                workflow_path = " → ".join(
                    workflow_names.get(workflow_id) or str(workflow_id) for workflow_id, _ in cycle
                )
                trigger_path = " → ".join(
                    trigger_names.get((workflow_id, trigger_id)) or trigger_id for workflow_id, trigger_id in cycle
                )
                findings[key] = ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=(
                        f"Sub-workflow dependency cycle detected ({workflow_path}; triggers {trigger_path}). "
                        "Remove or redirect this Sub-workflow step to break the cycle."
                    ),
                    node_id=edge.node_id,
                    field_path="parameters.workflow_id",
                )
            elif target_color == 0:
                active_positions[edge.target] = len(active_path)
                active_path.append(edge.target)
                stack.append((edge.target, 0))
                colors[edge.target] = 1
    return list(findings.values())


async def validate_subworkflow_dependency_cycles(
    session: AsyncSession,
    workflow_definition: Mapping[str, Any],
    project_id: UUID,
    workflow_id: UUID | None,
    *,
    excluded_workflow_ids: set[UUID] | None = None,
    can_read_target_workflow: Callable[[UUID, UUID, Mapping[str, str]], Awaitable[bool]] | None = None,
) -> list[ValidationFinding]:
    """Report cycles reachable from workflow triggers through selected child triggers."""
    graph, roots, workflow_names, trigger_names = await _build_dependency_graph(
        session,
        workflow_definition,
        project_id,
        workflow_id,
        excluded_workflow_ids=excluded_workflow_ids,
        can_read_target_workflow=can_read_target_workflow,
    )
    return _cycle_findings(graph, roots, workflow_names, trigger_names)

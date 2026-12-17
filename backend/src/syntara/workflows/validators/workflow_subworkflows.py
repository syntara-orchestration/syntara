"""Database-backed validation for sub-workflow references."""

from collections.abc import Awaitable, Callable, Mapping
from typing import Any
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.workflow_core.models import NodeType, SubWorkflowExecutorParameters
from syntara.workflow_core.utils.namespace_resolver import TEMPLATE_PATTERN
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationFinding, ValidationSeverity
from syntara.workflows.models.workflow import Workflow
from syntara.workflows.models.workflow_version import WorkflowVersion
from syntara.workflows.validators.workflow_definition import (
    _known_node_output_schema,
    _output_types_compatible,
    _schema_type_at_path,
)
from syntara.workflows.validators.workflow_subworkflow_cycles import validate_subworkflow_dependency_cycles

from .template_expressions import extract_element_expressions

NodeTarget = tuple[str | None, UUID, str, Mapping[str, Any]]
TargetWorkflow = tuple[str | None, UUID, UUID | None, Mapping[str, Any] | None]
TargetWorkflowReadCheck = Callable[[UUID, UUID, Mapping[str, str]], Awaitable[bool]]
_SUBWORKFLOW_OUTPUT_PATH_PREFIX = ("outputs",)
_MAX_SCHEMA_PATH_DEPTH = 64


def _invalid_reference_finding(message: str, node_id: str | None, field_path: str) -> ValidationFinding:
    return ValidationFinding(
        severity=ValidationSeverity.error,
        category=ValidationCategory.invalid_reference,
        message=message,
        node_id=node_id,
        field_path=field_path,
    )


def _collect_subworkflow_targets(
    nodes: list[Any],
) -> tuple[list[NodeTarget], set[UUID], list[ValidationFinding]]:
    node_targets: list[NodeTarget] = []
    target_ids: set[UUID] = set()
    findings: list[ValidationFinding] = []

    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != NodeType.SUB_WORKFLOW:
            continue

        parameters = node.get("parameters")
        workflow_id = parameters.get("workflow_id") if isinstance(parameters, dict) else None
        trigger_node_id = parameters.get("trigger_node_id") if isinstance(parameters, dict) else None
        input_mapping = parameters.get("input_mapping") if isinstance(parameters, dict) else None
        if not isinstance(input_mapping, Mapping):
            input_mapping = {}
        node_id = node.get("id") if isinstance(node.get("id"), str) else None

        target_id: UUID | None = None
        if not isinstance(workflow_id, str):
            findings.append(
                _invalid_reference_finding(
                    "A sub-workflow step must select a child workflow in this Project.",
                    node_id,
                    "parameters.workflow_id",
                )
            )
        else:
            try:
                target_id = SubWorkflowExecutorParameters.parse_workflow_id(workflow_id)
            except ValueError as exc:
                findings.append(_invalid_reference_finding(str(exc), node_id, "parameters.workflow_id"))

        if not isinstance(trigger_node_id, str) or not trigger_node_id:
            findings.append(
                _invalid_reference_finding(
                    "A sub-workflow step must select a Subworkflow Trigger in the child workflow.",
                    node_id,
                    "parameters.trigger_node_id",
                )
            )
        if target_id is None or not isinstance(trigger_node_id, str) or not trigger_node_id:
            continue

        target_ids.add(target_id)
        node_targets.append((node_id, target_id, trigger_node_id, input_mapping))

    return node_targets, target_ids, findings


async def _load_target_workflows(
    session: AsyncSession,
    node_targets: list[NodeTarget],
    *,
    project_id: UUID,
    can_read_target_workflow: TargetWorkflowReadCheck | None = None,
) -> tuple[dict[UUID, TargetWorkflow], set[UUID]]:
    target_ids = {target_id for _, target_id, _, _ in node_targets}
    workflow_result = await session.exec(select(Workflow).where(col(Workflow.id).in_(target_ids)))
    workflows = {row.id: row for row in workflow_result.all()}

    unreadable_ids: set[UUID] = set()
    readable_ids = set(workflows)
    if can_read_target_workflow is not None:
        readable_ids.clear()
        for target_id, loaded_workflow in workflows.items():
            if loaded_workflow.project_id != project_id:
                # Verify path: a cross-Project child must be indistinguishable from a missing or
                # permission-denied one. Otherwise a caller with only parent workflow:read could
                # probe whether a UUID exists in another Project. Treat it as unreadable so it is
                # omitted from targets and reported as "no longer available". The distinct
                # same-Project message is kept only on the save/publish path (callback is None).
                unreadable_ids.add(target_id)
                continue
            if await can_read_target_workflow(target_id, project_id, loaded_workflow.labels or {}):
                readable_ids.add(target_id)
            else:
                unreadable_ids.add(target_id)

    selected_ids = {
        workflows[target_id].published_version_id for _, target_id, _, _ in node_targets if target_id in readable_ids
    }
    selected_ids.discard(None)
    versions: dict[UUID, WorkflowVersion] = {}
    if selected_ids:
        version_result = await session.exec(select(WorkflowVersion).where(col(WorkflowVersion.id).in_(selected_ids)))
        versions = {version.id: version for version in version_result.all()}
    targets: dict[UUID, TargetWorkflow] = {}
    for _, target_id, _, _ in node_targets:
        target_workflow_record = workflows.get(target_id)
        if target_workflow_record is None:
            continue
        if target_id in unreadable_ids:
            # Treat an unreadable child exactly like an unavailable reference. In
            # particular, don't expose its publication state or trigger contract.
            continue
        selected_id = target_workflow_record.published_version_id
        version = versions.get(selected_id) if selected_id is not None else None
        if version is None or version.workflow_id != target_id:
            targets[target_id] = (target_workflow_record.name, target_workflow_record.project_id, None, None)
            continue
        targets[target_id] = (
            target_workflow_record.name,
            target_workflow_record.project_id,
            version.id,
            version.workflow_definition,
        )
    return targets, unreadable_ids


def _get_selected_subworkflow_trigger(
    definition: Mapping[str, Any] | None,
    trigger_node_id: str,
) -> Mapping[str, Any] | None:
    if not isinstance(definition, Mapping):
        return None
    triggers = definition.get("triggers")
    if not isinstance(triggers, list):
        return None
    return next(
        (
            trigger
            for trigger in triggers
            if isinstance(trigger, Mapping)
            and trigger.get("type") == NodeType.SUBWORKFLOW_TRIGGER
            and trigger.get("id") == trigger_node_id
        ),
        None,
    )


def _required_trigger_input_names(trigger: Mapping[str, Any]) -> list[str]:
    parameters = trigger.get("parameters")
    input_schema = parameters.get("input_schema") if isinstance(parameters, Mapping) else None
    required = input_schema.get("required") if isinstance(input_schema, Mapping) else None
    if not isinstance(required, list):
        return []
    return [name for name in required if isinstance(name, str)]


def _referenced_child_output_paths(
    workflow_definition: Mapping[str, Any],
    subworkflow_node_id: str | None,
) -> set[tuple[str, ...]]:
    """Find declared output paths referenced through a Sub-workflow expression."""
    if subworkflow_node_id is None:
        return set()

    triggers = workflow_definition.get("triggers")
    nodes = workflow_definition.get("nodes")
    elements = [*(triggers if isinstance(triggers, list) else []), *(nodes if isinstance(nodes, list) else [])]
    referenced_paths: set[tuple[str, ...]] = set()
    for element in elements:
        if not isinstance(element, dict):
            continue
        for expression, _field_path in extract_element_expressions(element, include_script_code=True):
            scope, *path = expression.split(".")
            if scope != subworkflow_node_id or not path:
                continue
            outputs_field, *output_path = path
            if (outputs_field,) != _SUBWORKFLOW_OUTPUT_PATH_PREFIX or not output_path:
                continue
            referenced_paths.add(tuple(output_path))
    return referenced_paths


def _allows_composed_schema_path(
    schema: Mapping[str, Any],
    path: tuple[str, ...],
    depth: int,
) -> bool | None:
    """Check paths through JSON Schema composition keywords when present."""
    constraints: list[bool] = []
    for union_key in ("anyOf", "oneOf"):
        branches = schema.get(union_key)
        if isinstance(branches, list) and branches:
            constraints.append(
                any(
                    isinstance(branch, Mapping) and _schema_allows_nested_path(branch, path, depth + 1)
                    for branch in branches
                )
            )
    all_of = schema.get("allOf")
    if isinstance(all_of, list) and all_of:
        constraints.append(
            all(
                isinstance(branch, Mapping) and _schema_allows_nested_path(branch, path, depth + 1) for branch in all_of
            )
        )
    return all(constraints) if constraints else None


def _allows_object_schema_path(
    schema: Mapping[str, Any],
    segment: str,
    remaining: tuple[str, ...],
    depth: int,
) -> bool:
    """Check an object property or additional property against its schema."""
    properties = schema.get("properties")
    if isinstance(properties, Mapping) and segment in properties:
        child_schema = properties[segment]
        return not remaining or (
            isinstance(child_schema, Mapping) and _schema_allows_nested_path(child_schema, remaining, depth + 1)
        )

    if schema.get("additionalProperties") is False:
        return False
    additional_schema = schema.get("additionalProperties")
    return (
        not remaining
        or not isinstance(additional_schema, Mapping)
        or _schema_allows_nested_path(additional_schema, remaining, depth + 1)
    )


def _allows_array_schema_path(
    schema: Mapping[str, Any],
    segment: str,
    remaining: tuple[str, ...],
    depth: int,
) -> bool:
    """Check a numeric array index and its item schema."""
    item_schema = schema.get("items")
    return (
        segment.isdecimal()
        and isinstance(item_schema, Mapping)
        and (not remaining or _schema_allows_nested_path(item_schema, remaining, depth + 1))
    )


def _schema_allows_nested_path(schema: Mapping[str, Any], path: tuple[str, ...], depth: int = 0) -> bool:
    """Check a nested path, treating paths beyond the depth limit as undeclared."""
    if not path or not schema:
        return True
    if depth >= _MAX_SCHEMA_PATH_DEPTH:
        # This produces the existing non-blocking warning instead of silently accepting an unchecked path.
        return False

    composed_result = _allows_composed_schema_path(schema, path, depth)
    if composed_result is False:
        return False

    schema_type = schema.get("type")
    schema_types = schema_type if isinstance(schema_type, list) else [schema_type]
    has_object_type = "object" in schema_types or schema_type is None
    has_array_type = "array" in schema_types
    if not has_object_type and not has_array_type:
        return False

    segment, *remaining = path
    remaining_path = tuple(remaining)
    object_path_allowed = has_object_type and _allows_object_schema_path(schema, segment, remaining_path, depth)
    # A union type may allow the path through either its object or array branch.
    array_path_allowed = has_array_type and _allows_array_schema_path(schema, segment, remaining_path, depth)
    direct_schema_allows_path = object_path_allowed or array_path_allowed
    return direct_schema_allows_path if composed_result is None else composed_result and direct_schema_allows_path


def _is_declared_output_path(output_schema: Mapping[str, Any] | None, path: tuple[str, ...]) -> bool:
    """Check that the first path segment is public and nested segments fit its schema."""
    if not path or not isinstance(output_schema, Mapping):
        return False

    properties = output_schema.get("properties")
    if not isinstance(properties, Mapping) or path[0] not in properties:
        return False

    field_schema = properties[path[0]]
    return len(path) == 1 or (isinstance(field_schema, Mapping) and _schema_allows_nested_path(field_schema, path[1:]))


def _declared_output_type_for_expression(
    expression: str,
    nodes_by_id: Mapping[str, dict[str, Any]],
    subworkflow_output_schemas: Mapping[str, dict[str, Any]],
) -> str | None:
    match = TEMPLATE_PATTERN.fullmatch(expression.strip())
    if match is None:
        return None

    source_id, separator, source_path = match.group(1).partition(".")
    if not separator:
        return None

    source_segments = source_path.split(".")
    prefix_length = len(_SUBWORKFLOW_OUTPUT_PATH_PREFIX)
    if (
        tuple(source_segments[:prefix_length]) == _SUBWORKFLOW_OUTPUT_PATH_PREFIX
        and len(source_segments) > prefix_length
    ):
        output_schema = subworkflow_output_schemas.get(source_id)
        is_missing, source_type = _schema_type_at_path(output_schema, ".".join(source_segments[prefix_length:]))
        return None if is_missing else source_type

    source_schema = _known_node_output_schema(nodes_by_id.get(source_id, {}))
    is_missing, source_type = _schema_type_at_path(source_schema, source_path)
    return None if is_missing else source_type


def _parent_input_type_findings(
    *,
    node_id: str | None,
    input_mapping: Mapping[str, Any],
    input_schema: Mapping[str, Any],
    nodes_by_id: Mapping[str, dict[str, Any]],
    subworkflow_output_schemas: Mapping[str, dict[str, Any]],
) -> list[ValidationFinding]:
    findings: list[ValidationFinding] = []
    for input_path, expression in input_mapping.items():
        if not isinstance(input_path, str) or not isinstance(expression, str):
            continue
        _input_missing, input_type = _schema_type_at_path(dict(input_schema), input_path)
        source_type = _declared_output_type_for_expression(expression, nodes_by_id, subworkflow_output_schemas)
        if input_type is None or source_type is None or _output_types_compatible(source_type, input_type):
            continue
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message=(
                    f"Input mapping for '{input_path}' has source type '{source_type}', "
                    f"but the child input expects '{input_type}'."
                ),
                node_id=node_id,
                field_path=f"parameters.input_mapping.{input_path}",
            )
        )
    return findings


def _validate_target_workflow(
    target_workflow: TargetWorkflow | None,
    project_id: UUID,
    trigger_node_id: str,
    node_id: str | None,
    input_mapping: Mapping[str, Any],
    parent_workflow_definition: Mapping[str, Any],
) -> list[ValidationFinding]:
    if target_workflow is None:
        return [
            _invalid_reference_finding(
                "The selected child workflow is no longer available.", node_id, "parameters.workflow_id"
            )
        ]

    _workflow_name, target_project_id, selected_version_id, selected_definition = target_workflow
    if target_project_id != project_id:
        return [
            _invalid_reference_finding(
                "A sub-workflow step must reference a workflow in the same Project.",
                node_id,
                "parameters.workflow_id",
            )
        ]
    if selected_version_id is None:
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.invalid_reference,
                message="The selected child workflow has no published version",
                node_id=node_id,
                field_path="parameters.workflow_id",
            )
        ]
    selected_trigger = _get_selected_subworkflow_trigger(selected_definition, trigger_node_id)
    if selected_trigger is None:
        return [
            _invalid_reference_finding(
                "The selected Subworkflow Trigger is not available in the latest published child workflow version.",
                node_id,
                "parameters.trigger_node_id",
            )
        ]

    findings = [
        ValidationFinding(
            severity=ValidationSeverity.error,
            category=ValidationCategory.missing_field,
            message=f"The selected child workflow requires input '{input_name}', not provided in input_mapping",
            node_id=node_id,
            field_path=f"parameters.input_mapping.{input_name}",
        )
        for input_name in _required_trigger_input_names(selected_trigger)
        if input_name not in input_mapping
    ]

    trigger_parameters = selected_trigger.get("parameters")
    output_schema = trigger_parameters.get("output_schema") if isinstance(trigger_parameters, Mapping) else None
    referenced_paths = _referenced_child_output_paths(parent_workflow_definition, node_id)
    stale_output_paths = sorted(path for path in referenced_paths if not _is_declared_output_path(output_schema, path))
    findings.extend(
        [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.invalid_reference,
                message=(
                    f"Parent references child output '{'.'.join(path)}' which is not declared "
                    "by the selected Subworkflow Trigger"
                ),
                node_id=node_id,
                field_path=f"outputs.{'.'.join(path)}",
            )
            for path in stale_output_paths
        ]
    )
    return findings


def validate_self_referencing_subworkflows(definition: Mapping[str, Any], workflow_id: UUID) -> list[ValidationFinding]:
    """Reject ``sub_workflow`` steps that directly target the workflow being published.

    A step whose ``workflow_id`` equals the publishing workflow's own id makes the workflow
    invoke itself -- a direct loop. The offending step is named so the author can fix it. Only the
    direct self-reference is covered here; indirect/transitive cycles are out of scope.
    """
    findings: list[ValidationFinding] = []
    for node in definition.get("nodes", []):
        if not isinstance(node, dict) or node.get("type") != NodeType.SUB_WORKFLOW:
            continue
        parameters = node.get("parameters")
        raw_reference = parameters.get("workflow_id") if isinstance(parameters, dict) else None
        try:
            # Compare as UUIDs so a differently-cased self id cannot slip past a string match.
            referenced = UUID(str(raw_reference)) if raw_reference else None
        except (ValueError, TypeError):
            referenced = None
        if referenced is not None and referenced == workflow_id:
            node_id = node.get("id")
            step_name = node.get("name") or node_id or "a sub-workflow step"
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.cycle_detected,
                    message=(
                        f'Sub-workflow step "{step_name}" references the workflow it belongs to, which '
                        f"would make the workflow call itself. Point it at a different published workflow "
                        f"before publishing."
                    ),
                    node_id=node_id if isinstance(node_id, str) else None,
                )
            )
    return findings


async def validate_subworkflow_project_references(
    session: AsyncSession,
    workflow_definition: dict[str, Any],
    project_id: UUID,
    workflow_id: UUID | None = None,
    can_read_target_workflow: TargetWorkflowReadCheck | None = None,
) -> list[ValidationFinding]:
    """Validate child targets, declared outputs, required inputs, and compatible input mappings.

    Missing required inputs, unpublished children, undeclared outputs, invalid child references,
    and incompatible mapped types are errors. Saving drafts with these findings remains allowed;
    publishing and Builder runs are blocked until the known contract issues are fixed. Runtime
    checks still protect published parents when a child changes after publication.
    """
    nodes = workflow_definition.get("nodes", [])
    if not isinstance(nodes, list):
        return []

    node_targets, target_ids, findings = _collect_subworkflow_targets(nodes)
    if not target_ids:
        return findings
    targets, unreadable_ids = await _load_target_workflows(
        session,
        node_targets,
        project_id=project_id,
        can_read_target_workflow=can_read_target_workflow,
    )
    nodes_by_id = {node["id"]: node for node in nodes if isinstance(node, dict) and isinstance(node.get("id"), str)}
    subworkflow_output_schemas: dict[str, dict[str, Any]] = {}
    for node_id, target_id, trigger_node_id, _ in node_targets:
        target_workflow = targets.get(target_id)
        if node_id is None or target_workflow is None:
            continue
        _, target_project_id, version_id, target_definition = target_workflow
        if target_project_id != project_id or version_id is None:
            continue
        trigger = _get_selected_subworkflow_trigger(target_definition, trigger_node_id)
        parameters = trigger.get("parameters") if isinstance(trigger, Mapping) else None
        output_schema = parameters.get("output_schema") if isinstance(parameters, Mapping) else None
        if isinstance(output_schema, dict):
            subworkflow_output_schemas[node_id] = output_schema

    for node_id, target_id, trigger_node_id, input_mapping in node_targets:
        target_workflow = targets.get(target_id)
        findings.extend(
            _validate_target_workflow(
                target_workflow,
                project_id,
                trigger_node_id,
                node_id,
                input_mapping,
                workflow_definition,
            )
        )
        if target_workflow is None or target_workflow[1] != project_id or target_workflow[2] is None:
            continue
        trigger = _get_selected_subworkflow_trigger(target_workflow[3], trigger_node_id)
        parameters = trigger.get("parameters") if isinstance(trigger, Mapping) else None
        input_schema = parameters.get("input_schema") if isinstance(parameters, Mapping) else None
        if isinstance(input_schema, Mapping):
            findings.extend(
                _parent_input_type_findings(
                    node_id=node_id,
                    input_mapping=input_mapping,
                    input_schema=input_schema,
                    nodes_by_id=nodes_by_id,
                    subworkflow_output_schemas=subworkflow_output_schemas,
                )
            )
    findings.extend(
        await validate_subworkflow_dependency_cycles(
            session,
            workflow_definition,
            project_id,
            workflow_id,
            excluded_workflow_ids=unreadable_ids,
            can_read_target_workflow=can_read_target_workflow,
        )
    )
    return findings

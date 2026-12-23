"""Validation class for V2 workflow definitions.

This module provides a validator class for workflow definitions,
metadata, and structure validation. The JSON schema files under
``src/syntara/schemas/workflows/v2/`` are resolved on demand via a
registry retrieve callback and cached for the lifetime of the process.
"""

import json
import re
from collections import defaultdict, deque
from collections.abc import Mapping
from functools import lru_cache
from typing import Any

import jsonschema
import structlog
from pydantic import BaseModel, ValidationError
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

from syntara.core.constants import JsonbLimits
from syntara.core.exceptions import SafeValueError
from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneUnavailableError,
)
from syntara.execution_plane.target_validation import validate_execution_targets_for_authoring
from syntara.forms.exceptions import FormDefinitionError
from syntara.forms.models.form_fields import FORM_FIELD_TYPES, OPTIONS_SOURCES
from syntara.schemas import SCHEMA_DIR
from syntara.workflow_core.constants import CANVAS_NODE_ID_LOOP_SUFFIX_PATTERN
from syntara.workflow_core.graph_backend import InMemoryGraphBackend
from syntara.workflow_core.models import (
    NODE_OUTPUT_MODELS,
    FormPromptNodeParameters,
    FormTriggerParameters,
    NodeType,
    ScheduledTriggerConfig,
    iter_workflow_triggers,
)
from syntara.workflow_core.validation import validate_json_schema_definition
from syntara.workflows.models.validation_finding import (
    ValidationCategory,
    ValidationFinding,
    ValidationResult,
    ValidationSeverity,
)
from syntara.workflows.validators.template_expressions import check_template_expressions

logger = structlog.stdlib.get_logger(__name__)

_SCHEMA_DIR = SCHEMA_DIR / "workflows" / "v2"
_BASE_URI = "https://automation.example.com/schemas/workflows/v2/"
_FEEDBACK_PORTS: frozenset[str] = frozenset({"iterate"})
_PARAMETERS_PATH_PREFIX = "parameters."
_FORM_FIELD_TYPE_LOCATION_PARTS = 3
_RESERVED_TEMPORAL_NODE_ID_SUFFIX_RE = re.compile(rf"(?:{CANVAS_NODE_ID_LOOP_SUFFIX_PATTERN})+$")


def has_empty_tool_selection(workflow_definition: dict[str, Any]) -> bool:
    """Report whether any agentic node is stuck at SELECTED with no tools.

    Non-mutating companion to :func:`canonicalize_empty_tool_selections` so
    callers can cheaply check whether the healing rewrite would change
    anything before copying the definition to heal it.
    """
    nodes = workflow_definition.get("nodes")
    if not isinstance(nodes, list):
        return False

    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != NodeType.AGENTIC:
            continue
        params = node.get("parameters")
        if not isinstance(params, dict):
            continue
        if params.get("tool_selection_strategy") == "SELECTED" and not params.get("tool_selections"):
            return True

    return False


def canonicalize_empty_tool_selections(workflow_definition: dict[str, Any]) -> None:
    """Rewrite agentic nodes stuck at SELECTED with no tools to the canonical NONE form.

    A Task Agent node can end up with ``tool_selection_strategy: "SELECTED"`` and a
    missing or empty ``tool_selections`` list — most commonly because no MCP tools
    were available to pick when the strategy was set. That shape fails the agentic
    node's JSON Schema (``tool_selections`` is required and non-empty when strategy
    is SELECTED) and is rejected again at execution time, even though "no tools
    selected" is otherwise a valid, supported configuration under NONE.

    This is a purely syntactic pre-pass — no database lookups — so it must run
    *before* ``WorkflowValidator.collect_findings`` and before any version record is
    committed, on every save path. It intentionally does not touch non-empty
    ``tool_selections`` (that's ``_clean_unavailable_tool_selections``'s job: a
    DB-driven check for deleted/disabled tool IDs). Template expressions
    (``${...}``) are naturally left for schema validation to reject: they never
    compare equal to the literal ``"SELECTED"``.

    Mutates ``workflow_definition`` in place, matching the mutation style of
    ``_clean_unavailable_tool_selections``.
    """
    nodes = workflow_definition.get("nodes")
    if not isinstance(nodes, list):
        return

    for node in nodes:
        if not isinstance(node, dict) or node.get("type") != NodeType.AGENTIC:
            continue
        params = node.get("parameters")
        if not isinstance(params, dict):
            continue

        strategy = params.get("tool_selection_strategy")
        if strategy != "SELECTED":
            continue

        if params.get("tool_selections"):
            continue

        params["tool_selection_strategy"] = "NONE"
        params.pop("tool_selections", None)

        logger.info(
            "Canonicalized empty SELECTED tool strategy to NONE",
            node_id=node.get("id"),
            reason="empty_tool_selections_canonicalized",
        )


def _retrieve_schema(uri: str) -> Resource:
    relative = uri.removeprefix(_BASE_URI)
    path = (_SCHEMA_DIR / relative).resolve()
    if not path.is_relative_to(_SCHEMA_DIR.resolve()):
        msg = f"Schema URI resolves outside schema directory: {uri}"
        raise SafeValueError(msg)
    schema = json.loads(path.read_text())
    return Resource.from_contents(schema, default_specification=DRAFT202012)


@lru_cache(maxsize=1)
def _get_validator() -> jsonschema.Draft202012Validator:
    main_schema = json.loads((_SCHEMA_DIR / "workflow_definition.schema.json").read_text())
    common_schema = json.loads((_SCHEMA_DIR / "common-definitions.schema.json").read_text())

    registry: Registry = Registry(retrieve=_retrieve_schema).with_resources(  # type: ignore[call-arg]
        [
            (
                _BASE_URI + "common-definitions.schema.json",
                Resource.from_contents(common_schema, default_specification=DRAFT202012),
            ),
        ]
    )
    return jsonschema.Draft202012Validator(main_schema, registry=registry)


_ELEMENT_SCHEMA_DEFS: dict[str, str] = {"nodes": "node", "triggers": "trigger_node"}


@lru_cache(maxsize=2)
def _get_element_validator(collection: str) -> jsonschema.Draft202012Validator:
    """Return a validator scoped to a single node or trigger element."""
    main_schema = json.loads((_SCHEMA_DIR / "workflow_definition.schema.json").read_text())
    def_name = _ELEMENT_SCHEMA_DEFS[collection]
    sub_schema = main_schema["$defs"][def_name]
    return _get_validator().evolve(schema=sub_schema)  # type: ignore[return-value]


def _extract_node_ids(workflow_definition: dict[str, Any]) -> set[str]:
    node_ids: set[str] = set()
    for item in (*iter_workflow_triggers(workflow_definition), *workflow_definition.get("nodes", [])):
        nid = item.get("id")
        if nid is not None:
            node_ids.add(nid)
    return node_ids


def _known_node_output_schema(node: dict[str, Any]) -> dict[str, Any] | None:
    """Return a static output schema for a node when its output model is known."""
    node_type = node.get("type")
    if not isinstance(node_type, str):
        return None
    try:
        output_model = NODE_OUTPUT_MODELS.get(NodeType(node_type))
    except ValueError:
        return None
    if output_model is None:
        return None

    schema = output_model.model_json_schema()
    properties = schema.setdefault("properties", {})
    if isinstance(properties, dict):
        properties.setdefault("status", {"type": "string"})
    schema.setdefault("additionalProperties", False)
    output_mapping = node.get("outputs")
    if not isinstance(output_mapping, dict):
        return schema

    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return schema
    mapped_properties: dict[str, Any] = {str(name): {} for name in output_mapping}
    if "status" in properties:
        mapped_properties["status"] = properties["status"]
    return {**schema, "properties": mapped_properties}


def _schema_type_at_path(schema: dict[str, Any] | None, field_path: str) -> tuple[bool, str | None]:
    """Return whether a path is statically missing and its known JSON Schema type."""
    is_missing, property_schema = _schema_property_at_path(schema, field_path)
    if is_missing or property_schema is None:
        return is_missing, None
    schema_type = property_schema.get("type")
    if isinstance(schema_type, str):
        return False, schema_type
    if isinstance(schema_type, list) and all(isinstance(value, str) for value in schema_type):
        non_null_types = [value for value in schema_type if value != "null"]
        return False, non_null_types[0] if len(non_null_types) == 1 else None
    variants = property_schema.get("anyOf")
    if isinstance(variants, list):
        variant_types = [
            variant.get("type")
            for variant in variants
            if isinstance(variant, dict) and isinstance(variant.get("type"), str) and variant["type"] != "null"
        ]
        return False, variant_types[0] if len(variant_types) == 1 else None
    return False, None


def _allows_dynamic_properties(schema: dict[str, Any]) -> bool:
    additional_properties = schema.get("additionalProperties")
    return (
        additional_properties is True
        or isinstance(additional_properties, dict)
        or (additional_properties is None and schema.get("type") in (None, "object"))
    )


def _schema_property_at_path(schema: dict[str, Any] | None, field_path: str) -> tuple[bool, dict[str, Any] | None]:
    if schema is None:
        return False, None
    current = schema
    segments = field_path.split(".")
    property_schema: dict[str, Any] | None = None
    is_missing = False
    for index, segment in enumerate(segments):
        properties = current.get("properties")
        if not isinstance(properties, dict):
            is_missing = not _allows_dynamic_properties(current)
            break
        candidate = properties.get(segment)
        if not isinstance(candidate, dict):
            is_missing = not _allows_dynamic_properties(current)
            break
        if index == len(segments) - 1:
            property_schema = candidate
            break
        if isinstance(candidate.get("properties"), dict):
            current = candidate
        else:
            is_missing = not _allows_dynamic_properties(candidate)
            break
    return is_missing, property_schema


def _output_types_compatible(source_type: str | None, declared_type: str | None) -> bool:
    if source_type is None or declared_type is None or source_type == "unknown" or declared_type == "unknown":
        return True
    if source_type == "integer" and declared_type == "number":
        return True
    return source_type == declared_type


def _check_definition_limits(workflow_definition: dict[str, Any]) -> list[ValidationFinding]:
    """Return structured findings for node/edge count violations.

    Size is enforced at the API layer (WorkflowDefinitionValidator on model fields),
    so only structural complexity checks are needed here for UI-facing feedback.
    """
    findings: list[ValidationFinding] = []
    nodes = workflow_definition.get("nodes", [])
    node_count = len(nodes) if isinstance(nodes, list) else 0
    if node_count > JsonbLimits.MAX_WORKFLOW_NODES:
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.definition_limits,
                message=(
                    f"Workflow has too many nodes: {node_count} exceeds maximum of {JsonbLimits.MAX_WORKFLOW_NODES}"
                ),
            )
        )
    edges = workflow_definition.get("edges", [])
    edge_count = len(edges) if isinstance(edges, list) else 0
    if edge_count > JsonbLimits.MAX_WORKFLOW_EDGES:
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.definition_limits,
                message=(
                    f"Workflow has too many edges: {edge_count} exceeds maximum of {JsonbLimits.MAX_WORKFLOW_EDGES}"
                ),
            )
        )
    return findings


def _check_reserved_activity_ids(workflow_definition: dict[str, Any]) -> list[ValidationFinding]:
    """Find node or trigger IDs that conflict with Temporal activity ID conventions."""
    findings: list[ValidationFinding] = []
    nodes = workflow_definition.get("nodes", [])
    if not isinstance(nodes, list):
        return findings

    workflow_items = (*iter_workflow_triggers(workflow_definition), *nodes)
    for node in workflow_items:
        if not isinstance(node, dict):
            continue
        node_id = node.get("id")
        if not isinstance(node_id, str):
            continue
        if node_id.startswith("__internal__"):
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Node or trigger ID '{node_id}' starts with the reserved internal activity prefix "
                        "'__internal__'. "
                        "Choose a different ID."
                    ),
                    node_id=node_id,
                    field_path="id",
                )
            )
        if _RESERVED_TEMPORAL_NODE_ID_SUFFIX_RE.search(node_id):
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Node or trigger ID '{node_id}' ends with a reserved loop iteration suffix. "
                        "Choose an ID that does not end with '_iter_N'."
                    ),
                    node_id=node_id,
                    field_path="id",
                )
            )
    return findings


def validate_reserved_activity_ids(workflow_definition: dict[str, Any]) -> None:
    """Raise when a node or trigger ID conflicts with Temporal activity ID conventions."""
    findings = _check_reserved_activity_ids(workflow_definition)
    if findings:
        raise SafeValueError(findings[0].message)


def _check_edge_references_findings(workflow_definition: dict[str, Any], node_ids: set[str]) -> list[ValidationFinding]:
    findings: list[ValidationFinding] = []
    for edge in workflow_definition.get("edges", []):
        src, dst = edge["from"], edge["to"]
        if src not in node_ids:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=f"Edge references non-existent node '{src}'",
                    node_id=src,
                )
            )
        if dst not in node_ids:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=f"Edge references non-existent node '{dst}'",
                    node_id=dst,
                )
            )
    return findings


def _check_cycles_findings(workflow_definition: dict[str, Any], node_ids: set[str]) -> list[ValidationFinding]:
    backend = InMemoryGraphBackend()
    for nid in node_ids:
        backend.add_node(nid, {})
    for edge in workflow_definition.get("edges", []):
        if edge.get("to_port") not in _FEEDBACK_PORTS:
            backend.add_edge(edge["from"], edge["to"])
    cycles = backend.find_cycles()
    if cycles:
        cycle_desc = " -> ".join([*cycles[0], cycles[0][0]])
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.cycle_detected,
                message=f"Workflow definition contains a cycle: {cycle_desc}",
            )
        ]
    return []


def _check_orphaned_nodes_findings(workflow_definition: dict[str, Any], node_ids: set[str]) -> list[ValidationFinding]:
    trigger_ids = {
        trigger_id
        for trigger in iter_workflow_triggers(workflow_definition)
        if isinstance(trigger_id := trigger.get("id"), str) and trigger_id
    }
    reachable = _reachable_from_triggers(workflow_definition, trigger_ids)
    unreachable = (node_ids - trigger_ids) - reachable
    return [
        ValidationFinding(
            severity=ValidationSeverity.error,
            category=ValidationCategory.orphaned_node,
            message=f"Node '{nid}' is unreachable from any trigger",
            node_id=nid,
        )
        for nid in sorted(unreachable)
    ]


def _reachable_from_triggers(workflow_definition: dict[str, Any], trigger_ids: set[str]) -> set[str]:
    """BFS over forward edges to find all nodes reachable from any trigger."""
    adjacency: dict[str, list[str]] = {}
    for edge in workflow_definition.get("edges", []):
        if edge.get("to_port") not in _FEEDBACK_PORTS:
            adjacency.setdefault(edge["from"], []).append(edge["to"])
    visited: set[str] = set()
    queue: deque[str] = deque(trigger_ids)
    while queue:
        node = queue.popleft()
        if node in visited:
            continue
        visited.add(node)
        queue.extend(adjacency.get(node, []))
    return visited - trigger_ids


def _check_converge_node_findings(
    workflow_definition: dict[str, Any],
) -> list[ValidationFinding]:
    """Check converge node configuration against the workflow graph structure.

    Validates:
    - Each converge node has at least 2 incoming branches (0 = error, 1 = error)
    - For ``strategy='any'``, ``n_required`` does not exceed the branch count
    """
    findings: list[ValidationFinding] = []

    predecessors: dict[str, set[str]] = defaultdict(set)
    for edge in workflow_definition.get("edges", []):
        if edge.get("to_port") not in _FEEDBACK_PORTS:
            predecessors[edge["to"]].add(edge["from"])

    for node in workflow_definition.get("nodes", []):
        if node.get("type") != "converge":
            continue
        node_id = node.get("id")
        if node_id is None:
            continue

        pred_count = len(predecessors.get(node_id, []))

        if pred_count == 0:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.converge_configuration,
                    message=f"Converge node '{node_id}' has no incoming edges (unreachable synchronization point)",
                    node_id=node_id,
                )
            )
        elif pred_count == 1:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.converge_configuration,
                    message=(
                        f"Converge node '{node_id}' has only 1 incoming branch; "
                        f"converge requires at least 2 predecessors"
                    ),
                    node_id=node_id,
                )
            )

        params = node.get("parameters", {})
        strategy = params.get("strategy", "all")
        n_required = params.get("n_required")
        if strategy == "any" and n_required is not None and pred_count > 0 and n_required > pred_count:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.converge_configuration,
                    message=(
                        f"Converge node '{node_id}': n_required ({n_required}) exceeds "
                        f"the number of incoming branches ({pred_count})"
                    ),
                    node_id=node_id,
                    field_path="parameters.n_required",
                )
            )

    return findings


def _check_required_output_port(
    workflow_definition: dict[str, Any],
    *,
    node_type: str,
    required_port: str,
    category: ValidationCategory,
    branch_label: str,
) -> list[ValidationFinding]:
    """Check that nodes of a given type have a required output port connected.

    Shared helper for approval and form_prompt nodes, and any future gated node types.

    Args:
        workflow_definition: Workflow definition dict with nodes and edges.
        node_type: Node type to check (e.g., "approval", "form_prompt").
        required_port: Port name that must have a connection (e.g., "approved", "submitted").
        category: ValidationCategory for the finding.
        branch_label: Human-readable branch name for the error message (e.g., "Approved", "Submitted").

    Returns:
        List of validation findings (one error per node missing the required port).

    """
    findings: list[ValidationFinding] = []

    # Build map of node_id → set of outgoing port names
    outgoing_ports: dict[str, set[str]] = defaultdict(set)
    for edge in workflow_definition.get("edges", []):
        from_port = edge.get("from_port")
        if from_port is not None:
            outgoing_ports[edge["from"]].add(from_port)

    # Check each node of the target type
    for node in workflow_definition.get("nodes", []):
        if node.get("type") != node_type:
            continue
        node_id = node.get("id")
        if node_id is None:
            continue
        node_name = node.get("name") or node_id

        if required_port not in outgoing_ports.get(node_id, set()):
            node_label = node_type.replace("_", " ").title()
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=category,
                    message=f"{node_label} \"{node_name}\" is missing a connection from the '{branch_label}' branch",
                    node_id=node_id,
                ),
            )

    return findings


def _check_approval_node_findings(
    workflow_definition: dict[str, Any],
    *,
    system_continue_on_failure: bool = False,
) -> list[ValidationFinding]:
    """Check approval node configuration against the workflow graph structure.

    Emits:
    - An error when an ``approval`` node has no successor on the ``approved``
      output port.
    - A warning when ``fallback_decision`` is ``approve`` without an effective
      ``continue_on_failure`` (the fallback would have no effect).
    """
    # Check for missing "approved" port using shared helper
    findings: list[ValidationFinding] = _check_required_output_port(
        workflow_definition,
        node_type="approval",
        required_port="approved",
        category=ValidationCategory.approval_configuration,
        branch_label="Approved",
    )

    # Check approval-specific fallback_decision warning
    for node in workflow_definition.get("nodes", []):
        if node.get("type") != "approval":
            continue
        node_id = node.get("id")
        if node_id is None:
            continue
        node_name = node.get("name") or node_id

        params = node.get("parameters", {})
        settings = node.get("settings") or {}
        node_cof = settings.get("continue_on_failure")
        effective_cof = node_cof if node_cof is not None else system_continue_on_failure
        if params.get("fallback_decision") == "approve" and not effective_cof:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.warning,
                    category=ValidationCategory.approval_configuration,
                    message=(
                        f"Approval step '{node_name}' has fallback_decision set to 'approve' "
                        f"but continue_on_failure is not enabled. "
                        f"The fallback will have no effect unless "
                        f"continue_on_failure is enabled in the step or system settings."
                    ),
                    node_id=node_id,
                    field_path="parameters.fallback_decision",
                ),
            )
    return findings


def _check_form_prompt_node_findings(
    workflow_definition: dict[str, Any],
) -> list[ValidationFinding]:
    """Check form prompt node configuration against the workflow graph structure.

    Emits:
    - An error when a ``form_prompt`` node has no successor on the ``submitted``
      output port.
    - An error when a ``fallback`` successor exists but ``continue_on_failure`` is
      disabled (unreachable branch - configuration mismatch).
    """
    # Check for missing "submitted" port using shared helper
    findings: list[ValidationFinding] = _check_required_output_port(
        workflow_definition,
        node_type="form_prompt",
        required_port="submitted",
        category=ValidationCategory.form_prompt_configuration,
        branch_label="Submitted",
    )

    # Build outgoing ports map for form_prompt-specific fallback check
    outgoing_ports: dict[str, set[str]] = defaultdict(set)
    for edge in workflow_definition.get("edges", []):
        from_port = edge.get("from_port")
        if from_port is not None:
            outgoing_ports[edge["from"]].add(from_port)

    # Check form_prompt-specific unreachable fallback branch
    for node in workflow_definition.get("nodes", []):
        if node.get("type") != "form_prompt":
            continue
        node_id = node.get("id")
        if node_id is None:
            continue
        node_name = node.get("name") or node_id

        ports = outgoing_ports.get(node_id, set())
        settings = node.get("settings") or {}
        continue_on_failure = settings.get("continue_on_failure")

        # Error: fallback port exists but continue_on_failure is False (unreachable branch)
        if continue_on_failure is False and "fallback" in ports:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.form_prompt_configuration,
                    message=(
                        f"Form \"{node_name}\" has a 'Fallback' branch connected, "
                        f"but Continue on failure is disabled. "
                        f"The fallback branch will never execute. Remove the fallback connection "
                        f"or enable Continue on failure in node settings."
                    ),
                    node_id=node_id,
                    field_path="settings.continue_on_failure",
                ),
            )

    return findings


def _collect_form_model_findings(
    workflow_definition: dict[str, Any],
    existing_findings: list[ValidationFinding],
) -> list[ValidationFinding]:
    """Collect typed validation findings for authored form prompts and triggers."""
    schema_locations = {
        (finding.node_id, finding.field_path)
        for finding in existing_findings
        if finding.category == ValidationCategory.schema_violation
    }
    findings = _collect_form_model_findings_for_elements(
        workflow_definition.get("nodes", []),
        node_type=NodeType.FORM_PROMPT,
        parameter_model=FormPromptNodeParameters,
        category=ValidationCategory.form_prompt_configuration,
        element_label="form prompt",
        schema_locations=schema_locations,
    )
    findings.extend(
        _collect_form_model_findings_for_elements(
            workflow_definition.get("triggers", []),
            node_type=NodeType.FORM_TRIGGER,
            parameter_model=FormTriggerParameters,
            category=ValidationCategory.form_trigger_configuration,
            element_label="form trigger",
            schema_locations=schema_locations,
        )
    )
    return findings


def _collect_form_model_findings_for_elements(
    elements: list[Any],
    *,
    node_type: NodeType,
    parameter_model: type[BaseModel],
    category: ValidationCategory,
    element_label: str,
    schema_locations: set[tuple[str | None, str | None]],
) -> list[ValidationFinding]:
    """Validate one collection of form elements using shared form-model logic."""
    findings: list[ValidationFinding] = []
    for element in elements:
        if not isinstance(element, dict) or element.get("type") != node_type:
            continue

        raw_node_id = element.get("id")
        node_id = raw_node_id if isinstance(raw_node_id, str) else None
        parameters = element.get("parameters")
        if not isinstance(parameters, dict):
            continue

        try:
            parameter_model.model_validate(parameters)
        except ValidationError as exc:
            findings.extend(
                _collect_form_parameter_validation_findings(
                    exc,
                    node_id,
                    parameters,
                    schema_locations,
                    configuration_category=category,
                    element_label=element_label,
                )
            )

    return findings


def _form_configuration_schema_finding_is_redundant(
    schema_finding: ValidationFinding,
    form_finding: ValidationFinding,
) -> bool:
    """Detect known JSON Schema/Pydantic duplicates with different paths."""
    if (
        schema_finding.category != ValidationCategory.schema_violation
        or schema_finding.node_id != form_finding.node_id
        or schema_finding.field_path is None
        or form_finding.field_path is None
    ):
        return False

    # Missing form_definition is reported at the parameters object by JSON
    # Schema and at the missing property by Pydantic.
    if (
        schema_finding.field_path == "parameters"
        and "'form_definition' is a required property" in schema_finding.message
        and form_finding.category == ValidationCategory.schema_violation
        and form_finding.field_path == "parameters.form_definition"
        and form_finding.message == "Field required"
    ):
        return True

    return (
        schema_finding.field_path == "parameters"
        and schema_finding.message.startswith("Additional properties are not allowed")
        and form_finding.category == ValidationCategory.schema_violation
        and form_finding.field_path.startswith(_PARAMETERS_PATH_PREFIX)
        and form_finding.message == "Extra inputs are not permitted"
    )


_FORM_FIELDS_PATH_PREFIX = "parameters.form_definition.fields."


def _form_field_index(field_path: str | None) -> int | None:
    """Get the field index from a form-definition finding path."""
    if field_path is None or not field_path.startswith(_FORM_FIELDS_PATH_PREFIX):
        return None
    index_part = field_path.removeprefix(_FORM_FIELDS_PATH_PREFIX).split(".", maxsplit=1)[0]
    return int(index_part) if index_part.isdigit() else None


def _merge_form_field_findings_by_index(
    findings: list[ValidationFinding],
) -> list[ValidationFinding]:
    """Order each form node's field findings by index without moving other findings."""
    findings_by_node: dict[str, list[tuple[int, int, ValidationFinding]]] = defaultdict(list)
    for position, finding in enumerate(findings):
        if finding.node_id is None:
            continue
        field_index = _form_field_index(finding.field_path)
        if field_index is not None:
            findings_by_node[finding.node_id].append((position, field_index, finding))

    merged = list(findings)
    for field_findings in findings_by_node.values():
        ordered = sorted(field_findings, key=lambda item: item[1])
        for (position, _, _), (_, _, finding) in zip(field_findings, ordered, strict=True):
            merged[position] = finding
    return merged


def _collect_form_parameter_validation_findings(
    exc: ValidationError,
    node_id: str | None,
    parameters: dict[str, Any],
    schema_locations: set[tuple[str | None, str | None]],
    *,
    configuration_category: ValidationCategory,
    element_label: str,
) -> list[ValidationFinding]:
    """Convert typed form-model errors into safe workflow findings."""
    findings: list[ValidationFinding] = []
    for error in exc.errors():
        field_type_finding = _form_field_type_finding(
            error,
            parameters,
            node_id,
            configuration_category,
            element_label,
        )
        if field_type_finding is not None:
            findings.append(field_type_finding)
            continue

        context = error.get("ctx")
        safe_error = context.get("error") if isinstance(context, dict) else None
        if isinstance(safe_error, FormDefinitionError):
            findings.extend(
                _collect_form_definition_error_findings(
                    safe_error,
                    parameters,
                    node_id,
                    category=configuration_category,
                )
            )
            continue

        is_safe_configuration_error = isinstance(safe_error, SafeValueError)
        message = str(safe_error) if is_safe_configuration_error else str(error["msg"])
        field_path = _form_validation_field_path(error.get("loc", ()))

        # JSON Schema already reports ordinary structural errors at this exact
        # location. Keep its finding and avoid a duplicate Pydantic message.
        if not is_safe_configuration_error and (node_id, field_path) in schema_locations:
            continue

        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=(
                    configuration_category if is_safe_configuration_error else ValidationCategory.schema_violation
                ),
                message=message,
                node_id=node_id,
                field_path=field_path,
            )
        )
    return findings


def _form_field_type_finding(
    error: Mapping[str, Any],
    parameters: dict[str, Any],
    node_id: str | None,
    category: ValidationCategory,
    element_label: str,
) -> ValidationFinding | None:
    """Convert a form field type discriminator error into a safe finding.

    The shared workflow JSON Schema validates the broad form field object shape, but it does not
    enumerate field types. Preserve the model validator's discriminator errors so save-time
    validation can report an unknown or missing ``type`` without exposing raw Pydantic errors.
    """
    location = error.get("loc", ())
    if (
        error.get("type") not in {"union_tag_invalid", "union_tag_not_found"}
        # The outer FormField discriminator is located at the field item
        # itself. Nested discriminators, such as OptionsSource.source,
        # include additional path parts and must keep their own location.
        or len(location) != _FORM_FIELD_TYPE_LOCATION_PARTS
        or location[0] != "form_definition"
        or location[1] != "fields"
        or not isinstance(location[2], int)
    ):
        return None

    form_definition = parameters.get("form_definition")
    raw_fields = form_definition.get("fields") if isinstance(form_definition, dict) else None
    if not isinstance(raw_fields, list):
        return None

    field_index = location[2]
    if field_index >= len(raw_fields):
        return None
    raw_field = raw_fields[field_index]
    if not isinstance(raw_field, dict):
        return None

    error_type = error.get("type")
    field_type = raw_field.get("type")
    if error_type == "union_tag_invalid":
        message = f"Invalid field type {field_type!r} in {element_label} field definition"
    elif error_type == "union_tag_not_found" and "type" not in raw_field:
        message = f"Required property 'type' missing in {element_label} field definition"
    else:
        return None

    return ValidationFinding(
        severity=ValidationSeverity.error,
        category=category,
        message=message,
        node_id=node_id,
        field_path=f"parameters.form_definition.fields.{field_index}.type",
    )


def _form_validation_field_path(
    location: tuple[Any, ...] | list[Any],
) -> str:
    """Normalize Pydantic locations into paths rooted at workflow parameters."""
    path_parts = _normalize_form_location(location)
    if not path_parts:
        return "parameters.form_definition"

    return _PARAMETERS_PATH_PREFIX + ".".join(str(part) for part in path_parts)


def _normalize_form_location(location: tuple[Any, ...] | list[Any]) -> list[Any]:
    """Remove Pydantic union tags from a form-field error location."""
    path_parts = list(location)
    form_definition_offset = 1 if path_parts and path_parts[0] == "form_definition" else 0
    field_type_index = form_definition_offset + 2
    if (
        len(path_parts) > field_type_index
        and path_parts[form_definition_offset] == "fields"
        and isinstance(path_parts[form_definition_offset + 1], int)
        and path_parts[field_type_index] in FORM_FIELD_TYPES
    ):
        path_parts.pop(field_type_index)

    if "options" in path_parts:
        options_index = path_parts.index("options")
        if options_index + 1 < len(path_parts) and path_parts[options_index + 1] in OPTIONS_SOURCES:
            path_parts.pop(options_index + 1)
    return path_parts


def _collect_form_definition_error_findings(
    exc: FormDefinitionError,
    parameters: dict[str, Any],
    node_id: str | None,
    *,
    category: ValidationCategory,
) -> list[ValidationFinding]:
    """Convert invalid form defaults into findings with field paths."""
    form_definition = parameters.get("form_definition")
    raw_fields = form_definition.get("fields", []) if isinstance(form_definition, dict) else []
    if not isinstance(raw_fields, list):
        raw_fields = []

    findings: list[ValidationFinding] = []
    for field_error in exc.errors:
        field_index = next(
            (
                index
                for index, field in enumerate(raw_fields)
                if isinstance(field, dict) and field.get("value_name") == field_error.field
            ),
            None,
        )
        field_path = "parameters.form_definition.fields"
        if field_index is not None:
            field_path += f".{field_index}.default"
        findings.append(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=category,
                message=field_error.message,
                node_id=node_id,
                field_path=field_path,
            )
        )
    return findings


def _is_type_discriminator_error(error: jsonschema.ValidationError) -> bool:
    """Identify a failed node ``type`` const without relying on rendered error text."""
    return error.validator == "const" and list(error.relative_path) == ["type"]


def _select_best_branch(
    context_errors: list[jsonschema.ValidationError],
) -> tuple[Any, dict[Any, list[jsonschema.ValidationError]]]:
    """Pick the best-matching ``oneOf`` branch from context errors.

    Groups by ``schema_path[0]`` (the branch index), prefers branches
    without type-discriminator ``const`` errors, and picks the one with
    fewest total errors.

    When the authored ``type`` matches an executor, the chosen branch is by
    construction free of discriminator errors, so callers never see ``'agentic'
    was expected`` noise from the branches that did not match.  When no branch
    matches, every candidate carries a discriminator error and those are kept
    deliberately — they tell the user which executor types the schema accepts.

    Returns ``(best_branch_index, branches_dict)``.  The caller decides
    how to handle the ``branch_all_type_const`` fallback.
    """
    branches: dict[Any, list[jsonschema.ValidationError]] = defaultdict(list)
    branch_has_type_const: dict[Any, bool] = defaultdict(bool)
    for ctx in context_errors:
        branch_idx = ctx.schema_path[0]
        branches[branch_idx].append(ctx)
        if _is_type_discriminator_error(ctx):
            branch_has_type_const[branch_idx] = True

    no_type_const = [k for k in branches if not branch_has_type_const[k]]
    candidates = no_type_const or list(branches)
    best_idx = min(candidates, key=lambda k: len(branches[k]))
    return best_idx, branches


def _best_branch_messages(
    error: jsonschema.ValidationError,
) -> list[tuple[str, list[Any]]]:
    """Extract error messages and paths from the best-matching ``oneOf`` branch.

    Groups context errors by their ``schema_path[0]`` (the ``oneOf`` branch
    index) and picks the branch with the fewest errors — this is the branch
    whose type matches the submitted node, so its errors are the actionable
    ones.

    When every branch fails only on the type discriminator ``const``, the
    node type is unrecognised — fall back to the top-level ``oneOf`` message.

    Returns a list of ``(message, path_parts)`` tuples so that each finding
    carries its own JSON-pointer path rather than inheriting the parent's.
    """
    if not error.context:
        return [(error.message, list(error.absolute_path))]
    best_idx, branches = _select_best_branch(error.context)
    best_errors = branches[best_idx]
    if len(best_errors) == 1 and _is_type_discriminator_error(best_errors[0]):
        return [(error.message, list(error.absolute_path))]
    return [(ctx.message, list(ctx.absolute_path)) for ctx in best_errors]


_NODE_BASE_PROPERTIES = frozenset(
    {"id", "type", "name", "description", "parameters", "settings", "outputs", "position"}
)


def _get_nested_parameter_errors(
    error: jsonschema.ValidationError,
    workflow_definition: dict[str, Any],
    best_messages: list[tuple[str, list[Any]]],
) -> list[tuple[str, list[Any]]]:
    """When ``parameters`` is required but missing, discover what it should contain.

    Patches the element with ``parameters: {}`` and validates just the element
    against its sub-schema to surface nested required-field errors (e.g.
    ``'language' is a required property``) without re-validating the entire
    workflow definition.

    Returns ``(message, path_parts)`` tuples with paths prefixed by the
    element's position in the workflow (e.g. ``['nodes', 0, ...]``).
    """
    if not any(msg == "'parameters' is a required property" for msg, _ in best_messages):
        return []
    path_parts = list(error.absolute_path)
    _min_len = 2
    if len(path_parts) < _min_len or path_parts[0] not in ("nodes", "triggers"):
        return []
    collection = str(path_parts[0])
    idx = int(path_parts[1])
    try:
        original = workflow_definition[collection][idx]
    except (IndexError, KeyError):
        return []

    if not isinstance(original, Mapping):
        return []
    declared_type = original.get("type")
    if not isinstance(declared_type, str) or not declared_type:
        return []

    patched_element = {k: v for k, v in original.items() if k in _NODE_BASE_PROPERTIES}
    patched_element["parameters"] = {}

    original_set = {msg for msg, _ in best_messages}
    path_prefix: list[Any] = [collection, idx]
    supplementary: list[tuple[str, list[Any]]] = []
    element_validator = _get_element_validator(collection)
    for err in element_validator.iter_errors(patched_element):
        if not err.context:
            continue
        best_idx, branches = _select_best_branch(err.context)
        supplementary.extend(
            (ctx.message, path_prefix + list(ctx.absolute_path))
            for ctx in branches[best_idx]
            if ctx.message not in original_set
        )
    return supplementary


def _extract_node_id_and_field(
    path_parts: list[Any], workflow_definition: dict[str, Any]
) -> tuple[str | None, str | None]:
    """Derive ``node_id`` and ``field_path`` from a JSON Schema error path.

    For paths like ``['nodes', 0, 'parameters', 'language']``, extracts the
    node's ``id`` from the definition and returns the remainder as
    ``field_path``.
    """
    _min_element_path_len = 2
    if len(path_parts) >= _min_element_path_len and path_parts[0] in ("nodes", "triggers"):
        idx = path_parts[1]
        try:
            element = workflow_definition[path_parts[0]][idx]
            node_id = element.get("id") if isinstance(element, Mapping) else None
        except (IndexError, KeyError, TypeError):
            node_id = None
        remainder = path_parts[2:]
        field_path = ".".join(str(p) for p in remainder) if remainder else None
        return node_id, field_path
    if path_parts:
        return None, ".".join(str(p) for p in path_parts)
    return None, None


def collect_scheduled_trigger_config_findings(
    workflow_definition: dict[str, Any],
) -> list[ValidationFinding]:
    """Validate scheduled trigger configs beyond JSON Schema (e.g. IANA timezones).

    Single owner of the scheduled-trigger ``ScheduledTriggerConfig`` walk.
    Used by ``WorkflowValidator.collect_findings`` (accumulate all findings
    with ``node_id`` / ``field_path`` for Builder) and by
    ``ScheduledTriggerService.validate_trigger_configs`` (raise on the first
    finding) so verify, publish, and Temporal sync cannot drift.

    Public (not underscore-prefixed) and re-exported from
    ``syntara.workflows.validators`` because it is a load-bearing shared
    contract with ``ScheduledTriggerService``, not a private implementation
    detail of this module.
    """
    findings: list[ValidationFinding] = []
    for trigger in iter_workflow_triggers(workflow_definition):
        if trigger.get("type") != NodeType.SCHEDULED_TRIGGER:
            continue
        raw_id = trigger.get("id")
        node_id = raw_id if isinstance(raw_id, str) and raw_id else None
        display_id = node_id or "<missing id>"
        config = trigger.get("parameters") or {}
        if not isinstance(config, dict):
            config = {}
        try:
            ScheduledTriggerConfig.model_validate(config)
        except ValidationError as exc:
            field_path: str | None = None
            errors = exc.errors()
            if errors:
                loc = errors[0].get("loc", ())
                if loc:
                    field_path = _PARAMETERS_PATH_PREFIX + ".".join(str(part) for part in loc)
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=f"Invalid scheduled trigger config for node '{display_id}': {exc}",
                    node_id=node_id,
                    field_path=field_path,
                )
            )
    return findings


def _has_safe_validation_structure(workflow_definition: dict[str, Any]) -> bool:
    """Whether semantic workflow checks can safely traverse the definition.

    Schema findings are collected separately and remain available for malformed
    drafts. This guard only decides whether graph and expression checks may run.
    """
    for collection_name in ("triggers", "nodes", "edges"):
        collection = workflow_definition.get(collection_name)
        if not isinstance(collection, list):
            return False
        if collection_name == "edges":
            if any(
                not isinstance(edge, Mapping)
                or not isinstance(edge.get("from"), str)
                or not isinstance(edge.get("to"), str)
                for edge in collection
            ):
                return False
            continue
        if any(
            not isinstance(element, Mapping)
            or (element.get("id") is not None and not isinstance(element.get("id"), str))
            or (element.get("type") is not None and not isinstance(element.get("type"), str))
            or ("parameters" in element and not isinstance(element["parameters"], Mapping))
            for element in collection
        ):
            return False
    return True


def _reachable_node_ids_from_trigger(trigger_id: object, edges: object) -> set[str]:
    """Return nodes reachable from a trigger in the workflow graph."""
    if not isinstance(trigger_id, str) or not isinstance(edges, list):
        return set()

    successors: dict[str, list[str]] = defaultdict(list)
    for edge in edges:
        if isinstance(edge, dict) and isinstance(edge.get("from"), str) and isinstance(edge.get("to"), str):
            successors[edge["from"]].append(edge["to"])

    reachable = {trigger_id}
    pending = deque([trigger_id])
    while pending:
        current_id = pending.popleft()
        for successor in successors.get(current_id, []):
            if successor not in reachable:
                reachable.add(successor)
                pending.append(successor)
    return reachable


def _output_mapping_reference_findings(
    trigger: dict[str, Any],
    output_path: object,
    expression: object,
    node_ids: set[str],
    reachable_node_ids: set[str],
    elements_by_id: dict[str, dict[str, Any]],
) -> list[ValidationFinding]:
    trigger_id = trigger.get("id")
    expression_text = expression if isinstance(expression, str) else None
    match = re.match(r"^\$\{([^.}]+)", expression_text) if expression_text is not None else None
    if not match:
        return []
    referenced_step = match.group(1)
    finding_path = f"parameters.output_mapping.{output_path}"
    if referenced_step not in node_ids or referenced_step not in reachable_node_ids:
        if referenced_step not in node_ids:
            message = (
                f"Output mapping for field '{output_path}' references unknown step '{referenced_step}'. "
                f"Expression: {expression}"
            )
        else:
            message = (
                f"Output mapping for field '{output_path}' references step '{referenced_step}', "
                f"which is not reachable from Subworkflow Trigger '{trigger_id}'."
            )
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.invalid_reference,
                message=message,
                node_id=trigger_id,
                field_path=finding_path,
            )
        ]

    expression_match = re.fullmatch(r"\$\{([^{}]+)\}", expression_text.strip()) if expression_text else None
    if not expression_match:
        return []
    source_step_id, separator, source_field_path = expression_match.group(1).partition(".")
    if not separator or source_step_id != referenced_step:
        return []

    source_schema = _known_node_output_schema(elements_by_id.get(referenced_step, {}))
    source_is_missing, source_type = _schema_type_at_path(source_schema, source_field_path)
    if source_is_missing:
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.invalid_reference,
                message=(
                    f"Output mapping for field '{output_path}' references unavailable child output "
                    f"'{source_field_path}' on step '{referenced_step}'."
                ),
                node_id=trigger_id,
                field_path=finding_path,
            )
        ]

    parameters = trigger.get("parameters")
    output_schema = parameters.get("output_schema") if isinstance(parameters, dict) else None
    findings: list[ValidationFinding] = []
    if isinstance(output_schema, dict):
        _target_is_missing, declared_type = _schema_type_at_path(output_schema, str(output_path))
        if not _output_types_compatible(source_type, declared_type):
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Output mapping for '{output_path}' has source type '{source_type}', "
                        f"but the declared output type is '{declared_type}'."
                    ),
                    node_id=trigger_id,
                    field_path=finding_path,
                )
            )
    return findings


def _check_output_mapping_references(
    workflow_definition: dict[str, Any], node_ids: set[str]
) -> list[ValidationFinding]:
    """Validate source step and statically known output references in output mappings."""
    triggers = workflow_definition.get("triggers", [])
    if not isinstance(triggers, list):
        return []
    elements = [*triggers, *workflow_definition.get("nodes", [])]
    elements_by_id = {
        element["id"]: element
        for element in elements
        if isinstance(element, dict) and isinstance(element.get("id"), str)
    }
    edges = workflow_definition.get("edges", [])
    findings: list[ValidationFinding] = []
    for trigger in triggers:
        if (
            not isinstance(trigger, dict)
            or trigger.get("type") != "subworkflow_trigger"
            or not isinstance(trigger.get("parameters"), dict)
        ):
            continue
        output_mapping = trigger["parameters"].get("output_mapping", {})
        if not isinstance(output_mapping, dict):
            continue
        reachable_node_ids = _reachable_node_ids_from_trigger(trigger.get("id"), edges)
        for output_path, expression in output_mapping.items():
            findings.extend(
                _output_mapping_reference_findings(
                    trigger,
                    output_path,
                    expression,
                    node_ids,
                    reachable_node_ids,
                    elements_by_id,
                )
            )
    return findings


def _output_schema_paths(
    schema: dict[str, Any], prefix: tuple[str, ...] = (), *, required_ancestors: bool = True
) -> tuple[set[str], set[str]]:
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return set(), set()
    required = schema.get("required", [])
    required_names = set(required) if isinstance(required, list) else set()
    all_paths: set[str] = set()
    required_paths: set[str] = set()
    for name, property_schema in properties.items():
        if not isinstance(name, str) or not isinstance(property_schema, dict):
            continue
        path = (*prefix, name)
        path_string = ".".join(path)
        is_required = required_ancestors and name in required_names
        all_paths.add(path_string)
        if is_required:
            required_paths.add(path_string)
        nested_paths, nested_required = _output_schema_paths(property_schema, path, required_ancestors=is_required)
        all_paths.update(nested_paths)
        required_paths.update(nested_required)
    return all_paths, required_paths


def _dotted_output_schema_property_findings(
    schema: dict[str, Any], trigger_id: str | None, prefix: tuple[str, ...] = ()
) -> list[ValidationFinding]:
    properties = schema.get("properties")
    if not isinstance(properties, dict):
        return []

    findings: list[ValidationFinding] = []
    for name, property_schema in properties.items():
        if not isinstance(name, str) or not isinstance(property_schema, dict):
            continue
        property_path = (*prefix, name)
        if "." in name:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Output schema property '{'.'.join(property_path)}' contains a dot, "
                        "which is reserved for nested output paths."
                    ),
                    node_id=trigger_id,
                    field_path=f"parameters.output_schema.properties.{'.'.join(property_path)}",
                )
            )
        findings.extend(_dotted_output_schema_property_findings(property_schema, trigger_id, property_path))
    return findings


def _overlapping_output_mapping_findings(mapping_paths: set[str], trigger_id: str | None) -> list[ValidationFinding]:
    findings: list[ValidationFinding] = []
    sorted_paths = sorted(mapping_paths)
    for index, path in enumerate(sorted_paths):
        for nested_path in sorted_paths[index + 1 :]:
            if not nested_path.startswith(f"{path}."):
                continue
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Output mappings '{path}' and '{nested_path}' overlap. "
                        "Map either the object or its child fields, not both."
                    ),
                    node_id=trigger_id,
                    field_path=f"parameters.output_mapping.{nested_path}",
                )
            )
    return findings


def _check_required_output_mappings(
    required_paths: set[str], mapping_paths: set[str], trigger_id: str | None
) -> list[ValidationFinding]:
    return [
        ValidationFinding(
            severity=ValidationSeverity.error,
            category=ValidationCategory.missing_field,
            message=f"Required output '{required_path}' has no output mapping.",
            node_id=trigger_id,
            field_path=f"parameters.output_mapping.{required_path}",
        )
        for required_path in sorted(required_paths)
        if not any(
            required_path == mapped_path
            or required_path.startswith(f"{mapped_path}.")
            or mapped_path.startswith(f"{required_path}.")
            for mapped_path in mapping_paths
        )
    ]


def _check_output_trigger_contract(trigger: dict[str, Any]) -> list[ValidationFinding]:  # noqa: C901
    findings: list[ValidationFinding] = []
    trigger_id = trigger.get("id")
    parameters = trigger.get("parameters", {})
    if not isinstance(parameters, dict):
        return []
    schema = parameters.get("output_schema")
    mapping = parameters.get("output_mapping")
    if schema is None:
        if mapping:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message="SubWorkflow Trigger output_mapping requires an output_schema.",
                    node_id=trigger_id,
                    field_path="parameters.output_mapping",
                )
            )
        return findings
    if not isinstance(schema, dict):
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message="SubWorkflow Trigger output_schema must be a JSON object.",
                node_id=trigger_id,
                field_path="parameters.output_schema",
            )
        ]
    try:
        validate_json_schema_definition(schema)
    except ValueError as exc:
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message=f"Invalid SubWorkflow Trigger output_schema: {exc}",
                node_id=trigger_id,
                field_path="parameters.output_schema",
            )
        ]
    findings.extend(_dotted_output_schema_property_findings(schema, trigger_id))
    if mapping is None:
        mapping = {}
    if not isinstance(mapping, dict):
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message="SubWorkflow Trigger output_mapping must be an object.",
                node_id=trigger_id,
                field_path="parameters.output_mapping",
            )
        ]

    property_paths, required_paths = _output_schema_paths(schema)
    mapping_paths: set[str] = set()
    for output_path, expression in mapping.items():
        if not isinstance(output_path, str) or output_path not in property_paths:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=f"Output mapping path '{output_path}' is not declared in output_schema.",
                    node_id=trigger_id,
                    field_path=f"parameters.output_mapping.{output_path}",
                )
            )
            continue
        mapping_paths.add(output_path)
        if not isinstance(expression, str) or not re.fullmatch(r"\$\{[^{}]+\}", expression.strip()):
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_violation,
                    message=(
                        f"Output mapping for '{output_path}' must be a template expression such as '${{step.field}}'."
                    ),
                    node_id=trigger_id,
                    field_path=f"parameters.output_mapping.{output_path}",
                )
            )
    findings.extend(_check_required_output_mappings(required_paths, mapping_paths, trigger_id))
    findings.extend(_overlapping_output_mapping_findings(mapping_paths, trigger_id))
    return findings


def _check_input_trigger_contract(trigger: dict[str, Any]) -> list[ValidationFinding]:
    """Validate a SubWorkflow Trigger's user-authored ``input_schema`` at definition time.

    An ``input_schema`` is a user-authored JSON Schema executed at runtime against
    parent-supplied input, so it must pass the same SSRF (``$ref``) / ReDoS
    (``pattern``) / structural guards that ``output_schema`` here, and the webhook
    and form input schemas, already apply via ``validate_json_schema_definition``.
    """
    trigger_id = trigger.get("id")
    parameters = trigger.get("parameters", {})
    if not isinstance(parameters, dict):
        return []
    input_schema = parameters.get("input_schema")
    if input_schema is None:
        return []
    if not isinstance(input_schema, dict):
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message="SubWorkflow Trigger input_schema must be a JSON object.",
                node_id=trigger_id,
                field_path="parameters.input_schema",
            )
        ]
    try:
        validate_json_schema_definition(input_schema)
    except ValueError as exc:
        return [
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.schema_violation,
                message=f"Invalid SubWorkflow Trigger input_schema: {exc}",
                node_id=trigger_id,
                field_path="parameters.input_schema",
            )
        ]
    return []


def _check_output_contract_findings(workflow_definition: dict[str, Any]) -> list[ValidationFinding]:
    """Validate each SubWorkflow Trigger's input/output schema and mapping contract."""
    triggers = workflow_definition.get("triggers", [])
    if not isinstance(triggers, list):
        return []
    return [
        finding
        for trigger in triggers
        if isinstance(trigger, dict) and trigger.get("type") == "subworkflow_trigger"
        for finding in (*_check_input_trigger_contract(trigger), *_check_output_trigger_contract(trigger))
    ]


class WorkflowValidator:
    """Validator for V2 workflows and metadata.

    This class provides validation methods for workflow definitions and metadata.
    The main entry point is validate_workflow_definition() which runs all checks.
    """

    def validate_workflow_definition(self, workflow_definition: dict[str, Any]) -> None:
        """Run all validation checks on workflow definition.

        This is the main validation entry point that calls all individual
        validation methods for workflow structure.

        Args:
            workflow_definition: Workflow definition dictionary to validate

        Raises:
            SafeValueError: If schema_version is unsupported or required fields are missing

        """
        self._validate_schema_version(workflow_definition)
        self._validate_script_node_schema_version(workflow_definition)
        self._validate_required_fields(workflow_definition)
        self._validate_definition_limits(workflow_definition)
        self._validate_against_schema(workflow_definition)
        validate_reserved_activity_ids(workflow_definition)
        node_ids = _extract_node_ids(workflow_definition)
        self._validate_graph_structure(workflow_definition, node_ids)
        self._validate_template_expressions(workflow_definition, node_ids)
        self._validate_output_mapping_references(workflow_definition, node_ids)
        scheduled_trigger_findings = collect_scheduled_trigger_config_findings(workflow_definition)
        if scheduled_trigger_findings:
            raise SafeValueError(scheduled_trigger_findings[0].message)

    def validate_workflow_name(self, name: str) -> None:
        """Validate workflow name is not empty.

        Args:
            name: Workflow name to validate

        Raises:
            SafeValueError: If name is empty

        """
        if not name:
            msg = "Workflow name cannot be empty"
            raise SafeValueError(msg)

    def _validate_schema_version(self, workflow_definition: dict[str, Any]) -> None:
        """Validate schema version is a supported V2 version.

        Args:
            workflow_definition: Workflow definition dictionary

        Raises:
            SafeValueError: If schema_version is unsupported

        """
        schema_version = workflow_definition.get("schema_version")
        if schema_version not in {"2.0.0", "2.1.0"}:
            msg = (
                f"Unsupported schema_version: {schema_version}. "
                "Only V2 workflows (schema_version=2.0.0 or 2.1.0) are supported."
            )
            raise SafeValueError(msg)

    def _validate_script_node_schema_version(self, workflow_definition: dict[str, Any]) -> None:
        """Reject split script nodes in legacy 2.0.0 definitions."""
        if workflow_definition.get("schema_version") != "2.0.0":
            return

        script_node_types = {
            node.get("type")
            for node in workflow_definition.get("nodes", [])
            if node.get("type") in {"script_python", "script_bash"}
        }
        if script_node_types:
            msg = f"Node types {sorted(script_node_types)} require schema_version=2.1.0; current schema_version=2.0.0."
            raise SafeValueError(msg)

    def _validate_required_fields(self, workflow_definition: dict[str, Any]) -> None:
        """Validate required fields are present.

        Args:
            workflow_definition: Workflow definition dictionary

        Raises:
            SafeValueError: If required fields are missing

        """
        if "triggers" not in workflow_definition:
            msg = "V2 workflow must have 'triggers' field"
            raise SafeValueError(msg)

        if "nodes" not in workflow_definition:
            msg = "V2 workflow must have 'nodes' field"
            raise SafeValueError(msg)

        if "edges" not in workflow_definition:
            msg = "V2 workflow must have 'edges' field"
            raise SafeValueError(msg)

    def _validate_definition_limits(self, workflow_definition: dict[str, Any]) -> None:
        """Raise on definitions that exceed size or complexity bounds."""
        findings = _check_definition_limits(workflow_definition)
        if findings:
            raise SafeValueError(findings[0].message)

    def _validate_against_schema(self, workflow_definition: dict[str, Any]) -> None:
        errors = list(_get_validator().iter_errors(workflow_definition))
        if not errors:
            return
        details: list[str] = []
        for error in errors:
            path = ".".join(str(p) for p in error.absolute_path)
            details.append(f"{path}: {error.message}" if path else error.message)
        msg = f"Workflow definition schema validation failed: {'; '.join(details)}"
        raise SafeValueError(msg)

    def _collect_findings(
        self,
        workflow_definition: dict[str, Any],
        *,
        system_continue_on_failure: bool = False,
    ) -> list[ValidationFinding]:
        """Run all validators and return individual findings.

        Args:
            workflow_definition: Workflow definition dictionary to validate
            system_continue_on_failure: Admin-level default for continue_on_failure,
                used to resolve approval fallback_decision warnings when a node
                inherits the system default.

        Returns:
            List of ValidationFinding objects, one per issue

        """
        findings: list[ValidationFinding] = []

        schema_version = workflow_definition.get("schema_version")
        if schema_version not in {"2.0.0", "2.1.0"}:
            findings.append(
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.schema_version,
                    message=(
                        f"Unsupported schema_version: {schema_version}. "
                        "Only V2 workflows (schema_version=2.0.0 or 2.1.0) are supported."
                    ),
                )
            )
            return findings

        findings.extend(
            ValidationFinding(
                severity=ValidationSeverity.error,
                category=ValidationCategory.missing_field,
                message=f"V2 workflow must have '{field}' field",
            )
            for field in ("triggers", "nodes", "edges")
            if field not in workflow_definition
        )
        if findings:
            return findings

        limit_findings = _check_definition_limits(workflow_definition)
        if limit_findings:
            return limit_findings

        findings.extend(self._collect_schema_findings(workflow_definition))
        findings.extend(_check_reserved_activity_ids(workflow_definition))

        # Keep the schema findings, but don't run semantic checks that assume
        # node/trigger/edge objects are well-formed. Verify is also used on
        # unsaved drafts, where malformed values must not turn findings into a
        # 500 response.
        if not _has_safe_validation_structure(workflow_definition):
            return findings

        node_ids = _extract_node_ids(workflow_definition)
        if node_ids:
            findings.extend(_check_edge_references_findings(workflow_definition, node_ids))
            findings.extend(_check_cycles_findings(workflow_definition, node_ids))
            findings.extend(_check_orphaned_nodes_findings(workflow_definition, node_ids))
            findings.extend(_check_converge_node_findings(workflow_definition))
            findings.extend(
                _check_approval_node_findings(
                    workflow_definition,
                    system_continue_on_failure=system_continue_on_failure,
                )
            )
            output_mapping_findings = _check_output_mapping_references(workflow_definition, node_ids)
            output_mapping_finding_keys = {
                (finding.node_id, finding.field_path, finding.category, finding.severity)
                for finding in output_mapping_findings
            }
            findings.extend(_check_form_prompt_node_findings(workflow_definition))
            findings.extend(
                finding
                for finding in check_template_expressions(workflow_definition, node_ids)
                if (finding.node_id, finding.field_path, finding.category, finding.severity)
                not in output_mapping_finding_keys
            )
            findings.extend(output_mapping_findings)

        form_model_findings = _collect_form_model_findings(workflow_definition, findings)
        if form_model_findings:
            findings[:] = [
                finding
                for finding in findings
                if not any(
                    _form_configuration_schema_finding_is_redundant(finding, form_finding)
                    for form_finding in form_model_findings
                )
            ]
            findings.extend(form_model_findings)
        findings.extend(collect_scheduled_trigger_config_findings(workflow_definition))
        findings.extend(_check_output_contract_findings(workflow_definition))

        return _merge_form_field_findings_by_index(findings)

    def _collect_schema_findings(self, workflow_definition: dict[str, Any]) -> list[ValidationFinding]:
        """Convert JSON Schema errors into individual ValidationFinding objects."""
        findings: list[ValidationFinding] = []
        for error in _get_validator().iter_errors(workflow_definition):
            if error.context:
                best = _best_branch_messages(error)
                best.extend(_get_nested_parameter_errors(error, workflow_definition, best))
                for leaf_msg, leaf_path in best:
                    node_id, field_path = _extract_node_id_and_field(leaf_path, workflow_definition)
                    findings.append(
                        ValidationFinding(
                            severity=ValidationSeverity.error,
                            category=ValidationCategory.schema_violation,
                            message=leaf_msg,
                            node_id=node_id,
                            field_path=field_path,
                        )
                    )
            else:
                path_parts = list(error.absolute_path)
                node_id, field_path = _extract_node_id_and_field(path_parts, workflow_definition)
                findings.append(
                    ValidationFinding(
                        severity=ValidationSeverity.error,
                        category=ValidationCategory.schema_violation,
                        message=error.message,
                        node_id=node_id,
                        field_path=field_path,
                    )
                )
        return findings

    def collect_findings(
        self,
        workflow_definition: dict[str, Any],
        *,
        system_continue_on_failure: bool = False,
    ) -> ValidationResult:
        """Run all validation checks and return a structured ValidationResult.

        Args:
            workflow_definition: Workflow definition dictionary to validate
            system_continue_on_failure: Admin-level default for continue_on_failure,
                used to resolve approval fallback_decision warnings when a node
                inherits the system default.

        Returns:
            ValidationResult with individual findings, counts, and validity

        """
        return ValidationResult.from_findings(
            self._collect_findings(
                workflow_definition,
                system_continue_on_failure=system_continue_on_failure,
            )
        )

    async def collect_execution_target_findings(self, workflow_definition: dict[str, Any]) -> list[ValidationFinding]:
        """Return findings for Execution Target references that EP cannot resolve."""
        try:
            await validate_execution_targets_for_authoring(workflow_definition)
        except SafeValueError as error:
            return [
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=str(error),
                )
            ]
        except (ExecutionPlaneUnavailableError, ExecutionPlaneInvalidResponseError):
            return [
                ValidationFinding(
                    severity=ValidationSeverity.error,
                    category=ValidationCategory.invalid_reference,
                    message=(
                        "Execution Target references could not be validated because Execution Plane is "
                        "unavailable or returned an invalid response"
                    ),
                )
            ]
        return []

    async def collect_findings_with_execution_targets(
        self,
        workflow_definition: dict[str, Any],
        *,
        system_continue_on_failure: bool = False,
    ) -> ValidationResult:
        """Run normal validation plus Execution Target reference validation."""
        result = self.collect_findings(
            workflow_definition,
            system_continue_on_failure=system_continue_on_failure,
        )
        if not result.is_valid:
            return result
        target_findings = await self.collect_execution_target_findings(workflow_definition)
        return ValidationResult.from_findings([*result.findings, *target_findings])

    def _validate_graph_structure(self, workflow_definition: dict[str, Any], node_ids: set[str]) -> None:
        edge_findings = _check_edge_references_findings(workflow_definition, node_ids)
        if edge_findings:
            raise SafeValueError(edge_findings[0].message)

        cycle_findings = _check_cycles_findings(workflow_definition, node_ids)
        if cycle_findings:
            raise SafeValueError(cycle_findings[0].message)

        orphan_findings = _check_orphaned_nodes_findings(workflow_definition, node_ids)
        if orphan_findings:
            raise SafeValueError(orphan_findings[0].message)

    def _validate_template_expressions(self, workflow_definition: dict[str, Any], node_ids: set[str]) -> None:
        findings = check_template_expressions(workflow_definition, node_ids)
        if findings:
            raise SafeValueError(findings[0].message)

    def _validate_output_mapping_references(self, workflow_definition: dict[str, Any], node_ids: set[str]) -> None:
        """Validate SubWorkflow Trigger output_mapping step references.

        Args:
            workflow_definition: Workflow definition dictionary
            node_ids: Set of valid node IDs

        Raises:
            SafeValueError: If output_mapping references unknown steps

        """
        findings = [
            *_check_output_mapping_references(workflow_definition, node_ids),
            *_check_output_contract_findings(workflow_definition),
        ]
        if findings:
            raise SafeValueError(findings[0].message)

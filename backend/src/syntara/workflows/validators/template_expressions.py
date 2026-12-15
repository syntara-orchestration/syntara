"""Template expression validation for V2 workflow definitions.

Validates that ``${...}`` expressions in node parameters reference valid
scopes and existing activity/trigger IDs. Rejects template expressions in
form-trigger parameters, which have no upstream execution context. Sub-workflow
output fields are checked against their public fields except for dynamic child
entries under ``outputs``. Produces errors for unresolved activity references and
invalid namespace scopes.
"""

import re
from typing import Any

from syntara.workflow_core.models import SubWorkflowOutput
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationFinding, ValidationSeverity
from syntara.workflows.utils.loop_body_nodes import collect_loop_bodies

TEMPLATE_PATTERN = re.compile(r"\$\{([^}]+)\}")

# Keep in sync with KNOWN_NAMESPACES in
# frontend/packages/syntara-ui/src/routes/builder/utils/validation/rules/validateVariableReferences.ts
BUILTIN_SCOPES: frozenset[str] = frozenset(
    {
        "trigger",
        "workflow_context",
    }
)

_SKIP_FIELDS_BY_NODE_TYPE: dict[str, frozenset[str]] = {
    "script_python": frozenset({"code"}),
    "script_bash": frozenset({"code"}),
}

# Script node types whose ``code`` is not template-expanded, but may still be scanned for
# references to Sub-workflow outputs (see ``_script_subworkflow_expressions``).
_SCRIPT_NODE_TYPES: frozenset[str] = frozenset({"script_python", "script_bash"})

_SUBWORKFLOW_OUTPUT_FIELDS = frozenset(SubWorkflowOutput.model_fields)


def _validate_subworkflow_output_path(
    expr_body: str,
    node_id: str | None,
    field_path: str,
) -> ValidationFinding | None:
    """Validate static Sub-workflow output fields, leaving ``outputs`` dynamic."""
    _, *path = expr_body.split(".")
    if not path:
        return None

    output_field, *nested_path = path
    if output_field not in _SUBWORKFLOW_OUTPUT_FIELDS:
        message = f"Expression '${{{expr_body}}}' references unknown Sub-workflow output field '{output_field}'"
    elif output_field == "outputs":
        return None
    elif nested_path:
        message = f"Expression '${{{expr_body}}}' cannot access a nested field through '{output_field}'"
    else:
        return None

    return ValidationFinding(
        severity=ValidationSeverity.error,
        category=ValidationCategory.invalid_reference,
        message=message,
        node_id=node_id,
        field_path=field_path,
    )


def _identify_loop_body_nodes(workflow_definition: dict[str, Any]) -> dict[str, str]:
    """Build a mapping of ``{node_id: loop_node_id}`` for nodes inside loop bodies.

    Walks edges from each loop node's ``from_port="iterate"`` successors via BFS,
    stopping at feedback edges (``to_port="iterate"``) back to the loop.
    """
    loop_node_ids = {n["id"] for n in workflow_definition.get("nodes", []) if n.get("type") == "loop"}
    if not loop_node_ids:
        return {}

    adjacency: dict[str, list[str]] = {}
    iterate_successors: dict[str, list[str]] = {}

    for edge in workflow_definition.get("edges", []):
        src, dst = edge["from"], edge["to"]
        if edge.get("to_port") == "iterate":
            continue
        adjacency.setdefault(src, []).append(dst)
        if src in loop_node_ids and edge.get("from_port") == "iterate":
            iterate_successors.setdefault(src, []).append(dst)

    loop_body_map: dict[str, str] = {}
    for loop_id, body in collect_loop_bodies(adjacency, iterate_successors).items():
        for node_id in body:
            loop_body_map.setdefault(node_id, loop_id)
    return loop_body_map


_MAX_NESTING_DEPTH = 50


def _extract_expressions(value: Any, path_prefix: str, *, _depth: int = 0) -> list[tuple[str, str]]:  # noqa: ANN401
    """Recursively extract ``${...}`` expressions from nested dicts, lists, and strings.

    Returns:
        List of ``(expression_body, field_path)`` pairs.

    """
    if _depth >= _MAX_NESTING_DEPTH:
        return []
    results: list[tuple[str, str]] = []
    if isinstance(value, dict):
        for key, val in value.items():
            child_path = f"{path_prefix}.{key}" if path_prefix else key
            results.extend(_extract_expressions(val, child_path, _depth=_depth + 1))
    elif isinstance(value, list):
        for idx, val in enumerate(value):
            child_path = f"{path_prefix}[{idx}]"
            results.extend(_extract_expressions(val, child_path, _depth=_depth + 1))
    elif isinstance(value, str):
        results.extend((match.group(1), path_prefix) for match in TEMPLATE_PATTERN.finditer(value))
    return results


def extract_element_expressions(
    node: dict[str, Any],
    *,
    include_script_code: bool = False,
) -> list[tuple[str, str]]:
    """Extract template expressions from element parameters, with optional Script code scanning."""
    node_type = node.get("type", "")
    skip_fields = _SKIP_FIELDS_BY_NODE_TYPE.get(node_type, frozenset())

    params = node.get("parameters", {})
    if not isinstance(params, dict):
        return []
    results: list[tuple[str, str]] = []
    for key, val in params.items():
        if key in skip_fields and not (include_script_code and node_type in _SCRIPT_NODE_TYPES and key == "code"):
            continue
        results.extend(_extract_expressions(val, f"parameters.{key}"))
    return results


def _script_subworkflow_expressions(
    node: dict[str, Any],
    subworkflow_node_ids: set[str],
) -> list[tuple[str, str]]:
    """Extract Script-code templates scoped to known Sub-workflow nodes only."""
    if node.get("type") not in _SCRIPT_NODE_TYPES:
        return []

    return [
        (expr_body, field_path)
        for expr_body, field_path in extract_element_expressions(node, include_script_code=True)
        if field_path == "parameters.code" and expr_body.partition(".")[0] in subworkflow_node_ids
    ]


def _subworkflow_node_ids(workflow_definition: dict[str, Any]) -> set[str]:
    node_ids: set[str] = set()
    for node in workflow_definition.get("nodes", []):
        if not isinstance(node, dict) or node.get("type") != "sub_workflow":
            continue
        node_id = node.get("id")
        if isinstance(node_id, str):
            node_ids.add(node_id)
    return node_ids


def _validate_expression_reference(
    expr_body: str,
    field_path: str,
    element_id: str | None,
    *,
    node_ids: set[str],
    subworkflow_node_ids: set[str],
    in_loop_body: bool,
) -> ValidationFinding | None:
    scope = expr_body.partition(".")[0]
    if scope in BUILTIN_SCOPES:
        return None

    if scope in node_ids:
        if scope in subworkflow_node_ids:
            return _validate_subworkflow_output_path(expr_body, element_id, field_path)
        return None

    if scope == "loop":
        if in_loop_body:
            return None
        message = f"Expression '${{{expr_body}}}' uses loop scope outside of a loop body"
    else:
        message = f"Expression '${{{expr_body}}}' references unknown activity or scope '{scope}'"

    return ValidationFinding(
        severity=ValidationSeverity.error,
        category=ValidationCategory.invalid_reference,
        message=message,
        node_id=element_id,
        field_path=field_path,
    )


def check_template_expressions(
    workflow_definition: dict[str, Any],
    node_ids: set[str],
) -> list[ValidationFinding]:
    """Validate template expressions in all nodes and triggers.

    Form-trigger parameters reject all expressions because a trigger has no
    upstream context. Other nodes and triggers may use expressions when their
    scopes resolve to a built-in namespace or an existing node.

    Returns:
        List of validation findings for invalid expressions.

    """
    loop_body_map = _identify_loop_body_nodes(workflow_definition)
    subworkflow_node_ids = _subworkflow_node_ids(workflow_definition)
    findings: list[ValidationFinding] = []

    all_elements = [
        *workflow_definition.get("triggers", []),
        *workflow_definition.get("nodes", []),
    ]
    for element in all_elements:
        if not isinstance(element, dict):
            continue
        element_id = element.get("id")
        expressions = [
            *extract_element_expressions(element),
            *_script_subworkflow_expressions(element, subworkflow_node_ids),
        ]
        in_loop_body = element_id in loop_body_map
        is_form_trigger = element.get("type") == "form_trigger"

        for expr_body, field_path in expressions:
            if is_form_trigger:
                findings.append(
                    ValidationFinding(
                        severity=ValidationSeverity.error,
                        category=ValidationCategory.schema_violation,
                        message=(
                            f"Template expression '${{{expr_body}}}' is not supported in form trigger parameters "
                            "because the trigger has no upstream node to resolve it against."
                        ),
                        node_id=element_id,
                        field_path=field_path,
                    )
                )
                continue

            finding = _validate_expression_reference(
                expr_body,
                field_path,
                element_id,
                node_ids=node_ids,
                subworkflow_node_ids=subworkflow_node_ids,
                in_loop_body=in_loop_body,
            )
            if finding is not None:
                findings.append(finding)

    return findings

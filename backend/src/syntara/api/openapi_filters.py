"""Filters for OpenAPI schemas shared by runtime and export paths."""

from __future__ import annotations

from typing import Any, cast

INTERNAL_WORKFLOW_NODE_SCHEMAS = {
    "InternalActivityExecutorParameters",
    "InternalActivityNode",
}
INTERNAL_WORKFLOW_NODE_SCHEMA_REFS = {f"#/components/schemas/{name}" for name in INTERNAL_WORKFLOW_NODE_SCHEMAS}


def _remove_internal_workflow_node_schema_refs(obj: object) -> object:
    """Remove references to internal workflow node schemas."""
    if isinstance(obj, dict):
        result: dict[str, Any] = {}
        for key, value in obj.items():
            if key == "mapping" and isinstance(value, dict):
                result[key] = {
                    mapping_key: mapping_value
                    for mapping_key, mapping_value in value.items()
                    if mapping_value not in INTERNAL_WORKFLOW_NODE_SCHEMA_REFS
                }
            else:
                result[key] = _remove_internal_workflow_node_schema_refs(value)
        return result
    if isinstance(obj, list):
        return [
            _remove_internal_workflow_node_schema_refs(item)
            for item in obj
            if not (isinstance(item, dict) and item.get("$ref") in INTERNAL_WORKFLOW_NODE_SCHEMA_REFS)
        ]
    return obj


def remove_internal_workflow_node_schemas(spec: dict[str, Any]) -> None:
    """Exclude runtime-only workflow node models from API contracts."""
    rewritten = cast("dict[str, Any]", _remove_internal_workflow_node_schema_refs(spec))
    spec.clear()
    spec.update(rewritten)
    schemas = spec.get("components", {}).get("schemas", {})
    for name in INTERNAL_WORKFLOW_NODE_SCHEMAS:
        schemas.pop(name, None)

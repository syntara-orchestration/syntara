"""Tests for excluding runtime-only schemas from generated OpenAPI specs."""

from __future__ import annotations

from typing import Any

import pytest

from syntara.api.openapi_filters import remove_internal_workflow_node_schemas

pytestmark = [pytest.mark.unit, pytest.mark.compliance]


def test_internal_workflow_node_schemas_and_references_are_removed() -> None:
    spec: dict[str, Any] = {
        "components": {
            "schemas": {
                "InternalActivityExecutorParameters": {"type": "object"},
                "InternalActivityNode": {"type": "object"},
                "WorkflowDefinition": {
                    "type": "object",
                    "properties": {
                        "nodes": {
                            "anyOf": [
                                {"$ref": "#/components/schemas/ApprovalNode"},
                                {"$ref": "#/components/schemas/InternalActivityNode"},
                            ],
                            "discriminator": {
                                "propertyName": "type",
                                "mapping": {
                                    "approval": "#/components/schemas/ApprovalNode",
                                    "internal_activity": "#/components/schemas/InternalActivityNode",
                                },
                            },
                        }
                    },
                },
            }
        }
    }

    remove_internal_workflow_node_schemas(spec)

    schemas = spec["components"]["schemas"]
    nodes = schemas["WorkflowDefinition"]["properties"]["nodes"]
    assert "InternalActivityExecutorParameters" not in schemas
    assert "InternalActivityNode" not in schemas
    assert nodes["anyOf"] == [{"$ref": "#/components/schemas/ApprovalNode"}]
    assert nodes["discriminator"]["mapping"] == {"approval": "#/components/schemas/ApprovalNode"}

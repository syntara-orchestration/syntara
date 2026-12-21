"""Tests for Execution Target references embedded in workflow definitions."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Self
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from execution_plane_client.models.execution_target import ExecutionTargetRead
from pydantic import ValidationError

from syntara.core.exceptions import SafeValueError
from syntara.execution_plane.target_validation import (
    extract_execution_target_ids,
    validate_execution_targets_for_authoring,
    validate_execution_targets_for_execution,
)
from syntara.workflows.models.workflow_definition import WorkflowDefinition


def _definition(*target_ids: UUID) -> WorkflowDefinition:
    nodes: list[dict[str, Any]] = []
    if target_ids:
        for index, target_id in enumerate(target_ids):
            nodes.append(
                {
                    "id": f"script_{index}",
                    "type": "script_python",
                    "parameters": {
                        "code": "print('hello')",
                        "execution_profile": {
                            "type": "execution_target",
                            "execution_target_id": str(target_id),
                        },
                    },
                }
            )
    else:
        nodes.append({"id": "script", "type": "script_python", "parameters": {"code": "print('hello')"}})
    return WorkflowDefinition.model_validate(
        {
            "schema_version": "2.1.0",
            "name": "target-validation",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": nodes,
            "edges": [{"from": "trigger", "to": nodes[0]["id"]}],
        }
    )


def _target(target_id: UUID, *, enabled: bool = True, status: str = "active") -> ExecutionTargetRead:
    return ExecutionTargetRead.model_validate(
        {
            "id": str(target_id),
            "cluster_id": str(uuid4()),
            "name": "target",
            "backend_type": "kubernetes",
            "endpoint": "https://execution-target.example.com",
            "placement": {"type": "kubernetes", "namespace": "syntara"},
            "status": status,
            "enabled": enabled,
            "is_default": False,
            "labels": {},
            "created_at": datetime.now(UTC).isoformat(),
        }
    )


class _FakeExecutionPlaneHttpClient:
    def __init__(self, pages: list[dict[str, Any]]) -> None:
        self.pages = iter(pages)
        self.filters: list[dict[str, str]] = []

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def list_execution_targets(self, *, filters: dict[str, str], **_: object) -> dict[str, Any]:
        self.filters.append(filters)
        return next(self.pages)


def test_extracts_execution_target_ids_from_typed_definition() -> None:
    target_id = uuid4()

    target_ids = extract_execution_target_ids(_definition(target_id))

    assert target_ids == {target_id}


@pytest.mark.parametrize(
    "profile_data",
    [
        "execution_target",
        {"type": "invalid_profile"},
    ],
)
def test_extract_rejects_malformed_raw_execution_profile(profile_data: object) -> None:
    workflow_definition = {
        "nodes": [
            {
                "id": "script",
                "type": "script_python",
                "parameters": {"code": "print('hello')", "execution_profile": profile_data},
            }
        ]
    }

    with pytest.raises(SafeValueError, match="Node script contains an invalid execution_profile") as error:
        extract_execution_target_ids(workflow_definition)

    assert isinstance(error.value.__cause__, ValidationError)


@pytest.mark.asyncio
async def test_authoring_validation_accepts_existing_disabled_target() -> None:
    target_id = uuid4()
    client = _FakeExecutionPlaneHttpClient([{"resources": [_target(target_id, enabled=False).model_dump(mode="json")]}])

    with patch("syntara.execution_plane.target_validation.ExecutionPlaneHttpClient", return_value=client):
        await validate_execution_targets_for_authoring(_definition(target_id))

    assert client.filters == [{"id[in]": str(target_id)}]


@pytest.mark.asyncio
async def test_authoring_validation_rejects_missing_target() -> None:
    target_id = uuid4()
    client = _FakeExecutionPlaneHttpClient([{"resources": []}])

    with (
        patch("syntara.execution_plane.target_validation.ExecutionPlaneHttpClient", return_value=client),
        pytest.raises(SafeValueError, match="do not exist"),
    ):
        await validate_execution_targets_for_authoring(_definition(target_id))


@pytest.mark.asyncio
async def test_execution_validation_rejects_disabled_or_inactive_target() -> None:
    disabled_id = uuid4()
    draining_id = uuid4()
    active_id = uuid4()
    definition = WorkflowDefinition.model_validate(
        {
            "schema_version": "2.1.0",
            "name": "target-validation",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": f"script_{index}",
                    "type": "script_python",
                    "parameters": {
                        "code": "print('hello')",
                        "execution_profile": {
                            "type": "execution_target",
                            "execution_target_id": str(target_id),
                        },
                    },
                }
                for index, target_id in enumerate((disabled_id, draining_id, active_id))
            ],
            "edges": [{"from": "trigger", "to": "script_0"}],
        }
    )
    client = _FakeExecutionPlaneHttpClient(
        [
            {
                "resources": [
                    _target(disabled_id, enabled=False).model_dump(mode="json"),
                    _target(draining_id, status="draining").model_dump(mode="json"),
                    _target(active_id).model_dump(mode="json"),
                ]
            }
        ]
    )

    with (
        patch("syntara.execution_plane.target_validation.ExecutionPlaneHttpClient", return_value=client),
        pytest.raises(SafeValueError, match="missing or unavailable"),
    ):
        await validate_execution_targets_for_execution(definition)


@pytest.mark.asyncio
async def test_target_queries_are_batched_at_the_ep_page_limit() -> None:
    target_ids = {uuid4() for _ in range(101)}
    resources = [_target(target_id).model_dump(mode="json") for target_id in target_ids]
    first_batch = sorted(target_ids)[:100]
    second_batch = sorted(target_ids)[100:]
    client = _FakeExecutionPlaneHttpClient(
        [
            {"resources": [resource for resource in resources if UUID(resource["id"]) in first_batch]},
            {"resources": [resource for resource in resources if UUID(resource["id"]) in second_batch]},
        ]
    )

    with patch("syntara.execution_plane.target_validation.ExecutionPlaneHttpClient", return_value=client):
        await validate_execution_targets_for_authoring(_definition(*target_ids))

    assert len(client.filters) == 2
    assert len(client.filters[0]["id[in]"].split(",")) == 100
    assert len(client.filters[1]["id[in]"].split(",")) == 1

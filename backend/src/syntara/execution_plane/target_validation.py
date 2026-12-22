"""Validation of Execution Target references embedded in workflow definitions."""

from __future__ import annotations

from itertools import batched
from typing import TYPE_CHECKING

from execution_plane_client.models.execution_target import ExecutionTargetRead
from execution_plane_client.types import TargetStatus
from pydantic import TypeAdapter, ValidationError

from syntara.core.exceptions import SafeValueError
from syntara.execution_plane.client import ExecutionPlaneHttpClient
from syntara.execution_plane.exceptions import ExecutionPlaneInvalidResponseError, ExecutionPlaneRejectedError
from syntara.workflow_core.models import (
    BashScriptExecutorParameters,
    ExecutionPlaneExecutionProfile,
    ExecutionPlaneMixin,
    ExecutionTargetProfile,
    NodeType,
    PythonScriptExecutorParameters,
)
from syntara.workflows.models.workflow_definition import WorkflowDefinition

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping
    from typing import Any
    from uuid import UUID

_MAX_TARGET_IDS_PER_QUERY = 100
_EXECUTION_PLANE_PARAMETER_MODELS: dict[NodeType, type[ExecutionPlaneMixin]] = {
    NodeType.SCRIPT_PYTHON: PythonScriptExecutorParameters,
    NodeType.SCRIPT_BASH: BashScriptExecutorParameters,
}
_EXECUTION_PROFILE_ADAPTER: TypeAdapter[ExecutionTargetProfile] = TypeAdapter(ExecutionPlaneExecutionProfile)


def extract_execution_target_ids(workflow_definition: Mapping[str, Any] | WorkflowDefinition) -> set[UUID]:
    """Return every specific Execution Target selected by an Execution Plane node."""
    nodes: Iterable[Any] = (
        workflow_definition.nodes
        if isinstance(workflow_definition, WorkflowDefinition)
        else workflow_definition.get("nodes", [])
    )
    target_ids: set[UUID] = set()
    for node in nodes:
        if isinstance(workflow_definition, WorkflowDefinition):
            parameters = getattr(node, "parameters", None)
            if not isinstance(parameters, ExecutionPlaneMixin):
                continue
            profile = parameters.execution_profile
        else:
            parameters_class = _EXECUTION_PLANE_PARAMETER_MODELS.get(node.get("type"))
            if parameters_class is None:
                continue
            raw_parameters = node.get("parameters") or {}
            if not isinstance(raw_parameters, dict):
                continue
            profile_data = raw_parameters.get("execution_profile")
            if profile_data is None:
                continue
            try:
                profile = _EXECUTION_PROFILE_ADAPTER.validate_python(profile_data)
            except ValidationError as error:
                node_id = node.get("id", "<unknown>")
                message = f"Node {node_id} contains an invalid execution_profile"
                raise SafeValueError(message) from error
        if not isinstance(profile, ExecutionTargetProfile):
            continue
        target_ids.add(profile.execution_target_id)
    return target_ids


async def validate_execution_targets_for_authoring(
    workflow_definition: Mapping[str, Any] | WorkflowDefinition,
) -> None:
    """Reject workflow definitions that reference nonexistent Execution Targets."""
    target_ids = extract_execution_target_ids(workflow_definition)
    if not target_ids:
        return

    targets = await _fetch_targets(target_ids)
    missing = target_ids - targets.keys()
    if missing:
        message = f"Workflow references Execution Targets that do not exist: {_format_ids(missing)}"
        raise SafeValueError(message)


async def validate_execution_targets_for_execution(
    workflow_definition: Mapping[str, Any] | WorkflowDefinition,
) -> None:
    """Reject executions whose selected targets are missing or unavailable now."""
    target_ids = extract_execution_target_ids(workflow_definition)
    if not target_ids:
        return

    targets = await _fetch_targets(target_ids)
    missing = target_ids - targets.keys()
    unavailable = {
        target_id
        for target_id in target_ids
        if target_id in targets
        and (not targets[target_id].enabled or targets[target_id].status is not TargetStatus.ACTIVE)
    }
    if missing or unavailable:
        unavailable_ids = missing | unavailable
        message = (
            "Workflow references Execution Targets that are missing or unavailable for execution: "
            f"{_format_ids(unavailable_ids)}"
        )
        raise SafeValueError(message)


async def _fetch_targets(target_ids: set[UUID]) -> dict[UUID, ExecutionTargetRead]:
    """Read the selected targets in bounded id[in] batches."""
    targets: dict[UUID, ExecutionTargetRead] = {}
    async with ExecutionPlaneHttpClient() as client:
        for batch in batched(sorted(target_ids), _MAX_TARGET_IDS_PER_QUERY):
            try:
                page = await client.list_execution_targets(
                    limit=len(batch),
                    filters={"id[in]": ",".join(str(target_id) for target_id in batch)},
                )
            except ExecutionPlaneRejectedError as exc:
                msg = "Execution Plane rejected the execution target validation query"
                raise ExecutionPlaneInvalidResponseError(msg) from exc
            resources = page.get("resources")
            if not isinstance(resources, list):
                msg = "Execution Plane returned an invalid execution target list"
                raise ExecutionPlaneInvalidResponseError(msg)
            for resource in resources:
                try:
                    target = ExecutionTargetRead.model_validate(resource)
                except ValidationError as exc:
                    msg = "Execution Plane returned an invalid execution target"
                    raise ExecutionPlaneInvalidResponseError(msg) from exc
                targets[target.id] = target
    return targets


def _format_ids(target_ids: set[UUID]) -> str:
    return ", ".join(str(target_id) for target_id in sorted(target_ids))

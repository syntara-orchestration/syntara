"""Submit script execution to the standalone Execution Plane HTTP service."""

from __future__ import annotations

import asyncio
import uuid
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, NoReturn

import structlog
from execution_plane_client.commands.work import WorkExecute, WorkloadInvocation
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as JsonSchemaValidationError
from sqlmodel import col, select
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.core.config.base import get_settings
from syntara.core.database.session import AsyncSessionLocal
from syntara.execution_plane.client import (
    EP_AUDIENCE,
    EP_CLIENT_ID,
    ExecutionPlaneHttpClient,
)
from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneRejectedError,
    ExecutionPlaneUnavailableError,
)
from syntara.execution_plane.registry.bindings import legacy_credential_bindings
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_credential_recipe_ids,
    execution_plane_plugin_input_schema,
    get_execution_plane_plugin,
)
from syntara.execution_plane.utils import execution_plane_work_item_id
from syntara.workflow_core.models import (
    ActivityName,
    BashScriptExecutorParameters,
    ExecutionPlaneExecutionProfile,
    ExecutionTargetProfile,
    PythonScriptExecutorParameters,
    ScriptExecutorParametersBase,
)
from syntara.workflow_runtime.engines.temporal.activities.common import HEARTBEAT_STOP_MONITOR
from syntara.workflow_runtime.engines.temporal.constants import ENGINE_MAX_OUTPUT_BYTES_KEY, ENGINE_TIMEOUT_SECONDS_KEY
from syntara.workflows.models.execution import Execution

if TYPE_CHECKING:
    from execution_plane_client.protocol import MessageEnvelope

logger = structlog.stdlib.get_logger(__name__)

INITIAL_RETRY_DELAY_SECONDS = 0.5
MAX_RETRY_DELAY_SECONDS = 10.0
_DEFAULT_TIMEOUT_SECONDS = 300
_EXECUTION_PROFILE_FIELD = "execution_profile"
_EXECUTION_TARGET_SELECTOR_FIELD = "_execution_target_id"
_CREDENTIAL_BINDINGS_FIELD = "credential_bindings"
_CREDENTIAL_ID_FIELD = "credential_id"


def _workload_inputs(input_config: dict[str, Any]) -> dict[str, Any]:
    """Return only fields that belong to the plugin action contract."""
    return {
        key: value
        for key, value in input_config.items()
        if not key.startswith("_")
        and key not in {_EXECUTION_PROFILE_FIELD, _CREDENTIAL_BINDINGS_FIELD, _CREDENTIAL_ID_FIELD}
    }


def _build_invocation(
    input_config: dict[str, Any], step_identity: str, credential_recipe_ids: tuple[str, ...]
) -> dict[str, Any]:
    """Build the versioned SDK request before Syntara freezes it for activity retries."""
    explicit_bindings = input_config.get(_CREDENTIAL_BINDINGS_FIELD)
    legacy_credential_id = input_config.get(_CREDENTIAL_ID_FIELD)
    if legacy_credential_id is not None and explicit_bindings:
        message = "Workflow node cannot combine a legacy credential with explicit credential bindings"
        raise ApplicationError(message, type="ConfigError", non_retryable=True)
    if explicit_bindings:
        for binding in explicit_bindings:
            recipe_id = binding.get("credential_recipe_id")
            if recipe_id not in credential_recipe_ids:
                message = f"Workflow node binds unreachable credential recipe '{recipe_id}'"
                raise ApplicationError(message, type="ConfigError", non_retryable=True)
    try:
        credential_bindings = explicit_bindings or legacy_credential_bindings(
            legacy_credential_id, credential_recipe_ids
        )
    except ValueError as error:
        raise ApplicationError(str(error), type="ConfigError", non_retryable=True) from error

    inputs = _workload_inputs(input_config)
    max_output_bytes = input_config.get(ENGINE_MAX_OUTPUT_BYTES_KEY)
    if max_output_bytes is not None:
        inputs["max_output_bytes"] = max_output_bytes
    return {
        "step_revision_id": step_identity,
        "inputs": inputs,
        "credential_bindings": credential_bindings,
        "timeout_seconds": int(
            input_config.get(
                ENGINE_TIMEOUT_SECONDS_KEY,
                input_config.get("timeout") or _DEFAULT_TIMEOUT_SECONDS,
            )
        ),
    }


def _validate_input_schema(inputs: dict[str, Any], schema: dict[str, Any]) -> None:
    """Reject an action request before it reaches Execution Plane dispatch."""
    try:
        Draft202012Validator(schema).validate(inputs)
    except JsonSchemaValidationError as error:
        logger.debug(
            "execution_plane.input_schema_validation_failed",
            validation_error=error,
        )
        missing_fields = ""
        if error.validator == "required" and isinstance(error.validator_value, list):
            missing_fields = f", missing: {', '.join(str(field) for field in error.validator_value)}"
        message = f"Script action input is invalid at {error.json_path} (validator: {error.validator}{missing_fields})"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None


def _dispatch_inputs(config: ScriptExecutorParametersBase, input_config: dict[str, Any]) -> dict[str, Any]:
    """Return validated script inputs with engine control fields preserved."""
    dispatch_inputs = config.model_dump(mode="json", exclude_defaults=True)
    preserved_fields = (
        ENGINE_MAX_OUTPUT_BYTES_KEY,
        ENGINE_TIMEOUT_SECONDS_KEY,
        _CREDENTIAL_ID_FIELD,
    )
    for field in preserved_fields:
        if field in input_config:
            dispatch_inputs[field] = input_config[field]
    return dispatch_inputs


async def _work_runtime_context(
    execution_id: uuid.UUID,
    canvas_node_id: str,
    temporal_activity_id: str,
) -> dict[str, object]:
    """Build plugin-visible context from the persisted Execution and its owner IDs.

    Values are UUID strings for Execution.id, Project.id, and Workflow.id,
    used to correlate and filter work items in EP.
    """
    async with AsyncSessionLocal() as session:
        row = (
            await session.exec(
                select(Execution.project_id, Execution.workflow_id).where(col(Execution.id) == execution_id)
            )
        ).first()
    if row is None:
        message = "Execution does not exist"
        raise ApplicationError(message, type="ContextError", non_retryable=True)
    return {
        "execution_id": str(execution_id),
        "project_id": str(row[0]),
        "workflow_id": str(row[1]),
        "canvas_node_id": canvas_node_id,
        "temporal_activity_id": temporal_activity_id,
    }


async def _submit_work(client: ExecutionPlaneHttpClient, message: MessageEnvelope, work_item_id: uuid.UUID) -> None:
    """Confirm acceptance of this UUID; completion is delivered only by callback."""
    try:
        receipt = await client.submit_command(message)
    except ExecutionPlaneRejectedError as exc:
        if exc.status_code != HTTPStatus.CONFLICT:
            raise
        # A duplicate confirms EP already owns this work. Its outcome belongs
        # to the completion callback, not the dispatch response.
    else:
        if (
            receipt.resource is None
            or receipt.resource.kind != "work_item"
            or receipt.resource.resource_id != work_item_id
        ):
            msg = "Execution Plane receipt does not identify the submitted work"
            raise ExecutionPlaneRejectedError(msg)


async def _submit_work_with_retries(
    message: MessageEnvelope,
    work_item_id: uuid.UUID,
    timeout_seconds: float,
) -> None:
    """Submit the same stable command until the workflow step deadline."""
    settings = get_settings()
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_seconds
    retry_delay = INITIAL_RETRY_DELAY_SECONDS

    while True:
        remaining = deadline - loop.time()
        if remaining <= 0:
            msg = f"Execution Plane did not accept the script before its deadline (work_item_id={work_item_id})"
            raise ApplicationError(msg, type="ExecutionPlaneUnavailable")
        try:
            async with ExecutionPlaneHttpClient(timeout=min(settings.ep_request_timeout_seconds, remaining)) as client:
                await _submit_work(client, message, work_item_id)
            return
        except ExecutionPlaneInvalidResponseError as exc:
            raise ApplicationError(str(exc), type="ExecutionPlaneInvalidResponse", non_retryable=True) from exc
        except ExecutionPlaneRejectedError as exc:
            raise ApplicationError(str(exc), type="ExecutionPlaneRejected", non_retryable=True) from exc
        except ExecutionPlaneUnavailableError as exc:
            remaining = deadline - loop.time()
            if remaining <= 0:
                msg = f"Execution Plane remained unavailable until the script deadline (work_item_id={work_item_id})"
                raise ApplicationError(msg, type="ExecutionPlaneUnavailable") from exc
            delay = min(retry_delay, remaining, MAX_RETRY_DELAY_SECONDS)
            activity.logger.warning(
                "Execution Plane unavailable; retrying with the same work_item_id in %.1fs",
                delay,
            )
            await asyncio.sleep(delay)
            retry_delay = min(retry_delay * 2, MAX_RETRY_DELAY_SECONDS)


def _build_work_execute_selectors(execution_target_id: uuid.UUID | None) -> dict[str, str]:
    """Build placement selectors for a selected Execution Target."""
    if execution_target_id is None:
        return {}
    return {_EXECUTION_TARGET_SELECTOR_FIELD: str(execution_target_id)}


def _execution_target_id(execution_profile: ExecutionPlaneExecutionProfile | None) -> uuid.UUID | None:
    """Resolve the target UUID when the current profile selects an Execution Target."""
    if isinstance(execution_profile, ExecutionTargetProfile):
        return execution_profile.execution_target_id
    return None


async def _dispatch_to_ep(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: uuid.UUID,
    canvas_node_id: str,
    execution_target_id: uuid.UUID | None,
    plugin_name: str,
) -> None:
    """Submit one stable command with bounded retries, treating duplicates as acceptance."""
    info = activity.info()
    work_item_id = execution_plane_work_item_id(execution_id, info.activity_id)
    selectors = _build_work_execute_selectors(execution_target_id)

    async with AsyncSessionLocal() as session:
        plugin = await get_execution_plane_plugin(session, plugin_name)
        if plugin is None:
            msg = f"No Execution Plane plugin is registered for Action '{plugin_name}'"
            raise ApplicationError(msg, type="ConfigError", non_retryable=True)
        image = plugin.image_reference
        step_identity = plugin.step_identity
        try:
            input_schema = execution_plane_plugin_input_schema(plugin)
            credential_recipe_ids = await execution_plane_plugin_credential_recipe_ids(session, plugin)
        except ValueError as error:
            raise ApplicationError(str(error), type="ConfigError", non_retryable=True) from error

    _validate_input_schema(_workload_inputs(input_config), input_schema)

    if not image:
        msg = f"No Execution Plane image is configured for Action '{plugin_name}'"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True)
    try:
        message = WorkExecute(
            work_item_id=work_item_id,
            runtime_context=await _work_runtime_context(execution_id, canvas_node_id, info.activity_id),
            invocation=WorkloadInvocation.model_validate(
                _build_invocation(input_config, step_identity, credential_recipe_ids)
            ),
            image=image,
            selectors=selectors,
            output_config=output_config,
        ).to_message(
            source_id=EP_CLIENT_ID,
            destination_id=EP_AUDIENCE,
            client_id=EP_CLIENT_ID,
        )
    except ValueError:
        msg = "Script invocation is invalid for the Execution Plane command protocol"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    timeout_seconds = float(input_config.get(ENGINE_TIMEOUT_SECONDS_KEY, _DEFAULT_TIMEOUT_SECONDS))
    await _submit_work_with_retries(message, work_item_id, timeout_seconds)

    activity.logger.info("Script accepted by Execution Plane work_item_id=%s", work_item_id)


async def _execute_script_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    canvas_node_id: str,
    *,
    parameters_model: type[ScriptExecutorParametersBase],
    plugin_name: str,
) -> NoReturn:
    """Validate and dispatch a script Action without returning its execution result."""
    activity.heartbeat({HEARTBEAT_STOP_MONITOR: True})

    try:
        # The workflow engine adds internal control fields to the activity
        # payload. They are consumed during dispatch but are not node parameters.
        parameters = {
            key: value for key, value in input_config.items() if not key.startswith("_") and key != _CREDENTIAL_ID_FIELD
        }
        config = parameters_model.model_validate(parameters)
        execution_uuid = uuid.UUID(execution_id)
    except Exception:  # noqa: BLE001
        msg = "Script activity configuration or execution ID is invalid"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from None

    await _dispatch_to_ep(
        _dispatch_inputs(config, input_config),
        output_config,
        execution_uuid,
        canvas_node_id,
        _execution_target_id(config.execution_profile),
        plugin_name,
    )
    activity.raise_complete_async()


@activity.defn(name=ActivityName.SCRIPT_PYTHON)
async def execute_python_script_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    canvas_node_id: str,
) -> NoReturn:
    """Dispatch a Python script; EP's callback supplies the result to Temporal."""
    await _execute_script_activity(
        input_config,
        output_config,
        execution_id,
        canvas_node_id,
        parameters_model=PythonScriptExecutorParameters,
        plugin_name="script-python",
    )


@activity.defn(name=ActivityName.SCRIPT_BASH)
async def execute_bash_script_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    canvas_node_id: str,
) -> NoReturn:
    """Dispatch a Bash script; EP's callback supplies the result to Temporal."""
    await _execute_script_activity(
        input_config,
        output_config,
        execution_id,
        canvas_node_id,
        parameters_model=BashScriptExecutorParameters,
        plugin_name="script-bash",
    )

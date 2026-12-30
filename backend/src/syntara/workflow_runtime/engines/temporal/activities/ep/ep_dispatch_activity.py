"""Submit script execution to the standalone Execution Plane HTTP service."""

from __future__ import annotations

import asyncio
import uuid
from http import HTTPStatus
from typing import TYPE_CHECKING, Any, NoReturn, cast

import structlog
from execution_plane_client.commands.work import ResolvedExecution, WorkExecute, WorkloadInvocation
from execution_plane_client.models.work_item import WorkItemStatus
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as JsonSchemaValidationError
from pydantic import ValidationError as PydanticValidationError
from sqlmodel import col, select
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.core.config.base import get_settings
from syntara.core.database.session import AsyncSessionLocal
from syntara.execution_plane.client import EP_AUDIENCE, EP_CLIENT_ID, ExecutionPlaneHttpClient
from syntara.execution_plane.exceptions import (
    ExecutionPlaneInvalidResponseError,
    ExecutionPlaneRejectedError,
    ExecutionPlaneUnavailableError,
)
from syntara.execution_plane.output_validation import output_validation_error
from syntara.execution_plane.registry.bindings import legacy_credential_bindings
from syntara.execution_plane.registry.repository import (
    execution_plane_plugin_credential_recipe_ids,
    execution_plane_plugin_input_schema,
    execution_plane_plugin_supports_revision,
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

    from syntara.execution_plane.registry.models import ExecutionPlanePlugin

logger = structlog.stdlib.get_logger(__name__)

INITIAL_RETRY_DELAY_SECONDS = 0.5
MAX_RETRY_DELAY_SECONDS = 10.0
_DEFAULT_TIMEOUT_SECONDS = 300
_EXECUTION_PROFILE_FIELD = "execution_profile"
_EXECUTION_TARGET_SELECTOR_FIELD = "_execution_target_id"
_CREDENTIAL_BINDINGS_FIELD = "credential_bindings"
_CREDENTIAL_ID_FIELD = "credential_id"


class ExecutionPlaneWorkTerminalError(ApplicationError):
    """A work item reached a terminal failure or unknown outcome synchronously.

    Raised by ``_result_for_work_state`` when the first work-item read (or a
    read during submission retry) already reports a terminal state, so the
    work never becomes asynchronous and no completion callback will arrive.
    Carries the terminal state and the work-item result so callers that own
    workload-specific audit handling (the AAP workflow dispatch activity)
    can react before the error propagates. Temporal serializes it as a plain
    ``ApplicationError`` — the type string and non-retryable flag are
    unchanged for script activities and workflow error handling.
    """

    def __init__(self, state: str, result: dict[str, Any], message: str, error_type: str) -> None:
        """Record the terminal state and the work-item result payload."""
        super().__init__(message, result, type=error_type, non_retryable=True)
        self.state = state
        self.work_result = result


def _workload_inputs(input_config: dict[str, Any]) -> dict[str, Any]:
    """Return only fields that belong to the plugin action contract."""
    return {
        key: value
        for key, value in input_config.items()
        if not key.startswith("_")
        and key not in {_EXECUTION_PROFILE_FIELD, _CREDENTIAL_BINDINGS_FIELD, _CREDENTIAL_ID_FIELD}
    }


def _build_invocation(
    input_config: dict[str, Any],
    step_revision_id: str,
    credential_recipe_ids: tuple[str, ...],
    input_schema: dict[str, Any] | None = None,
    resolved_execution: ResolvedExecution | None = None,
) -> dict[str, Any]:
    """Build the versioned SDK request before AO freezes it for activity retries."""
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
    # Only Actions whose input contract declares ``max_output_bytes`` (the
    # script plugins) receive it: other plugins freeze their inputs with
    # ``additionalProperties: false`` and reject engine-injected keys.
    if max_output_bytes is not None and (
        input_schema is None or "max_output_bytes" in (input_schema.get("properties") or {})
    ):
        inputs["max_output_bytes"] = max_output_bytes
    return {
        "step_revision_id": step_revision_id,
        "inputs": inputs,
        "credential_bindings": credential_bindings,
        **({"resolved_execution": resolved_execution} if resolved_execution is not None else {}),
        "timeout_seconds": int(
            input_config.get(
                ENGINE_TIMEOUT_SECONDS_KEY,
                input_config.get("timeout") or _DEFAULT_TIMEOUT_SECONDS,
            )
        ),
    }


def _compiled_execution(
    plugin_name: str,
    plugin: ExecutionPlanePlugin,
) -> tuple[str, ResolvedExecution | None]:
    """Resolve the registered compiled step revision when one is available."""
    step_identity = plugin.step_identity
    if plugin.resolved_execution is None:
        if plugin_name == "aap-job":
            msg = "AAP job Action has no compiled binding registered in AO"
            raise ApplicationError(msg, type="ConfigError", non_retryable=True)
        return step_identity, None

    try:
        resolved_execution = ResolvedExecution.model_validate(plugin.resolved_execution)
    except PydanticValidationError as error:
        msg = f"Execution Plane plugin '{plugin_name}' has an invalid compiled binding"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True) from error

    bindings = resolved_execution.bindings
    if (
        len(bindings) != 1
        or bindings[0].step_identity != step_identity
        or not execution_plane_plugin_supports_revision(plugin, bindings[0].step_revision_id)
    ):
        msg = f"Execution Plane plugin '{plugin_name}' has no matching compiled binding"
        raise ApplicationError(msg, type="ConfigError", non_retryable=True)
    return bindings[0].step_revision_id, resolved_execution


def _validation_error_path(error: JsonSchemaValidationError) -> str:
    """Format the failing input path without including submitted values."""
    path = "$"
    for part in error.absolute_path:
        path += f"[{part}]" if isinstance(part, int) else f".{part}"
    return path


def _validate_input_schema(inputs: dict[str, Any], schema: dict[str, Any]) -> None:
    """Reject an action request before it reaches Execution Plane dispatch."""
    try:
        Draft202012Validator(schema).validate(inputs)
    except JsonSchemaValidationError as error:
        logger.debug("Script action input failed registry schema validation", validation_error=error)
        path = _validation_error_path(error)
        message = f"Script action input is invalid at {path}: {error.validator} constraint failed"
        if error.validator == "required":
            required_fields = ", ".join(str(field) for field in cast("list[object]", error.validator_value))
            message += f" (required fields: {required_fields})"
        elif error.validator == "type":
            message += f" (expected {error.validator_value})"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None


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


async def _submit_work(
    client: ExecutionPlaneHttpClient,
    message: MessageEnvelope,
    work_item_id: uuid.UUID,
    *,
    read_work_state: bool,
    verify_duplicate: bool = False,
) -> dict[str, Any] | None:
    """Submit work and optionally read its state for AAP terminal auditing."""
    try:
        receipt = await client.submit_command(message)
    except ExecutionPlaneRejectedError as exc:
        if exc.status_code != HTTPStatus.CONFLICT:
            raise
        # A prior POST may have committed before its response was lost.
        # The ActivityExecution UUID identifies the same work on every retry.
        if verify_duplicate:
            existing = await client.get_work_item(work_item_id=work_item_id)
            if (
                existing.get("id") != str(work_item_id)
                or existing.get("runtime_context") != message.command.payload["runtime_context"]
            ):
                raise
            return None
        if not read_work_state:
            return None
    else:
        if (
            receipt.resource is None
            or receipt.resource.kind != "work_item"
            or receipt.resource.resource_id != work_item_id
        ):
            msg = "Execution Plane receipt does not identify the submitted work"
            raise ExecutionPlaneRejectedError(msg)
        if not read_work_state:
            return None
    return await client.get_work_item(work_item_id=work_item_id)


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


async def _delay_after_unavailable(
    deadline: float,
    work_item_id: uuid.UUID,
    retry_delay: float,
    cause: ExecutionPlaneUnavailableError,
) -> float:
    """Sleep before a retry, or fail once the script deadline has passed."""
    remaining = deadline - asyncio.get_running_loop().time()
    if remaining <= 0:
        msg = f"Execution Plane remained unavailable until the script deadline (work_item_id={work_item_id})"
        raise ApplicationError(msg, type="ExecutionPlaneUnavailable") from cause
    delay = min(retry_delay, remaining)
    activity.logger.warning(
        "Execution Plane unavailable; retrying with the same work_item_id in %.1fs",
        delay,
    )
    await asyncio.sleep(delay)
    return min(retry_delay * 2, MAX_RETRY_DELAY_SECONDS)


def _result_for_work_state(state: str, response: dict[str, Any]) -> dict[str, Any] | None:
    """Return a completed result, raise on terminal failure, or None while work is still open."""
    try:
        WorkItemStatus(state)
    except ValueError:
        msg = f"Execution Plane returned unsupported work state '{state}'"
        raise ApplicationError(msg, type="ExecutionPlaneProtocolError", non_retryable=True) from None

    if state == "completed":
        result = response.get("result")
        return result if isinstance(result, dict) else {}

    if state == WorkItemStatus.RECONCILIATION_REQUIRED.value:
        result = response.get("result") or {}
        result = result if isinstance(result, dict) else {}
        error_message = str(result.get("error", "Execution Plane could not determine the work outcome"))
        raise ExecutionPlaneWorkTerminalError(
            state,
            result,
            error_message,
            "ExecutionPlaneReconciliationRequired",
        )

    if state in {"failed", "cancelled"}:
        result = response.get("result") or {}
        result = result if isinstance(result, dict) else {}
        error_message = str(result.get("error", "Execution Plane work failed"))
        error_type = str(result.get("error_type", "ExecutionPlaneWorkFailed"))
        if state == "cancelled":
            error_message = "Execution Plane work was cancelled before execution"
            error_type = "ExecutionPlaneWorkCancelled"
        raise ExecutionPlaneWorkTerminalError(state, result, error_message, error_type)
    return None


async def _submit_until_accepted(
    message: MessageEnvelope,
    work_item_id: uuid.UUID,
    timeout_seconds: float,
    *,
    read_work_state: bool,
    verify_duplicate: bool = False,
) -> dict[str, Any] | None:
    """Retry one identical submission until EP accepts it or reports a terminal state.

    A returned dict is the completed result. None means the work was accepted
    and completion arrives through the callback path.
    """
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
                response = await _submit_work(
                    client,
                    message,
                    work_item_id,
                    read_work_state=read_work_state,
                    verify_duplicate=verify_duplicate,
                )
        except ExecutionPlaneInvalidResponseError as exc:
            raise ApplicationError(str(exc), type="ExecutionPlaneInvalidResponse", non_retryable=True) from exc
        except ExecutionPlaneRejectedError as exc:
            raise ApplicationError(str(exc), type="ExecutionPlaneRejected", non_retryable=True) from exc
        except ExecutionPlaneUnavailableError as exc:
            retry_delay = await _delay_after_unavailable(deadline, work_item_id, retry_delay, exc)
            continue

        if response is None:
            activity.logger.info("Script accepted by Execution Plane work_item_id=%s", work_item_id)
            return None
        finished = _result_for_work_state(str(response["status"]), response)
        if finished is not None:
            return finished
        activity.logger.info("Script accepted by Execution Plane work_item_id=%s", work_item_id)
        return None


async def _dispatch_to_ep(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: uuid.UUID,
    canvas_node_id: str,
    execution_target_id: uuid.UUID | None,
    plugin_name: str,
    runtime_context_additions: dict[str, object] | None = None,
    *,
    read_work_state: bool = True,
    verify_duplicate: bool = False,
) -> dict[str, Any] | None:
    """Submit a stable work command and recover existing work after an ambiguous retry.

    ``runtime_context_additions`` carries plugin-visible context beyond the
    execution correlation keys (for example, an Action's resolved integration
    endpoint). Keys must not collide with the correlation keys built by
    ``_work_runtime_context``.
    """
    info = activity.info()
    work_item_id = execution_plane_work_item_id(execution_id, info.activity_id)
    selectors = _build_work_execute_selectors(execution_target_id)

    async with AsyncSessionLocal() as session:
        plugin = await get_execution_plane_plugin(session, plugin_name)
        if plugin is None:
            msg = f"No Execution Plane plugin is registered for Action '{plugin_name}'"
            raise ApplicationError(msg, type="ConfigError", non_retryable=True)
        image = plugin.image_reference
        step_revision_id, resolved_execution = _compiled_execution(plugin_name, plugin)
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
        runtime_context = await _work_runtime_context(execution_id, canvas_node_id, info.activity_id)
        if runtime_context_additions:
            collision = runtime_context.keys() & runtime_context_additions.keys()
            if collision:
                msg = "Execution Plane runtime context cannot override execution correlation fields"
                raise ApplicationError(msg, type="ConfigError", non_retryable=True)
            runtime_context.update(runtime_context_additions)
        message = WorkExecute(
            work_item_id=work_item_id,
            runtime_context=runtime_context,
            invocation=WorkloadInvocation.model_validate(
                _build_invocation(
                    input_config,
                    step_revision_id,
                    credential_recipe_ids,
                    input_schema,
                    resolved_execution,
                )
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

    timeout_seconds = float(input_config.get(ENGINE_TIMEOUT_SECONDS_KEY, 300))
    result = await _submit_until_accepted(
        message,
        work_item_id,
        timeout_seconds,
        read_work_state=read_work_state,
        verify_duplicate=verify_duplicate,
    )
    if result is not None and plugin_name == "http-request":
        validation_error = output_validation_error(plugin, result)
        if validation_error:
            raise validation_error
    return result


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
        input_config,
        output_config,
        execution_uuid,
        canvas_node_id,
        _execution_target_id(config.execution_profile),
        plugin_name,
        read_work_state=False,
    )
    activity.raise_complete_async()


@activity.defn(name=ActivityName.SCRIPT_PYTHON)
async def execute_python_script_activity(
    input_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_id: str,
    canvas_node_id: str,
) -> dict[str, Any]:
    """Submit a Python script to the registered Python Action image."""
    return await _execute_script_activity(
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
) -> dict[str, Any]:
    """Submit a Bash script to the registered Bash Action image."""
    return await _execute_script_activity(
        input_config,
        output_config,
        execution_id,
        canvas_node_id,
        parameters_model=BashScriptExecutorParameters,
        plugin_name="script-bash",
    )

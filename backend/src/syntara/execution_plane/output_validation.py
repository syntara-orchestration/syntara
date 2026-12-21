"""Validate terminal output against the registered Execution Plane Action."""

from typing import Any

import structlog
from jsonschema import Draft202012Validator
from jsonschema.exceptions import ValidationError as JsonSchemaValidationError
from temporalio.exceptions import ApplicationError

from syntara.execution_plane.registry.models import ExecutionPlanePlugin
from syntara.execution_plane.registry.repository import execution_plane_plugin_output_schema

logger = structlog.stdlib.get_logger(__name__)


def output_validation_error(plugin: ExecutionPlanePlugin, result: dict[str, Any]) -> ApplicationError | None:
    """Return an error when a completed result violates its action contract."""
    try:
        schema = execution_plane_plugin_output_schema(plugin)
    except ValueError as error:
        message = f"Execution Plane completion has no plugin action output contract: {error}"
        return ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)

    output = result.get("output")
    if not isinstance(output, dict):
        return ApplicationError(
            "Execution Plane result does not contain an output object",
            type="ExecutionPlaneProtocolError",
            non_retryable=True,
        )
    try:
        Draft202012Validator(schema).validate(output)
    except JsonSchemaValidationError as error:
        logger.debug("execution_plane.output_schema_validation_failed", validator=error.validator, path=error.json_path)
        missing_fields = ""
        if error.validator == "required" and isinstance(error.validator_value, list):
            missing_fields = f", missing: {', '.join(str(field) for field in error.validator_value)}"
        message = (
            "Execution Plane result violates the plugin action output schema "
            f"at {error.json_path} (validator: {error.validator}{missing_fields})"
        )
        return ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)
    return None

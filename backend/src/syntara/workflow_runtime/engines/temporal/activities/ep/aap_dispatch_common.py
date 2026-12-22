"""Common validation and Execution Plane dispatch helpers for AAP activities."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

import structlog
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.workflow_runtime.engines.temporal.activities.ep.aap_runtime_context import (
    AAP_CA_CERTIFICATE_CONTEXT_KEY,
    AAP_ENDPOINT_CONTEXT_KEY,
    AAP_JOB_TEMPLATE_ID_CONTEXT_KEY,
    AAP_JOB_TEMPLATE_NAME_CONTEXT_KEY,
    AAP_OUTPUT_CONFIG_CONTEXT_KEY,
    AAP_VERIFY_SSL_CONTEXT_KEY,
)
from syntara.workflow_runtime.engines.temporal.activities.ep.ep_dispatch_activity import _dispatch_to_ep
from syntara.workflow_runtime.engines.temporal.utils.loop_iteration_ids import strip_loop_iteration_suffixes

if TYPE_CHECKING:
    from collections.abc import Callable

logger = structlog.stdlib.get_logger(__name__)
_RESOLVED_INTEGRATION_KEY = "_resolved_integration"


@dataclass(frozen=True)
class AAPRuntimeContext:
    """AAP connection details and projected plugin-visible context."""

    base_url: str
    values: dict[str, object]


def parse_aap_execution_uuid(value: str | None, *, error_message: str) -> UUID:
    """Parse the Syntara execution ID used for AAP work and audit events."""
    if value is None:
        raise ApplicationError(error_message, type="ConfigError", non_retryable=True) from None
    try:
        return UUID(value)
    except (TypeError, ValueError):
        raise ApplicationError(error_message, type="ConfigError", non_retryable=True) from None


def parse_aap_actor_uuid(value: str | None) -> UUID | None:
    """Parse the optional audit actor without failing AAP dispatch."""
    if not value:
        return None
    try:
        return UUID(value)
    except (TypeError, ValueError):
        logger.warning("Invalid created_by_user_id, audit events disabled", created_by_user_id=value)
        return None


def build_aap_runtime_context(
    input_config: dict[str, Any],
    *,
    template_id: int | None,
    template_name: str | None,
    output_config: dict[str, str] | None,
) -> AAPRuntimeContext:
    """Validate the resolved AAP integration and build plugin runtime context."""
    integration = input_config.get(_RESOLVED_INTEGRATION_KEY)
    if not isinstance(integration, dict) or not integration:
        message = "AAP integration not configured. Attach an AAP integration to this node."
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    base_url = integration.get("base_url")
    verify_ssl = integration.get("verify_ssl")
    if not isinstance(base_url, str) or not base_url or not isinstance(verify_ssl, bool):
        message = "AAP integration has invalid connection settings"
        raise ApplicationError(message, type="ConfigError", non_retryable=True) from None

    values: dict[str, object] = {
        AAP_ENDPOINT_CONTEXT_KEY: base_url,
        AAP_VERIFY_SSL_CONTEXT_KEY: verify_ssl,
        AAP_JOB_TEMPLATE_ID_CONTEXT_KEY: template_id,
        AAP_JOB_TEMPLATE_NAME_CONTEXT_KEY: template_name,
        AAP_OUTPUT_CONFIG_CONTEXT_KEY: output_config,
    }
    ca_certificate = integration.get("ca_certificate")
    if verify_ssl and isinstance(ca_certificate, str) and ca_certificate:
        values[AAP_CA_CERTIFICATE_CONTEXT_KEY] = ca_certificate

    return AAPRuntimeContext(base_url=base_url, values=values)


def aap_canvas_node_id() -> str:
    """Derive the canvas node ID while preserving loop activity compatibility."""
    return strip_loop_iteration_suffixes(activity.info().activity_id)


async def dispatch_aap_action(
    dispatch_config: dict[str, Any],
    output_config: dict[str, str] | None,
    execution_uuid: UUID,
    canvas_node_id: str,
    plugin_name: str,
    runtime_context: dict[str, object],
) -> dict[str, Any] | None:
    """Submit either AAP Action through the shared EP dispatch protocol."""
    return await _dispatch_to_ep(
        dispatch_config,
        output_config,
        execution_uuid,
        canvas_node_id,
        None,
        plugin_name,
        runtime_context_additions=runtime_context,
    )


def complete_aap_dispatch_async_if_accepted(result: dict[str, Any] | None) -> bool:
    """Complete an accepted async dispatch through the existing callback path."""
    if result is not None:
        return False
    cast("Callable[[], Any]", activity.raise_complete_async)()
    return True


def aap_workload_output(result: dict[str, Any], *, action_label: str, wrapped_only: bool = False) -> dict[str, Any]:
    """Extract and validate the workload output from an EP result envelope."""
    if "output" in result:
        output = result["output"]
    elif not wrapped_only:
        output = result
    else:
        output = None
    if not isinstance(output, dict):
        message = f"Execution Plane returned an invalid {action_label} result"
        raise ApplicationError(message, type="ExecutionPlaneProtocolError", non_retryable=True)
    return output

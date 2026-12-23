"""Workflow validation module.

This module provides validation for workflow definitions and metadata.
"""

from syntara.settings.cache.settings_cache import get_runtime_settings

from .workflow_definition import (
    WorkflowValidator,
    canonicalize_empty_tool_selections,
    collect_scheduled_trigger_config_findings,
    downgrade_legacy_agentic_credential_errors_for_stored_publish,
    has_empty_tool_selection,
    is_legacy_agentic_credential_publish_warning,
)
from .workflow_integrations import validate_workflow_references, validate_workflow_service_accounts

# Convenience singleton instance for easy usage
workflow_validator = WorkflowValidator()


async def get_system_continue_on_failure() -> bool:
    """Fetch the admin-level continue_on_failure default from settings cache."""
    cache = get_runtime_settings()
    return await cache.get_bool("workflow_engine.continue_on_failure", default=False)


__all__ = [
    "WorkflowValidator",
    "canonicalize_empty_tool_selections",
    "collect_scheduled_trigger_config_findings",
    "downgrade_legacy_agentic_credential_errors_for_stored_publish",
    "get_system_continue_on_failure",
    "has_empty_tool_selection",
    "is_legacy_agentic_credential_publish_warning",
    "validate_workflow_references",
    "validate_workflow_service_accounts",
    "workflow_validator",
]

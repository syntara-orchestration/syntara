"""Command-handler failures mapped by the command ingress."""

from enum import StrEnum


class CommandResourceStateReason(StrEnum):
    """Diagnostics returned when a command cannot act on resource state."""

    COMMAND_INELIGIBLE = "Command is not eligible for this resource"
    CLUSTER_CREDENTIAL_UNAVAILABLE = "Cluster credential is unavailable"
    CLUSTER_CREDENTIAL_DISABLED = "Cluster credential is disabled"
    CLUSTER_CREDENTIAL_STORAGE_UNAVAILABLE = "Cluster credential secret is unavailable"
    CLUSTER_CREDENTIAL_EMPTY = "Cluster credential cannot be resolved to a document"
    CLUSTER_INTEGRATION_INELIGIBLE = "Cluster integration is not eligible for credential resolution"
    WORK_ITEM_INELIGIBLE = "Work item is not eligible for credential resolution"
    CREDENTIAL_NOT_BOUND = "Credential is not bound to this work item"
    CREDENTIAL_RECIPE_UNAVAILABLE = "Credential recipe is not available to this work item's plugin"
    PROJECT_CREDENTIAL_UNAVAILABLE = "Project credential is unavailable"
    PROJECT_CREDENTIAL_INVALID = "Project credential is disabled or not scoped to this work item"
    PROJECT_CREDENTIAL_INFRASTRUCTURE = "Project credential is reserved for infrastructure use"
    PROJECT_CREDENTIAL_STORAGE_UNAVAILABLE = "Project credential secret is unavailable"
    PROJECT_CREDENTIAL_EMPTY = "Project credential cannot be resolved to a document"


class CommandDependencyUnavailableError(RuntimeError):
    """A required command dependency is unavailable."""


class CommandResourceNotFoundError(LookupError):
    """The command does not address an existing Syntara resource."""


class CommandResourceStateError(RuntimeError):
    """The addressed Syntara resource is not in a state that permits the command."""

    def __init__(self, reason: CommandResourceStateReason = CommandResourceStateReason.COMMAND_INELIGIBLE) -> None:
        """Store the command-neutral fallback or a resource-specific diagnostic."""
        self.detail = str(reason)
        super().__init__(self.detail)

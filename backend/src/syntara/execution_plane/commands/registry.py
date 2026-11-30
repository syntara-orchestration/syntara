"""Install only the Execution Plane commands handled by AO."""

from execution_plane_client.catalog import CommandCatalog
from execution_plane_client.registry import CommandRegistry

from syntara.execution_plane.commands.completion import CompletionCommandHandler
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.credentials import (
    CredentialResolveClusterCommandHandler,
    CredentialResolveWorkloadCommandHandler,
)
from syntara.execution_plane.commands.partial_result_handler import (
    PARTIAL_RESULT_DEFINITION,
    PartialResultCommandHandler,
)


def build_ao_registry() -> CommandRegistry[AOCommandContext]:
    """Construct the stateless AO handler registry."""
    catalog = CommandCatalog()
    registry = CommandRegistry[AOCommandContext]()
    registry.register(catalog.definition("work.execute.completed", 1), CompletionCommandHandler())
    registry.register(catalog.definition("credential.resolve.cluster", 1), CredentialResolveClusterCommandHandler())
    registry.register(
        catalog.definition("credential.resolve.workload", 1),
        CredentialResolveWorkloadCommandHandler(),
    )
    registry.register(PARTIAL_RESULT_DEFINITION, PartialResultCommandHandler())
    return registry

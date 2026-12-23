"""Install only the Execution Plane commands handled by Syntara."""

from execution_plane_client.catalog import CommandCatalog
from execution_plane_client.registry import CommandRegistry

from syntara.execution_plane.commands.completion import CompletionCommandHandler
from syntara.execution_plane.commands.context import AOCommandContext
from syntara.execution_plane.commands.credentials import (
    CredentialResolveClusterCommandHandler,
    CredentialResolveWorkloadCommandHandler,
)


def build_ao_registry() -> CommandRegistry[AOCommandContext]:
    """Construct the stateless Syntara handler registry."""
    catalog = CommandCatalog()
    registry = CommandRegistry[AOCommandContext]()
    registry.register(catalog.definition("work.execute.completed", 1), CompletionCommandHandler())
    registry.register(catalog.definition("credential.resolve.cluster", 1), CredentialResolveClusterCommandHandler())
    registry.register(
        catalog.definition("credential.resolve.workload", 1),
        CredentialResolveWorkloadCommandHandler(),
    )
    return registry

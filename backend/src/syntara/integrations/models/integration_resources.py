"""Request and response contracts for the two v1 integration collections."""

from typing import Literal

from sqlmodel import Field

from syntara.core.models.pagination import ResourcesResponse
from syntara.integrations.models.integration import (
    CatalogIntegrationRead,
    CatalogIntegrationType,
)
from syntara.integrations.models.integration import (
    IntegrationCreate as IntegrationCreateBase,
)
from syntara.integrations.models.integration import (
    IntegrationUpdate as IntegrationUpdateBase,
)
from syntara.integrations.models.integration_configuration import HTTPConfiguration, StandardConfigurationTypes
from syntara.integrations.models.query_params import IntegrationListParams as CatalogListParams

type IntegrationType = Literal[
    CatalogIntegrationType.MCP_SERVER,
    CatalogIntegrationType.LLM_PROVIDER,
    CatalogIntegrationType.ANSIBLE_AUTOMATION_PLATFORM,
    CatalogIntegrationType.OPENSHIFT,
]


class IntegrationListParams(CatalogListParams):
    """Query parameters for the original v1 integration collection."""

    integration_type: IntegrationType | None = Field(default=None, description="Filter by integration type")


class IntegrationCreate(IntegrationCreateBase):
    """Schema for creating a new integration."""

    integration_type: IntegrationType = Field(description="Type of external integration")
    configuration: StandardConfigurationTypes = Field(
        description="Integration-specific configuration", discriminator="integration_type"
    )


class IntegrationRead(CatalogIntegrationRead):
    """Schema for integration API responses."""

    integration_type: IntegrationType
    configuration: StandardConfigurationTypes = Field(
        description="Integration-specific configuration", discriminator="integration_type"
    )


class IntegrationListResponse(ResourcesResponse[IntegrationRead]):
    """Paginated list response for integrations."""


class IntegrationUpdate(IntegrationUpdateBase):
    """Schema for partially updating an integration (user-facing)."""

    configuration: StandardConfigurationTypes | None = Field(
        default=None, description="Integration-specific configuration", discriminator="integration_type"
    )


class HTTPIntegrationCreate(IntegrationCreateBase):
    """Create an HTTP integration."""

    integration_type: Literal[CatalogIntegrationType.HTTP]
    configuration: HTTPConfiguration


class HTTPIntegrationRead(CatalogIntegrationRead):
    """Return an HTTP integration."""

    integration_type: Literal[CatalogIntegrationType.HTTP]
    configuration: HTTPConfiguration


class HTTPIntegrationListResponse(ResourcesResponse[HTTPIntegrationRead]):
    """Paginated list of HTTP integrations."""


class HTTPIntegrationUpdate(IntegrationUpdateBase):
    """Update an HTTP integration."""

    configuration: HTTPConfiguration | None = None

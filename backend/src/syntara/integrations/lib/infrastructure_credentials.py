"""Detect credentials reserved for platform infrastructure.

The OpenShift integration's management credential is the bearer token the Execution
Plane dispatcher uses to create Jobs, NetworkPolicies and port-forwards in every
workload namespace. It is stored as an ordinary project credential, so any user who
can use credentials in that project could otherwise bind it to a workflow step and
call the Kubernetes API as the dispatcher. These helpers let every credential
binding path refuse it.
"""

from collections.abc import Iterable
from uuid import UUID

from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.integrations.models.integration import Integration, IntegrationType

INFRASTRUCTURE_INTEGRATION_TYPES: frozenset[IntegrationType] = frozenset({IntegrationType.OPENSHIFT})

INFRASTRUCTURE_CREDENTIAL_MESSAGE = (
    "This credential is reserved for platform infrastructure and cannot be used in workflows or agents."
)


async def find_infrastructure_credential_ids(session: AsyncSession, credential_ids: Iterable[UUID]) -> set[UUID]:
    """Return the subset of *credential_ids* that an infrastructure integration uses as its management credential."""
    ids = set(credential_ids)
    if not ids:
        return set()
    result = await session.exec(
        select(col(Integration.management_credential_id)).where(
            col(Integration.management_credential_id).in_(ids),
            col(Integration.integration_type).in_(INFRASTRUCTURE_INTEGRATION_TYPES),
        )
    )
    return {credential_id for credential_id in result.all() if credential_id is not None}


async def is_infrastructure_credential(session: AsyncSession, credential_id: UUID) -> bool:
    """Return True when *credential_id* is reserved for platform infrastructure."""
    return bool(await find_infrastructure_credential_ids(session, [credential_id]))

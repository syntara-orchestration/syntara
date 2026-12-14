"""Temporal activity for resolving workflow credentials at execution time.

Resolves Syntara credentials from the database, decrypts field values,
and produces structured configuration (extra_vars, env, file) via
InjectorResolver for consumption by activity executors.
"""

from typing import Any
from uuid import UUID

import structlog
from sqlalchemy.exc import OperationalError
from sqlmodel import select
from sqlmodel.ext.asyncio.session import AsyncSession
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.core.database.session import AsyncSessionLocal
from syntara.core.lib.encryption import EncryptionError
from syntara.core.services.secret_service import SecretService, create_secret_service
from syntara.credentials.exceptions import CredentialValidationError
from syntara.credentials.lib.auth_types import AUTH_TYPE_KAFKA_CONNECTION
from syntara.credentials.lib.injector_resolver import InjectorResolver, ResolvedInjectors
from syntara.credentials.lib.kafka_connection import (
    KAFKA_CONNECTION_TYPE_NAME,
    KafkaSecurityProtocol,
    resolve_supplied_kafka_login,
)
from syntara.credentials.lib.mtls_identity import mtls_identity_vars
from syntara.credentials.lib.preseed import MTLS_CLIENT_IDENTITY_TYPE_NAME
from syntara.credentials.models.credential import Credential
from syntara.credentials.models.credential_type import CredentialType
from syntara.integrations.lib.infrastructure_credentials import (
    INFRASTRUCTURE_CREDENTIAL_MESSAGE,
    is_infrastructure_credential,
)
from syntara.workflow_core.models import ActivityName
from syntara.workflow_core.utils.credential_scrubber import MIN_SECRET_LENGTH

logger = structlog.stdlib.get_logger(__name__)

# Module-level session factory — defaults to production AsyncSessionLocal.
# Tests can override this to use a test database session factory.
_session_factory = AsyncSessionLocal


@activity.defn(name=ActivityName.CREDENTIAL_RESOLUTION)
async def resolve_workflow_credentials(credential_map: dict[str, str], project_id: str | None = None) -> dict[str, Any]:
    """Resolve credentials for workflow activities.

    For each {activity_id: credential_id} entry, fetches the credential,
    decrypts its inputs, and resolves injector templates.

    Args:
        credential_map: Mapping of activity_id -> credential_id (UUID strings).
        project_id: Workflow's project UUID string. When provided, credential
            resolution enforces that each credential belongs to the same project.

    Returns:
        Dict mapping activity_id -> resolved credential data containing
        credential_id, credential_type_name, extra_vars, env, file.

    Raises:
        ApplicationError: Non-retryable error if credential is missing, disabled,
            belongs to a different project, or decryption fails.

    """
    results: dict[str, Any] = {}

    try:
        async with _session_factory() as session:
            secret_service = create_secret_service(session)

            for activity_id, credential_id in credential_map.items():
                resolved = await _resolve_single_credential(
                    session, secret_service, activity_id, credential_id, project_id
                )
                results[activity_id] = resolved
    except ApplicationError:
        raise
    except OperationalError as e:
        msg = f"Transient database error during credential resolution: {type(e).__name__}"
        raise ApplicationError(msg, non_retryable=False) from e
    except Exception as e:
        msg = f"Database error during credential resolution: {type(e).__name__}"
        raise ApplicationError(msg, non_retryable=True) from e

    return results


async def _resolve_single_credential(
    session: AsyncSession,
    secret_service: SecretService,
    activity_id: str,
    credential_id: str,
    project_id: str | None = None,
) -> dict[str, Any]:
    """Resolve a single credential for an activity.

    Args:
        session: Async database session.
        secret_service: SecretService for decryption.
        activity_id: The activity requesting the credential.
        credential_id: UUID string of the credential to resolve.
        project_id: When provided, verifies the credential belongs to this project.

    Returns:
        Dict with credential_id, credential_type_name, extra_vars, env, file.

    Raises:
        ApplicationError: Non-retryable if credential is missing, disabled, or decryption fails.

    """
    stmt = select(Credential).where(
        Credential.id == credential_id,
    )
    result = await session.exec(stmt)
    credential = result.one_or_none()

    if not credential:
        msg = f"Credential '{credential_id}' not found"
        raise ApplicationError(msg, non_retryable=True)

    if project_id and str(credential.project_id) != project_id:
        msg = f"Credential '{credential_id}' does not belong to workflow project"
        raise ApplicationError(msg, non_retryable=True)

    if await is_infrastructure_credential(session, credential.id):
        raise ApplicationError(INFRASTRUCTURE_CREDENTIAL_MESSAGE, non_retryable=True)

    if not credential.enabled:
        msg = f"Credential '{credential.name}' is disabled. Re-enable it before running workflows."
        raise ApplicationError(msg, non_retryable=True)

    if not credential.secret_id:
        msg = f"Credential '{credential.name}' has no stored secret data"
        raise ApplicationError(msg, non_retryable=True)

    try:
        decrypted_inputs = await secret_service.retrieve_secret(credential.secret_id)
    except EncryptionError as e:
        msg = f"Failed to decrypt credential '{credential.name}'"
        raise ApplicationError(msg, non_retryable=True) from e

    cred_type = await session.get(CredentialType, credential.credential_type_id)
    if not cred_type:
        msg = f"Credential type for credential '{credential.name}' not found"
        raise ApplicationError(msg, non_retryable=True)

    resolved_injectors = _resolve_workflow_injectors(credential, cred_type, decrypted_inputs)

    logger.info(
        "Credential resolved",
        credential_id=credential_id,
        activity_id=activity_id,
        type_name=cred_type.name,
    )

    secret_field_ids = _extract_secret_field_ids(cred_type)
    secret_values = [
        v
        for k, v in decrypted_inputs.items()
        if k in secret_field_ids and isinstance(v, str) and len(v) >= MIN_SECRET_LENGTH
    ]

    return {
        "credential_id": credential_id,
        "credential_type_name": cred_type.name,
        "extra_vars": resolved_injectors.extra_vars,
        "env": resolved_injectors.env,
        "file": resolved_injectors.file,
        "_secret_values": secret_values,
    }


def _resolve_workflow_injectors(
    credential: Credential, cred_type: CredentialType, decrypted_inputs: dict[str, Any]
) -> ResolvedInjectors:
    """Render injector templates and apply the rules for the selected credential type."""
    try:
        resolved_injectors = InjectorResolver.resolve(cred_type.injectors, decrypted_inputs)
    except Exception as e:
        msg = f"Failed to resolve injector templates for credential '{credential.name}'"
        raise ApplicationError(msg, non_retryable=True) from e

    if cred_type.name == KAFKA_CONNECTION_TYPE_NAME:
        runtime_credential_id = credential.id if isinstance(credential.id, UUID) else UUID(str(credential.id))
        try:
            # decrypted_inputs is already this credential's secret. Applying the
            # Kafka rules here avoids a second credential load and secret read.
            login = resolve_supplied_kafka_login(
                credential_id=runtime_credential_id,
                decrypted_inputs=decrypted_inputs,
                security_protocol=KafkaSecurityProtocol.SASL_SSL,
            )
        except CredentialValidationError as exc:
            raise ApplicationError(str(exc), non_retryable=True) from exc
        return ResolvedInjectors(
            extra_vars={"auth_type": AUTH_TYPE_KAFKA_CONNECTION, **(login or {})},
            env=resolved_injectors.env,
            file=resolved_injectors.file,
        )
    if cred_type.name == MTLS_CLIENT_IDENTITY_TYPE_NAME:
        return ResolvedInjectors(extra_vars=mtls_identity_vars(resolved_injectors.extra_vars))
    return resolved_injectors


def _extract_secret_field_ids(cred_type: CredentialType) -> set[str]:
    """Return field IDs marked as secret in the credential type inputs."""
    fields = (cred_type.inputs or {}).get("fields", [])
    return {f["id"] for f in fields if f.get("secret") and "id" in f}

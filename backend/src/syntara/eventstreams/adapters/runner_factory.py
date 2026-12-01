"""Transport construction boundary for the standalone event worker."""

from collections.abc import Callable, Mapping

from sqlalchemy.exc import SQLAlchemyError
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.lib.encryption import SecretEncryptor
from syntara.core.services.secret_service import SecretService
from syntara.core.services.storage_backend import DatabaseBackend
from syntara.credentials.lib.injector_resolver import InjectorResolver
from syntara.credentials.lib.kafka_connection import kafka_credential_required
from syntara.credentials.lib.mtls_identity import mtls_identity_vars
from syntara.credentials.lib.preseed import MTLS_CLIENT_IDENTITY_TYPE_NAME
from syntara.eventstreams.adapters.kafka_consumer import KafkaPartitionConsumer
from syntara.eventstreams.adapters.kafka_record_runner import KafkaRecordRunner
from syntara.eventstreams.adapters.kafka_source_configuration import KafkaSourceConfiguration
from syntara.eventstreams.core.connection import ResolvedKafkaConnection
from syntara.eventstreams.core.runtime import RuntimeFailureCode, SubscriptionRunner, SubscriptionRuntimeError
from syntara.eventstreams.models.subscription_snapshot import SubscriptionSnapshot
from syntara.eventstreams.services.admission_service import EventAdmissionService
from syntara.eventstreams.services.connection_provider import EventConnectionProvider
from syntara.eventstreams.services.execution_preparation_service import EventExecutionPreparationService
from syntara.eventstreams.services.worker_resources import EventWorkerResources
from syntara.integrations.adapters.kafka import KafkaAdapter, KafkaAuthenticationConfigurationError
from syntara.integrations.adapters.kafka_credentials import resolve_kafka_authentication
from syntara.integrations.adapters.kafka_tls import KafkaMTLSError
from syntara.integrations.lib.credential_resolver import fetch_credential_with_type
from syntara.integrations.models.integration import Integration
from syntara.integrations.models.integration_configuration import KafkaConfiguration
from syntara.metrics.kafka import kafka_transport


class ManagedRunnerFactory:
    """Resolve customer secrets in short sessions; never start clients in them."""

    def __init__(
        self,
        session_factory: Callable[..., AsyncSession],
        preparation: EventExecutionPreparationService,
        admission: EventAdmissionService,
        resources: EventWorkerResources,
        encryptor: SecretEncryptor,
        *,
        owner_worker_id: str,
    ) -> None:
        """Receive process-scoped dependencies; no request or shared session is retained."""
        self._session_factory = session_factory
        self._preparation = preparation
        self._admission = admission
        self._resources = resources
        self._encryptor = encryptor
        self._owner = owner_worker_id

    async def __call__(self, snapshot: SubscriptionSnapshot) -> SubscriptionRunner:
        """Return one unstarted transport runner for the exact immutable binding."""
        if snapshot.transport != "kafka" or not isinstance(snapshot.configuration, KafkaSourceConfiguration):
            raise SubscriptionRuntimeError(RuntimeFailureCode.CONFIGURATION_UNAVAILABLE)
        try:
            connection = await self.resolve_connection(snapshot)
        except KafkaMTLSError as exc:
            raise SubscriptionRuntimeError(
                RuntimeFailureCode.CONFIGURATION_UNAVAILABLE, reason=exc.code.value
            ) from None
        except KafkaAuthenticationConfigurationError:
            raise SubscriptionRuntimeError(RuntimeFailureCode.CONFIGURATION_UNAVAILABLE) from None
        except SQLAlchemyError as exc:
            self._resources.database_failed()
            raise SubscriptionRuntimeError(RuntimeFailureCode.CONNECTION_UNAVAILABLE, transient=True) from exc
        except (OSError, TimeoutError) as exc:
            raise SubscriptionRuntimeError(RuntimeFailureCode.CONNECTION_UNAVAILABLE, transient=True) from exc
        client = KafkaPartitionConsumer(
            connection, snapshot.configuration, client_id=self._owner, metric_transport=connection.metric_transport
        )
        return KafkaRecordRunner(
            snapshot,
            client,
            self._session_factory,
            self._preparation,
            self._admission,
            work_semaphore=self._resources.processing,
            inspection_semaphore=self._resources.inspection,
            gate=self._resources.gate,
        )

    async def connection_revision(self, snapshot: SubscriptionSnapshot) -> str:
        """Recheck current resources and return their existing non-secret revision."""
        try:
            async with self._session_factory() as session, session.begin():
                secrets = SecretService(session, self._encryptor, DatabaseBackend(session))
                revision = await EventConnectionProvider(session, secret_service=secrets).resolve_revision(snapshot)
                return revision.digest
        except SQLAlchemyError:
            self._resources.database_failed()
            raise

    async def resolve_connection(self, snapshot: SubscriptionSnapshot) -> ResolvedKafkaConnection:
        """Resolve runtime or retained-source credentials without starting a consumer."""
        async with self._session_factory() as session, session.begin():
            secrets = SecretService(session, self._encryptor, DatabaseBackend(session))
            await EventConnectionProvider(session, secret_service=secrets).resolve_revision(snapshot)
            integration = await session.get(Integration, snapshot.integration_id)
            if integration is None or not isinstance(integration.configuration, KafkaConfiguration):
                raise SubscriptionRuntimeError(RuntimeFailureCode.CONFIGURATION_UNAVAILABLE)
            if snapshot.runtime_credential_id is None:
                raise SubscriptionRuntimeError(RuntimeFailureCode.CONFIGURATION_UNAVAILABLE)
            config = integration.configuration
            requires_sasl = kafka_credential_required(config.security_protocol)
            credential, credential_type = await fetch_credential_with_type(
                session, snapshot.runtime_credential_id, require_secret=requires_sasl
            )
            uses_mtls = credential_type.name == MTLS_CLIENT_IDENTITY_TYPE_NAME
            extra_vars: Mapping[str, object] = {}
            if requires_sasl or uses_mtls:
                if credential.secret_id is None:
                    raise SubscriptionRuntimeError(RuntimeFailureCode.CONFIGURATION_UNAVAILABLE)
                decrypted = await secrets.retrieve_secret(credential.secret_id)
                resolved = InjectorResolver.resolve(credential_type.injectors or {}, decrypted)
                extra_vars = mtls_identity_vars(resolved.extra_vars) if uses_mtls else resolved.extra_vars

        username = password = None
        if requires_sasl:
            username, password = resolve_kafka_authentication(extra_vars)
        return ResolvedKafkaConnection(
            bootstrap_servers=list(config.bootstrap_servers),
            security_protocol=config.security_protocol,
            metric_transport=kafka_transport(
                config.security_protocol,
                config.sasl_mechanism,
                custom_ca=bool(config.ca_certificate),
                mtls=uses_mtls,
            ),
            sasl_mechanism=config.sasl_mechanism if username is not None else None,
            sasl_plain_username=username,
            sasl_plain_password=password,
            ssl_context=KafkaAdapter(config).connection_ssl_context(extra_vars),
        )

"""Transport construction boundary for the standalone event worker."""

from collections.abc import Callable

from sqlalchemy.exc import SQLAlchemyError
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.lib.encryption import SecretEncryptor
from syntara.core.services.secret_service import SecretService
from syntara.core.services.storage_backend import DatabaseBackend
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
from syntara.integrations.adapters.kafka import KafkaAuthenticationConfigurationError
from syntara.integrations.adapters.kafka_tls import KafkaMTLSError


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
            _, connection = await EventConnectionProvider(session, secret_service=secrets).resolve_connection(snapshot)
            return connection

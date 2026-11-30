"""Runtime credential composition and Kafka construction outside database sessions."""

import ssl
from datetime import timedelta
from unittest.mock import MagicMock

import pytest
from pydantic import SecretStr
from sqlalchemy.exc import SQLAlchemyError

from syntara.core.exceptions import SafeValueError
from syntara.core.lib.encryption import SecretEncryptor
from syntara.credentials.lib.kafka_connection import KafkaSecurityProtocol
from syntara.eventstreams.adapters import runner_factory as module
from syntara.eventstreams.core.runtime import SubscriptionRuntimeError
from syntara.eventstreams.services.worker_resources import EventWorkerResources
from tests.unit.eventstreams.test_connection_provider import connection_context


@pytest.mark.parametrize("skip_verification", [False, True])
@pytest.mark.parametrize("protocol", list(KafkaSecurityProtocol))
async def test_factory_reuses_existing_authentication_and_tls(monkeypatch, protocol, *, skip_verification):
    context = connection_context()
    context.session.__aenter__.return_value = context.session
    context.integration.configuration.insecure_skip_tls_verify = skip_verification
    context.integration.configuration.security_protocol = protocol
    context.integration.configuration.allow_plaintext = protocol == KafkaSecurityProtocol.PLAINTEXT
    if protocol != KafkaSecurityProtocol.SASL_SSL:
        context.credential.secret_id = None
        context.secrets.retrieve_secret.side_effect = AssertionError("Non-SASL must not retrieve a secret")
    monkeypatch.setattr(module, "SecretService", lambda *_args: context.secrets)
    monkeypatch.setattr(module, "EventConnectionProvider", lambda *_args, **_kwargs: context.provider)
    clients = []

    def client(connection, source, **kwargs: object) -> MagicMock:
        context.session.__aexit__.assert_awaited_once()
        assert connection.security_protocol == protocol
        if protocol == KafkaSecurityProtocol.SASL_SSL:
            assert connection.sasl_plain_username == SecretStr("PRIVATE_USER")
            assert connection.sasl_plain_password == SecretStr("PRIVATE_PASSWORD")
            assert connection.sasl_mechanism == context.integration.configuration.sasl_mechanism
        else:
            assert connection.sasl_plain_username is None
            assert connection.sasl_plain_password is None
            assert connection.sasl_mechanism is None
        if protocol == KafkaSecurityProtocol.PLAINTEXT:
            assert connection.ssl_context is None
        else:
            assert connection.ssl_context.verify_mode == (ssl.CERT_NONE if skip_verification else ssl.CERT_REQUIRED)
        assert source == context.snapshot.configuration
        assert kwargs["client_id"] == "test-worker"
        transport = MagicMock()
        clients.append(transport)
        return transport

    monkeypatch.setattr(module, "KafkaPartitionConsumer", client)
    runner = MagicMock()
    build_runner = MagicMock(return_value=runner)
    monkeypatch.setattr(module, "KafkaRecordRunner", build_runner)
    sessions = MagicMock(return_value=context.session)
    resources = EventWorkerResources()
    resources.gate = MagicMock()
    preparation, admission = MagicMock(), MagicMock()
    factory = module.ManagedRunnerFactory(
        sessions,
        preparation,
        admission,
        resources,
        SecretEncryptor(b"a" * 32),
        owner_worker_id="test-worker",
    )
    assert await factory(context.snapshot) is runner
    assert len(clients) == 1
    clients[0].start.assert_not_called()
    assert build_runner.call_args.args == (context.snapshot, clients[0], sessions, preparation, admission)
    assert build_runner.call_args.kwargs["work_semaphore"] is resources.processing
    assert build_runner.call_args.kwargs["gate"] is resources.gate


async def test_unavailable_binding_creates_no_transport_client(monkeypatch):
    context = connection_context()
    context.session.__aenter__.return_value = context.session
    context.integration.enabled = False
    monkeypatch.setattr(module, "SecretService", lambda *_args: context.secrets)
    monkeypatch.setattr(module, "EventConnectionProvider", lambda *_args, **_kwargs: context.provider)
    construct = MagicMock()
    monkeypatch.setattr(module, "KafkaPartitionConsumer", construct)
    factory = module.ManagedRunnerFactory(
        MagicMock(return_value=context.session),
        MagicMock(),
        MagicMock(),
        EventWorkerResources(),
        SecretEncryptor(b"a" * 32),
        owner_worker_id="test-worker",
    )
    with pytest.raises(SafeValueError, match="unavailable"):
        await factory(context.snapshot)
    construct.assert_not_called()
    context.session.__aexit__.assert_awaited_once()


async def test_database_resolution_failure_closes_shared_gate_and_is_transient(monkeypatch):
    context = connection_context()
    context.session.__aenter__.side_effect = SQLAlchemyError("isolated storage failure")
    construct = MagicMock()
    monkeypatch.setattr(module, "KafkaPartitionConsumer", construct)
    resources = EventWorkerResources()
    resources.gate = MagicMock()
    factory = module.ManagedRunnerFactory(
        MagicMock(return_value=context.session),
        MagicMock(),
        MagicMock(),
        resources,
        SecretEncryptor(b"a" * 32),
        owner_worker_id="test-worker",
    )
    with pytest.raises(SubscriptionRuntimeError) as failure:
        await factory(context.snapshot)
    assert failure.value.transient
    resources.gate.database_failed.assert_called_once()
    construct.assert_not_called()


@pytest.mark.parametrize("changed", ["integration", "credential", "credential_type", "secret"])
async def test_connection_revision_reads_existing_resource_changes_without_constructing_consumer(monkeypatch, changed):
    context = connection_context()
    context.session.__aenter__.return_value = context.session
    monkeypatch.setattr(module, "SecretService", lambda *_args: context.secrets)
    monkeypatch.setattr(module, "EventConnectionProvider", lambda *_args, **_kwargs: context.provider)
    construct = MagicMock()
    monkeypatch.setattr(module, "KafkaPartitionConsumer", construct)
    factory = module.ManagedRunnerFactory(
        MagicMock(return_value=context.session),
        MagicMock(),
        MagicMock(),
        EventWorkerResources(),
        SecretEncryptor(b"a" * 32),
        owner_worker_id="test-worker",
    )
    before = await factory.connection_revision(context.snapshot)
    if changed == "secret":
        context.session.exec.return_value.one_or_none.return_value += timedelta(microseconds=1)
    else:
        getattr(context, changed).updated_at += timedelta(microseconds=1)
    after = await factory.connection_revision(context.snapshot)
    assert before != after
    assert "PRIVATE" not in before + after
    assert context.session.__aexit__.await_count == 2
    construct.assert_not_called()


async def test_connection_revision_database_failure_closes_shared_gate(monkeypatch):
    context = connection_context()
    context.session.__aenter__.side_effect = SQLAlchemyError("unavailable")
    resources = EventWorkerResources()
    resources.gate = MagicMock()
    factory = module.ManagedRunnerFactory(
        MagicMock(return_value=context.session),
        MagicMock(),
        MagicMock(),
        resources,
        SecretEncryptor(b"a" * 32),
        owner_worker_id="test-worker",
    )
    with pytest.raises(SQLAlchemyError):
        await factory.connection_revision(context.snapshot)
    resources.gate.database_failed.assert_called_once()

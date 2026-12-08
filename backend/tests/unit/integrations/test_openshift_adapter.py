"""OpenShift integration configuration and non-workload health checks."""

import ssl
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from pydantic import ValidationError

from syntara.integrations.adapters.openshift import OpenShiftAdapter
from syntara.integrations.adapters.protocol import HealthCheckErrorType, ValidateResult
from syntara.integrations.models.integration import IntegrationCreate, IntegrationType
from syntara.integrations.models.integration_configuration import OpenShiftConfiguration
from syntara.integrations.services.integration_service import ALLOWED_CREDENTIAL_TYPES, CREDENTIAL_REQUIRED_TYPES


def _config(sample_ca_cert: str) -> OpenShiftConfiguration:
    return OpenShiftConfiguration(base_url="https://api.example.com:6443", ca_certificate=sample_ca_cert)


def _mock_client(response: httpx.Response) -> tuple[AsyncMock, MagicMock]:
    client = AsyncMock()
    client.post.return_value = response
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=client)
    context.__aexit__ = AsyncMock(return_value=None)
    return client, context


@pytest.mark.parametrize(
    "invalid_url",
    ["http://api.example.com", "https://api.example.com/path", "https://api.example.com/?key=secret"],
)
def test_openshift_configuration_requires_https_host_url(invalid_url: str, sample_ca_cert: str) -> None:
    with pytest.raises(ValidationError):
        OpenShiftConfiguration(base_url=invalid_url, ca_certificate=sample_ca_cert)


@pytest.mark.parametrize(
    "loopback_http_url",
    ["http://localhost:6443", "http://127.0.0.1:6443", "http://[::1]:6443"],
)
def test_openshift_configuration_rejects_loopback_http(loopback_http_url: str, sample_ca_cert: str) -> None:
    with pytest.raises(ValidationError, match="scheme must be https"):
        OpenShiftConfiguration(base_url=loopback_http_url, ca_certificate=sample_ca_cert)


@pytest.mark.parametrize("tls_override", [{"allow_http": True}, {"insecure_skip_tls_verify": True}])
def test_openshift_configuration_requires_verified_tls(tls_override: dict[str, bool], sample_ca_cert: str) -> None:
    with pytest.raises(ValidationError):
        OpenShiftConfiguration(base_url="https://api.example.com", ca_certificate=sample_ca_cert, **tls_override)


def test_openshift_configuration_requires_a_ca_certificate() -> None:
    with pytest.raises(ValidationError, match="ca_certificate"):
        OpenShiftConfiguration.model_validate({"base_url": "https://api.example.com:6443"})


@pytest.mark.parametrize("ca_certificate", [None, "", "   "])
def test_openshift_configuration_rejects_missing_or_blank_ca_certificate(ca_certificate: str | None) -> None:
    with pytest.raises(ValidationError, match="ca_certificate"):
        OpenShiftConfiguration.model_validate(
            {"base_url": "https://api.example.com:6443", "ca_certificate": ca_certificate}
        )


def test_openshift_configuration_rejects_non_pem_ca_certificate() -> None:
    with pytest.raises(ValidationError, match="must be PEM-encoded"):
        OpenShiftConfiguration.model_validate(
            {"base_url": "https://api.example.com:6443", "ca_certificate": "not-a-certificate"}
        )


def test_openshift_configuration_rejects_malformed_pem_ca_certificate() -> None:
    malformed_pem = "-----BEGIN CERTIFICATE-----\nnot-a-certificate\n-----END CERTIFICATE-----"
    with pytest.raises(ValidationError, match="invalid PEM data"):
        OpenShiftConfiguration.model_validate(
            {"base_url": "https://api.example.com:6443", "ca_certificate": malformed_pem}
        )


def test_integration_accepts_openshift_without_execution_plane_target(sample_ca_cert: str) -> None:
    integration = IntegrationCreate(
        name="Dev OpenShift",
        integration_type=IntegrationType.OPENSHIFT,
        configuration=_config(sample_ca_cert),
    )
    assert integration.configuration.integration_type == "openshift"
    assert ALLOWED_CREDENTIAL_TYPES[IntegrationType.OPENSHIFT] == {"HTTP Bearer Token"}
    assert IntegrationType.OPENSHIFT in CREDENTIAL_REQUIRED_TYPES
    with pytest.raises(ValidationError):
        OpenShiftConfiguration(
            base_url="https://api.example.com", ca_certificate=sample_ca_cert, execution_target_id="unused"
        )


@pytest.mark.asyncio
async def test_validate_checks_bearer_identity_without_accessing_pods(sample_ca_cert: str) -> None:
    url = "https://api.example.com:6443/apis/authentication.k8s.io/v1/selfsubjectreviews"
    response = httpx.Response(
        201,
        json={"status": {"userInfo": {"username": "system:serviceaccount:workers:executor"}}},
        request=httpx.Request("POST", url),
    )
    client, context = _mock_client(response)
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context) as client_type:
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({"bearer_token": "test-token"}, 5)

    assert result.success is True
    client_type.assert_called_once()
    assert client_type.call_args.kwargs["timeout"] == 5
    assert client_type.call_args.kwargs["follow_redirects"] is False
    assert isinstance(client_type.call_args.kwargs["verify"], ssl.SSLContext)
    client.post.assert_awaited_once_with(
        url,
        json={"apiVersion": "authentication.k8s.io/v1", "kind": "SelfSubjectReview"},
        headers={"Authorization": "Bearer test-token"},
    )


@pytest.mark.asyncio
async def test_validate_rejects_missing_token_without_network(sample_ca_cert: str) -> None:
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient") as client_type:
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({}, 5)

    assert result.error_type == HealthCheckErrorType.AUTH_FAILURE
    client_type.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 403])
async def test_validate_classifies_rejected_token_as_auth_failure(status: int, sample_ca_cert: str) -> None:
    response = httpx.Response(status, request=httpx.Request("POST", "https://api.example.com"))
    _, context = _mock_client(response)
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context):
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({"bearer_token": "secret-token"}, 5)

    assert result.error_type == HealthCheckErrorType.AUTH_FAILURE
    assert "secret-token" not in (result.error or "")


@pytest.mark.asyncio
@pytest.mark.parametrize("user_info", [{}, {"username": "system:anonymous"}])
async def test_validate_rejects_unconfirmed_identity(user_info: dict[str, str], sample_ca_cert: str) -> None:
    response = httpx.Response(
        201,
        json={"status": {"userInfo": user_info}},
        request=httpx.Request("POST", "https://api.example.com"),
    )
    _, context = _mock_client(response)
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context):
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({"bearer_token": "secret-token"}, 5)

    assert result.error_type == HealthCheckErrorType.AUTH_FAILURE
    assert "secret-token" not in (result.error or "")


@pytest.mark.asyncio
async def test_validate_classifies_timeout(sample_ca_cert: str) -> None:
    client, context = _mock_client(httpx.Response(201))
    client.post.side_effect = httpx.ReadTimeout("timed out")
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context):
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({"bearer_token": "secret-token"}, 5)

    assert result.error_type == HealthCheckErrorType.TIMEOUT
    assert "secret-token" not in (result.error or "")


@pytest.mark.asyncio
async def test_validate_rejects_malformed_identity_response(sample_ca_cert: str) -> None:
    response = httpx.Response(201, json={"status": []}, request=httpx.Request("POST", "https://api.example.com"))
    _, context = _mock_client(response)
    with patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context):
        result = await OpenShiftAdapter(_config(sample_ca_cert)).validate({"bearer_token": "secret-token"}, 5)

    assert result.error_type == HealthCheckErrorType.CONNECTION_ERROR
    assert "secret-token" not in (result.error or "")


@pytest.mark.asyncio
async def test_discover_returns_no_workload_resources(sample_ca_cert: str) -> None:
    adapter = OpenShiftAdapter(_config(sample_ca_cert))
    with patch.object(adapter, "validate", new_callable=AsyncMock) as validate:
        validate.return_value = ValidateResult(success=True, checked_at=datetime.now(UTC))
        result = await adapter.discover({"bearer_token": "secret-token"}, 5)

    assert result.success is True
    assert result.discovered_tools is None
    assert result.discovered_models is None


@pytest.mark.asyncio
async def test_validate_explicit_ca_certificate_wins_for_in_cluster_api(sample_ca_cert: str) -> None:
    """A configured ca_certificate is used verbatim even for the in-cluster API."""
    response = httpx.Response(
        201,
        json={"status": {"userInfo": {"username": "admin"}}},
        request=httpx.Request("POST", "https://kubernetes.default.svc"),
    )
    _, context = _mock_client(response)
    config = OpenShiftConfiguration(base_url="https://kubernetes.default.svc", ca_certificate=sample_ca_cert)
    with (
        patch("syntara.integrations.adapters.openshift.httpx.AsyncClient", return_value=context) as client_type,
    ):
        result = await OpenShiftAdapter(config).validate({"bearer_token": "test-token"}, 5)

    assert result.success is True
    verify = client_type.call_args.kwargs["verify"]
    assert isinstance(verify, ssl.SSLContext)

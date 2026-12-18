from http import HTTPStatus
from typing import Any

import httpx

from ... import errors
from ...client import AuthenticatedClient, Client
from ...models.error_data import ErrorData
from ...models.integration_test_connection import IntegrationTestConnection
from ...models.legacy_discover_result import LegacyDiscoverResult
from ...types import Response


def _get_kwargs(
    *,
    body: IntegrationTestConnection,
) -> dict[str, Any]:
    headers: dict[str, Any] = {}

    _kwargs: dict[str, Any] = {
        "method": "post",
        "url": "/integrations/discover",
    }

    _kwargs["json"] = body.to_dict()

    headers["Content-Type"] = "application/json"

    _kwargs["headers"] = headers
    return _kwargs


def _parse_response(
    *, client: AuthenticatedClient | Client, response: httpx.Response
) -> ErrorData | LegacyDiscoverResult | None:
    if response.status_code == 200:
        response_200 = LegacyDiscoverResult.from_dict(response.json())

        return response_200

    if response.status_code == 400:
        response_400 = ErrorData.from_dict(response.json())

        return response_400

    if response.status_code == 401:
        response_401 = ErrorData.from_dict(response.json())

        return response_401

    if response.status_code == 403:
        response_403 = ErrorData.from_dict(response.json())

        return response_403

    if response.status_code == 404:
        response_404 = ErrorData.from_dict(response.json())

        return response_404

    if response.status_code == 409:
        response_409 = ErrorData.from_dict(response.json())

        return response_409

    if response.status_code == 422:
        response_422 = ErrorData.from_dict(response.json())

        return response_422

    if response.status_code == 429:
        response_429 = ErrorData.from_dict(response.json())

        return response_429

    if response.status_code == 500:
        response_500 = ErrorData.from_dict(response.json())

        return response_500

    if client.raise_on_unexpected_status:
        raise errors.UnexpectedStatus(response.status_code, response.content)
    else:
        return None


def _build_response(
    *, client: AuthenticatedClient | Client, response: httpx.Response
) -> Response[ErrorData | LegacyDiscoverResult]:
    return Response(
        status_code=HTTPStatus(response.status_code),
        content=response.content,
        headers=response.headers,
        parsed=_parse_response(client=client, response=response),
        request=response.request,
        is_success=response.is_success,
    )


def sync_detailed(
    *,
    client: AuthenticatedClient,
    body: IntegrationTestConnection,
) -> Response[ErrorData | LegacyDiscoverResult]:
    """Discover integration connection

     Test a connection and discover resources without saving an integration.

    Accepts integration configuration and a credential ID, resolves the
    credential, runs the adapter's discover() method, and returns the result
    including discovered tools (with parameters) or models. No integration
    is persisted.

    Args:
        body (IntegrationTestConnection): Schema for testing a connection without saving an
            integration.

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[ErrorData | LegacyDiscoverResult]
    """

    kwargs = _get_kwargs(
        body=body,
    )

    response = client.get_httpx_client().request(
        **kwargs,
    )

    return _build_response(client=client, response=response)


def sync(
    *,
    client: AuthenticatedClient,
    body: IntegrationTestConnection,
) -> ErrorData | LegacyDiscoverResult | None:
    """Discover integration connection

     Test a connection and discover resources without saving an integration.

    Accepts integration configuration and a credential ID, resolves the
    credential, runs the adapter's discover() method, and returns the result
    including discovered tools (with parameters) or models. No integration
    is persisted.

    Args:
        body (IntegrationTestConnection): Schema for testing a connection without saving an
            integration.

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        ErrorData | LegacyDiscoverResult
    """

    return sync_detailed(
        client=client,
        body=body,
    ).parsed


async def asyncio_detailed(
    *,
    client: AuthenticatedClient,
    body: IntegrationTestConnection,
) -> Response[ErrorData | LegacyDiscoverResult]:
    """Discover integration connection

     Test a connection and discover resources without saving an integration.

    Accepts integration configuration and a credential ID, resolves the
    credential, runs the adapter's discover() method, and returns the result
    including discovered tools (with parameters) or models. No integration
    is persisted.

    Args:
        body (IntegrationTestConnection): Schema for testing a connection without saving an
            integration.

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        Response[ErrorData | LegacyDiscoverResult]
    """

    kwargs = _get_kwargs(
        body=body,
    )

    response = await client.get_async_httpx_client().request(**kwargs)

    return _build_response(client=client, response=response)


async def asyncio(
    *,
    client: AuthenticatedClient,
    body: IntegrationTestConnection,
) -> ErrorData | LegacyDiscoverResult | None:
    """Discover integration connection

     Test a connection and discover resources without saving an integration.

    Accepts integration configuration and a credential ID, resolves the
    credential, runs the adapter's discover() method, and returns the result
    including discovered tools (with parameters) or models. No integration
    is persisted.

    Args:
        body (IntegrationTestConnection): Schema for testing a connection without saving an
            integration.

    Raises:
        errors.UnexpectedStatus: If the server returns an undocumented status code and Client.raise_on_unexpected_status is True.
        httpx.TimeoutException: If the request takes longer than Client.timeout.

    Returns:
        ErrorData | LegacyDiscoverResult
    """

    return (
        await asyncio_detailed(
            client=client,
            body=body,
        )
    ).parsed

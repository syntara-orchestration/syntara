"""Shared OpenAPI response definitions for API routes."""

from typing import Any

from fastapi import status

UPSTREAM_PROVIDER_ERROR_RESPONSES: dict[int | str, dict[str, Any]] = {
    status.HTTP_502_BAD_GATEWAY: {
        "description": "Bad Gateway",
        "content": {
            "application/problem+json": {
                "schema": {"$ref": "#/components/schemas/ErrorData"},
                "example": {
                    "type": "https://api.example.com/errors/provider-error",
                    "title": "Provider Error",
                    "detail": "An upstream provider rejected the request or returned an invalid response",
                    "code": "PROVIDER_ERROR",
                    "retryable": False,
                },
            }
        },
    },
    status.HTTP_503_SERVICE_UNAVAILABLE: {
        "description": "Service Unavailable",
        "content": {
            "application/problem+json": {
                "schema": {"$ref": "#/components/schemas/ErrorData"},
                "example": {
                    "type": "https://api.example.com/errors/service-unavailable",
                    "title": "Service Unavailable",
                    "detail": "The service is temporarily unavailable. Try again later",
                    "code": "SERVICE_UNAVAILABLE",
                    "retryable": True,
                },
            }
        },
    },
}

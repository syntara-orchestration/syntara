"""Execution Plane plugin registry test fixtures."""

from __future__ import annotations

from typing import Any

ECHO_ACTION_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "Action",
    "metadata": {
        "name": "echo",
        "displayName": "Echo",
        "description": "Echoes a message to an Echo workspace.",
    },
    "spec": {
        "integrationType": "acme.echo.connection",
        "runtime": {"kind": "custom-runner", "entryPoint": "acme_echo.runtime:EchoStep"},
        "input": {
            "kind": "inline",
            "value": {
                "type": "object",
                "title": "EchoInput",
                "additionalProperties": False,
                "required": ["message", "workspaceId"],
                "properties": {
                    "message": {"title": "Message", "type": "string", "minLength": 1},
                    "workspaceId": {"title": "Workspace ID", "type": "string", "minLength": 1},
                },
            },
        },
        "output": {
            "kind": "inline",
            "value": {
                "type": "object",
                "title": "EchoOutput",
                "additionalProperties": False,
                "required": ["message"],
                "properties": {"message": {"type": "string"}},
            },
        },
        "error": {"kind": "inline", "value": {"type": "object"}},
    },
}

ECHO_INTEGRATION_TYPE_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "IntegrationType",
    "metadata": {
        "name": "connection",
        "displayName": "Echo connection",
        "description": "Connection to the Echo service.",
    },
    "spec": {
        "id": "acme.echo.connection",
        "endpointKinds": ["https"],
        "credentialTypes": ["acme.echo.api-token", "acme.echo.workspace-token"],
        "configuration": {"kind": "inline", "value": {"type": "object", "additionalProperties": False}},
    },
}

ECHO_API_TOKEN_RECIPE_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "CredentialRecipe",
    "metadata": {
        "name": "api-token",
        "displayName": "Echo API token",
        "description": "User-level token used to authenticate to the Echo API.",
    },
    "spec": {
        "id": "acme.echo.api-token",
        "integrationType": "acme.echo.connection",
        "credentialSchema": {
            "kind": "inline",
            "value": {
                "type": "object",
                "title": "EchoApiTokenCredential",
                "additionalProperties": False,
                "required": ["token"],
                "properties": {"token": {"title": "API token", "type": "string", "minLength": 8}},
            },
        },
        "secretFields": ["token"],
        "issuance": {"kind": "static-bearer.v1"},
    },
}

ECHO_WORKSPACE_TOKEN_RECIPE_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "CredentialRecipe",
    "metadata": {
        "name": "workspace-token",
        "displayName": "Echo workspace token",
        "description": "Workspace-scoped token used to authorize changes in a workspace.",
    },
    "spec": {
        "id": "acme.echo.workspace-token",
        "integrationType": "acme.echo.connection",
        "credentialSchema": {
            "kind": "inline",
            "value": {
                "type": "object",
                "title": "EchoWorkspaceTokenCredential",
                "additionalProperties": False,
                "required": ["workspaceToken"],
                "properties": {"workspaceToken": {"title": "Workspace token", "type": "string", "minLength": 8}},
            },
        },
        "secretFields": ["workspaceToken"],
        "issuance": {"kind": "static-bearer.v1"},
    },
}

HTTP_ACTION_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "Action",
    "metadata": {
        "name": "http-request",
        "displayName": "HTTP Request",
        "description": "Makes an outbound HTTP request from a container step.",
    },
    "spec": {
        "runtime": {"kind": "custom-runner", "entryPoint": "syntara_node_http_request:HttpRequestStep"},
        "integrationType": "syntara.http",
        "input": {
            "kind": "inline",
            "value": {
                "type": "object",
                "anyOf": [
                    {"required": ["url"], "properties": {"url": {"type": "string", "minLength": 1}}},
                    {"required": ["credential_name"]},
                ],
                "additionalProperties": False,
                "properties": {
                    "url": {
                        "type": ["string", "null"],
                        "description": (
                            "Target URL (http:// or https:// only; SSRF protection blocks private/loopback/reserved "
                            "IPs and validates redirect destinations)."
                        ),
                    },
                    "credential_name": {
                        "type": "string",
                        "description": (
                            "Declared logical HTTP credential name to read through the SDK. A Secret URL credential "
                            "can provide the URL when this field is omitted."
                        ),
                    },
                    "method": {
                        "type": "string",
                        "enum": ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
                        "default": "GET",
                    },
                    "headers": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "HTTP request headers.",
                    },
                    "body": {"description": "Request body — a JSON object or raw string."},
                    "query_params": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "Query string parameters appended to the URL.",
                    },
                    "timeout_seconds": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 3600,
                        "default": 30,
                    },
                    "follow_redirects": {"type": "boolean", "default": False},
                },
            },
        },
        "output": {
            "kind": "inline",
            "value": {
                "type": "object",
                "required": ["status_code", "body", "headers", "elapsed"],
                "additionalProperties": False,
                "properties": {
                    "status_code": {"type": "integer", "description": "HTTP response status code."},
                    "body": {"description": "Parsed JSON response body, or raw text if not JSON."},
                    "headers": {
                        "type": "object",
                        "additionalProperties": {"type": "string"},
                        "description": "HTTP response headers.",
                    },
                    "elapsed": {"type": "number", "description": "Request duration in seconds."},
                },
            },
        },
        "error": {"kind": "inline", "value": {"type": "object", "additionalProperties": True}},
    },
}

HTTP_INTEGRATION_TYPE_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "IntegrationType",
    "metadata": {
        "name": "http",
        "displayName": "HTTP Service",
        "description": "Generic HTTP connection for the HTTP Request step.",
    },
    "spec": {
        "id": "syntara.http",
        "endpointKinds": ["https"],
        "credentialTypes": ["syntara.http.bearer"],
        "configuration": {
            "kind": "inline",
            "value": {
                "type": "object",
                "additionalProperties": False,
                "required": ["baseUrl"],
                "properties": {"baseUrl": {"type": "string", "format": "uri", "pattern": "^https://"}},
            },
        },
    },
}

HTTP_BEARER_RECIPE_MANIFEST: dict[str, Any] = {
    "apiVersion": "syntara.io/v1alpha1",
    "kind": "CredentialRecipe",
    "metadata": {
        "name": "http-bearer",
        "displayName": "HTTP Bearer Token",
        "description": "Bearer token used by the HTTP Request step.",
    },
    "spec": {
        "id": "syntara.http.bearer",
        "integrationType": "syntara.http",
        "credentialSchema": {
            "kind": "inline",
            "value": {
                "type": "object",
                "required": ["token"],
                "additionalProperties": False,
                "properties": {"token": {"type": "string", "minLength": 1}},
            },
        },
        "secretFields": ["token"],
        "issuance": {"kind": "static-bearer.v1"},
    },
}

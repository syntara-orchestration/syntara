"""Unit tests for the HTTP request Execution Plane dispatch path."""

from collections.abc import Generator
from types import SimpleNamespace
from typing import Self
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

import pytest
from temporalio import activity
from temporalio.exceptions import ApplicationError

from syntara.workflow_runtime.engines.temporal.activities.ep import ep_dispatch_activity as dispatch
from tests.fixtures.execution_plane import HTTP_ACTION_MANIFEST

EXECUTION_ID = UUID("00000000-0000-0000-0000-000000000010")
NODE_ID = "unit-activity"
STEP_IDENTITY = "syntara.http-request.http-request"
CREDENTIAL_RECIPE_ID = "syntara.http.bearer"


class _FakePluginSession:
    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None


@pytest.fixture
def http_dispatch_context() -> Generator[AsyncMock, None, None]:
    """Provide an HTTP plugin without touching the registry or transport."""
    info = MagicMock(
        workflow_id="unit-workflow",
        workflow_run_id="unit-run",
        activity_id=NODE_ID,
    )
    plugin = SimpleNamespace(
        name="http-request",
        image_reference="quay.io/example/http-request:test",
        step_identity=STEP_IDENTITY,
        manifest=HTTP_ACTION_MANIFEST,
    )
    with (
        patch.object(activity, "info", return_value=info),
        patch.object(dispatch, "AsyncSessionLocal", _FakePluginSession),
        patch.object(dispatch, "get_execution_plane_plugin", AsyncMock(return_value=plugin)),
        patch.object(
            dispatch,
            "execution_plane_plugin_credential_recipe_ids",
            AsyncMock(return_value=(CREDENTIAL_RECIPE_ID,)),
        ),
        patch.object(
            dispatch,
            "_work_runtime_context",
            AsyncMock(return_value={"project_id": "test-project", "workflow_id": "test-workflow"}),
        ),
        patch.object(dispatch, "_submit_work_with_retries", new_callable=AsyncMock) as submit_work,
    ):
        yield submit_work


class TestHTTPRequestActivityDispatch:
    """Test HTTP step credential binding dispatch behavior."""

    def test_legacy_credential_reference_becomes_ep_binding(self) -> None:
        credential_ref = "00000000-0000-0000-0000-000000000040"

        invocation = dispatch._build_invocation(
            {
                "method": "GET",
                "url": "https://example.com",
                "credential_id": credential_ref,
            },
            STEP_IDENTITY,
            (CREDENTIAL_RECIPE_ID,),
        )

        assert invocation["inputs"] == {
            "method": "GET",
            "url": "https://example.com",
        }
        assert invocation["credential_bindings"] == [
            {
                "credential_recipe_id": CREDENTIAL_RECIPE_ID,
                "credential_ref": credential_ref,
            }
        ]

    def test_legacy_credential_cannot_combine_with_explicit_bindings(self) -> None:
        input_config = {
            "method": "GET",
            "url": "https://example.com",
            "credential_id": "00000000-0000-0000-0000-000000000040",
            "credential_bindings": [
                {
                    "credential_recipe_id": CREDENTIAL_RECIPE_ID,
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ],
        }

        with pytest.raises(ApplicationError) as exc_info:
            dispatch._build_invocation(input_config, STEP_IDENTITY, (CREDENTIAL_RECIPE_ID,))

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    def test_explicit_credential_binding_must_match_plugin_recipe(self) -> None:
        input_config = {
            "method": "GET",
            "url": "https://example.com",
            "credential_bindings": [
                {
                    "credential_recipe_id": "other.plugin.token",
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ],
        }

        with pytest.raises(ApplicationError) as exc_info:
            dispatch._build_invocation(input_config, STEP_IDENTITY, (CREDENTIAL_RECIPE_ID,))

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    def test_explicit_credential_binding_rejects_plugin_without_recipes(self) -> None:
        input_config = {
            "method": "GET",
            "url": "https://example.com",
            "credential_bindings": [
                {
                    "credential_recipe_id": CREDENTIAL_RECIPE_ID,
                    "credential_ref": "00000000-0000-0000-0000-000000000041",
                }
            ],
        }

        with pytest.raises(ApplicationError) as exc_info:
            dispatch._build_invocation(input_config, STEP_IDENTITY, ())

        assert exc_info.value.type == "ConfigError"
        assert exc_info.value.non_retryable is True

    @pytest.mark.asyncio
    async def test_legacy_credential_is_resolved_from_registry(self, http_dispatch_context: AsyncMock) -> None:
        credential_ref = "00000000-0000-0000-0000-000000000040"
        await dispatch._dispatch_to_ep(
            {
                "method": "GET",
                "url": "https://example.com",
                "credential_id": credential_ref,
            },
            None,
            EXECUTION_ID,
            NODE_ID,
            None,
            "http-request",
        )

        message = http_dispatch_context.call_args.args[0]
        invocation = message.command.payload["invocation"]
        assert invocation["inputs"] == {
            "method": "GET",
            "url": "https://example.com",
        }
        assert invocation["credential_bindings"] == [
            {
                "credential_recipe_id": CREDENTIAL_RECIPE_ID,
                "credential_ref": credential_ref,
            }
        ]

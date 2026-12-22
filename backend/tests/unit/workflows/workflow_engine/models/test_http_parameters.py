"""Tests for APIExecutorParameters."""

from uuid import uuid4

import pytest

from syntara.workflow_core.models import APIExecutorParameters


class TestAPIExecutorParametersCredentialBindings:
    """Test HTTP step recipe-to-credential bindings."""

    def test_accepts_multiple_bindings(self) -> None:
        first = uuid4()
        second = uuid4()
        params = APIExecutorParameters.model_validate(
            {
                "method": "GET",
                "credential_bindings": [
                    {"credential_recipe_id": "acme.echo.api-token", "credential_ref": first},
                    {"credential_recipe_id": "acme.echo.workspace-token", "credential_ref": second},
                ],
            }
        )
        assert [(binding.credential_recipe_id, binding.credential_ref) for binding in params.credential_bindings] == [
            ("acme.echo.api-token", first),
            ("acme.echo.workspace-token", second),
        ]

    def test_rejects_duplicate_recipe_ids(self) -> None:
        credential_ref = uuid4()
        with pytest.raises(ValueError, match="unique credential recipe IDs"):
            APIExecutorParameters.model_validate(
                {
                    "method": "GET",
                    "credential_bindings": [
                        {"credential_recipe_id": "acme.echo.api-token", "credential_ref": credential_ref},
                        {"credential_recipe_id": "acme.echo.api-token", "credential_ref": uuid4()},
                    ],
                }
            )

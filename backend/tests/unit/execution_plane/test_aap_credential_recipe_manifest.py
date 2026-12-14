"""Schema checks for the packaged AAP credential recipe.

The AAP credential type's injectors emit the container-contract keys
(``token`` / ``username`` / ``password``) alongside the ``aap_*``
compatibility keys consumed by the control-plane integration adapter, and
the workload credential-resolution command returns every non-empty injector
output. The recipe schema must therefore accept the exact document shapes
the resolver produces — otherwise the plugin SDK's recipe validator rejects
every dispatched resolution.
"""

from __future__ import annotations

from importlib.resources import files
from typing import Any

import yaml
from jsonschema import Draft202012Validator


def _recipe_schema() -> dict[str, Any]:
    contents = (
        files("syntara.execution_plane.registry.manifests").joinpath("credential-aap.yaml").read_text(encoding="utf-8")
    )
    manifest: dict[str, Any] = yaml.safe_load(contents)
    schema: dict[str, Any] = manifest["spec"]["credentialSchema"]["value"]
    return schema


def _validate(document: dict[str, str]) -> list[str]:
    validator = Draft202012Validator(_recipe_schema())
    return [error.message for error in sorted(validator.iter_errors(document), key=str)]


def test_recipe_accepts_token_document_with_compat_keys() -> None:
    """A token-only credential resolves to token + aap_oauth_token."""
    errors = _validate({"token": "tok-123456", "aap_oauth_token": "tok-123456"})

    assert errors == []


def test_recipe_accepts_basic_auth_document_with_compat_keys() -> None:
    """A basic-auth credential resolves to username/password + aap_* keys."""
    errors = _validate(
        {
            "username": "automation",
            "password": "secret-password",
            "aap_username": "automation",
            "aap_password": "secret-password",
        }
    )

    assert errors == []


def test_recipe_accepts_container_contract_documents_without_compat_keys() -> None:
    """The container contract keys alone remain sufficient."""
    assert _validate({"token": "tok-123456"}) == []
    assert _validate({"username": "automation", "password": "secret-password"}) == []


def test_recipe_still_requires_an_auth_method() -> None:
    """Compat keys alone are not a valid credential shape."""
    errors = _validate({"aap_username": "automation", "aap_password": "secret-password"})

    assert errors


def test_recipe_still_rejects_unknown_fields() -> None:
    """The schema stays strict for keys outside the contract."""
    errors = _validate({"token": "tok-123456", "rogue_key": "value"})

    assert errors

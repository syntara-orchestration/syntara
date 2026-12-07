"""Integration tests for save-time validation of form prompt responders."""

from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.models import Group, User
from syntara.forms.exceptions import FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationSeverity
from syntara.workflows.validators.form_prompt_responders import collect_form_prompt_responder_findings

# Responder kinds used to build each case:
#   users:  "enabled" (exists and enabled), "disabled" (exists but disabled), "missing"
#   groups: "existing", "missing"
#   "template" in users adds a ${...} entry, which can only be checked at run time.


async def _responder_names(
    session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    user_kinds: list[str],
    group_kinds: list[str],
) -> tuple[list[str], list[str]]:
    usernames: list[str] = []
    for kind in user_kinds:
        if kind == "enabled":
            usernames.append((await user_factory()).username)
        elif kind == "disabled":
            usernames.append((await user_factory(is_enabled=False)).username)
        elif kind == "template":
            usernames.append("${producer.output.approver}")
        else:
            usernames.append(f"ghost-{uuid4().hex[:8]}")

    group_names: list[str] = []
    for kind in group_kinds:
        if kind == "existing":
            group = Group(name=f"responders-{uuid4().hex[:8]}", description="", labels={})
            session.add(group)
            await session.flush()
            group_names.append(group.name)
        else:
            group_names.append(f"ghost-group-{uuid4().hex[:8]}")

    return usernames, group_names


def _form_prompt_definition(responder_users: list[str], responder_groups: list[str]) -> dict[str, Any]:
    params: dict[str, Any] = {
        "form_definition": {"fields": [{"type": "text", "value_name": "answer", "label": "Answer"}]},
    }
    if responder_users:
        params["responder_users"] = responder_users
    if responder_groups:
        params["responder_groups"] = responder_groups
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [
            {"id": "form", "name": "Approve deploy", "type": "form_prompt", "parameters": params},
            {"id": "done", "type": "script", "parameters": {"language": "bash", "code": "echo"}},
        ],
        "edges": [
            {"from": "trigger", "to": "form"},
            {"from": "form", "to": "done", "from_port": "submitted"},
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_kinds", "group_kinds", "expected_field_path"),
    [
        pytest.param(["missing"], [], "parameters.responder_users", id="missing-user"),
        pytest.param([], ["missing"], "parameters.responder_groups", id="missing-group"),
        pytest.param(["missing"], ["missing"], "parameters.responder_users", id="missing-user-and-group"),
        pytest.param(["disabled"], [], "parameters.responder_users", id="disabled-user"),
        pytest.param(["disabled", "missing"], [], "parameters.responder_users", id="disabled-and-missing-users"),
    ],
)
async def test_nobody_could_respond_is_error(
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    user_kinds: list[str],
    group_kinds: list[str],
    expected_field_path: str,
) -> None:
    usernames, group_names = await _responder_names(test_db_session, user_factory, user_kinds, group_kinds)

    findings = await collect_form_prompt_responder_findings(
        test_db_session, _form_prompt_definition(usernames, group_names)
    )

    assert len(findings) == 1
    finding = findings[0]
    assert finding.severity == ValidationSeverity.error
    assert finding.category == ValidationCategory.invalid_reference
    assert finding.node_id == "form"
    assert finding.field_path == expected_field_path
    assert finding.message == FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
    for name in usernames + group_names:
        assert name not in finding.message


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_kinds", "group_kinds"),
    [
        pytest.param(["enabled"], ["existing"], id="all-exist"),
        pytest.param(["enabled", "missing"], [], id="some-users-missing"),
        pytest.param(["missing"], ["existing"], id="existing-group-with-missing-user"),
        pytest.param(["enabled"], ["missing"], id="enabled-user-with-missing-group"),
        pytest.param(["disabled", "enabled"], [], id="disabled-with-enabled-user"),
        pytest.param(["disabled"], ["existing"], id="disabled-user-with-existing-group"),
        pytest.param(["template", "missing"], [], id="template-entry"),
    ],
)
async def test_someone_could_respond_has_no_findings(
    test_db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    user_kinds: list[str],
    group_kinds: list[str],
) -> None:
    usernames, group_names = await _responder_names(test_db_session, user_factory, user_kinds, group_kinds)

    findings = await collect_form_prompt_responder_findings(
        test_db_session, _form_prompt_definition(usernames, group_names)
    )

    assert findings == []

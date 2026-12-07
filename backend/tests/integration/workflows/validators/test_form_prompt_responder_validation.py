"""Integration tests for save-time validation of form prompt responders."""

from collections.abc import Awaitable, Callable
from typing import Any
from uuid import UUID, uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.models import Group, User
from syntara.forms.exceptions import FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
from syntara.workflows.models.validation_finding import ValidationCategory, ValidationSeverity
from syntara.workflows.validators.form_prompt_responders import collect_form_prompt_responder_findings
from syntara.workflows.validators.workflow_integrations import validate_workflow_references


def _form_prompt_definition(
    *,
    responder_users: Any = None,  # noqa: ANN401
    responder_groups: Any = None,  # noqa: ANN401
    name: str | None = "Approve deploy",
) -> dict[str, Any]:
    params: dict[str, Any] = {
        "form_definition": {"fields": [{"type": "text", "value_name": "answer", "label": "Answer"}]},
    }
    if responder_users is not None:
        params["responder_users"] = responder_users
    if responder_groups is not None:
        params["responder_groups"] = responder_groups
    node: dict[str, Any] = {"id": "form", "type": "form_prompt", "parameters": params}
    if name is not None:
        node["name"] = name
    return {
        "schema_version": "2.0.0",
        "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
        "nodes": [node, {"id": "done", "type": "script", "parameters": {"language": "bash", "code": "echo"}}],
        "edges": [
            {"from": "trigger", "to": "form"},
            {"from": "form", "to": "done", "from_port": "submitted"},
        ],
    }


async def _create_group(session: AsyncSession) -> Group:
    group = Group(name=f"responders-{uuid4().hex[:8]}", description="", labels={})
    session.add(group)
    await session.flush()
    return group


def _missing(prefix: str = "ghost") -> str:
    return f"{prefix}-{uuid4().hex[:8]}"


@pytest.mark.asyncio
class TestFormPromptResponderFindings:
    """An error is reported only when no listed user exists and is enabled and no listed group exists."""

    async def test_no_responders_configured(self, test_db_session: AsyncSession) -> None:
        for definition in (
            _form_prompt_definition(),
            _form_prompt_definition(responder_users=[], responder_groups=[]),
        ):
            assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_all_responders_exist(self, test_db_session: AsyncSession, test_user: User) -> None:
        group = await _create_group(test_db_session)
        definition = _form_prompt_definition(responder_users=[test_user.username], responder_groups=[group.name])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_all_users_missing_is_error(self, test_db_session: AsyncSession) -> None:
        missing = _missing()

        findings = await collect_form_prompt_responder_findings(
            test_db_session, _form_prompt_definition(responder_users=[missing])
        )

        assert len(findings) == 1
        finding = findings[0]
        assert finding.severity == ValidationSeverity.error
        assert finding.category == ValidationCategory.invalid_reference
        assert finding.node_id == "form"
        assert finding.field_path == "parameters.responder_users"
        assert finding.message == FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE
        assert missing not in finding.message

    async def test_all_groups_missing_is_error(self, test_db_session: AsyncSession) -> None:
        missing = _missing("ghost-group")

        findings = await collect_form_prompt_responder_findings(
            test_db_session, _form_prompt_definition(responder_groups=[missing])
        )

        assert len(findings) == 1
        assert findings[0].field_path == "parameters.responder_groups"
        assert missing not in findings[0].message

    async def test_all_users_and_groups_missing_is_one_error(self, test_db_session: AsyncSession) -> None:
        missing_user = _missing()
        missing_group = _missing("ghost-group")

        findings = await collect_form_prompt_responder_findings(
            test_db_session,
            _form_prompt_definition(responder_users=[missing_user], responder_groups=[missing_group]),
        )

        assert len(findings) == 1
        assert findings[0].field_path == "parameters.responder_users"
        assert findings[0].message == FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE

    async def test_some_users_missing_has_no_findings(self, test_db_session: AsyncSession, test_user: User) -> None:
        definition = _form_prompt_definition(responder_users=[test_user.username, _missing()])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_existing_group_with_missing_users_has_no_findings(self, test_db_session: AsyncSession) -> None:
        group = await _create_group(test_db_session)
        definition = _form_prompt_definition(responder_users=[_missing()], responder_groups=[group.name])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_existing_user_with_missing_groups_has_no_findings(
        self, test_db_session: AsyncSession, test_user: User
    ) -> None:
        definition = _form_prompt_definition(responder_users=[test_user.username], responder_groups=[_missing()])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_only_disabled_users_is_error(
        self, test_db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
    ) -> None:
        disabled = await user_factory(is_enabled=False)

        findings = await collect_form_prompt_responder_findings(
            test_db_session, _form_prompt_definition(responder_users=[disabled.username])
        )

        assert [f.message for f in findings] == [FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE]

    async def test_disabled_and_missing_users_is_error(
        self, test_db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
    ) -> None:
        disabled = await user_factory(is_enabled=False)

        findings = await collect_form_prompt_responder_findings(
            test_db_session, _form_prompt_definition(responder_users=[disabled.username, _missing()])
        )

        assert [f.severity for f in findings] == [ValidationSeverity.error]

    async def test_disabled_user_with_enabled_user_has_no_findings(
        self, test_db_session: AsyncSession, test_user: User, user_factory: Callable[..., Awaitable[User]]
    ) -> None:
        disabled = await user_factory(is_enabled=False)
        definition = _form_prompt_definition(responder_users=[disabled.username, test_user.username])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_disabled_user_with_existing_group_has_no_findings(
        self, test_db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
    ) -> None:
        disabled = await user_factory(is_enabled=False)
        group = await _create_group(test_db_session)
        definition = _form_prompt_definition(responder_users=[disabled.username], responder_groups=[group.name])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_username_match_is_case_sensitive(self, test_db_session: AsyncSession, test_user: User) -> None:
        definition = _form_prompt_definition(responder_users=[test_user.username.upper() + "-X"])

        findings = await collect_form_prompt_responder_findings(test_db_session, definition)

        assert [f.severity for f in findings] == [ValidationSeverity.error]

    async def test_template_entry_skips_node(self, test_db_session: AsyncSession) -> None:
        definition = _form_prompt_definition(responder_users=["${producer.output.approver}", _missing()])

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_each_node_checked_independently(self, test_db_session: AsyncSession, test_user: User) -> None:
        definition = _form_prompt_definition(responder_users=[test_user.username])
        definition["nodes"].append(
            {
                "id": "form2",
                "type": "form_prompt",
                "parameters": {"form_definition": {"fields": []}, "responder_users": [_missing()]},
            }
        )

        findings = await collect_form_prompt_responder_findings(test_db_session, definition)

        assert [f.node_id for f in findings] == ["form2"]

    async def test_malformed_values_are_left_to_schema_validation(self, test_db_session: AsyncSession) -> None:
        for definition in (
            {"nodes": "not-a-list"},
            {"nodes": ["not-a-dict"]},
            {"nodes": [{"id": "form", "type": "form_prompt", "parameters": "nope"}]},
            _form_prompt_definition(responder_users="alice"),
            _form_prompt_definition(responder_users=[123]),
        ):
            assert await collect_form_prompt_responder_findings(test_db_session, definition) == []

    async def test_ignores_other_node_types(self, test_db_session: AsyncSession) -> None:
        definition = {"nodes": [{"id": "approve", "type": "approval", "parameters": {"responder_users": [_missing()]}}]}

        assert await collect_form_prompt_responder_findings(test_db_session, definition) == []


@pytest.mark.asyncio
class TestValidateWorkflowReferencesIncludesResponders:
    """Save-time reference validation includes the responder check."""

    async def test_no_existing_responders_returned_as_error(
        self, test_db_session: AsyncSession, test_project_id: UUID
    ) -> None:
        definition = _form_prompt_definition(responder_users=[_missing()])

        findings = await validate_workflow_references(test_db_session, definition, test_project_id)

        assert [(f.severity, f.node_id) for f in findings] == [(ValidationSeverity.error, "form")]

    async def test_no_existing_responders_returned_on_import(
        self, test_db_session: AsyncSession, test_project_id: UUID
    ) -> None:
        definition = _form_prompt_definition(responder_groups=[_missing("ghost-group")])

        findings = await validate_workflow_references(test_db_session, definition, test_project_id, is_import=True)

        assert [f.severity for f in findings] == [ValidationSeverity.error]

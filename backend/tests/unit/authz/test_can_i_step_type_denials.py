"""Step-type decision provenance used by the read-only editor."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from syntara.authz.engine import AuthzResult
from syntara.authz.router import CanIRequest, can_i


@pytest.mark.parametrize(
    ("scope", "project", "check_any_project", "overlaps_system_deny", "is_project_scoped"),
    [
        ("any", None, False, False, False),
        ("project", "payments", False, False, True),
        ("project", "payments", False, True, False),
        ("own", "payments", False, False, False),
        ("project", "payments", True, False, None),
    ],
)
async def test_can_i_reports_scope_from_all_matching_denies(
    scope: str,
    project: str | None,
    *,
    check_any_project: bool,
    overlaps_system_deny: bool,
    is_project_scoped: bool | None,
) -> None:
    denied_by = "mixed/1@payments" if check_any_project else "mixed/1"
    result = AuthzResult(
        allowed=False,
        denied=True,
        matched_policy="",
        denial_reason="policy_deny",
        denied_by=denied_by,
        effective_policies=[
            {"name": "mixed/0", "policy_name": "mixed", "scope": "any"},
            {"name": "mixed/2", "policy_name": "mixed", "scope": "project", "project": "other"},
            {"name": denied_by, "policy_name": "mixed", "scope": scope, "project": project},
        ],
        denying_statements=(denied_by, "mixed/0") if overlaps_system_deny else (denied_by,),
    )
    body = CanIRequest(
        action="write",
        resource_type="step_type",
        resource_project="" if check_any_project else "payments",
        check_any_project=check_any_project,
    )
    with patch("syntara.authz.router.authorize", new=AsyncMock(return_value=result)) as authorize:
        response = await can_i(body, MagicMock(), AsyncMock(), AsyncMock())
    assert authorize.call_args.args[2].include_denying_statements is not check_any_project
    assert response.is_project_scoped is is_project_scoped
    assert response.denied_by == "mixed"
    assert response.denied_scope == scope
    assert response.denied_project == (project or "")


@pytest.mark.parametrize("allowed", [True, False])
async def test_can_i_distinguishes_missing_allow_from_policy_deny(allowed):
    result = AuthzResult(
        allowed=allowed, denied=False, matched_policy="", denial_reason="", denied_by="", effective_policies=[]
    )
    with (
        patch("syntara.authz.router._resolve_project_input", new=AsyncMock(return_value="payments")),
        patch("syntara.authz.router.authorize", new=AsyncMock(return_value=result)),
    ):
        response = await can_i(
            CanIRequest(action="write", resource_type="step_type"), MagicMock(), AsyncMock(), AsyncMock()
        )
    assert response.denial_reason == ("" if allowed else "no_matching_allow")
    assert response.denied_by == ""
    assert response.denied_scope == ""
    assert response.denied_project == "payments"
    assert response.is_project_scoped is (None if allowed else False)

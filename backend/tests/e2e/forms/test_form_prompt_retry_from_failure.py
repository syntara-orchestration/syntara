"""E2E coverage for retrying a failed form-prompt step."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest
from orchestrator_test_sdk.e2e import unique_name
from orchestrator_test_sdk.e2e.helpers import poll_execution, poll_for_pending_form_prompt
from syntara_api_client.models import ExecutionCreate, RetryFailureRequest, WorkflowCreate, WorkflowDefinition
from syntara_api_client.models.execution_status import ExecutionStatus
from syntara_api_client.types import Unset

from syntara.core.constants import FieldLimits

from ._helpers import (
    EXECUTION_POLL_TIMEOUT,
    activity_output,
    assert_consumer_completed,
    create_form_prompt_execution,
    get_form_prompt,
    submit_form_prompt,
    wait_for_form_prompt_paused,
)

if TYPE_CHECKING:
    from collections.abc import Callable

    from syntara_api_client.api import SyntaraApiRegistry
    from syntara_api_client.models import WorkflowRead

pytestmark = [pytest.mark.e2e]

_FORM_FIELDS = [{"type": "text", "value_name": "reason", "label": "Reason", "required": True}]


def test_retry_from_failure_retries_form_prompt_after_fixing_submit_label(
    syntara_api: SyntaraApiRegistry,
    workflow_factory: Callable[[WorkflowCreate], WorkflowRead],
    first_project_id: UUID,
    form_execution_cleanup: Callable[[UUID], None],
) -> None:
    """A failed form prompt can be retried with an input override and submitted."""
    invalid_submit_label = "x" * (FieldLimits.FORM_SUBMIT_LABEL_MAX_LENGTH + 1)
    source_execution_id = create_form_prompt_execution(
        syntara_api,
        workflow_factory,
        first_project_id,
        workflow_name_prefix="e2e-form-prompt-retry-from-failure",
        description="E2E: retry a failed form prompt",
        track_execution=form_execution_cleanup,
        producer_output={"submit_label": invalid_submit_label},
        form_fields=_FORM_FIELDS,
        response_window=600,
        submit_label="${producer.stdout_json.submit_label}",
        capture_form_prompt_result=True,
    )

    source = poll_execution(syntara_api, str(source_execution_id), timeout=EXECUTION_POLL_TIMEOUT)
    assert source.status == ExecutionStatus.FAILED
    source_activity = next(activity for activity in source.activities or [] if activity.activity_id == "prompt")
    assert source_activity.status == "failed"

    preview = syntara_api.executions.retry_from_failure_preview(execution_id=source_execution_id).assert_and_get()
    eligible_point_ids = preview.eligible_point_ids
    assert not isinstance(eligible_point_ids, Unset)
    assert "prompt" in eligible_point_ids

    response = syntara_api.executions.retry_from_failure(
        execution_id=source_execution_id,
        body=RetryFailureRequest.from_dict(
            {
                "retry_point_ids": ["prompt"],
                "input_parameter_overrides": {"prompt": {"submit_label": "Continue"}},
            }
        ),
    )
    assert response.status_code == HTTPStatus.CREATED
    retried = response.assert_and_get()
    retried_execution_id = UUID(str(retried.id))
    form_execution_cleanup(retried_execution_id)

    retry_prompt_summary = poll_for_pending_form_prompt(syntara_api, retried_execution_id)
    retry_prompt_id = UUID(str(retry_prompt_summary.id))
    wait_for_form_prompt_paused(syntara_api, retried_execution_id)
    retry_prompt = get_form_prompt(syntara_api, retry_prompt_id)
    assert retry_prompt.submit_label == "Continue"

    submitted = submit_form_prompt(syntara_api, retry_prompt_id, {"reason": "retry answer"})
    assert submitted.status_code == HTTPStatus.OK
    final = assert_consumer_completed(syntara_api, retried_execution_id)
    prompt_activity = next(activity for activity in final.activities or [] if activity.activity_id == "prompt")
    assert prompt_activity.status == "completed"


def test_retry_from_failure_restores_completed_form_prompt_route(
    syntara_api: SyntaraApiRegistry,
    workflow_factory: Callable[[WorkflowCreate], WorkflowRead],
    first_project_id: UUID,
    form_execution_cleanup: Callable[[UUID], None],
) -> None:
    """Retry reuses a submitted form prompt and follows its recorded branch."""
    name = unique_name("e2e-form-prompt-upstream-retry")
    workflow_definition = WorkflowDefinition.from_dict(
        {
            "name": name,
            "schema_version": "2.0.0",
            "triggers": [{"id": "trigger", "type": "manual_trigger", "parameters": {}}],
            "nodes": [
                {
                    "id": "producer",
                    "name": "Producer",
                    "type": "script",
                    "parameters": {"language": "python", "code": "print('ready')"},
                },
                {
                    "id": "prompt",
                    "name": "Collect Input",
                    "type": "form_prompt",
                    "parameters": {
                        "message": "Provide a reason to continue.",
                        "form_definition": {"fields": _FORM_FIELDS},
                        "response_window": 600,
                    },
                    "settings": {"continue_on_failure": True},
                },
                {
                    "id": "failed_step",
                    "name": "Recoverable Failure",
                    "type": "script",
                    "parameters": {"language": "python", "code": "raise SystemExit(1)"},
                },
                {
                    "id": "fallback_handler",
                    "name": "Unexpected Fallback",
                    "type": "script",
                    "parameters": {"language": "python", "code": "raise SystemExit(1)"},
                },
                {
                    "id": "consumer",
                    "name": "Consumer",
                    "type": "script",
                    "parameters": {"language": "python", "code": "print('retry completed')"},
                },
            ],
            "edges": [
                {"from": "trigger", "to": "producer"},
                {"from": "producer", "to": "prompt"},
                {"from": "prompt", "to": "failed_step", "from_port": "submitted"},
                {"from": "prompt", "to": "fallback_handler", "from_port": "fallback"},
                {"from": "failed_step", "to": "consumer"},
            ],
        }
    )
    workflow = workflow_factory(
        WorkflowCreate(
            name=name,
            description="E2E: restore a completed form prompt during retry",
            project_id=first_project_id,
            workflow_definition=workflow_definition,
        )
    )

    source_execution = syntara_api.executions.create(
        body=ExecutionCreate(workflow_id=workflow.id, trigger_node_id="trigger")
    ).assert_and_get()
    source_execution_id = UUID(str(source_execution.id))
    form_execution_cleanup(source_execution_id)

    source_prompt = poll_for_pending_form_prompt(syntara_api, source_execution_id)
    source_prompt_id = UUID(str(source_prompt.id))
    wait_for_form_prompt_paused(syntara_api, source_execution_id)
    submitted = submit_form_prompt(syntara_api, source_prompt_id, {"reason": "submitted before retry"})
    assert submitted.status_code == HTTPStatus.OK

    source = poll_execution(syntara_api, str(source_execution_id), timeout=EXECUTION_POLL_TIMEOUT)
    assert source.status == ExecutionStatus.FAILED
    source_activities = {activity.activity_id: activity for activity in source.activities or []}
    assert source_activities["prompt"].status == "completed"
    assert source_activities["failed_step"].status == "failed"
    source_fallback = source_activities.get("fallback_handler")
    assert source_fallback is None or source_fallback.status == "skipped"

    preview = syntara_api.executions.retry_from_failure_preview(execution_id=source_execution_id).assert_and_get()
    eligible_point_ids = preview.eligible_point_ids
    assert not isinstance(eligible_point_ids, Unset)
    assert "failed_step" in eligible_point_ids

    response = syntara_api.executions.retry_from_failure(
        execution_id=source_execution_id,
        body=RetryFailureRequest.from_dict(
            {
                "retry_point_ids": ["failed_step"],
                "input_parameter_overrides": {"failed_step": {"code": "print('recovered')"}},
            }
        ),
    )
    assert response.status_code == HTTPStatus.CREATED
    retried = response.assert_and_get()
    retried_execution_id = UUID(str(retried.id))
    form_execution_cleanup(retried_execution_id)

    final = assert_consumer_completed(syntara_api, retried_execution_id)
    retried_activities = {activity.activity_id: activity for activity in final.activities or []}
    assert retried_activities["prompt"].status == "completed"
    assert retried_activities["failed_step"].status == "completed"
    assert "retry completed" in activity_output(retried_activities["consumer"])["stdout"]
    retry_fallback = retried_activities.get("fallback_handler")
    assert retry_fallback is None or retry_fallback.status == "skipped"

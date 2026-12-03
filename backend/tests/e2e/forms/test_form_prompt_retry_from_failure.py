"""E2E coverage for retrying a failed form-prompt step."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID

import pytest
from orchestrator_test_sdk.e2e.helpers import poll_execution, poll_for_pending_form_prompt
from syntara_api_client.models import RetryFailureRequest
from syntara_api_client.models.execution_status import ExecutionStatus
from syntara_api_client.types import Unset

from syntara.core.constants import FieldLimits

from ._helpers import (
    EXECUTION_POLL_TIMEOUT,
    assert_consumer_completed,
    create_form_prompt_execution,
    get_form_prompt,
    submit_form_prompt,
    wait_for_form_prompt_paused,
)

if TYPE_CHECKING:
    from collections.abc import Callable

    from orchestrator_test_sdk.factories import WorkflowCreate, WorkflowRead
    from syntara_api_client.api import SyntaraApiRegistry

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

    pending_prompts = poll_for_pending_form_prompt(syntara_api, retried_execution_id)
    assert pending_prompts.resources
    retry_prompt_id = UUID(str(pending_prompts.resources[0].id))
    wait_for_form_prompt_paused(syntara_api, retried_execution_id)
    retry_prompt = get_form_prompt(syntara_api, retry_prompt_id)
    assert retry_prompt.submit_label == "Continue"

    submitted = submit_form_prompt(syntara_api, retry_prompt_id, {"reason": "retry answer"})
    assert submitted.status_code == HTTPStatus.OK
    final = assert_consumer_completed(syntara_api, retried_execution_id)
    prompt_activity = next(activity for activity in final.activities or [] if activity.activity_id == "prompt")
    assert prompt_activity.status == "completed"

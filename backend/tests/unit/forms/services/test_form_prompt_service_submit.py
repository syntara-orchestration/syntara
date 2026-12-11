"""Unit tests for FormPromptService.submit method.

Tests verify form submission logic including validation, database updates,
signal delivery, and telemetry emission.
"""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

import pytest
from sqlmodel.ext.asyncio.session import AsyncSession

from syntara.core.constants import JsonbLimits
from syntara.forms.exceptions import (
    FormDataValidationError,
    FormPromptAlreadyRespondedError,
    FormPromptCancelledError,
    FormPromptExpiredError,
    FormPromptNotAuthorizedError,
    FormPromptNotFoundError,
)
from syntara.forms.models.api_models import FormPromptStatus
from syntara.forms.models.form_prompt import FormPrompt, FormPromptRead
from syntara.forms.services.form_prompt_service import FormPromptService
from syntara.workflows.models.execution import Execution

# Minimal valid form definition for tests
_MINIMAL_FORM_DEFINITION = {
    "fields": [{"value_name": "field1", "type": "text", "label": "Test Field", "required": True}]
}


def _make_service_with_user(
    *,
    prompt: FormPrompt | None = None,
    rowcount: int = 1,
) -> tuple[FormPromptService, Mock, Mock]:
    """Build FormPromptService with mocked session and user."""
    session = Mock(spec=AsyncSession)
    user = Mock()
    user.id = uuid4()
    user.username = "testuser"
    user.display_name = "Test User"

    # Mock the eager prompt query and the conditional UPDATE.
    query_result = Mock()
    query_result.one_or_none.return_value = prompt
    update_result = Mock()
    update_result.rowcount = rowcount
    if prompt is not None:
        prompt.project_id = uuid4()
        prompt.name = "Test form"
        prompt.labels = {}
        prompt.response_data = None
        prompt.responded_by = None
        prompt.responded_at = None
        prompt.responders_configured = False
        if getattr(prompt, "execution_id", None) is None:
            prompt.execution_id = uuid4()
        if getattr(prompt, "prompt_node_id", None) is None:
            prompt.prompt_node_id = "form1"
        prompt.responder_user_records = []
        prompt.responder_group_records = []
        prompt.responder = None  # type: ignore[assignment]

        def dump_prompt(**_kwargs: object) -> dict[str, object]:
            return {
                "id": prompt.id,
                "project_id": prompt.project_id,
                "name": prompt.name,
                "execution_id": prompt.execution_id,
                "prompt_node_id": prompt.prompt_node_id,
                "form_definition": prompt.form_definition,
                "status": prompt.status,
                "created_at": prompt.created_at,
                "labels": prompt.labels,
                "response_data": prompt.response_data,
                "responded_at": prompt.responded_at,
                "responders_configured": prompt.responders_configured,
            }

        prompt.model_dump = Mock(side_effect=dump_prompt)  # type: ignore[method-assign]

    execution = Mock()
    execution.workflow_id = uuid4()
    execution.created_by = uuid4()

    async def get_record(model: type[object], _record_id: object) -> object | None:
        return execution if model is Execution else prompt

    session.get = AsyncMock(side_effect=get_record)
    if prompt is not None and prompt.status == FormPromptStatus.PENDING:
        session.exec = AsyncMock(side_effect=[query_result, update_result])
    else:
        session.exec = AsyncMock(return_value=query_result)

    session.commit = AsyncMock()
    session.refresh = AsyncMock()
    session.rollback = AsyncMock()

    svc = FormPromptService(session=session, user=user)
    return svc, session, user


class TestFormPromptServiceSubmit:
    """Test FormPromptService.submit method."""

    @pytest.mark.asyncio
    async def test_submit_concurrent_submission_raises_already_responded(self) -> None:
        """A zero-row conditional update reports the prompt's updated state."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION

        responded_prompt = Mock(spec=FormPrompt)
        responded_prompt.id = prompt_id
        responded_prompt.status = FormPromptStatus.SUBMITTED
        responded_prompt.timeout_at = None

        service, session, _user = _make_service_with_user(prompt=prompt, rowcount=0)
        session.get = AsyncMock(return_value=responded_prompt)

        with patch("syntara.forms.services.form_prompt_service.validate_form_submission"):
            with pytest.raises(FormPromptAlreadyRespondedError):
                await service.submit(prompt_id, {"field1": "test value"})

        assert session.exec.await_count == 2
        session.rollback.assert_awaited_once()
        session.commit.assert_not_awaited()
        session.get.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_submit_oversized_response_fails_before_update_or_signal(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """An oversized response leaves the pending prompt untouched and sends no workflow signal."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION

        service, session, _user = _make_service_with_user(prompt=prompt)
        monkeypatch.setattr(JsonbLimits, "MAX_FIELD_BYTES", 1)

        with (
            patch(
                "syntara.forms.services.form_prompt_service.validate_form_submission",
                return_value={"field1": "test value"},
            ),
            patch("syntara.forms.clients.workflow_client.WorkflowApiClient") as client_class,
            pytest.raises(FormDataValidationError),
        ):
            await service.submit(prompt_id, {"field1": "test value"})

        assert session.exec.await_count == 1
        session.commit.assert_not_awaited()
        client_class.assert_not_called()

    @pytest.mark.asyncio
    async def test_submit_success_updates_status(self) -> None:
        """Successful submission updates status to SUBMITTED."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION
        prompt.execution_id = uuid4()
        prompt.prompt_node_id = "form1"
        prompt.temporal_activity_id = "form1"
        prompt.created_at = datetime.now(UTC) - timedelta(seconds=30)

        service, session, _user = _make_service_with_user(prompt=prompt)

        submitted_data = {"field1": "test value"}

        with (
            patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate,
            patch("syntara.forms.clients.workflow_client.WorkflowApiClient") as mock_client_cls,
            patch("syntara.forms.services.form_prompt_service.AuditEventDispatcher") as mock_dispatcher,
        ):
            mock_validate.return_value = submitted_data
            mock_client = Mock()
            mock_client.send_form_signal = AsyncMock()
            mock_client_cls.return_value.__aenter__.return_value = mock_client

            result = await service.submit(prompt_id, submitted_data)

            assert isinstance(result, FormPromptRead)
            assert result.id == prompt_id
            assert result.status == FormPromptStatus.SUBMITTED
            assert result.responded_by is not None

            # Should commit the transaction
            session.commit.assert_called_once()

            # Should refresh the prompt
            session.refresh.assert_called_once()

            # Should dispatch audit event
            mock_dispatcher.dispatch.assert_called_once()

    @pytest.mark.asyncio
    async def test_submit_sends_workflow_signal(self) -> None:
        """Successful submission sends signal to workflow engine."""
        prompt_id = uuid4()
        execution_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION
        prompt.execution_id = execution_id
        prompt.prompt_node_id = "form1"
        prompt.temporal_activity_id = "form1_iter_0"
        prompt.created_at = datetime.now(UTC) - timedelta(seconds=30)

        service, _session, user = _make_service_with_user(prompt=prompt)

        submitted_data = {"field1": "test value"}

        with (
            patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate,
            patch("syntara.forms.clients.workflow_client.WorkflowApiClient") as mock_client_cls,
            patch("syntara.forms.services.form_prompt_service.AuditEventDispatcher"),
        ):
            mock_validate.return_value = submitted_data
            mock_client = Mock()
            mock_client.send_form_signal = AsyncMock()
            mock_client_cls.return_value.__aenter__.return_value = mock_client

            await service.submit(prompt_id, submitted_data)

            # Should send signal with correct parameters
            mock_client.send_form_signal.assert_called_once()
            call_kwargs = mock_client.send_form_signal.call_args.kwargs
            assert call_kwargs["execution_id"] == execution_id
            assert call_kwargs["form_prompt_id"] == "form1"
            assert call_kwargs["temporal_activity_id"] == "form1_iter_0"
            assert call_kwargs["form_response"]["outcome"] == "submitted"
            assert call_kwargs["form_response"]["response_data"] == submitted_data
            assert call_kwargs["form_response"]["responded_by"] == user.username

    @pytest.mark.asyncio
    async def test_submit_emits_telemetry_with_pause_duration(self) -> None:
        """Submission emits audit event with pause duration."""
        prompt_id = uuid4()
        created_at = datetime.now(UTC) - timedelta(seconds=45)
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION
        prompt.execution_id = uuid4()
        prompt.prompt_node_id = "form1"
        prompt.temporal_activity_id = "form1"
        prompt.created_at = created_at

        service, _session, _user = _make_service_with_user(prompt=prompt)

        submitted_data = {"field1": "test value"}

        with (
            patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate,
            patch("syntara.forms.clients.workflow_client.WorkflowApiClient") as mock_client_cls,
            patch("syntara.forms.services.form_prompt_service.AuditEventDispatcher") as mock_dispatcher,
        ):
            mock_validate.return_value = submitted_data
            mock_client = Mock()
            mock_client.send_form_signal = AsyncMock()
            mock_client_cls.return_value.__aenter__.return_value = mock_client

            await service.submit(prompt_id, submitted_data)

            # Should dispatch audit event with wait time
            mock_dispatcher.dispatch.assert_called_once()
            event = mock_dispatcher.dispatch.call_args.args[0]
            assert event.wait_time_ms >= 45000  # At least 45 seconds
            assert event.field_count == 1
            assert event.outcome == "submitted"
            assert event.workflow_id is not None
            assert event.execution_id == prompt.execution_id
            assert event.submitted_by == _user.id
            assert event.submitted_at is not None
            assert not hasattr(event, "response_data")

    @pytest.mark.asyncio
    async def test_submit_signal_failure_still_commits(self) -> None:
        """Signal failure doesn't prevent database commit (graceful degradation)."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION
        prompt.execution_id = uuid4()
        prompt.prompt_node_id = "form1"
        prompt.temporal_activity_id = "form1"
        prompt.created_at = datetime.now(UTC) - timedelta(seconds=10)

        service, session, _user = _make_service_with_user(prompt=prompt)

        submitted_data = {"field1": "test value"}

        with (
            patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate,
            patch("syntara.forms.clients.workflow_client.WorkflowApiClient") as mock_client_cls,
            patch("syntara.forms.services.form_prompt_service.AuditEventDispatcher") as mock_dispatcher,
        ):
            mock_validate.return_value = submitted_data
            mock_client = Mock()
            # Signal sending fails
            mock_client.send_form_signal = AsyncMock(side_effect=Exception("Network error"))
            mock_client_cls.return_value.__aenter__.return_value = mock_client

            # Should not raise - graceful degradation
            result = await service.submit(prompt_id, submitted_data)

            # Should still commit the database changes
            session.commit.assert_called_once()

            assert result.signal_delivery_error == "Workflow signal delivery failed"

            # Should still emit telemetry
            mock_dispatcher.dispatch.assert_called_once()

    @pytest.mark.asyncio
    async def test_submit_fails_closed_when_all_configured_responder_records_are_gone(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        """A restricted prompt with no remaining responder records denies without updating."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.PENDING
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION

        service, session, _user = _make_service_with_user(prompt=prompt)
        prompt.responders_configured = True
        prompt.execution_id = uuid4()
        prompt.prompt_node_id = "form1"

        with pytest.raises(FormPromptNotAuthorizedError):
            await service.submit(prompt_id, {"field1": "test value"})

        assert session.exec.await_count == 1
        session.commit.assert_not_awaited()
        assert any("lost all configured responder records" in record.message for record in caplog.records)

    @pytest.mark.asyncio
    async def test_submit_not_found_raises_error(self) -> None:
        """Submitting non-existent prompt raises FormPromptNotFoundError."""
        prompt_id = uuid4()
        service, _session, _user = _make_service_with_user(prompt=None)

        with patch("syntara.forms.services.form_prompt_service.validate_form_submission"):
            with pytest.raises(FormPromptNotFoundError, match=str(prompt_id)):
                await service.submit(prompt_id, {})

    @pytest.mark.asyncio
    async def test_submit_expired_raises_error(self) -> None:
        """Submitting expired prompt raises FormPromptExpiredError."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.EXPIRED
        prompt.timeout_at = datetime.now(UTC) - timedelta(hours=1)
        prompt.form_definition = _MINIMAL_FORM_DEFINITION

        service, _session, _user = _make_service_with_user(prompt=prompt)

        with patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate:
            # validate_submission should raise
            mock_validate.side_effect = FormPromptExpiredError(prompt_id, prompt.timeout_at)

            with pytest.raises(FormPromptExpiredError):
                await service.submit(prompt_id, {})

    @pytest.mark.asyncio
    async def test_submit_cancelled_raises_error(self) -> None:
        """Submitting cancelled prompt raises FormPromptCancelledError."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.CANCELLED
        prompt.form_definition = _MINIMAL_FORM_DEFINITION

        service, _session, _user = _make_service_with_user(prompt=prompt)

        with patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate:
            # validate_submission should raise
            mock_validate.side_effect = FormPromptCancelledError(prompt_id)

            with pytest.raises(FormPromptCancelledError):
                await service.submit(prompt_id, {})

    @pytest.mark.asyncio
    async def test_submit_already_submitted_raises_error(self) -> None:
        """A prompt that is already submitted rejects another response."""
        prompt_id = uuid4()
        prompt = Mock(spec=FormPrompt)
        prompt.id = prompt_id
        prompt.status = FormPromptStatus.SUBMITTED
        prompt.timeout_at = None
        prompt.form_definition = _MINIMAL_FORM_DEFINITION
        prompt.execution_id = uuid4()
        prompt.prompt_node_id = "form1"
        prompt.temporal_activity_id = "form1"
        prompt.created_at = datetime.now(UTC) - timedelta(seconds=10)

        service, _session, _user = _make_service_with_user(prompt=prompt)

        submitted_data = {"field1": "test value"}

        with patch("syntara.forms.services.form_prompt_service.validate_form_submission") as mock_validate:
            mock_validate.return_value = submitted_data

            with pytest.raises(FormPromptAlreadyRespondedError):
                await service.submit(prompt_id, submitted_data)

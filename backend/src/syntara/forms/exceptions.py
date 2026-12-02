"""Exception classes for forms component.

This module contains custom exceptions used by form services and endpoints,
following the project's exception handling patterns.
"""

from datetime import datetime
from uuid import UUID

from syntara.core.exception_registry import fastapi_exception
from syntara.core.exceptions import SafeValueError, SyntaraError
from syntara.forms.models.api_models import FormPromptStatus
from syntara.forms.models.form_errors import FormFieldError

FORM_PROMPT_NO_RESOLVED_RESPONDERS_MESSAGE = (
    "This form can't be completed because none of its configured responders could be resolved."
)


class FormError(SyntaraError):
    """Base exception for all form errors."""


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_not_found_handler")
class FormPromptNotFoundError(FormError):
    """Raised when a form prompt is not found."""

    def __init__(self, form_prompt_id: UUID) -> None:
        """Initialize exception with form prompt ID."""
        self.form_prompt_id = form_prompt_id
        super().__init__(f"Form prompt {form_prompt_id} not found")


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_already_responded_handler")
class FormPromptAlreadyRespondedError(FormError):
    """Raised when attempting to respond to an already-responded form prompt."""

    def __init__(self, form_prompt_id: UUID, current_status: FormPromptStatus) -> None:
        """Initialize exception with form prompt ID and current status."""
        self.form_prompt_id = form_prompt_id
        self.current_status = current_status
        super().__init__(f"Form prompt {form_prompt_id} has already been responded to with status '{current_status}'")


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_not_authorized_handler")
class FormPromptNotAuthorizedError(FormError):
    """Raised when a user is not configured to respond to a form prompt."""

    def __init__(self, form_prompt_id: UUID, user_id: UUID) -> None:
        """Initialize exception with form prompt ID and user ID."""
        self.form_prompt_id = form_prompt_id
        self.user_id = user_id
        super().__init__(f"User {user_id} is not authorized to respond to form prompt {form_prompt_id}")


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_expired_handler")
class FormPromptExpiredError(FormError):
    """Raised when attempting to respond to an expired form prompt."""

    def __init__(self, form_prompt_id: UUID, timeout_at: datetime | None = None) -> None:
        """Initialize exception with form prompt ID and timeout."""
        self.form_prompt_id = form_prompt_id
        self.timeout_at = timeout_at
        message = f"Form prompt {form_prompt_id} has expired"
        if timeout_at:
            message += f" at {timeout_at}"
        super().__init__(message)


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_cancelled_handler")
class FormPromptCancelledError(FormError):
    """Raised when attempting to respond to a cancelled form prompt."""

    def __init__(self, form_prompt_id: UUID) -> None:
        """Initialize exception with form prompt ID."""
        self.form_prompt_id = form_prompt_id
        super().__init__(f"Form prompt {form_prompt_id} has been cancelled")


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_already_requested_handler")
class FormPromptAlreadyRequestedError(FormError):
    """Raised when a create conflict has no row or belongs to a different Temporal activity."""

    def __init__(
        self,
        execution_id: UUID,
        prompt_node_id: str,
        loop_iteration_path: list[int] | None = None,
        *,
        existing_temporal_activity_id: str | None,
        incoming_temporal_activity_id: str,
    ) -> None:
        """Initialize exception with prompt identity and both activity IDs."""
        self.execution_id = execution_id
        self.prompt_node_id = prompt_node_id
        self.loop_iteration_path = [*loop_iteration_path] if loop_iteration_path is not None else []
        self.existing_temporal_activity_id = existing_temporal_activity_id
        self.incoming_temporal_activity_id = incoming_temporal_activity_id
        super().__init__(
            "Form prompt already exists for execution "
            f"{execution_id}, prompt node '{prompt_node_id}', "
            f"loop_iteration_path={self.loop_iteration_path}"
        )


@fastapi_exception(handler="syntara.forms.error_handlers.form_prompt_not_pending_handler")
class FormPromptNotPendingError(FormError):
    """Raised when a duplicate create matches an existing prompt that is no longer pending.

    The exception also carries the execution, node, loop path, and both activity IDs so
    the conflict log identifies the retry.

    A duplicate create for a pending prompt before its deadline is an idempotent replay.
    Once the prompt is submitted, expired or cancelled, the retry cannot resume it.
    """

    def __init__(
        self,
        form_prompt_id: UUID,
        current_status: FormPromptStatus,
        *,
        execution_id: UUID,
        prompt_node_id: str,
        loop_iteration_path: list[int],
        existing_temporal_activity_id: str,
        incoming_temporal_activity_id: str,
    ) -> None:
        """Initialize the conflict with the existing prompt and retry identity."""
        self.form_prompt_id = form_prompt_id
        self.current_status = current_status
        self.execution_id = execution_id
        self.prompt_node_id = prompt_node_id
        self.loop_iteration_path = [*loop_iteration_path]
        self.existing_temporal_activity_id = existing_temporal_activity_id
        self.incoming_temporal_activity_id = incoming_temporal_activity_id
        super().__init__(
            f"Form prompt {form_prompt_id} already exists with status '{current_status.value}' "
            "and can no longer be reused"
        )


class FormDefinitionError(FormError, SafeValueError):
    """Raised when a form definition is invalid. Carries structured per-field errors.

    Subclasses ValueError so that, when raised from a pydantic validator, it is wrapped
    in a ValidationError instead of escaping model parsing. Request models such as
    ``WorkflowUpdate`` rely on that to fall back to the raw dict and report invalid
    defaults as validation findings rather than failing with a 500.
    """

    def __init__(self, errors: list[FormFieldError], form_id: str | None = None) -> None:
        """Initialize with field-level errors.

        Args:
            errors: List of per-field definition errors
            form_id: Optional form/node identifier for context

        """
        self.errors = errors
        self.form_id = form_id
        error_summary = f"{len(errors)} invalid field definition(s)"
        if form_id:
            error_summary = f"{form_id}: {error_summary}"
        super().__init__(error_summary)


@fastapi_exception(handler="syntara.forms.error_handlers.form_data_validation_error_handler")
class FormDataValidationError(FormError):
    """Raised when submitted form data fails validation. Carries structured per-field errors."""

    def __init__(self, errors: list[FormFieldError], form_id: str | None = None) -> None:
        """Initialize with field-level errors.

        Args:
            errors: List of field validation errors
            form_id: Optional form/node identifier for context

        """
        self.errors = errors
        self.form_id = form_id
        error_summary = f"{len(errors)} validation error(s)"
        if form_id:
            error_summary = f"{form_id}: {error_summary}"
        super().__init__(error_summary)


@fastapi_exception(handler="syntara.forms.error_handlers.invalid_responder_reference_handler")
class InvalidResponderReferenceError(FormError):
    """Raised when a responder user or group ID does not exist."""

    def __init__(self, entity_type: str, entity_id: UUID) -> None:
        """Initialize exception with entity type and ID.

        Args:
            entity_type: "user" or "group"
            entity_id: The invalid UUID reference

        """
        self.entity_type = entity_type
        self.entity_id = entity_id
        super().__init__(f"Invalid {entity_type} reference: {entity_id} does not exist")

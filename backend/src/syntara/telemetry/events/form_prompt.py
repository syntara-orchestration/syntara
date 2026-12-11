"""Form prompt telemetry event models.

Defines Segment events for form prompt lifecycle activity.
"""

from sqlmodel import Field

from syntara.telemetry.events.base import BaseTelemetryEvent

_WORKFLOW_EXECUTION_ID_DESC = "Workflow execution identifier (UUID v4)"
_PROMPT_NODE_ID_DESC = "Activity ID of the form prompt node in the workflow"


class FormPromptPresentedEvent(BaseTelemetryEvent):
    """Segment event emitted when a workflow presents a form prompt."""

    workflow_execution_id: str = Field(description=_WORKFLOW_EXECUTION_ID_DESC)
    prompt_node_id: str = Field(description=_PROMPT_NODE_ID_DESC)
    field_count: int = Field(ge=0, description="Number of fields in the presented form")


class FormPromptTimedOutEvent(BaseTelemetryEvent):
    """Segment event emitted when a form prompt response window expires."""

    workflow_execution_id: str = Field(description=_WORKFLOW_EXECUTION_ID_DESC)
    prompt_node_id: str = Field(description=_PROMPT_NODE_ID_DESC)
    field_count: int = Field(ge=0, description="Number of fields in the expired form")
    wait_time_ms: int = Field(ge=0, description="Milliseconds between prompt creation and expiry")


class FormPromptAccessDeniedEvent(BaseTelemetryEvent):
    """Segment event emitted when a submission fails the prompt's responder restriction."""

    workflow_execution_id: str = Field(description=_WORKFLOW_EXECUTION_ID_DESC)
    prompt_node_id: str = Field(description=_PROMPT_NODE_ID_DESC)
    action: str = Field(description="Denied form prompt action")


class FormPromptSubmittedEvent(BaseTelemetryEvent):
    """Segment event emitted when a form prompt is submitted.

    Event name: ``form_prompt_submitted``
    """

    workflow_execution_id: str = Field(description=_WORKFLOW_EXECUTION_ID_DESC)
    prompt_node_id: str = Field(description=_PROMPT_NODE_ID_DESC)
    wait_time_ms: int = Field(ge=0, description="Milliseconds between prompt creation and submission")
    field_count: int = Field(ge=0, description="Number of fields in the submitted form")
    outcome: str = Field(description="Outcome value sent to workflow (e.g., 'submitted')")

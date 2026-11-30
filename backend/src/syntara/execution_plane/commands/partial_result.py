"""Non-terminal partial-result commands from the Execution Plane."""

from typing import Annotated, ClassVar
from uuid import UUID

from execution_plane_client.commands.base import CommandPayload
from execution_plane_client.models.runtime_context import RuntimeContext
from execution_plane_client.protocol import validate_json
from pydantic import Field, StrictBool, StrictInt, StrictStr, field_validator

MAX_PARTIAL_RESULT_DATA_FIELDS = 32
MAX_PARTIAL_RESULT_DATA_BYTES = 16_384


class PartialResult(CommandPayload):
    """A complete snapshot of an in-progress Execution Plane activity."""

    command_type: ClassVar[str] = "work.execute.partial_result"
    command_revision: ClassVar[int] = 1

    work_item_id: UUID = Field(description="ActivityExecution.id supplied when work was dispatched.")
    attempt_generation: Annotated[StrictInt, Field(gt=0)] = Field(
        description="Execution Plane claim generation used to reject stale invocation updates."
    )
    invocation_id: Annotated[StrictStr, Field(min_length=1, max_length=255)] = Field(
        description="SDK invocation identity for this execution attempt."
    )
    sequence: Annotated[StrictInt, Field(gt=0)] = Field(description="Increasing sequence within this invocation.")
    is_last: StrictBool = Field(description="Whether this is the final partial snapshot for this attempt.")
    data: dict[str, object] = Field(
        max_length=MAX_PARTIAL_RESULT_DATA_FIELDS,
        repr=False,
        description="Complete partial output snapshot.",
    )
    runtime_context: RuntimeContext = Field(
        default_factory=dict,
        repr=False,
        description="Optional Syntara execution context used to correlate loop-iteration activities.",
    )

    @field_validator("data", mode="before")
    @classmethod
    def validate_data(cls, value: object) -> object:
        """Bound snapshots to the contract size accepted by the Execution Plane."""
        if not isinstance(value, dict):
            message = "Partial result data must be an object"
            raise TypeError(message)
        if len(value) > MAX_PARTIAL_RESULT_DATA_FIELDS:
            message = "Partial result data cannot contain more than 32 top-level fields"
            raise ValueError(message)
        return validate_json(value, max_bytes=MAX_PARTIAL_RESULT_DATA_BYTES)

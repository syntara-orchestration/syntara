"""Form field models — pydantic models with no runtime imports beyond core."""

from __future__ import annotations

from datetime import date as calendar_date
from typing import Annotated, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Discriminator, Field, ValidationInfo, field_validator, model_validator

from syntara.core.constants import FieldLimits
from syntara.core.exceptions import SafeValueError

FIELD_NAME_PATTERN = r"^[a-zA-Z_][a-zA-Z0-9_]*$"


class FormFieldBase(BaseModel):
    """Base class for all form field types."""

    model_config = ConfigDict(extra="forbid")

    value_name: str = Field(pattern=FIELD_NAME_PATTERN, max_length=64)
    label: str = Field(min_length=1, max_length=200)
    help_text: str | None = None
    required: bool = False


class TextField(FormFieldBase):
    """Text field. The backend preserves `display` but does not interpret it."""

    type: Literal["text"]
    placeholder: str | None = None
    display: Literal["single_line", "multi_line", "masked"] = "single_line"
    default: str | None = None


class EmailField(FormFieldBase):
    """Email field."""

    type: Literal["email"]
    placeholder: str | None = None
    default: str | None = None


class NumberField(FormFieldBase):
    """Numeric field supporting int or float."""

    type: Literal["number"]
    placeholder: str | None = None
    default: float | int | None = None


class CheckboxField(FormFieldBase):
    """Boolean checkbox field."""

    type: Literal["checkbox"]
    default: bool = False
    required: bool = Field(
        default=False,
        description=(
            "When true the checkbox must be checked to submit, for example "
            "a terms of service or acknowledgment. An unchecked required "
            "checkbox fails with error code 'must_be_checked'."
        ),
    )


# The components a date field can collect, in the order they are reported.
DATE_COMPONENTS = ("date", "time", "timezone")
SUPPORTED_DATE_COMPONENTS = (
    ("date",),
    ("time", "timezone"),
    ("date", "time", "timezone"),
)


# Used both for a field's `default` and for the expected submitted response.
# Which components must be present is decided by the owning DateField, not here:
# every component is independently optional on this model.
class DateValue(BaseModel):
    """The date, time, and timezone components of a date field value."""

    model_config = ConfigDict(extra="forbid")

    date: str | None = Field(
        default=None,
        pattern=r"^\d{4}-\d{2}-\d{2}$",
        description="ISO 8601 calendar date in YYYY-MM-DD format.",
    )
    time: str | None = Field(
        default=None,
        pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$",
        description="24-hour time in HH:MM format.",
    )
    timezone: str | None = Field(
        default=None,
        max_length=FieldLimits.FORM_TIMEZONE_MAX_LENGTH,
        description="IANA timezone name, such as America/New_York.",
    )

    @field_validator("date")
    @classmethod
    def _validate_date(cls, value: str | None) -> str | None:
        """Reject well-shaped strings that are not real calendar dates.

        The field pattern only proves YYYY-MM-DD shape, so '2026-02-30' and
        '2026-13-01' reach this validator intact.
        """
        if value is None:
            return None

        try:
            calendar_date.fromisoformat(value)
        except ValueError:
            msg = f"Invalid date: '{value}'. Use a valid ISO 8601 date in YYYY-MM-DD format."
            raise SafeValueError(msg) from None
        return value

    @field_validator("timezone")
    @classmethod
    def _validate_timezone(cls, value: str | None) -> str | None:
        """Require a recognized IANA timezone name when one is supplied."""
        if value is None:
            return None

        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            msg = f"Invalid timezone: '{value}'. Use a valid IANA timezone name, such as 'America/New_York'."
            raise SafeValueError(msg) from None
        return value

    def supplied_components(self) -> tuple[str, ...]:
        """Return the component names carrying a value, in DATE_COMPONENTS order."""
        return tuple(name for name in DATE_COMPONENTS if getattr(self, name) is not None)


# The three include_* toggles decide which components the form asks for. The
# supported selections are a date; a time with a timezone; or all three. Every
# included component is mandatory once the responder answers the field.
# Whether the field may be skipped entirely is the inherited `required` flag,
# exactly as for every other field type.
class DateField(FormFieldBase):
    """Date field collecting a valid combination of date, time, and timezone."""

    type: Literal["date"]
    include_date: bool = Field(
        default=True,
        description="Collect a calendar date, either alone or with time and timezone.",
    )
    include_time: bool = Field(
        default=False,
        description="Collect a 24-hour time in HH:MM format. A timezone is required; a date may also be collected.",
    )
    include_timezone: bool = Field(
        default=False,
        description="Collect an IANA timezone name with a time; a date may also be collected.",
    )
    default: DateValue | None = Field(
        default=None,
        description=(
            "Default value used when the responder submits nothing. Must supply exactly the included components."
        ),
    )

    def included_components(self) -> tuple[str, ...]:
        """Return the component names this field collects, in DATE_COMPONENTS order."""
        return tuple(
            name
            for name, included in (
                ("date", self.include_date),
                ("time", self.include_time),
                ("timezone", self.include_timezone),
            )
            if included
        )

    @model_validator(mode="after")
    def _check_included_components(self) -> DateField:
        """Allow only component combinations with RFC 3339 normalized values."""
        components = self.included_components()
        if not components:
            msg = (
                f"Field '{self.value_name}': at least one of include_date, "
                "include_time, or include_timezone must be true"
            )
            raise SafeValueError(msg)
        if components not in SUPPORTED_DATE_COMPONENTS:
            msg = (
                f"Field '{self.value_name}': unsupported combination of date components. "
                "Choose a date; a time with a timezone; or a date, time, and timezone."
            )
            raise SafeValueError(msg)
        return self

    @model_validator(mode="after")
    def _check_default_covers_components(self) -> DateField:
        """Require a default to supply exactly the components the field collects."""
        if self.default is None:
            return self

        included = set(self.included_components())
        supplied = set(self.default.supplied_components())

        if missing := sorted(included - supplied):
            msg = f"Field '{self.value_name}': default is missing {', '.join(missing)}"
            raise SafeValueError(msg)

        if extra := sorted(supplied - included):
            msg = f"Field '{self.value_name}': default supplies {', '.join(extra)}, which this field does not collect"
            raise SafeValueError(msg)
        return self


class StaticOption(BaseModel):
    """A single static option for dropdown or multi-select."""

    model_config = ConfigDict(extra="forbid")

    display_label: str = Field(min_length=1, max_length=200)
    value: str


class StaticOptions(BaseModel):
    """Static option list for dropdown or multi-select."""

    model_config = ConfigDict(extra="forbid")

    source: Literal["static"]
    values: list[StaticOption] = Field(min_length=1, max_length=FieldLimits.FORM_OPTIONS_MAX_LENGTH)

    @model_validator(mode="after")
    def _unique_values(self) -> StaticOptions:
        """Ensure each authored option value selects exactly one option."""
        values = [option.value for option in self.values]
        duplicates = {value for value in values if values.count(value) > 1}
        if duplicates:
            msg = f"Duplicate option values are not allowed: {', '.join(sorted(duplicates))}"
            raise SafeValueError(msg)
        return self


class DynamicOptions(BaseModel):
    """Dynamic option list resolved from a non-empty array of upstream objects.

    Each object must contain a string label and scalar value at the required
    ``label_key`` and ``value_key``.
    """

    model_config = ConfigDict(extra="forbid")

    source: Literal["dynamic"]
    expression: str = Field(
        description=(
            "Template expression resolving to a non-empty array of objects. Each object must contain a string label "
            "and scalar value at the required 'label_key' and 'value_key'."
        )
    )
    label_key: str = Field(
        min_length=1,
        description="Required object key containing the option label.",
    )
    value_key: str = Field(
        min_length=1,
        description="Required object key containing the typed option value.",
    )


class ResolvedOption(BaseModel):
    """An option materialized from upstream output while preserving its scalar type.

    Python set membership considers ``1``, ``1.0``, and ``True`` equal. That
    behavior is used by the backend's de-duplication and membership checks.
    Static options remain strings because they are authored by a user.
    """

    model_config = ConfigDict(extra="forbid")

    display_label: str = Field(min_length=1, max_length=200)
    value: str | int | float | bool


class ResolvedOptions(BaseModel):
    """Dynamic options materialized into a concrete list at prompt creation.

    Produced only by the workflow engine, never authored. A form prompt is
    persisted with this shape so the responder view and submission membership
    validation operate on the same snapshot.
    """

    model_config = ConfigDict(extra="forbid")

    source: Literal["dynamic_resolved"]
    values: list[ResolvedOption] = Field(min_length=1, max_length=FieldLimits.FORM_OPTIONS_MAX_LENGTH)


OptionsSource = Annotated[StaticOptions | DynamicOptions | ResolvedOptions, Discriminator("source")]


class DropdownField(FormFieldBase):
    """Dropdown field."""

    type: Literal["dropdown"]
    placeholder: str | None = None
    options: OptionsSource
    default: str | int | float | bool | None = None

    @field_validator("default")
    @classmethod
    def _default_in_option_list(
        cls,
        default: str | float | bool | None,  # noqa: FBT001
        info: ValidationInfo,
    ) -> str | int | float | bool | None:
        """Require a static or resolved default to occur in this field's options."""
        options = info.data.get("options")
        if default is None or not isinstance(options, (StaticOptions, ResolvedOptions)):
            return default

        valid_values = {option.value for option in options.values}
        if default not in valid_values:
            value_name = info.data.get("value_name", "<unnamed>")
            msg = f"Field '{value_name}': default value '{default}' is not in the option list"
            raise SafeValueError(msg)
        return default


class MultiSelectField(FormFieldBase):
    """Multi-select field."""

    type: Literal["multi_select"]
    placeholder: str | None = None
    options: OptionsSource
    default: list[str | int | float | bool] | None = None

    @field_validator("default")
    @classmethod
    def _defaults_in_option_list(
        cls,
        defaults: list[str | int | float | bool] | None,
        info: ValidationInfo,
    ) -> list[str | int | float | bool] | None:
        """Require multi-select defaults to occur in static or resolved options."""
        options = info.data.get("options")
        if defaults is None or not isinstance(options, (StaticOptions, ResolvedOptions)):
            return defaults

        valid_values = {option.value for option in options.values}
        value_name = info.data.get("value_name", "<unnamed>")
        _check_multi_select_defaults(value_name, defaults, valid_values)
        return defaults


CommonFormField = TextField | EmailField | NumberField | CheckboxField | DateField

FormField = Annotated[CommonFormField | DropdownField | MultiSelectField, Discriminator("type")]

# Discriminator values for FormField and OptionsSource unions.
# Used by validators to normalize Pydantic error paths by stripping union tags.
FORM_FIELD_TYPES = frozenset({"text", "email", "number", "checkbox", "date", "dropdown", "multi_select"})
OPTIONS_SOURCES = frozenset({"static", "dynamic", "dynamic_resolved"})


def _check_multi_select_defaults(
    value_name: str,
    defaults: list[str | int | float | bool],
    valid_values: set[str | int | float | bool],
) -> None:
    """Check multi-select defaults are drawn from the option list.

    Raises:
        SafeValueError: If any default is absent from the options

    """
    invalid_defaults = [v for v in defaults if v not in valid_values]
    if invalid_defaults:
        msg = f"Field '{value_name}': default values {invalid_defaults} are not in the option list"
        raise SafeValueError(msg)


class FormDefinition(BaseModel):
    """Complete form definition with fields and metadata."""

    model_config = ConfigDict(extra="forbid")

    fields: list[FormField] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def _unique_names(self) -> FormDefinition:
        """Ensure all field names are unique."""
        names = [field.value_name for field in self.fields]
        duplicates = {name for name in names if names.count(name) > 1}
        if duplicates:
            msg = f"Duplicate field names are not allowed: {', '.join(sorted(duplicates))}"
            raise SafeValueError(msg)
        return self


AuthoredOptionsSource = Annotated[StaticOptions | DynamicOptions, Discriminator("source")]
"""Option sources a user may author on a form prompt. Excludes engine-produced snapshots."""


class FormTriggerDropdownField(DropdownField):
    """Dropdown field on a form trigger. Static options only."""

    options: StaticOptions


class FormTriggerMultiSelectField(MultiSelectField):
    """Multi-select field on a form trigger. Static options only."""

    options: StaticOptions


class FormPromptDropdownField(DropdownField):
    """Dropdown field on a form prompt. Static or dynamic options; not engine-resolved."""

    options: AuthoredOptionsSource


class FormPromptMultiSelectField(MultiSelectField):
    """Multi-select field on a form prompt. Static or dynamic options; not engine-resolved."""

    options: AuthoredOptionsSource


FormTriggerField = Annotated[
    CommonFormField | FormTriggerDropdownField | FormTriggerMultiSelectField,
    Discriminator("type"),
]

FormPromptField = Annotated[
    CommonFormField | FormPromptDropdownField | FormPromptMultiSelectField,
    Discriminator("type"),
]


# Override the runtime field union with authored unions; list invariance requires these assignment ignores.
class FormTriggerDefinition(FormDefinition):
    """Authored form definition for a form trigger; options must be static."""

    fields: list[FormTriggerField] = Field(min_length=1, max_length=100)  # type: ignore[assignment]


class FormPromptDefinition(FormDefinition):
    """Authored form definition for a form prompt; resolved snapshots are engine-only."""

    fields: list[FormPromptField] = Field(min_length=1, max_length=100)  # type: ignore[assignment]

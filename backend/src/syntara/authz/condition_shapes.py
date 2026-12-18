"""Shape rules for policy statement label conditions."""

#: Condition keys whose value must be an object of strings, whatever the
#: statement's actions. The evaluator compares these values against labels,
#: which are objects of strings.
LABEL_CONDITION_KEYS: tuple[str, ...] = (
    "user_labels",
    "user_labels_not",
    "resource_labels",
    "resource_labels_not",
)


def is_label_mapping(value: object) -> bool:
    """Whether a condition value can be compared against labels: an object of strings."""
    return isinstance(value, dict) and all(
        isinstance(label_key, str) and isinstance(label_value, str) for label_key, label_value in value.items()
    )


def validate_condition_shapes(conditions: object) -> str | None:
    """Return an error string when conditions or a label condition value has an unusable shape.

    Applies to every statement, whatever its actions: a value of another shape
    cannot be evaluated against labels, so it is refused when a policy is
    created or updated.  Conditions that are not an object at all are refused
    too: the evaluator fails such a statement closed, so creating one could
    only ever produce a statement that never grants.
    """
    if not conditions:
        return None
    if not isinstance(conditions, dict):
        return "Conditions must be an object"
    for key in LABEL_CONDITION_KEYS:
        value = conditions.get(key)
        if value is None:
            continue
        if not is_label_mapping(value):
            return f"Condition '{key}' must be an object of strings"
    return None

from enum import Enum


class WorkflowDefinitionSchemaVersion(str, Enum):
    VALUE_0 = "2.0.0"
    VALUE_1 = "2.1.0"

    def __str__(self) -> str:
        return str(self.value)

"""Workflow definition schema models for v2 workflows.

This module provides the Pydantic model for workflow definitions that conform to
the Syntara Workflow Engine v2 schema.
"""

from typing import Annotated, Any, Literal

from pydantic import Discriminator, Field, field_validator, model_validator
from sqlmodel import SQLModel

from syntara.core.constants import JsonbLimits
from syntara.workflow_core.models import (
    AAPJobTemplateExecutorParameters,
    AAPWorkflowJobTemplateExecutorParameters,
    AgenticExecutorParameters,
    APIExecutorParameters,
    ApprovalNodeParameters,
    BashScriptExecutorParameters,
    ConditionNodeParameters,
    ConvergeNodeParameters,
    DoWhileLoopParameters,
    ForEachLoopParameters,
    FormPromptNodeParameters,
    InternalActivityExecutorParameters,
    NodeSettingsBase,
    NodeSettingsCof,
    NodeSettingsCofDisabled,
    NodeSettingsFull,
    NodeSettingsNoRetry,
    PythonScriptExecutorParameters,
    SubWorkflowExecutorParameters,
    SwitchNodeParameters,
    WaitNodeParameters,
)


class NodePosition(SQLModel):
    """UI position hint for a workflow node."""

    x: float
    y: float


class WorkflowNodeBase(SQLModel):
    """Base properties shared by all workflow node types."""

    model_config = {"extra": "allow"}

    id: str = Field(
        ...,
        pattern=r"^[a-zA-Z_][a-zA-Z0-9_]*$",
        description="Unique identifier for the node within the workflow",
    )
    name: str | None = Field(None, min_length=1, description="Human-readable name for the node")
    description: str | None = Field(None, min_length=1, description="Human-readable description of the node purpose")
    outputs: dict[str, str] | None = Field(None, description="Output extraction mapping")
    position: NodePosition | None = Field(None, description="Optional UI position hint")


class AAPJobTemplateNode(WorkflowNodeBase):
    """Ansible Automation Platform job template executor node."""

    type: Literal["aap_job_template"]
    parameters: AAPJobTemplateExecutorParameters
    settings: NodeSettingsFull | None = None


class AAPWorkflowJobTemplateNode(WorkflowNodeBase):
    """Ansible Automation Platform workflow job template executor node."""

    type: Literal["aap_workflow_job_template"]
    parameters: AAPWorkflowJobTemplateExecutorParameters
    settings: NodeSettingsFull | None = None


class HTTPRequestNode(WorkflowNodeBase):
    """HTTP request executor node."""

    type: Literal["http_request"]
    parameters: APIExecutorParameters
    settings: NodeSettingsFull | None = None


class InternalActivityNode(WorkflowNodeBase):
    """Built-in system operation executor node."""

    type: Literal["internal_activity"]
    parameters: InternalActivityExecutorParameters
    settings: NodeSettingsFull | None = None


class AgenticNode(WorkflowNodeBase):
    """Agentic executor node."""

    type: Literal["agentic"]
    parameters: AgenticExecutorParameters
    settings: NodeSettingsNoRetry | None = None


class PythonScriptNode(WorkflowNodeBase):
    """Python script executor node."""

    type: Literal["script_python"]
    parameters: PythonScriptExecutorParameters
    settings: NodeSettingsNoRetry | None = None


class BashScriptNode(WorkflowNodeBase):
    """Bash script executor node."""

    type: Literal["script_bash"]
    parameters: BashScriptExecutorParameters
    settings: NodeSettingsNoRetry | None = None


class ApprovalNode(WorkflowNodeBase):
    """Approval gate node."""

    type: Literal["approval"]
    parameters: ApprovalNodeParameters
    settings: NodeSettingsNoRetry | None = None


class FormPromptNode(WorkflowNodeBase):
    """Form prompt node — pauses execution to collect structured user input."""

    type: Literal["form_prompt"]
    parameters: FormPromptNodeParameters
    settings: NodeSettingsCofDisabled | None = None


class SubWorkflowNode(WorkflowNodeBase):
    """Sub-workflow executor node.

    Invokes another published workflow in reference mode and waits for its completion.
    The parent workflow can access child workflow outputs via template expressions.
    """

    type: Literal["sub_workflow"]
    parameters: SubWorkflowExecutorParameters
    settings: NodeSettingsNoRetry | None = None


class ConditionNode(WorkflowNodeBase):
    """Binary conditional branching node."""

    type: Literal["condition"]
    parameters: ConditionNodeParameters
    settings: NodeSettingsBase | None = None


class SwitchNode(WorkflowNodeBase):
    """Multi-case branching control node."""

    type: Literal["switch"]
    parameters: SwitchNodeParameters
    settings: NodeSettingsBase | None = None


class LoopNode(WorkflowNodeBase):
    """Loop (for_each/do_while) control node."""

    type: Literal["loop"]
    parameters: Annotated[ForEachLoopParameters | DoWhileLoopParameters, Field(discriminator="type")]
    settings: NodeSettingsCof | None = None


class ConvergeNode(WorkflowNodeBase):
    """Convergence/synchronization control node."""

    type: Literal["converge"]
    parameters: ConvergeNodeParameters
    settings: NodeSettingsCof | None = None


class WaitNode(WorkflowNodeBase):
    """Wait (delay) control node."""

    type: Literal["wait"]
    parameters: WaitNodeParameters
    settings: NodeSettingsCofDisabled | None = None


_AllNodeTypes = (
    AAPJobTemplateNode
    | AAPWorkflowJobTemplateNode
    | HTTPRequestNode
    | InternalActivityNode
    | AgenticNode
    | PythonScriptNode
    | BashScriptNode
    | ApprovalNode
    | FormPromptNode
    | SubWorkflowNode
    | ConditionNode
    | SwitchNode
    | LoopNode
    | ConvergeNode
    | WaitNode
)

WorkflowNode = Annotated[_AllNodeTypes, Discriminator("type")]


class WorkflowDefinition(SQLModel):
    """JSON Schema for graph-based workflow definitions in the Syntara Workflow Engine v2.

    Attributes:
        schema_version: Schema version that this workflow definition conforms to
        name: Workflow name
        description: Human-readable description of the workflow's purpose
        triggers: Trigger nodes that define how the workflow is initiated
        nodes: Execution and control nodes in the workflow graph
        edges: Directed edges connecting triggers and nodes in the workflow graph

    """

    model_config = {"extra": "forbid"}

    schema_version: Literal["2.0.0", "2.1.0"] = Field(
        ...,
        description="Schema version that this workflow definition conforms to",
    )
    name: str = Field(
        ...,
        min_length=1,
        max_length=255,
        description="Workflow name",
    )
    description: str | None = Field(
        None,
        min_length=1,
        max_length=1000,
        description="Human-readable description of the workflow's purpose",
    )

    @field_validator("description", mode="before")
    @classmethod
    def _empty_description_to_none(cls, v: str | None) -> str | None:
        if v == "":
            return None
        return v

    triggers: list[dict[str, Any]] = Field(
        ...,
        min_length=1,
        description="Trigger nodes that define how the workflow is initiated. "
        "Must contain at least one trigger. "
        "Trigger nodes must be graph entry points (no incoming edges) — "
        "enforced by application-level validation.",
    )
    nodes: list[WorkflowNode] = Field(
        ...,
        max_length=JsonbLimits.MAX_WORKFLOW_NODES,
        description="Execution and control nodes in the workflow graph",
    )
    edges: list[dict[str, Any]] = Field(
        ...,
        max_length=JsonbLimits.MAX_WORKFLOW_EDGES,
        description="List of directed edges connecting triggers and nodes in the workflow graph",
    )

    @model_validator(mode="after")
    def _validate_script_node_schema_version(self) -> "WorkflowDefinition":
        """Reject split script nodes in legacy 2.0.0 definitions."""
        if self.schema_version != "2.0.0":
            return self

        script_node_types = {node.type for node in self.nodes if node.type in {"script_python", "script_bash"}}
        if script_node_types:
            message = (
                f"Node types {sorted(script_node_types)} require schema_version=2.1.0; current schema_version=2.0.0."
            )
            raise ValueError(message)

        return self

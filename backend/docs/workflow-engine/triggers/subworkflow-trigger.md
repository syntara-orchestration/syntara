# Subworkflow Trigger

A Subworkflow Trigger is a workflow entry point that marks a workflow as eligible to be invoked as
a sub-workflow in Reference Mode. Unlike manual, form, webhook, or scheduled triggers, it is not
started by a user or an external request: a parent workflow's
[Sub-workflow node](../sub-workflow.md) invokes it. The trigger declares the input the child accepts
and the public output the child exposes to parents.

For the shared trigger architecture — output mapping, namespace registration, and how a workflow
selects a trigger activity from its node type — see [Trigger System Overview](overview.md).

## System Architecture

A Subworkflow Trigger marks eligibility and defines a contract; it performs no external I/O and
starts no request of its own.

- **Eligibility:** When a workflow's published version contains a Subworkflow Trigger, that workflow
  can be referenced by a parent Sub-workflow node. A published workflow without one is not eligible
  for Reference-Mode invocation. (Embed Mode composes a published workflow's nodes at design time and
  does not use this trigger; see [Invocation Modes](../sub-workflow.md#invocation-modes).)
- **Invocation path:** A parent Sub-workflow node selects the child, selects one of the child's
  Subworkflow Triggers, and supplies the inputs. The child then runs as its own execution, entering
  through the selected trigger. There is no dedicated submission endpoint, table, or service for the
  trigger itself.
- **Pass-through activity:** Like other trigger activities, the Subworkflow Trigger receives
  validated input and applies output mapping. Its activity result is the invocation input passed
  through for downstream nodes; it performs no validation or side effects of its own.

## Trigger Configuration

The trigger's parameters define the child's invocation contract:

- **`input_schema`** — a JSON Schema describing the inputs the workflow accepts when invoked as a
  sub-workflow.
- **`output_schema`** — a JSON Schema describing the public outputs exposed to parent workflows.
  This provides encapsulation: parents see only the declared fields, not the internal child step
  structure.
- **`output_mapping`** — maps the dotted paths declared in `output_schema` to template expressions
  that resolve to values produced by child steps, for example `release.url` →
  `${publish.stdout_json.url}`.

## Input Contract

`input_schema` is the contract for the data a parent supplies. When a parent Sub-workflow node
invokes the child, the values it provides through the node's `input_mapping` are validated against
`input_schema` before the child execution starts. An invocation whose input does not satisfy the
schema fails as an eligibility or validation error rather than starting the child. See
[Input Mapping and Output Consumption](../sub-workflow.md#input-mapping-and-output-consumption) for
the parent side.

## Declared Output Contract

`output_schema` and `output_mapping` together define what the child exposes to parents.
`output_schema` declares the shape of the public output, and `output_mapping` fills those declared
paths from values produced by the child's internal steps. Only mapped, declared fields are returned
to the parent; a workflow can change its internal steps without changing what parents consume, as
long as the declared contract still resolves.

This declared public `output_mapping` is distinct from the generic trigger-activity output mapping.
The trigger activity's own output mapping, like any trigger, reshapes the trigger's pass-through
result at the start of the child execution. The Subworkflow Trigger's `output_mapping` parameter is
the separate, child-facing contract: it is evaluated against the **completed** child's step results
to build the declared public outputs returned to the parent.

## Invocation-schema API

The published invocation contract is available to clients and to the builder through the workflow
API, so a parent can discover a child's input and declared output schemas without reading the
child's definition. The invocation-schema endpoint
(`GET /api/v1/workflows/{workflow_id}/invocation_schema`) returns the Subworkflow Trigger schemas
from the workflow's latest published version, and a pre-publish check
(`POST /api/v1/workflows/{workflow_id}/check_subworkflow_output_contract_changes`) reports output
contract changes before a new version is published. Request and response details, fields, and
examples are covered by the generated API reference and are not duplicated here.

## Eligibility and Validation Requirements

A workflow is eligible to be invoked through a Subworkflow Trigger when:

- it has a **published version** — drafts are never invoked; and
- that published version contains a **Subworkflow Trigger**. A published workflow without one is
  reported as not eligible, with an empty trigger list.

At invocation, the parent's selected `trigger_node_id` must resolve to a node that exists in the
published version and is a Subworkflow Trigger, and the supplied input must validate against the
trigger's `input_schema`.

## Trigger-specific Restrictions

Because parents depend on the declared output contract, changing it can break them. The pre-publish
contract-changes check compares a candidate output schema against the currently published one and
classifies each change:

- **Breaking:** removing a declared output, changing an output's type or validation constraint, and
  making an existing output newly required. Removing a trigger is breaking because it removes that
  trigger's declared outputs. Adding a new **required** output is breaking, except when the trigger
  had no previously published output contract (a first declaration).
- **Non-breaking:** adding a new **optional** output, and making a previously required output
  optional.

Changes that only alter an output's **source mapping** — the expression behind a declared path,
without changing the declared schema — are not output-contract changes and are not flagged. The
same-Project restriction on which workflows may reference a child is enforced on the
[Sub-workflow node](../sub-workflow.md#v1-restrictions).

## Authorization

Reading a workflow's invocation schema requires read access to that workflow. The runtime permission
to actually invoke a child — `execution:run` in the child's Project — is enforced when the parent
Sub-workflow node runs, not by the trigger. See
[Sub-workflow Node Authorization](../sub-workflow.md#authorization) for the runtime check, initiating
identity, and failure behaviour.

## Related Documentation

- [Sub-workflow Node](../sub-workflow.md) — the parent-side node that invokes this trigger, including
  runtime authorization and failure behaviour
- [Trigger System Overview](overview.md) — shared trigger behaviour, output flow, and multi-trigger
  resolution
- [Form Trigger](form-trigger.md) — a user-initiated trigger with its own declared contract
- [Workflow Definition Guide](../workflow-definition-guide.md) — complete guide to defining V2
  workflows

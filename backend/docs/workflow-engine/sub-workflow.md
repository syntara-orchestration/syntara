# Sub-workflow Node

A Sub-workflow node runs or composes another workflow as part of the current workflow. The workflow
that contains the node is the **parent**, and the workflow it draws on is the **child**. The parent
passes inputs to the child and consumes the child's declared outputs.

Sub-workflows support two distinct modes, described below. This document covers the Sub-workflow
node's runtime behaviour, which is **Reference Mode**; the child's entry point is the
[Subworkflow Trigger](triggers/subworkflow-trigger.md). For the shared node dispatch and data-flow
model, see [Workflow Engine Architecture](workflow-engine-overview.md).

## Invocation Modes

- **Reference Mode** — a `sub_workflow` node that, at run time, invokes a separately published
  child workflow as its own execution and waits for it to finish. The parent references the child
  by ID and selects one of the child's Subworkflow Triggers; the child runs with its own execution
  record and returns only its declared outputs. The rest of this document describes Reference Mode.
- **Embed Mode** — a design-time composition performed in the builder. Embedding copies a published
  workflow's nodes into the parent definition, assigns each copied node a fresh ID, and rewrites the
  copied nodes' template references to the new IDs. The source workflow's trigger steps are excluded,
  so no new execution entry point is introduced, and the copied steps then run as the parent's own
  nodes. Embed does not require the source to expose a Subworkflow Trigger and creates no separate
  child execution. The child-invocation authorization described below applies to Reference Mode, not
  to the embedding operation itself, which creates no separate child execution. Embedded steps run as
  the parent's own nodes and remain subject to the normal execution and resource authorization that
  applies to any node; if an embedded graph includes a Reference Mode Sub-workflow node, that node
  performs the child-invocation check when the parent runs it.

## Node Configuration

A Sub-workflow node selects a child workflow and one of the Subworkflow Triggers that child exposes,
and maps inputs into it:

- **`workflow_id`** — the child workflow to invoke. The child must live in the **same Project** as
  the parent, and the **latest published version** is resolved on each run.
- **`trigger_node_id`** — the graph node ID of the Subworkflow Trigger to invoke in the child. The
  parent selects which of the child's exposed Subworkflow Triggers to use, which determines the
  input and output contract that applies.
- **`input_mapping`** — maps the child's input field names to static values or template expressions
  such as `${step_id.field.path}`.

The Sub-workflow node does not define a retry policy; a failed invocation is not retried by node
settings. See [Node Settings](node-settings.md) for how timeout and retry settings are resolved for
other node types.

## Input Mapping and Output Consumption

`input_mapping` supplies the values the child receives. Each key is an input field declared on the
selected Subworkflow Trigger's input schema, and each value is either a literal or a template
expression resolved from the parent's own steps. The resolved mapping becomes the child execution's
input data and is validated against the trigger's input schema before the child starts.

When the child completes, downstream parent nodes read its **declared public outputs** directly
from the Sub-workflow step, addressing declared fields by their dotted path:

```text
${invoke_release.outputs.release.url}
${invoke_release.outputs.artifact_url}
```

where `invoke_release` is the Sub-workflow node's ID. Only the fields the child's Subworkflow
Trigger declares are exposed under `outputs`; internal child step names and structure are not. The
step result also carries child-execution metadata — `child_execution_id`, `child_workflow_id`,
`child_workflow_name`, `child_workflow_version`, and `child_status`.

These are the node result — the Sub-workflow step's declared `outputs` and child-execution metadata.
In-workflow expressions read this node result directly via `${node.outputs.<path>}`, as shown above.
The node result is carried through the activity output contract and surfaced in the execution's API
representation; those layers are distinct from the in-workflow expression namespace.

## Execution Lifecycle

A setup step runs before the child execution is created, and then the parent starts the child and
waits for it to finish:

```mermaid
sequenceDiagram
    participant P as Parent workflow
    participant S as Sub-workflow setup
    participant DB as PostgreSQL
    participant C as Child workflow

    P->>S: Invoke child (workflow_id, trigger_node_id, input_mapping)
    S->>DB: Resolve child's latest published version
    S->>S: Check same-Project restriction
    S->>S: Authorize execution:run on the child's Project
    S->>S: Check child is enabled and the trigger is valid
    S->>S: Validate input against the trigger's input schema
    S->>DB: Create child Execution record
    S-->>P: Child prepared
    P->>C: Start child execution and wait
    C-->>P: Terminal status and declared outputs
```

The child execution ID is derived deterministically from the parent execution and the invoking
node, so a retried setup attempt resumes the already-created child from the version pinned on its
record rather than creating a duplicate or re-resolving a newly republished version. Inside a
`for_each` loop, each iteration invokes a distinct child execution. The setup step itself is retried
a bounded number of times on transient failure; a failure classified as non-retryable is not
retried. Sub-workflow invocations may nest up to a fixed maximum depth, and an invocation that would
exceed it is rejected before a child is created. If the parent execution is cancelled, the running
child is sent a cancellation request.

## Authorization

Running a child workflow requires `execution:run` permission in the **child workflow's Project**,
exactly as starting that workflow directly would. The check is performed at invocation time, against
the propagated initiating identity, **before** the child execution record is created, and the
Project is resolved from the authoritative workflow record so a caller cannot direct the check at a
Project it does not control.

Because Reference Mode requires the child to be in the same Project as the parent, this is the same
Project-scoped `execution:run` grant that applies to the parent — invoking a child does not require
a second or cross-Project grant. The check is nonetheless evaluated independently for the child at
invocation time rather than inherited from the parent's start, so a run started by a principal who
may run the parent is still re-confirmed against the child.

Authorization fails closed. A missing or disabled initiating principal, or an explicit policy
denial, stops the invocation before any child execution is created, surfacing as a non-retryable
error. This is raised as a Temporal `ApplicationError` with the type string
`"SubWorkflowAuthorizationError"` and `non_retryable=True` — a Temporal error-type label, not a
dedicated Python exception class. Transient evaluator or database errors are **not** treated as
denials: they surface as retryable failures, so the setup step's bounded retries can re-run them
rather than a temporary outage silently granting or denying access. For the RBAC model, roles, and
how `execution:run` is granted, see [Authorization](../authorization.md).

## Authorization, Eligibility, and Output-contract Failures

A Sub-workflow invocation can fail in distinct ways, which the node reports separately:

- **Authorization failure** — the initiating principal is missing or disabled, or `execution:run`
  is denied for the child's Project. The invocation is refused before the child is created, with a
  generic message that does not disclose the child's details. Non-retryable.
- **Eligibility or restriction failure** — the child cannot be invoked as configured: it has no
  published version, it is disabled, the selected trigger does not exist or is not a Subworkflow
  Trigger, the child is not in the parent's Project, or the maximum nesting depth would be exceeded.
  These are configuration and restriction errors, reported distinctly from authorization, and are
  non-retryable until the configuration is changed.
- **Output-contract failure** — the child runs but does not produce a value required by its declared
  public output contract. The child execution fails, and the parent observes it as a failed child.

The child's terminal status maps to the Sub-workflow step as follows:

- **`completed`** — the step succeeds and the declared `outputs` are available to downstream nodes.
- **`completed_with_errors`** — the child finished with its own failures absorbed by its
  continue-on-failure steps; the Sub-workflow step is treated as **succeeded**.
- **`failed`** — the step fails with a non-retryable error that surfaces a failing child step and
  message.
- **`cancelled`** — the step is marked **cancelled** (not failed): it is not retried and is not
  stored as failed, continue-on-failure handling still applies, and a cancelled child does not cancel
  the whole parent run.

An authorization denial is refused before the child execution record is created; the other failures
above are reported on the Sub-workflow step. Whether a failed or cancelled step stops the parent
branch then follows the node's normal continue-on-failure handling, exactly as for any other node —
the Sub-workflow node introduces no stronger guarantee.

## V1 Restrictions

Reference Mode constrains which workflows a Sub-workflow node may invoke:

- The child workflow must be in the **same Project** as the parent.
- The child must have a **published version**; drafts cannot be invoked.
- That published version must expose the selected **Subworkflow Trigger**, and the
  `trigger_node_id` must resolve to a trigger of that type.
- The child must be **enabled**.
- Invocations may not exceed the maximum sub-workflow **nesting depth**.

## Related Documentation

- [Subworkflow Trigger](triggers/subworkflow-trigger.md) — the child's entry point, its input and
  declared output contracts, and the invocation-schema API
- [Workflow Engine Architecture](workflow-engine-overview.md) — the shared graph and dispatch engine
  this node runs within
- [Expression System](expression-system.md) — template syntax for `input_mapping` and for reading
  the node's declared `outputs`
- [Authorization](../authorization.md) — the RBAC model behind the `execution:run` check
- [Workflow Versioning, Publishing, and Portability](../workflow-versioning.md) — how a child's
  published version is produced

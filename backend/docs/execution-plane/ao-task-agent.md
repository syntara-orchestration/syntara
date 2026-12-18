# Containerized AO Task Agent

Every workflow-backed AO Task Agent invocation uses the container backend.
AO waits for file conversions, prepares the invocation
context, discovers the selected MCP tools, resolves the model configuration,
and sends the prepared prompt and tool schemas to one EP workload. The workload
keeps the decision loop in its container and requests each model turn or MCP
tool call from AO over the SDK's bidirectional Execute stream. The container
does not receive database, provider, or integration credentials and does not
connect directly to AO databases, model providers, or MCP servers.

The AO command handler checks the active agent invocation and its deterministic
EP work item before resolving either operation. It loads the configured model
and AO-discovered tools from the invocation context; it does not accept an
endpoint URL or tool definition supplied by the container as authority. EP
grants only `agent.model.turn` and `agent.mcp.call` to the AO Task Agent work
item. Other workload types receive no host operations.

AO persists the workload's final answer, tool trace, and provider token usage
through the existing invocation lifecycle, then sends the existing Temporal
success or failure callback. EP's generic completion callback acknowledges
AO Task Agent work without completing the workflow activity, avoiding a race
with that invocation finalization path. A timeout or an uncertain callback
fails the invocation; the first iteration does not resume an agent loop.

## Deployment requirements

Publish the updated `execution-plane-client` contract containing the
`agent.operation` command and host-operation grant fields, then install that
release in AO. The EP worker and AO Task Agent image also require
`syntara-plugin-contracts` 0.1.0a8, which contains the SDK callback protocol
and `syntara.container/v1alpha2` runtime ABI. Build and publish the
`ao-task-agent` Action image from the step-types repository. For a deployment,
configure AO with a customer-controlled image pinned by sha256 digest:

```text
RELATED_IMAGE_TASK_AGENT=<customer-registry>/ao-task-agent@sha256:<digest>
```

When this variable is unset, AO seeds and dispatches the packaged development
image. The seeder registers the configured image under the `ao-task-agent`
Action and the `syntara.ao-task-agent.ao-task-agent` step identity. The customer deployment
must configure the Execution Plane target and its egress policy. This workload
does not need direct network access: AO provider and MCP calls travel over the
host callback stream. Keep workload egress restricted to the cluster's normal
DNS allowance for this Action.

If AO starts without a client contract that supports `agent.operation`, startup
fails with a configuration error. This is intentional; the workload must not
start without an installed callback handler.

## Rolling back workflow workers

The Temporal patch marker keeps new worker code deterministic when it replays
histories created before the Execution Plane dispatch switch. It does not make
older worker code compatible with histories that were created after the switch
and scheduled the Execution Plane activity.

Before rolling back to a worker version that does not register that activity,
drain executions that used the new dispatch path. Keep the new workers available
until those executions have completed or been cancelled.

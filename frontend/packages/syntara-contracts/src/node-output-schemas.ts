/**
 * Auto-generated from backend JSON Schema files.
 * DO NOT EDIT — run `npm run gen` to regenerate.
 *
 * Source: backend/src/syntara/schemas/workflows/v2/
 */

export interface OutputFieldDef {
  name: string
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'unknown'
  description: string
  additionalProperties?: unknown
  children?: OutputFieldDef[]
}

export const NODE_OUTPUT_SCHEMAS: Record<string, OutputFieldDef[]> = {
  form_trigger: [
    {
      name: 'response_data',
      type: 'object',
      description: 'Submitted form values keyed by field value_name.',
      additionalProperties: true,
    },
  ],
  scheduled_trigger: [
    {
      name: 'scheduled_at',
      type: 'string',
      description: 'ISO 8601 timestamp of when the execution was scheduled to fire',
    },
    { name: 'triggered_at', type: 'string', description: 'ISO 8601 timestamp of when the execution actually started' },
  ],
  script_python: [
    { name: 'status', type: 'string', description: 'Script execution completed' },
    { name: 'return_code', type: 'number', description: 'Script exit code (0 = success)' },
    { name: 'stdout', type: 'string', description: 'Standard output from script execution' },
    { name: 'stderr', type: 'string', description: 'Standard error from script execution' },
    {
      name: 'stdout_json',
      type: 'unknown',
      description:
        'Parsed JSON from stdout (Python scripts only). Present if stdout contains valid JSON (entire stdout or last line).',
    },
  ],
  script_bash: [
    { name: 'status', type: 'string', description: 'Script execution completed' },
    { name: 'return_code', type: 'number', description: 'Script exit code (0 = success)' },
    { name: 'stdout', type: 'string', description: 'Standard output from script execution' },
    { name: 'stderr', type: 'string', description: 'Standard error from script execution' },
  ],
  aap_job_template: [
    { name: 'status', type: 'string', description: 'Execution succeeded' },
    { name: 'job_id', type: 'number', description: 'Ansible Automation Platform job ID' },
    { name: 'job_status', type: 'string', description: 'Job status (successful, failed, etc.)' },
    { name: 'created', type: 'string', description: 'Job creation timestamp (ISO 8601)' },
    { name: 'started', type: 'string', description: 'Job start timestamp (ISO 8601)' },
    { name: 'finished', type: 'string', description: 'Job finish timestamp (ISO 8601)' },
    { name: 'job_url', type: 'string', description: 'URL to view job in Ansible Automation Platform UI' },
    { name: 'artifacts', type: 'object', description: 'Job artifacts/facts', additionalProperties: true },
  ],
  aap_workflow_job_template: [
    { name: 'status', type: 'string', description: 'Execution succeeded' },
    { name: 'workflow_job_id', type: 'number', description: 'Ansible Automation Platform workflow job ID' },
    { name: 'created', type: 'string', description: 'Workflow job creation timestamp (ISO 8601)' },
    { name: 'started', type: 'string', description: 'Workflow job start timestamp (ISO 8601)' },
    { name: 'finished', type: 'string', description: 'Workflow job finish timestamp (ISO 8601)' },
    {
      name: 'workflow_job_url',
      type: 'string',
      description: 'URL to view workflow job in Ansible Automation Platform UI',
    },
    { name: 'workflow_job_status', type: 'string', description: 'Workflow job status (successful, failed, etc.)' },
    { name: 'artifacts', type: 'object', description: 'Workflow job artifacts', additionalProperties: true },
  ],
  http_request: [
    { name: 'status', type: 'string', description: 'Execution succeeded' },
    { name: 'status_code', type: 'number', description: 'HTTP status code' },
    { name: 'body', type: 'unknown', description: 'Response body (parsed JSON or raw string)' },
    { name: 'headers', type: 'object', description: 'Response headers', additionalProperties: { type: 'string' } },
    { name: 'elapsed', type: 'number', description: 'Request duration in seconds' },
  ],
  agentic: [
    { name: 'status', type: 'string', description: 'Execution succeeded' },
    {
      name: 'output',
      type: 'unknown',
      description:
        'Agent response output - either string (unstructured) or object (structured based on response_schema)',
    },
    { name: 'tool_calls', type: 'array', description: 'List of tool calls made by the agent during execution' },
    { name: 'used_tools', type: 'array', description: 'Aggregated tool usage with tool names and call counts' },
    {
      name: 'structured_output_metadata',
      type: 'object',
      description: 'Metadata about structured output generation when response_schema is defined',
      additionalProperties: false,
      children: [
        {
          name: 'fallback_strategy_used',
          type: 'string',
          description:
            "Which strategy was used for structured output generation. 'native': LLM provider's native structured output. 'pydantic': Pydantic validation/coercion fallback. 'structured_parser': output parsed with structured parser fallback. 'none': response_schema was not defined.",
        },
      ],
    },
    {
      name: 'integration_ids',
      type: 'array',
      description: 'UUIDs of integrations used during execution (captured at runtime from integration_connections)',
    },
  ],
  approval: [
    { name: 'status', type: 'string', description: 'Approval decision was made' },
    {
      name: 'decided_by',
      type: 'string',
      description: "Username of the user who made the decision (or 'system' for timeout/cancellation)",
    },
    { name: 'decision', type: 'string', description: 'Detailed decision outcome' },
    { name: 'decided_at', type: 'string', description: 'When the decision occurred (ISO 8601)' },
    {
      name: 'decision_notes',
      type: 'string',
      description: "Optional notes provided by approver or system (e.g., 'Auto-rejected due to timeout')",
    },
  ],
  form_prompt: [
    { name: 'status', type: 'string', description: 'Form was submitted or timed out' },
    { name: 'outcome', type: 'string', description: 'Specific outcome' },
    {
      name: 'responded_by',
      type: 'string',
      description: "Username of the user who submitted (or 'system' for timeout/cancellation)",
    },
    { name: 'responded_at', type: 'string', description: 'When the response occurred (ISO 8601)' },
    { name: 'response_data', type: 'object', description: 'Submitted form field values' },
  ],
  sub_workflow: [
    {
      name: 'child_execution_id',
      type: 'string',
      description: 'UUID of the child workflow execution instance (null if invocation failed)',
    },
    { name: 'child_workflow_id', type: 'string', description: 'UUID of the invoked child workflow definition' },
    { name: 'child_workflow_name', type: 'string', description: 'Human-readable name of the child workflow' },
    {
      name: 'child_workflow_version',
      type: 'number',
      description: 'Version number of the child workflow that was invoked',
    },
    {
      name: 'child_status',
      type: 'string',
      description:
        'Terminal execution status of the child workflow (reference mode: parent blocks until child completes, so only terminal statuses are returned)',
    },
    {
      name: 'outputs',
      type: 'object',
      description:
        "Values mapped to the selected SubWorkflow Trigger's declared public output contract. Internal child step names are not exposed.",
      additionalProperties: { $ref: '#/$defs/JSONValue' },
    },
  ],
  internal_activity: [{ name: 'status', type: 'string', description: 'Operation result status' }],
  condition: [
    { name: 'status', type: 'string', description: 'Condition evaluated successfully' },
    { name: 'evaluated_result', type: 'boolean', description: 'Result of condition evaluation (true or false)' },
  ],
  loop: [
    { name: 'status', type: 'string', description: 'Loop completed successfully' },
    { name: 'iteration_count', type: 'number', description: 'Number of iterations completed' },
    {
      name: 'iteration_results',
      type: 'object',
      description:
        'Aggregated variables from loop body iterations. Key = variable name with namespace (node_id.output_field), Value = list of values from each iteration.',
      additionalProperties: { type: 'array', description: 'List of values from each iteration for this variable' },
    },
  ],
  converge: [
    { name: 'status', type: 'string', description: 'Convergence completed successfully' },
    { name: 'branch_count', type: 'number', description: 'Total number of incoming parallel branches' },
    {
      name: 'completed_count',
      type: 'number',
      description:
        "Number of branches that completed before convergence triggered. Equals branch_count for 'all' strategy.",
    },
    {
      name: 'completed_branch_node_ids',
      type: 'array',
      description:
        'Node IDs of completed branches. Users can reference these nodes directly for outputs (e.g., ${task_a.result}).',
    },
  ],
  switch: [
    { name: 'status', type: 'string', description: 'Switch evaluated successfully' },
    { name: 'matched_port', type: 'string', description: 'Port that was selected for routing' },
  ],
  wait: [{ name: 'status', type: 'string', description: 'Wait duration elapsed successfully' }],
}

export function getNodeOutputSchema(nodeType: string): OutputFieldDef[] | null {
  return NODE_OUTPUT_SCHEMAS[nodeType] ?? null
}

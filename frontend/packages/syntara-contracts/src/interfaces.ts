import * as ApprovalsAPI from './approvals-api.js'
import * as ExecutionsAPI from './executions-api.js'
import * as FormsAPI from './forms-api.js'
import * as ToolManagerAPI from './tool-manager.js'
import * as UsersAPI from './users-api.js'
import * as WorkflowAPI from './workflow-api.js'

type WithId<T> = T & { readonly id: string }

export type Group = WithId<UsersAPI.components['schemas']['GroupRead']>
export type User = WithId<UsersAPI.components['schemas']['UserRead']>

export type Execution = WithId<ExecutionsAPI.components['schemas']['ExecutionRead']>
export type ActivityExecution = ExecutionsAPI.components['schemas']['ActivityExecution']
export type Approval = WithId<ApprovalsAPI.components['schemas']['ApprovalRequestRead']>
export type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']
export type ApprovalStatus = ApprovalsAPI.components['schemas']['ApprovalRequestStatus']
export type Workflow = WithId<WorkflowAPI.components['schemas']['WorkflowRead']>

/**
 * Constants for node type discriminators (v2)
 * In v2, executor types are first-class node types — no 'task' wrapper.
 */
export const ActivityTypeEnum = {
  SCRIPT_PYTHON: 'script_python',
  SCRIPT_BASH: 'script_bash',
  HTTP_REQUEST: 'http_request',
  KAFKA_PUBLISH: 'kafka_publish',
  AGENTIC: 'agentic',
  AAP_JOB_TEMPLATE: 'aap_job_template',
  AAP_WORKFLOW_JOB_TEMPLATE: 'aap_workflow_job_template',
  APPROVAL: 'approval',
  FORM_PROMPT: 'form_prompt',
  CONDITION: 'condition',
  LOOP: 'loop',
  CONVERGE: 'converge',
  SWITCH: 'switch',
  WAIT: 'wait',
  INTERNAL_ACTIVITY: 'internal_activity',
} as const

/**
 * Constants for trigger type discriminators (v2)
 */
export const TriggerTypeEnum = {
  MANUAL_TRIGGER: 'manual_trigger',
  FORM_TRIGGER: 'form_trigger',
  SCHEDULED: 'scheduled_trigger',
  EVENT: 'event',
  WEBHOOK_TRIGGER: 'webhook_trigger',
  EDA_TRIGGER: 'eda_trigger',
  EVENT_SUBSCRIBE: 'event_subscribe_trigger',
} as const

export type TriggerType = (typeof TriggerTypeEnum)[keyof typeof TriggerTypeEnum]

/** Approved Kafka consumption policies from the workflow API. */
export const KafkaStartPositionEnum = {
  LATEST: 'latest',
  EARLIEST: 'earliest',
} as const satisfies Record<string, WorkflowAPI.components['schemas']['KafkaStartPosition']>

export const KafkaOffsetGapPolicyEnum = {
  FAIL: 'fail',
  EARLIEST: 'earliest',
  LATEST: 'latest',
} as const satisfies Record<string, WorkflowAPI.components['schemas']['KafkaOffsetGapPolicy']>

/**
 * Constants for schedule type discriminators.
 * Matches backend ScheduleType enum.
 */
export const ScheduleTypeEnum = {
  INTERVAL: 'interval',
  CRON: 'cron',
} as const

export type ScheduleType = (typeof ScheduleTypeEnum)[keyof typeof ScheduleTypeEnum]

/**
 * Constants for missed schedule policy.
 * Matches backend MissedSchedulePolicy enum.
 */
export const MissedSchedulePolicyEnum = {
  SKIP: 'skip',
  BUFFER_ONE: 'buffer_one',
  BUFFER_ALL: 'buffer_all',
  ALLOW_ALL: 'allow_all',
  CANCEL_OTHER: 'cancel_other',
} as const

export type MissedSchedulePolicy = (typeof MissedSchedulePolicyEnum)[keyof typeof MissedSchedulePolicyEnum]

/**
 * Form field type discriminators — matches OpenAPI / backend `type` values.
 */
export const FormFieldTypeEnum = {
  TEXT: 'text',
  EMAIL: 'email',
  NUMBER: 'number',
  CHECKBOX: 'checkbox',
  DATE: 'date',
  DROPDOWN: 'dropdown',
  MULTI_SELECT: 'multi_select',
} as const

export type FormFieldType = (typeof FormFieldTypeEnum)[keyof typeof FormFieldTypeEnum]

/** UI rendering hint for text fields. The backend preserves this value but does not interpret it. */
export const FormFieldDisplayEnum = {
  SINGLE_LINE: 'single_line',
  MULTI_LINE: 'multi_line',
  MASKED: 'masked',
} as const

export type FormFieldDisplay = (typeof FormFieldDisplayEnum)[keyof typeof FormFieldDisplayEnum]

/**
 * Trigger types that share webhook-style config (webhook_path, input_schema).
 */
export const WEBHOOK_TRIGGER_TYPES: ReadonlySet<string> = new Set([
  TriggerTypeEnum.WEBHOOK_TRIGGER,
  TriggerTypeEnum.EDA_TRIGGER,
])

/**
 * Constants for executor node types (v2)
 * In v2, executor types are the node type directly — no task.executor wrapper.
 */
export const ExecutorTypeEnum = {
  SCRIPT_PYTHON: 'script_python',
  SCRIPT_BASH: 'script_bash',
  HTTP_REQUEST: 'http_request',
  KAFKA_PUBLISH: 'kafka_publish',
  AGENTIC: 'agentic',
  AAP_JOB_TEMPLATE: 'aap_job_template',
  AAP_WORKFLOW_JOB_TEMPLATE: 'aap_workflow_job_template',
  APPROVAL: 'approval',
} as const

/**
 * Constants for edge handle types
 * Use these constants instead of string literals when comparing edge.sourceHandle or edge.targetHandle values
 */
export const EdgeHandleEnum = {
  // Source handles
  SOURCE: 'source',
  LOOP: 'loop',
  TRUE: 'true',
  FALSE: 'false',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  SUBMITTED: 'submitted',
  FALLBACK: 'fallback',
  DONE: 'done',
  DEFAULT: 'default',
  // Target handles
  TARGET: 'target',
  END: 'end',
} as const

/**
 * Constants for execution status discriminators
 * Use these constants instead of string literals when comparing execution.status values
 *
 * Derived from the ExecutionStatus schema in the OpenAPI contract:
 * `ExecutionsAPI.components['schemas']['ExecutionStatus']`
 */
export const ExecutionStatusEnum = {
  PENDING: 'pending',
  RUNNING: 'running',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  COMPLETED_WITH_ERRORS: 'completed_with_errors',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
} as const

/**
 * Constants for tool provider status values
 * Use these constants instead of string literals when comparing provider.status values
 */
export const ProviderStatusEnum = {
  AVAILABLE: 'available',
  ERROR: 'error',
  VALIDATING: 'validating',
} as const

/**
 * Constants for workflow version status discriminators
 * Use these constants instead of string literals when comparing version status values
 */
export const WorkflowVersionStatusEnum = {
  DRAFT: 'draft',
  PUBLISHED: 'published',
  PREVIOUSLY_PUBLISHED: 'previously_published',
} as const

export type WorkflowVersionStatus = (typeof WorkflowVersionStatusEnum)[keyof typeof WorkflowVersionStatusEnum]

/**
 * Constants for integration type values
 * Use these constants instead of string literals when comparing integration.integration_type values
 */
export const IntegrationTypeEnum = {
  MCP_SERVER: 'mcp_server',
  LLM_PROVIDER: 'llm_provider',
  ANSIBLE_AUTOMATION_PLATFORM: 'ansible_automation_platform',
  KAFKA: 'kafka',
  OPENSHIFT: 'openshift',
} as const

/**
 * Constants for LLM provider hint values
 * Use these constants instead of string literals when comparing provider_hint values
 */
export const LLMProviderHintEnum = {
  RED_HAT_AI: 'red_hat_ai',
  OPENAI: 'openai',
  ANTHROPIC: 'anthropic',
  GEMINI: 'gemini',
  CUSTOM: 'custom',
} as const

/**
 * Constants for integration status values
 * Use these constants instead of string literals when comparing integration.status values
 */
export const IntegrationStatusEnum = {
  UNKNOWN: 'unknown',
  VALIDATING: 'validating',
  AVAILABLE: 'available',
  ERROR: 'error',
} as const

export type WorkflowsResponse =
  WorkflowAPI.paths['/workflows']['get']['responses']['200']['content']['application/json']
export type WorkflowWithVersion = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']
export type WorkflowWithVersionResponse =
  WorkflowAPI.paths['/workflows/{workflow_id}']['get']['responses']['200']['content']['application/json']

export type Tool = WithId<ToolManagerAPI.components['schemas']['ToolWithParameters']>

// V2 types — from Pydantic models via OpenAPI spec
export type V2WorkflowDefinition = WorkflowAPI.components['schemas']['WorkflowDefinition']

// ============================================================================
// Node-Level Settings Types (hand-written — settings live in .schema.json files,
// not in the OpenAPI spec, so they are not generated)
// ============================================================================

/** Per-node retry policy. All fields are optional — unset fields inherit from the global catalog. */
export interface RetryPolicyConfig {
  /** Number of retries after the initial attempt. 0 = explicitly no retry. Absent = use global catalog value. */
  max_retries?: number
  /** Backoff strategy. Absent = use global catalog value. */
  backoff?: 'exponential' | 'fixed'
  /** Initial retry interval in seconds. Absent = use global catalog value. */
  initial_interval?: number
  /** Maximum retry interval in seconds. Absent = use global catalog value. */
  max_interval?: number
  /** Multiplier applied to interval on each retry (exponential only). Absent = use global catalog value. */
  backoff_coefficient?: number
}

/** Engine-level settings controlling how the workflow engine runs a node. */
export interface NodeSettings {
  /** When true, the node is skipped during execution. Downstream nodes still execute but receive no output from this node. */
  disabled?: boolean
  /** When true, downstream nodes continue executing even if this node fails. */
  continue_on_failure?: boolean
  /** Timeout in seconds. Meaning varies by node type. Falls back to the global catalog default when absent. */
  timeout?: number
  /** Advisory duration in seconds before showing Running long. Does not stop execution. */
  expected_duration?: number
  /** Per-node retry policy. Absent = use all global catalog defaults. */
  retry_policy?: RetryPolicyConfig
}

// ============================================================================
// Parameters Type Aliases (from Pydantic models via OpenAPI spec)
// ============================================================================

export type PythonScriptConfig = WorkflowAPI.components['schemas']['PythonScriptExecutorParameters']
export type BashScriptConfig = WorkflowAPI.components['schemas']['BashScriptExecutorParameters']
export type HttpRequestConfig = WorkflowAPI.components['schemas']['APIExecutorParameters']
export type AgenticConfig = WorkflowAPI.components['schemas']['AgenticExecutorParameters']
export type AAPJobTemplateConfig = WorkflowAPI.components['schemas']['AAPJobTemplateExecutorParameters']
export type AAPWorkflowJobTemplateConfig = WorkflowAPI.components['schemas']['AAPWorkflowJobTemplateExecutorParameters']
export type ApprovalConfig = WorkflowAPI.components['schemas']['ApprovalNodeParameters']
export type FormPromptConfig = WorkflowAPI.components['schemas']['FormPromptNodeParameters']
export type FormDefinition = FormsAPI.components['schemas']['FormDefinition']
export type FormField = FormDefinition['fields'][number]
export type ConditionConfig = WorkflowAPI.components['schemas']['ConditionNodeParameters']
export type LoopConfig =
  | WorkflowAPI.components['schemas']['ForEachLoopParameters']
  | WorkflowAPI.components['schemas']['DoWhileLoopParameters']
export type ConvergeConfig = WorkflowAPI.components['schemas']['ConvergeNodeParameters']
export type SwitchConfig = WorkflowAPI.components['schemas']['SwitchNodeParameters']
export type WaitConfig = WorkflowAPI.components['schemas']['WaitNodeParameters']

// ============================================================================
// Activity Base Interface
// ============================================================================

/** Base properties shared by all activity types */
interface ActivityBase {
  id: string
  name?: string
  description?: string
  outputs?: Record<string, string>
  settings?: NodeSettings
  inputs?: Record<string, unknown>
  metadata?: Record<string, unknown>
  // SECURITY NOTE: Index signature allows arbitrary properties but TypedActivity interfaces
  // provide type safety for known activity types. Always use TypedActivity discriminated union
  // (PythonScriptActivity, BashScriptActivity, HttpRequestActivity, etc.) instead of generic Activity type.
  // The index signature is kept for backward compatibility with existing code.
  [key: string]: unknown
}

// ============================================================================
// Typed Activity Interfaces (one per node type)
// ============================================================================

/** Python script execution node */
export interface PythonScriptActivity extends ActivityBase {
  type: 'script_python'
  parameters: PythonScriptConfig & { [key: string]: unknown }
}

/** Bash script execution node */
export interface BashScriptActivity extends ActivityBase {
  type: 'script_bash'
  parameters: BashScriptConfig & { [key: string]: unknown }
}

/** HTTP request node */
export interface HttpRequestActivity extends ActivityBase {
  type: 'http_request'
  parameters: HttpRequestConfig & { [key: string]: unknown }
}

/** One acknowledged JSON record sent to a fixed Kafka topic. */
export interface KafkaPublishActivity extends ActivityBase {
  type: 'kafka_publish'
  parameters: WorkflowAPI.components['schemas']['KafkaPublishParameters'] & { [key: string]: unknown }
}

/** AI agent node */
export interface AgenticActivity extends ActivityBase {
  type: 'agentic'
  parameters: AgenticConfig & { [key: string]: unknown }
}

/** AAP job template node */
export interface AAPJobTemplateActivity extends ActivityBase {
  type: 'aap_job_template'
  parameters: AAPJobTemplateConfig & { [key: string]: unknown }
}

/** AAP workflow job template node */
export interface AAPWorkflowJobTemplateActivity extends ActivityBase {
  type: 'aap_workflow_job_template'
  parameters: AAPWorkflowJobTemplateConfig & { [key: string]: unknown }
}

/** Approval gate node */
export interface ApprovalActivity extends ActivityBase {
  type: 'approval'
  parameters: ApprovalConfig & { [key: string]: unknown }
}

/** Form prompt node */
export interface FormPromptActivity extends ActivityBase {
  type: 'form_prompt'
  parameters: FormPromptConfig & { [key: string]: unknown }
}

/** Conditional branch node */
export interface ConditionActivity extends ActivityBase {
  type: 'condition'
  parameters: ConditionConfig & { [key: string]: unknown }
}

/** Loop iteration node */
export interface LoopActivity extends ActivityBase {
  type: 'loop'
  parameters: LoopConfig & { [key: string]: unknown }
}

/** Parallel branch convergence node */
export interface ConvergeActivity extends ActivityBase {
  type: 'converge'
  parameters: ConvergeConfig & { [key: string]: unknown }
}

/** Multi-case branching node */
export interface SwitchActivity extends ActivityBase {
  type: 'switch'
  parameters: SwitchConfig & { [key: string]: unknown }
}

/** Wait/delay node */
export interface WaitActivity extends ActivityBase {
  type: 'wait'
  parameters: WaitConfig & { [key: string]: unknown }
}

// ============================================================================
// Activity Discriminated Union (Typed - Opt-In)
// ============================================================================

/**
 * Typed activity discriminated union - provides type safety for node parameters.
 *
 * TypeScript can narrow the parameters type based on the 'type' discriminator:
 *
 * @example
 * function processActivity(activity: TypedActivity) {
 *   if (activity.type === 'script_python') {
 *     // activity.parameters is now PythonScriptConfig
 *     const code = activity.parameters.code
 *   }
 * }
 *
 * @example
 * function getExecutor(activity: TypedActivity): string {
 *   switch (activity.type) {
 *     case 'script_python':
 *       return 'Python script'  // ✅ parameters is PythonScriptConfig
 *     case 'script_bash':
 *       return 'Bash script'  // ✅ parameters is BashScriptConfig
 *     case 'http_request':
 *       return `HTTP ${activity.parameters.method}`  // ✅ parameters is HttpRequestConfig
 *     // ... TypeScript ensures all cases are handled
 *   }
 * }
 */
export type TypedActivity =
  | PythonScriptActivity
  | BashScriptActivity
  | HttpRequestActivity
  | KafkaPublishActivity
  | AgenticActivity
  | AAPJobTemplateActivity
  | AAPWorkflowJobTemplateActivity
  | ApprovalActivity
  | FormPromptActivity
  | ConditionActivity
  | LoopActivity
  | ConvergeActivity
  | SwitchActivity
  | WaitActivity

// ============================================================================
// Activity (Loose - Backward Compatible)
// ============================================================================

/**
 * Loose activity type for backward compatibility with existing code.
 *
 * Use TypedActivity for new code to get full type safety.
 *
 * @deprecated Prefer TypedActivity for type-safe parameters access
 */
export interface Activity {
  id: string
  type: string
  name?: string
  description?: string
  parameters: Record<string, unknown>
  outputs?: Record<string, string>
  settings?: NodeSettings
  [key: string]: unknown
}

// ============================================================================
// Convenience Type Aliases
// ============================================================================

/** Executor nodes (nodes that perform work) */
export type TaskActivity =
  | PythonScriptActivity
  | BashScriptActivity
  | HttpRequestActivity
  | KafkaPublishActivity
  | AgenticActivity
  | AAPJobTemplateActivity
  | AAPWorkflowJobTemplateActivity

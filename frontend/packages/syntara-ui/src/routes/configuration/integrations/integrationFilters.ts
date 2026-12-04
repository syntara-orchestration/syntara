import { IntegrationStatusEnum, IntegrationTypeEnum, LLMProviderHintEnum } from '@syntara/contracts'

import type { FilterFieldDefinition } from '../../../types/filters'
import { FilterOperatorEnum, FilterTypeEnum } from '../../../types/filters'

/** Credential type names allowed per integration type. Maps to the backend's ALLOWED_CREDENTIAL_TYPES. */
export const CREDENTIAL_TYPES_BY_INTEGRATION: Record<string, string[]> = {
  [IntegrationTypeEnum.HTTP]: ['HTTP Bearer Token'],
  [IntegrationTypeEnum.MCP_SERVER]: ['HTTP Bearer Token'],
  [IntegrationTypeEnum.LLM_PROVIDER]: ['LLM Provider'],
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]: ['Ansible Automation Platform'],
  [IntegrationTypeEnum.OPENSHIFT]: ['HTTP Bearer Token'],
}

/** Integration types that require a management credential for discovery and validation. */
export const CREDENTIAL_REQUIRED_TYPES: ReadonlySet<string> = new Set([
  IntegrationTypeEnum.HTTP,
  IntegrationTypeEnum.LLM_PROVIDER,
  IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
  IntegrationTypeEnum.OPENSHIFT,
])

export const INTEGRATION_TYPE_LABELS: Record<string, string> = {
  [IntegrationTypeEnum.HTTP]: 'HTTP',
  [IntegrationTypeEnum.MCP_SERVER]: 'MCP Server',
  [IntegrationTypeEnum.LLM_PROVIDER]: 'LLM Provider',
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]: 'Ansible Automation Platform',
  [IntegrationTypeEnum.OPENSHIFT]: 'Execution plane infrastructure',
}

export const PROVIDER_HINT_LABELS: Record<string, string> = {
  [LLMProviderHintEnum.RED_HAT_AI]: 'Red Hat AI',
  [LLMProviderHintEnum.OPENAI]: 'OpenAI',
  [LLMProviderHintEnum.ANTHROPIC]: 'Anthropic',
  [LLMProviderHintEnum.GEMINI]: 'Google Gemini',
  [LLMProviderHintEnum.CUSTOM]: 'Custom',
}

export const PROVIDERS_REQUIRING_BASE_URL: ReadonlySet<string> = new Set([
  LLMProviderHintEnum.RED_HAT_AI,
  LLMProviderHintEnum.CUSTOM,
])

export const PROVIDERS_HIDING_BASE_URL: ReadonlySet<string> = new Set([
  LLMProviderHintEnum.OPENAI,
  LLMProviderHintEnum.ANTHROPIC,
  LLMProviderHintEnum.GEMINI,
])

export const getIntegrationNameFilterDefinition = (): FilterFieldDefinition => ({
  key: 'name',
  label: 'Name',
  type: FilterTypeEnum.TEXT,
  operators: [FilterOperatorEnum.CONTAINS],
  defaultOperator: FilterOperatorEnum.CONTAINS,
  placeholder: 'Filter by name',
})

export const getIntegrationStatusFilterDefinition = (): FilterFieldDefinition => ({
  key: 'validation_status',
  label: 'Status',
  type: FilterTypeEnum.SELECT,
  options: [
    { value: IntegrationStatusEnum.AVAILABLE, label: 'Available' },
    { value: IntegrationStatusEnum.ERROR, label: 'Error' },
    { value: IntegrationStatusEnum.UNKNOWN, label: 'Unknown' },
    { value: IntegrationStatusEnum.VALIDATING, label: 'Validating' },
  ],
  placeholder: 'Filter by status',
})

export const getIntegrationTypeFilterDefinition = (): FilterFieldDefinition => ({
  key: 'integration_type',
  label: 'Integration type',
  type: FilterTypeEnum.SELECT,
  options: Object.entries(INTEGRATION_TYPE_LABELS).map(([value, label]) => ({ value, label })),
  placeholder: 'Filter by integration type',
})

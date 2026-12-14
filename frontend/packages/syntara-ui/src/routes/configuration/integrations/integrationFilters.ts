import { IntegrationStatusEnum, IntegrationTypeEnum, LLMProviderHintEnum } from '@syntara/contracts'

import type { FilterFieldDefinition } from '../../../types/filters'
import { FilterOperatorEnum, FilterTypeEnum } from '../../../types/filters'
import { MTLS_CLIENT_IDENTITY_TYPE_NAME } from '../credentials/credentialConstants'

const KAFKA_LOGIN_TYPES = ['Kafka']
const KAFKA_CREDENTIAL_TYPES = [...KAFKA_LOGIN_TYPES, MTLS_CLIENT_IDENTITY_TYPE_NAME]

/** Credential type names allowed per integration type. Maps to the backend's ALLOWED_CREDENTIAL_TYPES. */
export const CREDENTIAL_TYPES_BY_INTEGRATION: Record<string, string[]> = {
  [IntegrationTypeEnum.MCP_SERVER]: ['HTTP Bearer Token'],
  [IntegrationTypeEnum.LLM_PROVIDER]: ['LLM Provider'],
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]: ['Ansible Automation Platform'],
  [IntegrationTypeEnum.KAFKA]: KAFKA_CREDENTIAL_TYPES,
  [IntegrationTypeEnum.OPENSHIFT]: ['HTTP Bearer Token'],
}

/** Integration types that require a management credential for discovery and validation. */
const CREDENTIAL_REQUIRED_TYPES: ReadonlySet<string> = new Set([
  IntegrationTypeEnum.LLM_PROVIDER,
  IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
  IntegrationTypeEnum.KAFKA,
  IntegrationTypeEnum.OPENSHIFT,
])

export const INTEGRATION_TYPE_LABELS: Record<string, string> = {
  [IntegrationTypeEnum.MCP_SERVER]: 'MCP Server',
  [IntegrationTypeEnum.LLM_PROVIDER]: 'LLM Provider',
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]: 'Ansible Automation Platform',
  [IntegrationTypeEnum.KAFKA]: 'Kafka',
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

export function isIntegrationCredentialRequired(type: string, protocol = 'SASL_SSL'): boolean {
  return type === IntegrationTypeEnum.KAFKA ? protocol === 'SASL_SSL' : CREDENTIAL_REQUIRED_TYPES.has(type)
}

export function getIntegrationCredentialLabel(type: string | undefined): string {
  return type === IntegrationTypeEnum.KAFKA ? 'Health check credential' : 'Connection credential'
}

export function getKafkaCredentialTypes(protocol?: string): string[] {
  return protocol === 'SSL' ? KAFKA_CREDENTIAL_TYPES : KAFKA_LOGIN_TYPES
}

export function getKafkaCredentialCompatibilityError(
  credentialType: string | undefined,
  protocol: string | undefined,
  skipTlsVerification = false,
  tlsVerificationMessage = 'Turn on TLS certificate verification to use an mTLS Client Identity.'
): string | undefined {
  if (credentialType !== MTLS_CLIENT_IDENTITY_TYPE_NAME || protocol == null) return undefined
  if (protocol !== 'SSL') return 'Select SSL to use an mTLS Client Identity.'
  if (skipTlsVerification) return tlsVerificationMessage
  return undefined
}

export function getKafkaTlsMode(protocol: string | undefined, credentialType: string | undefined) {
  if (protocol !== 'SSL') return undefined
  return credentialType === MTLS_CLIENT_IDENTITY_TYPE_NAME ? 'Mutual TLS' : 'Server-only TLS'
}

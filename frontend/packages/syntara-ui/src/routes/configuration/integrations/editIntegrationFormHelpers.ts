import { IntegrationTypeEnum } from '@syntara/contracts'
import type { ReactElement } from 'react'
import { useWatch, type Control } from 'react-hook-form'

import type { EditIntegrationFormValues } from './editIntegrationFormSchema'
import { integrationHelp } from './integrationFieldHelp'
import {
  CREDENTIAL_TYPES_BY_INTEGRATION,
  getKafkaCredentialCompatibilityError,
  getKafkaCredentialTypes,
  getKafkaTlsMode,
  isIntegrationCredentialRequired,
} from './integrationFilters'
import type { IntegrationRead } from './integrationTypes'
import { getStoredConfiguration } from './integrationUtils'
import { formatBootstrapServers } from './kafkaBootstrapServers'
import { DEFAULT_KAFKA_SASL_MECHANISM } from './kafkaSasl'
import { useKafkaCredentialType } from './useKafkaCredentialType'

const CREDENTIAL_DESCRIPTION: Record<string, string> = {
  [IntegrationTypeEnum.MCP_SERVER]:
    'This credential is used for tool discovery and connection status checks. MCP servers that do not require authentication can be configured without one.',
  [IntegrationTypeEnum.LLM_PROVIDER]:
    'This credential is used to verify the connection to this integration and perform periodic health checks. Workflow credentials are configured separately in the workflow builder.',
  [IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM]:
    'This credential is used to verify the connection to the Ansible Automation Platform. Workflow credentials are configured separately in the workflow builder.',
  [IntegrationTypeEnum.KAFKA]:
    'This credential is used for integration connection checks. Workflow credentials are configured separately in the workflow builder.',
  [IntegrationTypeEnum.OPENSHIFT]:
    'Use a service account token to authenticate to the cluster API. Credentials are stored encrypted in the platform credential store.',
}

export function buildEditFormValues(
  integration: IntegrationRead,
  isProjectScoped: boolean,
  initialProjectIds: string[]
): EditIntegrationFormValues {
  const config = getStoredConfiguration(integration)
  const isOpenShift = integration.integration_type === IntegrationTypeEnum.OPENSHIFT
  const projectIds = isProjectScoped ? initialProjectIds : []
  return {
    name: integration.name ?? '',
    description: integration.description ?? '',
    integration_type: integration.integration_type ?? IntegrationTypeEnum.MCP_SERVER,
    ...configurationFormFields(config),
    allow_http: isOpenShift ? false : allowHttpForEdit(integration),
    insecure_skip_tls_verify: isOpenShift
      ? false
      : Boolean(config && 'insecure_skip_tls_verify' in config && config.insecure_skip_tls_verify),
    scope: isOpenShift ? 'global' : ((integration.scope as 'global' | 'project') ?? 'global'),
    project_ids: projectIds,
    management_credential_id: integration.management_credential_id ?? null,
  }
}

export function configurationFormFields(config: ReturnType<typeof getStoredConfiguration>) {
  return {
    base_url: config && 'base_url' in config ? String(config.base_url ?? '') : '',
    bootstrap_servers:
      config && 'bootstrap_servers' in config && Array.isArray(config.bootstrap_servers)
        ? formatBootstrapServers(config.bootstrap_servers)
        : '',
    security_protocol: config && 'security_protocol' in config ? (config.security_protocol ?? 'SASL_SSL') : 'SASL_SSL',
    allow_plaintext: config && 'allow_plaintext' in config ? Boolean(config.allow_plaintext) : false,
    sasl_mechanism:
      config && 'sasl_mechanism' in config && config.sasl_mechanism
        ? config.sasl_mechanism
        : DEFAULT_KAFKA_SASL_MECHANISM,
    insecure_skip_tls_verify:
      config && 'insecure_skip_tls_verify' in config ? Boolean(config.insecure_skip_tls_verify) : false,
    ca_certificate: config && 'ca_certificate' in config ? (config.ca_certificate ?? null) : null,
  }
}

export function allowHttpForEdit(integration: IntegrationRead): boolean {
  if (integration.integration_type === IntegrationTypeEnum.KAFKA) return false
  const config = integration.configuration
  if (!config || !('allow_http' in config)) return false
  return Boolean(config.allow_http)
}

export function useEditConnectionCredential(
  control: Control<EditIntegrationFormValues>,
  integrationType?: IntegrationRead['integration_type']
) {
  const credentialId = useWatch({ control, name: 'management_credential_id' })
  const protocol = useWatch({ control, name: 'security_protocol' })
  const skipTlsVerification = useWatch({ control, name: 'insecure_skip_tls_verify' })
  const isKafka = integrationType === IntegrationTypeEnum.KAFKA
  const credentialType = useKafkaCredentialType(isKafka ? credentialId : undefined)
  const credentialError = getKafkaCredentialCompatibilityError(credentialType, protocol, skipTlsVerification)
  const isCredentialRequired = isIntegrationCredentialRequired(integrationType ?? '', protocol)
  const tlsMode = isKafka && (!credentialId || credentialType) ? getKafkaTlsMode(protocol, credentialType) : undefined

  return {
    isKafka,
    protocol,
    credentialError,
    hasError: Boolean(credentialError),
    isCredentialRequired,
    missingRequiredCredential: isCredentialRequired && !credentialId,
    compatibleTypeNames: isKafka
      ? getKafkaCredentialTypes(protocol)
      : CREDENTIAL_TYPES_BY_INTEGRATION[integrationType ?? IntegrationTypeEnum.MCP_SERVER],
    tlsMode,
  }
}

type CredentialSectionCopy = {
  title: string
  description: string
  fieldLabel: string
  labelHelp: ReactElement
}

export function getCredentialSectionCopy(integrationType: string): CredentialSectionCopy {
  if (integrationType === IntegrationTypeEnum.OPENSHIFT) {
    return {
      title: 'Authentication',
      description: CREDENTIAL_DESCRIPTION[IntegrationTypeEnum.OPENSHIFT],
      fieldLabel: 'Service account token',
      labelHelp: integrationHelp.serviceAccountToken,
    }
  }
  if (integrationType === IntegrationTypeEnum.KAFKA) {
    return {
      title: 'Health check credential',
      description: CREDENTIAL_DESCRIPTION[IntegrationTypeEnum.KAFKA],
      fieldLabel: 'Health check credential',
      labelHelp: integrationHelp.healthCheckCredential,
    }
  }
  return {
    title: 'Connection credential',
    description: CREDENTIAL_DESCRIPTION[integrationType] ?? CREDENTIAL_DESCRIPTION[IntegrationTypeEnum.MCP_SERVER],
    fieldLabel: 'Health check credential',
    labelHelp: integrationHelp.healthCheckCredential,
  }
}

type EditDetailsFieldCopy = {
  nameLabel: string
  nameLabelHelp: ReactElement
  baseUrlLabel: string
  baseUrlLabelHelp: ReactElement
}

export function getEditDetailsFieldCopy(integrationType: string, isLLM: boolean): EditDetailsFieldCopy {
  if (integrationType === IntegrationTypeEnum.OPENSHIFT) {
    return {
      nameLabel: 'Connection name',
      nameLabelHelp: integrationHelp.executionPlaneConnectionName,
      baseUrlLabel: 'API endpoint',
      baseUrlLabelHelp: integrationHelp.executionPlaneApiEndpoint,
    }
  }
  if (integrationType === IntegrationTypeEnum.KAFKA) {
    return {
      nameLabel: 'Name',
      nameLabelHelp: integrationHelp.name,
      baseUrlLabel: 'API URL',
      baseUrlLabelHelp: integrationHelp.apiUrl,
    }
  }
  if (isLLM) {
    return {
      nameLabel: 'Name',
      nameLabelHelp: integrationHelp.name,
      baseUrlLabel: 'API URL',
      baseUrlLabelHelp: integrationHelp.apiUrl,
    }
  }
  if (integrationType === IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM) {
    return {
      nameLabel: 'Server name / ID',
      nameLabelHelp: integrationHelp.serverName,
      baseUrlLabel: 'API URL',
      baseUrlLabelHelp: integrationHelp.aapUrl,
    }
  }
  return {
    nameLabel: 'Server name / ID',
    nameLabelHelp: integrationHelp.serverName,
    baseUrlLabel: 'API URL',
    baseUrlLabelHelp: integrationHelp.apiUrl,
  }
}

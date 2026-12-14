import { IntegrationTypeEnum, LLMProviderHintEnum } from '@syntara/contracts'
import { describe, expect, it } from 'vitest'

import { CA_CERTIFICATE_REQUIRED_MESSAGE } from '../caCertificate'

import {
  integrationFormSchema,
  getStep1Fields,
  getDefaultConfiguration,
  toApiConfiguration,
} from './integrationFormSchema'

const securityDefaults = {
  allow_http: false,
  insecure_skip_tls_verify: false,
  ca_certificate: null as string | null,
}

const validMcpBase = {
  integration_type: 'mcp_server' as const,
  configuration: { integration_type: 'mcp_server' as const, base_url: 'https://example.com', ...securityDefaults },
  scope: 'global' as const,
}

const validAapBase = {
  integration_type: 'ansible_automation_platform' as const,
  configuration: {
    integration_type: 'ansible_automation_platform' as const,
    base_url: 'https://aap.example.com',
    ...securityDefaults,
  },
  scope: 'global' as const,
}

const validLlmBase = {
  integration_type: 'llm_provider' as const,
  configuration: {
    integration_type: 'llm_provider' as const,
    provider_hint: 'red_hat_ai' as const,
    base_url: 'https://api.example.com',
    ...securityDefaults,
  },
  management_credential_id: 'cred-llm-123',
  scope: 'global' as const,
}

const validOpenShiftBase = {
  integration_type: 'openshift' as const,
  configuration: {
    integration_type: 'openshift' as const,
    base_url: 'https://api.example.com:6443',
    ...securityDefaults,
    ca_certificate: '-----BEGIN CERTIFICATE-----\n...',
  },
  scope: 'global' as const,
}

describe('integrationFormSchema', () => {
  describe('MCP Server', () => {
    it('accepts valid form data', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'My MCP Server',
        description: 'Optional description',
        management_credential_id: 'cred-123',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.name).toBe('My MCP Server')
        expect(result.data.configuration).toHaveProperty('base_url', 'https://example.com')
        expect(result.data.management_credential_id).toBe('cred-123')
      }
    })

    it('accepts minimal valid data (optional fields empty)', () => {
      const result = integrationFormSchema.safeParse({ ...validMcpBase, name: 'Server' })
      expect(result.success).toBe(true)
    })

    it('rejects empty name', () => {
      const result = integrationFormSchema.safeParse({ ...validMcpBase, name: '' })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Server name / ID is required')).toBe(true)
      }
    })

    it('rejects empty base_url', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: { integration_type: 'mcp_server' as const, base_url: '', ...securityDefaults },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'API URL is required')).toBe(true)
      }
    })

    it('rejects invalid URL for base_url', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: { integration_type: 'mcp_server' as const, base_url: 'not-a-url', ...securityDefaults },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'API URL must be a valid URL')).toBe(true)
      }
    })

    it('accepts null management_credential_id', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        management_credential_id: null,
      })
      expect(result.success).toBe(true)
    })

    it('accepts project scope with project_ids', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        scope: 'project',
        project_ids: ['p-001'],
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.scope).toBe('project')
        expect(result.data.project_ids).toEqual(['p-001'])
      }
    })

    it('rejects project scope with no project_ids', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        scope: 'project',
        project_ids: [],
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'At least one project must be selected')).toBe(true)
      }
    })

    it('does not require project_ids when scope is global', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        scope: 'global',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.project_ids).toEqual([])
      }
    })

    it('rejects non-HTTP URL schemes', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: { integration_type: 'mcp_server' as const, base_url: 'ftp://example.com', ...securityDefaults },
      })
      expect(result.success).toBe(false)
    })
  })

  describe('Ansible Automation Platform', () => {
    it('accepts valid Ansible Automation Platform data', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'My Ansible Automation Platform',
        description: 'Production AAP',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.name).toBe('My Ansible Automation Platform')
        expect(result.data.configuration).toHaveProperty('base_url', 'https://aap.example.com')
        expect(result.data.configuration).toHaveProperty('insecure_skip_tls_verify', false)
      }
    })

    it('accepts Ansible Automation Platform with insecure_skip_tls_verify=true', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'Dev AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'https://dev-aap.example.com',
          ...securityDefaults,
          insecure_skip_tls_verify: true,
        },
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.configuration).toHaveProperty('insecure_skip_tls_verify', true)
      }
    })

    it('requires allow_http and insecure_skip_tls_verify to be explicitly set', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'https://aap.example.com',
        },
      })
      expect(result.success).toBe(false)
    })

    it('rejects Ansible Automation Platform without base_url', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: { integration_type: 'ansible_automation_platform' as const, base_url: '', ...securityDefaults },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'AAP URL is required')).toBe(true)
      }
    })

    it('rejects Ansible Automation Platform with non-HTTPS URL', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'http://aap.example.com',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
    })

    it('rejects mismatched discriminator (ansible_automation_platform type with base_url)', () => {
      const result = integrationFormSchema.safeParse({
        name: 'AAP',
        integration_type: IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
        configuration: { integration_type: 'mcp_server', base_url: 'https://example.com' },
        scope: 'global',
      })
      expect(result.success).toBe(false)
    })
  })

  describe('OpenShift', () => {
    it('accepts valid OpenShift form data', () => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Prod Cluster',
        description: 'West region',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.name).toBe('Prod Cluster')
        expect(result.data.configuration).toHaveProperty('base_url', 'https://api.example.com:6443')
      }
    })

    it('rejects empty cluster URL', () => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          integration_type: 'openshift' as const,
          base_url: '',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'API endpoint is required')).toBe(true)
      }
    })

    it('rejects allow_http=true', () => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          integration_type: 'openshift' as const,
          base_url: 'https://api.example.com:6443',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'OpenShift requires HTTPS')).toBe(true)
      }
    })

    it('rejects insecure_skip_tls_verify=true', () => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          integration_type: 'openshift' as const,
          base_url: 'https://api.example.com:6443',
          ...securityDefaults,
          insecure_skip_tls_verify: true,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'OpenShift requires TLS verification')).toBe(true)
      }
    })

    it('rejects non-HTTPS cluster URL', () => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          integration_type: 'openshift' as const,
          base_url: 'http://api.example.com:6443',
          ...securityDefaults,
          ca_certificate: '-----BEGIN CERTIFICATE-----\n...',
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTPS URL')).toBe(true)
      }
    })

    it.each([
      ['localhost', 'http://localhost:6443'],
      ['127.0.0.1', 'http://127.0.0.1:6443'],
      ['[::1]', 'http://[::1]:6443'],
    ])('rejects HTTP loopback URL (%s)', (_label, url) => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          integration_type: 'openshift' as const,
          base_url: url,
          ...securityDefaults,
          ca_certificate: '-----BEGIN CERTIFICATE-----\n...',
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTPS URL')).toBe(true)
      }
    })

    it.each([
      ['null', null],
      ['empty', ''],
      ['whitespace', '   '],
    ])('rejects a %s CA certificate', (_label, caCertificate) => {
      const result = integrationFormSchema.safeParse({
        ...validOpenShiftBase,
        name: 'Cluster',
        configuration: {
          ...validOpenShiftBase.configuration,
          ca_certificate: caCertificate,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === CA_CERTIFICATE_REQUIRED_MESSAGE)).toBe(true)
        expect(result.error.issues.some((i) => i.path.join('.') === 'configuration.ca_certificate')).toBe(true)
      }
    })
  })

  describe('LLM provider validation', () => {
    it('accepts valid LLM provider form data', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'My LLM Provider',
      })
      expect(result.success).toBe(true)
      if (result.success) {
        expect(result.data.name).toBe('My LLM Provider')
        expect(result.data.integration_type).toBe('llm_provider')
      }
    })

    it('requires base_url for red_hat_ai provider', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: '',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
    })

    it.each([
      ['custom (requires base_url)', 'custom' as const],
      ['anthropic (not yet supported in create form)', 'anthropic' as const],
      ['gemini (not yet supported in create form)', 'gemini' as const],
    ])('rejects %s provider with empty base_url', (_label, providerHint) => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: providerHint,
          base_url: '',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
    })

    it('allows empty base_url for openai provider', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'openai' as const,
          base_url: '',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(true)
    })

    it('accepts valid openai provider with base_url', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'openai' as const,
          base_url: 'https://api.openai.com',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(true)
    })

    it('rejects invalid base_url for LLM provider', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: 'not-a-url',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
    })

    it('rejects missing name for all types', () => {
      const mcpResult = integrationFormSchema.safeParse({ ...validMcpBase, name: '' })
      const llmResult = integrationFormSchema.safeParse({ ...validLlmBase, name: '' })
      const aapResult = integrationFormSchema.safeParse({ ...validAapBase, name: '' })
      const kafkaResult = integrationFormSchema.safeParse({
        integration_type: 'kafka' as const,
        name: '',
        configuration: {
          integration_type: 'kafka' as const,
          bootstrap_servers: 'broker.example.com:9093',
          sasl_mechanism: 'SCRAM-SHA-256' as const,
          ...securityDefaults,
        },
        scope: 'global' as const,
      })
      expect(mcpResult.success).toBe(false)
      expect(llmResult.success).toBe(false)
      expect(aapResult.success).toBe(false)
      expect(kafkaResult.success).toBe(false)
    })

    it('accepts a Kafka cluster and rejects a broker without a port', () => {
      const accepted = integrationFormSchema.safeParse({
        integration_type: 'kafka' as const,
        name: 'Production Kafka',
        configuration: {
          integration_type: 'kafka' as const,
          bootstrap_servers: 'broker.example.com:9093\n[2001:db8::1]:9092',
          sasl_mechanism: 'SCRAM-SHA-256' as const,
          ...securityDefaults,
        },
        scope: 'global' as const,
      })
      expect(accepted.success).toBe(true)

      const rejected = integrationFormSchema.safeParse({
        integration_type: 'kafka' as const,
        name: 'Production Kafka',
        configuration: {
          integration_type: 'kafka' as const,
          bootstrap_servers: 'broker.example.com',
          sasl_mechanism: 'SCRAM-SHA-256' as const,
          ...securityDefaults,
        },
        scope: 'global' as const,
      })
      expect(rejected.success).toBe(false)
    })

    it('rejects Kafka SASL_PLAINTEXT and sends SASL_SSL', () => {
      const rejected = integrationFormSchema.safeParse({
        integration_type: 'kafka' as const,
        name: 'Production Kafka',
        configuration: {
          integration_type: 'kafka' as const,
          bootstrap_servers: 'broker.example.com:9093',
          sasl_mechanism: 'SCRAM-SHA-256' as const,
          ...securityDefaults,
          allow_http: true,
        },
        scope: 'global' as const,
      })
      expect(rejected.success).toBe(false)
      if (!rejected.success) {
        expect(rejected.error.issues.some((issue) => issue.message.includes('SASL_PLAINTEXT'))).toBe(true)
      }

      const configuration = toApiConfiguration({
        integration_type: 'kafka',
        security_protocol: 'SASL_SSL',
        allow_plaintext: false,
        bootstrap_servers: 'broker.example.com:9093',
        sasl_mechanism: 'SCRAM-SHA-256',
        ...securityDefaults,
        allow_http: true,
      })
      expect(configuration).toMatchObject({ integration_type: 'kafka', allow_http: false })
    })
  })

  describe('getStep1Fields', () => {
    it('returns name and base_url for MCP Server', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.MCP_SERVER)
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.base_url')
    })

    it('returns name and base_url for Ansible Automation Platform', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM)
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.base_url')
    })

    it('returns name and provider fields for LLM Provider', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.LLM_PROVIDER)
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.provider_hint')
      expect(fields).toContain('configuration.base_url')
    })

    it('returns name, base_url, and CA certificate for OpenShift', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.OPENSHIFT)
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.base_url')
      expect(fields).toContain('configuration.ca_certificate')
    })

    it('references valid schema paths that are required for MCP', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: '',
        configuration: { integration_type: 'mcp_server' as const, base_url: '', ...securityDefaults },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        const errorPaths = result.error.issues.map((i) => i.path.join('.'))
        for (const field of getStep1Fields(IntegrationTypeEnum.MCP_SERVER)) {
          expect(errorPaths).toContain(field)
        }
      }
    })

    it('references valid schema paths that are required for Ansible Automation Platform', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: '',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: '',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        const errorPaths = result.error.issues.map((i) => i.path.join('.'))
        for (const field of getStep1Fields(IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM)) {
          expect(errorPaths).toContain(field)
        }
      }
    })

    it('returns name and bootstrap servers for Kafka', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.KAFKA)
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.bootstrap_servers')
      expect(fields).not.toContain('configuration.base_url')
    })

    it('returns only name for unknown integration type', () => {
      const fields = getStep1Fields('unknown_type')
      expect(fields).toEqual(['name'])
    })

    it('includes project_ids when scope is project', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.MCP_SERVER, 'project')
      expect(fields).toContain('project_ids')
      expect(fields).toContain('name')
      expect(fields).toContain('configuration.base_url')
    })

    it('does not include project_ids when scope is global', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.MCP_SERVER, 'global')
      expect(fields).not.toContain('project_ids')
    })

    it('does not include project_ids when scope is undefined', () => {
      const fields = getStep1Fields(IntegrationTypeEnum.MCP_SERVER)
      expect(fields).not.toContain('project_ids')
    })
  })

  describe('getDefaultConfiguration', () => {
    const expectedSecurityDefaults = {
      allow_http: false,
      insecure_skip_tls_verify: false,
      ca_certificate: null,
    }

    it.each([
      [
        IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
        { integration_type: 'ansible_automation_platform', base_url: '', ...expectedSecurityDefaults },
      ],
      [
        IntegrationTypeEnum.LLM_PROVIDER,
        {
          integration_type: 'llm_provider',
          provider_hint: LLMProviderHintEnum.RED_HAT_AI,
          base_url: '',
          ...expectedSecurityDefaults,
        },
      ],
      [IntegrationTypeEnum.MCP_SERVER, { integration_type: 'mcp_server', base_url: '', ...expectedSecurityDefaults }],
      [
        IntegrationTypeEnum.KAFKA,
        {
          integration_type: 'kafka',
          bootstrap_servers: '',
          security_protocol: 'SASL_SSL',
          allow_plaintext: false,
          sasl_mechanism: 'SCRAM-SHA-256',
          ...expectedSecurityDefaults,
        },
      ],
      [
        IntegrationTypeEnum.OPENSHIFT,
        {
          integration_type: 'openshift',
          base_url: '',
          insecure_skip_tls_verify: false,
          allow_http: false,
          ca_certificate: null,
        },
      ],
    ])('returns correct defaults for %s', (integrationType, expected) => {
      expect(getDefaultConfiguration(integrationType)).toEqual(expected)
    })

    it('defaults to MCP server configuration for unknown type', () => {
      expect(getDefaultConfiguration('unknown_type')).toEqual({
        integration_type: 'mcp_server',
        base_url: '',
        ...expectedSecurityDefaults,
      })
    })
  })

  describe('discriminated union', () => {
    it('correctly distinguishes MCP vs LLM vs AAP Gateway configuration branches', () => {
      const mcpResult = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
      })
      const llmResult = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
      })
      const aapResult = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'Gateway',
      })
      expect(mcpResult.success).toBe(true)
      expect(llmResult.success).toBe(true)
      expect(aapResult.success).toBe(true)
      if (mcpResult.success) {
        expect(mcpResult.data.configuration.integration_type).toBe('mcp_server')
      }
      if (llmResult.success) {
        expect(llmResult.data.configuration.integration_type).toBe('llm_provider')
      }
      if (aapResult.success) {
        expect(aapResult.data.configuration.integration_type).toBe('ansible_automation_platform')
      }
    })
  })

  describe('loopback addresses bypass HTTPS requirement', () => {
    it.each([
      ['localhost', 'http://localhost:8080'],
      ['127.0.0.1', 'http://127.0.0.1:8080'],
      ['[::1]', 'http://[::1]:8080'],
    ])('MCP: accepts HTTP for %s when allow_http is false', (_label, url) => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: { integration_type: 'mcp_server' as const, base_url: url, ...securityDefaults },
      })
      expect(result.success).toBe(true)
    })

    it('AAP: accepts HTTP for localhost when allow_http is false', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'http://localhost:8080',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(true)
    })

    it('LLM: accepts HTTP localhost base_url when allow_http is false', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: 'http://localhost:11434',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(true)
    })
  })

  describe('allow_http flag controls scheme validation', () => {
    it('MCP: accepts HTTP non-loopback when allow_http is true', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: {
          integration_type: 'mcp_server' as const,
          base_url: 'http://remote.example.com:8080',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(true)
    })

    it('MCP: accepts HTTPS when allow_http is true', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: {
          integration_type: 'mcp_server' as const,
          base_url: 'https://example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(true)
    })

    it('MCP: rejects FTP when allow_http is true with HTTP/HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: {
          integration_type: 'mcp_server' as const,
          base_url: 'ftp://example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTP or HTTPS URL')).toBe(true)
      }
    })

    it('MCP: rejects HTTP non-loopback when allow_http is false with HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validMcpBase,
        name: 'Server',
        configuration: {
          integration_type: 'mcp_server' as const,
          base_url: 'http://remote.example.com',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTPS URL')).toBe(true)
      }
    })

    it('AAP: accepts HTTP when allow_http is true', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'http://aap.example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(true)
    })

    it('AAP: rejects FTP when allow_http is true with HTTP/HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'ftp://aap.example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTP or HTTPS URL')).toBe(true)
      }
    })

    it('AAP: rejects HTTP when allow_http is false with HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validAapBase,
        name: 'AAP',
        configuration: {
          integration_type: 'ansible_automation_platform' as const,
          base_url: 'http://aap.example.com',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTPS URL')).toBe(true)
      }
    })

    it('LLM: accepts HTTP base_url when allow_http is true', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: 'http://llm.example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(true)
    })

    it('LLM: rejects HTTP base_url when allow_http is false with HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: 'http://llm.example.com',
          ...securityDefaults,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTPS URL')).toBe(true)
      }
    })

    it('LLM: rejects FTP base_url when allow_http is true with HTTP/HTTPS message', () => {
      const result = integrationFormSchema.safeParse({
        ...validLlmBase,
        name: 'Provider',
        configuration: {
          integration_type: 'llm_provider' as const,
          provider_hint: 'red_hat_ai' as const,
          base_url: 'ftp://llm.example.com',
          ...securityDefaults,
          allow_http: true,
        },
      })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues.some((i) => i.message === 'Must be an HTTP or HTTPS URL')).toBe(true)
      }
    })
  })
})

import type { IntegrationsAPI } from '@syntara/contracts'
import { IntegrationTypeEnum } from '@syntara/contracts'
import { z } from 'zod'

import { addRequiredCaCertificateIssue } from './caCertificate'
import { httpIntegrationOriginError } from './httpIntegrationOrigin'

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

function validateUrl(
  url: string | undefined,
  opts: { required: boolean; allowHttp?: boolean; fieldLabel?: string; allowLoopbackHttp?: boolean }
): string | undefined {
  if (!url || url === '') {
    return opts.required ? `${opts.fieldLabel ?? 'URL'} is required` : undefined
  }
  try {
    const parsed = new URL(url)
    const allowLoopback = opts.allowLoopbackHttp ?? true
    const effectiveAllowHttp = (opts.allowHttp ?? false) || (allowLoopback && isLoopback(parsed.hostname))
    if (effectiveAllowHttp) {
      if (!/^https?:$/.test(parsed.protocol)) return 'Must be an HTTP or HTTPS URL'
    } else if (parsed.protocol !== 'https:') {
      return 'Must be an HTTPS URL'
    }
  } catch {
    return 'Must be a valid URL'
  }
  return undefined
}

type EditSchemaData = {
  base_url?: string
  allow_http: boolean
  insecure_skip_tls_verify: boolean
  ca_certificate?: string | null
}

function refineOpenShiftFields(data: EditSchemaData, ctx: z.RefinementCtx) {
  if (data.allow_http) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'OpenShift requires HTTPS',
      path: ['allow_http'],
    })
  }
  if (data.insecure_skip_tls_verify) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'OpenShift requires TLS verification',
      path: ['insecure_skip_tls_verify'],
    })
  }
  const err = validateUrl(data.base_url, {
    required: true,
    allowHttp: data.allow_http,
    fieldLabel: 'API endpoint',
    allowLoopbackHttp: false,
  })
  if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err, path: ['base_url'] })
  addRequiredCaCertificateIssue(data.ca_certificate, ctx)
}

function refineHttpFields(data: EditSchemaData & { management_credential_id: string | null }, ctx: z.RefinementCtx) {
  const error = httpIntegrationOriginError(data.base_url)
  if (error) ctx.addIssue({ code: 'custom', path: ['base_url'], message: error })
  if (!data.management_credential_id)
    ctx.addIssue({
      code: 'custom',
      path: ['management_credential_id'],
      message: 'Select an HTTP bearer credential',
    })
  if (data.allow_http || data.insecure_skip_tls_verify || data.ca_certificate)
    ctx.addIssue({
      code: 'custom',
      path: ['base_url'],
      message: 'HTTP integrations require HTTPS with system certificate verification',
    })
}

export function buildEditSchema(requiresBaseUrl: boolean) {
  return z
    .object({
      name: z.string().min(1, 'Server name / ID is required'),
      description: z.string(),
      integration_type: z.string(),
      base_url: z.string().optional(),
      allow_http: z.boolean(),
      insecure_skip_tls_verify: z.boolean(),
      ca_certificate: z.string().optional().nullable(),
      scope: z.enum(['global', 'project']),
      project_ids: z.array(z.string()).default([]),
      management_credential_id: z.string().nullable(),
    })
    .superRefine((data, ctx) => {
      if (data.scope === 'project' && data.project_ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'At least one project must be selected',
          path: ['project_ids'],
        })
      }
      if (data.integration_type === IntegrationTypeEnum.HTTP) {
        refineHttpFields(data, ctx)
      }
      if (data.integration_type === IntegrationTypeEnum.MCP_SERVER) {
        const err = validateUrl(data.base_url, {
          required: true,
          allowHttp: data.allow_http,
          fieldLabel: 'API URL',
        })
        if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err, path: ['base_url'] })
      }
      if (data.integration_type === IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM) {
        const err = validateUrl(data.base_url, {
          required: true,
          allowHttp: data.allow_http,
          fieldLabel: 'API URL',
        })
        if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err, path: ['base_url'] })
      }
      if (data.integration_type === IntegrationTypeEnum.OPENSHIFT) {
        refineOpenShiftFields(data, ctx)
      }
      if (data.integration_type === IntegrationTypeEnum.LLM_PROVIDER) {
        const err = validateUrl(data.base_url, {
          required: requiresBaseUrl,
          allowHttp: data.allow_http,
          fieldLabel: 'API URL',
        })
        if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, message: err, path: ['base_url'] })
      }
    })
}

export const editIntegrationSchema = buildEditSchema(true)

export type EditIntegrationFormValues = z.infer<typeof editIntegrationSchema>

export type DiscoverResult = IntegrationsAPI.components['schemas']['DiscoverResult']
export type IntegrationRead = IntegrationsAPI.components['schemas']['CatalogIntegrationRead']

function securityFields(values: EditIntegrationFormValues) {
  return {
    allow_http: values.allow_http,
    insecure_skip_tls_verify: values.insecure_skip_tls_verify,
    ca_certificate: values.ca_certificate,
  }
}

export function buildConfiguration(integrationType: string, values: EditIntegrationFormValues, providerHint?: string) {
  if (integrationType === IntegrationTypeEnum.HTTP) {
    return {
      integration_type: IntegrationTypeEnum.HTTP,
      base_url: values.base_url ?? '',
      allow_http: false,
      insecure_skip_tls_verify: false,
      ca_certificate: null,
    }
  }
  if (integrationType === IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM) {
    return {
      integration_type: IntegrationTypeEnum.ANSIBLE_AUTOMATION_PLATFORM,
      base_url: values.base_url ?? '',
      ...securityFields(values),
    }
  }
  if (integrationType === IntegrationTypeEnum.LLM_PROVIDER && providerHint) {
    return {
      integration_type: IntegrationTypeEnum.LLM_PROVIDER,
      provider_hint: providerHint as IntegrationsAPI.components['schemas']['LLMProviderConfiguration']['provider_hint'],
      base_url: values.base_url || undefined,
      ...securityFields(values),
    }
  }
  if (integrationType === IntegrationTypeEnum.OPENSHIFT) {
    return {
      integration_type: IntegrationTypeEnum.OPENSHIFT,
      base_url: values.base_url ?? '',
      allow_http: false,
      insecure_skip_tls_verify: false,
      ca_certificate: values.ca_certificate ?? '',
    }
  }
  return { integration_type: 'mcp_server' as const, base_url: values.base_url ?? '', ...securityFields(values) }
}

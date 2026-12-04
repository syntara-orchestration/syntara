import { describe, expect, it } from 'vitest'

import { buildConfiguration, editIntegrationSchema } from './editIntegrationFormSchema'
import { getDefaultConfiguration, integrationFormSchema } from './form/integrationFormSchema'
import { httpIntegrationOriginError } from './httpIntegrationOrigin'

const security = { allow_http: false, insecure_skip_tls_verify: false, ca_certificate: null }
const credential = '550e8400-e29b-41d4-a716-446655440000'

describe('HTTP integration administration', () => {
  it.each(['https://api.example.com', 'https://api.example.com:8443/'])('accepts trusted origin %s', (origin) => {
    expect(httpIntegrationOriginError(origin)).toBeUndefined()
    const data = integrationFormSchema.parse({
      name: 'Public API',
      integration_type: 'http',
      scope: 'global',
      management_credential_id: credential,
      configuration: { integration_type: 'http', base_url: origin, ...security },
    })
    expect(data.configuration).toMatchObject({ integration_type: 'http', base_url: origin, ...security })
  })

  it.each([
    'http://api.example.com',
    'https://user:secret@api.example.com',
    'https://api.example.com/path',
    'https://api.example.com?token=secret',
    'https://api.example.com/#fragment',
    'invalid',
  ])('rejects unsafe origin %s', (origin) => {
    expect(httpIntegrationOriginError(origin)).toBeDefined()
    expect(
      integrationFormSchema.safeParse({
        name: 'API',
        integration_type: 'http',
        scope: 'global',
        management_credential_id: credential,
        configuration: { integration_type: 'http', base_url: origin, ...security },
      }).success
    ).toBe(false)
  })

  it('requires a bearer credential and verified TLS', () => {
    const base = {
      name: 'API',
      integration_type: 'http',
      scope: 'global',
      configuration: { integration_type: 'http', base_url: 'https://api.example.com', ...security },
    }
    expect(integrationFormSchema.safeParse(base).success).toBe(false)
    expect(
      integrationFormSchema.safeParse({
        ...base,
        management_credential_id: credential,
        configuration: { ...base.configuration, insecure_skip_tls_verify: true },
      }).success
    ).toBe(false)
    expect(getDefaultConfiguration('http')).toEqual({ integration_type: 'http', base_url: '', ...security })
  })

  it('edits HTTP configuration without converting it to an MCP integration', () => {
    const values = editIntegrationSchema.parse({
      name: 'Public API',
      description: '',
      integration_type: 'http',
      base_url: 'https://api.example.com',
      ...security,
      scope: 'global',
      management_credential_id: credential,
    })
    expect(buildConfiguration('http', values)).toEqual({
      integration_type: 'http',
      base_url: 'https://api.example.com',
      ...security,
    })
    expect(editIntegrationSchema.safeParse({ ...values, allow_http: true }).success).toBe(false)
    expect(editIntegrationSchema.safeParse({ ...values, management_credential_id: null }).success).toBe(false)
  })
})

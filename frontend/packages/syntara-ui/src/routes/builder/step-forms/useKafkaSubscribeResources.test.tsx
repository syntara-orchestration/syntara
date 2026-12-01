import type { IntegrationsAPI } from '@syntara/contracts'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { credentialsClient, integrationsFetchClient } from '../../../client'
import { useAllCredentials } from '../components/useAllCredentials'

import { kafkaResourceErrors, useKafkaSubscribeResources } from './useKafkaSubscribeResources'

vi.mock('../../../client', () => ({
  credentialsClient: { useQuery: vi.fn() },
  integrationsFetchClient: { GET: vi.fn() },
}))
vi.mock('../components/useAllCredentials', () => ({ useAllCredentials: vi.fn() }))
const integrationId = '11111111-1111-4111-8111-111111111111'
const credentialId = '22222222-2222-4222-8222-222222222222'
const values = { integrationId, runtimeCredentialId: credentialId }
const integration: IntegrationsAPI.components['schemas']['KafkaIntegrationRead'] = {
  id: integrationId,
  name: 'Kafka',
  integration_type: 'kafka',
  configuration: { integration_type: 'kafka', bootstrap_servers: ['kafka.example.com:9093'] },
  enabled: true,
}

function wrapper({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      {children}
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
    data: { resources: [integration] },
    response: new Response(),
  })
  vi.mocked(credentialsClient.useQuery).mockReturnValue({
    data: { resources: [{ id: 'kafka-type', name: 'Kafka' }] },
    isPending: false,
    isError: false,
  })
  vi.mocked(useAllCredentials).mockReturnValue({
    credentials: [
      { id: credentialId, project_id: 'project-1', name: 'Runtime', credential_type_id: 'kafka-type', enabled: true },
    ],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  })
})

async function renderResources() {
  const { result } = renderHook(() => useKafkaSubscribeResources('project-1'), { wrapper })
  await waitFor(() => expect(result.current.integrations.isPending).toBe(false))
  return result.current
}

describe('Kafka resource validation', () => {
  it('accepts visible enabled Kafka resources and scopes both selectors to the project', async () => {
    const utils = await renderResources()
    expect(kafkaResourceErrors(values, utils)).toEqual({})
    expect(useAllCredentials).toHaveBeenCalledWith({ projectId: 'project-1' })
    expect(integrationsFetchClient.GET).toHaveBeenCalledWith('/kafka_integrations', {
      params: {
        query: { enabled: true, project_id: 'project-1', cursor: undefined, limit: 100 },
      },
    })
  })
  it('allows omitted references in drafts', async () => {
    expect(kafkaResourceErrors({}, await renderResources())).toEqual({})
  })

  it.each([
    { protocol: 'SSL', skipVerification: false, error: undefined },
    {
      protocol: 'SSL',
      skipVerification: true,
      error:
        'Go back to Integration details, open Security, and clear Disable TLS certificate verification to use an mTLS Client Identity.',
    },
    { protocol: 'PLAINTEXT', skipVerification: false, error: 'Select SSL to use an mTLS Client Identity.' },
    { protocol: 'SASL_SSL', skipVerification: false, error: 'Select SSL to use an mTLS Client Identity.' },
  ] as const)('checks $protocol with skip verification $skipVerification', async (settings) => {
    vi.mocked(credentialsClient.useQuery).mockReturnValue({
      data: { resources: [{ id: 'identity-type', name: 'mTLS Client Identity' }] },
      isPending: false,
      isError: false,
    })
    vi.mocked(useAllCredentials).mockReturnValue({
      credentials: [
        {
          id: credentialId,
          project_id: 'project-1',
          name: 'Client identity',
          credential_type_id: 'identity-type',
          enabled: true,
        },
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({
      data: {
        resources: [
          {
            ...integration,
            configuration: {
              ...integration.configuration,
              security_protocol: settings.protocol,
              insecure_skip_tls_verify: settings.skipVerification,
            },
          },
        ],
      },
      response: new Response(),
    })

    expect(kafkaResourceErrors(values, await renderResources()).runtimeCredentialId).toBe(settings.error)
  })

  it('rejects an Integration that disappears from the visible list', async () => {
    vi.mocked(integrationsFetchClient.GET).mockResolvedValue({ data: { resources: [] }, response: new Response() })
    expect(kafkaResourceErrors(values, await renderResources()).integrationId).toBe(
      'Select an available Kafka Integration'
    )
  })
  it.each([false, true])('rejects incompatible or disabled saved credentials (disabled=%s)', async (disabled) => {
    vi.mocked(useAllCredentials).mockReturnValue({
      credentials: [
        {
          id: credentialId,
          project_id: 'project-1',
          name: 'Invalid',
          credential_type_id: disabled ? 'kafka-type' : 'other-type',
          enabled: !disabled,
        },
      ],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    expect(kafkaResourceErrors(values, await renderResources()).runtimeCredentialId).toBe(
      'Select an available Kafka runtime credential you can use'
    )
  })
  it('does not treat credential type loading as a settled empty result', async () => {
    vi.mocked(credentialsClient.useQuery).mockReturnValue({ data: undefined, isPending: true, isError: false })
    expect(kafkaResourceErrors(values, await renderResources()).runtimeCredentialId).toBe(
      'Wait for Kafka credentials to load'
    )
  })
  it('blocks resources when a supporting API request fails', async () => {
    vi.mocked(integrationsFetchClient.GET).mockRejectedValue(new Error('Unavailable'))
    expect(kafkaResourceErrors(values, await renderResources()).integrationId).toBe(
      'Unable to verify the selected Kafka Integration'
    )
  })
})

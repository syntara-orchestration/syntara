import { createServer } from '@mswjs/http-middleware'
import type { FilteringAPI } from '@syntara/contracts'
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handlers } from './handlers'
import { createMockJwt } from './mockJwt'
import { integrations } from './resources/integrations'
import { workflows } from './resources/workflows'

let server: Server
let baseUrl: string
beforeAll(async () => {
  server = createServer(...handlers).listen(0)
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock server did not bind')
  baseUrl = `http://127.0.0.1:${address.port}`
})
afterAll(async () => {
  if (server?.listening)
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
})
const workflow = workflows.find((item) => item.project_id === 'p-001')
const body = {
  integration_id: '11111111-1111-4111-8111-111111111111',
  credential_id: '22222222-2222-4222-8222-222222222222',
  topic: 'orders',
}

function preflight(username: string, parameters: object = body, workflowId = workflow?.id) {
  return fetch(`${baseUrl}/api/v1/workflows/${workflowId}/event_subscriptions/test`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${createMockJwt({ username, userId: username })}`,
    },
    body: JSON.stringify(parameters),
  })
}

describe('Kafka subscription preflight mock', () => {
  it.each(['admin', 'demo', 'project-admin', 'project-user'])(
    'permits %s to check a valid binding without claiming READ/group permissions',
    async (username) => {
      expect(workflow).toBeDefined()
      const response = await preflight(username)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        success: true,
        connection: 'verified',
        topic_metadata: 'verified',
        topic_read: 'unverified',
        group_access: 'unverified',
      })
    }
  )

  it.each(['viewer', 'auditor', 'user', 'unknown-persona'])('denies %s', async (username) => {
    expect((await preflight(username)).status).toBe(403)
  })

  it.each(['project-admin', 'project-user'])('denies %s outside the assigned project', async (username) => {
    const otherWorkflow = workflows.find((item) => item.project_id !== 'p-001')
    expect(otherWorkflow).toBeDefined()
    expect((await preflight(username, body, otherWorkflow?.id)).status).toBe(403)
  })

  it('accepts only project integrations assigned to the workflow project', async () => {
    const index = integrations.findIndex((item) => item.id === body.integration_id)
    const integration = integrations[index]
    if (!integration) throw new Error('Missing Kafka test integration')

    try {
      integrations[index] = { ...integration, scope: 'project', project_ids: ['p-002'] }
      expect((await preflight('admin')).status).toBe(422)
      integrations[index] = { ...integration, scope: 'project', project_ids: ['p-001', 'p-002'] }
      expect((await preflight('admin')).status).toBe(200)
    } finally {
      integrations[index] = integration
    }
  })

  it.each([
    { protocol: 'SSL', skipVerification: false, detail: undefined },
    {
      protocol: 'SSL',
      skipVerification: true,
      detail: 'Turn on TLS certificate verification to use an mTLS Client Identity.',
    },
    { protocol: 'SASL_SSL', skipVerification: false, detail: 'Select SSL to use an mTLS Client Identity.' },
    { protocol: 'PLAINTEXT', skipVerification: false, detail: 'Select SSL to use an mTLS Client Identity.' },
  ] as const)('checks an identity with $protocol and skip verification $skipVerification', async (settings) => {
    const integration = integrations.find((item) => item.id === body.integration_id)
    if (integration?.configuration?.integration_type !== 'kafka') throw new Error('Missing Kafka test integration')
    const configuration = integration.configuration
    integration.configuration = {
      ...configuration,
      security_protocol: settings.protocol,
      insecure_skip_tls_verify: settings.skipVerification,
    }

    try {
      const response = await preflight('admin', {
        ...body,
        credential_id: '88888888-8888-4888-8888-888888888888',
      })

      expect(response.status).toBe(settings.detail ? 422 : 200)
      expect(await response.json()).toMatchObject(
        settings.detail ? { detail: settings.detail } : { success: true, connection: 'verified' }
      )
    } finally {
      integration.configuration = configuration
    }
  })

  it.each([
    { ...body, topic: 'orders.*' },
    { ...body, credential_id: '' },
    { ...body, integration_id: 'other' },
  ])('rejects invalid bindings', async (parameters) => {
    expect((await preflight('admin', parameters)).status).toBe(422)
  })
})

describe('Kafka filter test mock', () => {
  const sampleInput = {
    key: { kind: 'text', text: 'order-42' },
    headers: {},
    metadata: { topic: 'orders' },
    payload: { state: 'decoded', value: { status: 'ready' } },
  }

  function testFilter(body: FilteringAPI.components['schemas']['FilterTestRequest']) {
    return fetch(`${baseUrl}/api/v1/filtering/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  it.each([
    ['true', 'match'],
    ['false', 'no_match'],
    ['input.missing', 'no_match'],
    ['constructor', 'evaluation_error'],
    ['', 'match'],
    ['  \n', 'match'],
    [null, 'match'],
    [undefined, 'match'],
  ] as const)('returns the contracted outcome for fixture %s', async (expression, outcome) => {
    const response = await testFilter({ expression, input: sampleInput })
    expect(response.status).toBe(200)
    expect(await response.json()).toStrictEqual(
      outcome === 'evaluation_error' ? { outcome, error_code: 'filter_evaluation_failed' } : { outcome }
    )
  })

  it('uses a non-boolean expression for the evaluation-error fixture', async () => {
    const response = await testFilter({ expression: 'input', input: sampleInput })
    expect(response.status).toBe(200)
    expect(await response.json()).toStrictEqual({ outcome: 'evaluation_error', error_code: 'filter_non_boolean' })
  })

  it('returns safe configuration errors with compiler locations', async () => {
    const response = await testFilter({ expression: 'input.', input: { private: 'sample data' } })
    expect(response.status).toBe(422)
    expect(await response.json()).toStrictEqual({
      type: 'https://api.example.com/errors/validation-error',
      title: 'Invalid CEL filter expression',
      detail: 'filter_invalid_syntax',
      code: 'filter_invalid_syntax',
      retryable: false,
      line: 1,
      column: 7,
    })
  })
})

it('returns the same safe CEL field finding on Save and Verify without rewriting source', async () => {
  const source = 'input.'
  const definition = {
    schema_version: '2.0.0',
    name: 'Filter validation',
    triggers: [{ id: 'incoming', type: 'event_subscribe_trigger', parameters: { filter: { expression: source } } }],
    nodes: [],
    edges: [],
  }
  const headers = { 'Content-Type': 'application/json' }
  const expected = {
    message: 'CEL filter: Syntax error at line 1, column 7.',
    node_id: 'incoming',
    field_path: 'parameters.filter.expression',
  }
  const saved = await fetch(`${baseUrl}/api/v1/workflows`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'Filter validation', project_id: 'p-001', workflow_definition: definition }),
  })
  expect(saved.status).toBe(422)
  expect((await saved.json()).validation_result.findings).toContainEqual(expect.objectContaining(expected))
  const verified = await fetch(`${baseUrl}/api/v1/workflows/validate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ workflow_definition: definition }),
  })
  expect((await verified.json()).findings).toContainEqual(expect.objectContaining(expected))
  const updated = await fetch(`${baseUrl}/api/v1/workflows/${workflow?.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ workflow_definition: definition }),
  })
  expect(updated.status).toBe(422)
  expect((await updated.json()).validation_result.findings).toContainEqual(expect.objectContaining(expected))
  expect(definition.triggers[0].parameters.filter.expression).toBe(source)
})

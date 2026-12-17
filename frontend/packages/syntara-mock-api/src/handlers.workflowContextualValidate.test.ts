import { createServer } from '@mswjs/http-middleware'
import type { Server } from 'http'
import { v4 as uuidv4 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handlers } from './handlers'

// Contract tests for the contextual validation mock (POST /workflows/:workflowId/validate).
// They pin the mock to the real backend contract: 200 ValidationResult for a valid definition,
// and a 422 application/problem+json envelope (code WORKFLOW_DEFINITION_INVALID, findings under
// validation_result) for an invalid one, so mock-backed runs exercise the same paths as the real backend.

let server: Server
let baseUrl: string
const JSON_HEADERS = { 'Content-Type': 'application/json' }

beforeAll(async () => {
  const app = createServer(...handlers) as unknown as { listen: (port: number) => Server }
  server = app.listen(0)
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock API did not bind a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const VALID_DEFINITION = {
  schema_version: '2.0.0',
  triggers: [{ id: 'manual_entry', type: 'manual_trigger', parameters: {} }],
  nodes: [{ id: 'step1', type: 'script_python', parameters: { code: "print('x')" } }],
  edges: [{ from: 'manual_entry', to: 'step1' }],
}

async function createWorkflow(definition: Record<string, unknown>): Promise<string> {
  const name = `ctx-validate-${uuidv4()}`
  const response = await fetch(`${baseUrl}/api/v1/workflows`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name, project_id: 'p-001', workflow_definition: { name, ...definition } }),
  })
  expect(response.status).toBe(201)
  const created: unknown = await response.json()
  if (!isRecord(created) || typeof created.id !== 'string') {
    throw new Error('workflow creation response did not include an id')
  }
  return created.id
}

async function validateInContext(workflowId: string, candidate: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/api/v1/workflows/${workflowId}/validate`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ workflow_definition: candidate }),
  })
}

describe('POST /workflows/:workflowId/validate mock contract', () => {
  it('returns 200 with a ValidationResult for a valid definition', async () => {
    const workflowId = await createWorkflow(VALID_DEFINITION)
    const response = await validateInContext(workflowId, VALID_DEFINITION)

    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    expect(body).toMatchObject({ is_valid: true, error_count: 0, warning_count: 0, findings: [] })
  })

  it('rejects an invalid definition with HTTP 422 problem+json matching the backend contract', async () => {
    const workflowId = await createWorkflow(VALID_DEFINITION)
    const response = await validateInContext(workflowId, {
      schema_version: '2.0.0',
      triggers: [],
      nodes: [],
      edges: [],
    })

    expect(response.status).toBe(422)
    expect(response.headers.get('content-type')).toContain('application/problem+json')

    const body: unknown = await response.json()
    if (!isRecord(body)) throw new Error('response body was not an object')
    expect(body).toMatchObject({
      type: 'https://api.example.com/errors/validation-error',
      title: 'Workflow Definition Invalid',
      detail: 'The workflow definition failed validation',
      code: 'WORKFLOW_DEFINITION_INVALID',
      retryable: false,
    })

    const validationResult = body.validation_result
    if (!isRecord(validationResult)) throw new Error('validation_result missing from problem detail')
    expect(validationResult.is_valid).toBe(false)
    expect(typeof validationResult.error_count).toBe('number')
    expect(validationResult.error_count as number).toBeGreaterThan(0)
    expect(validationResult.warning_count).toBe(0)
    expect(Array.isArray(validationResult.findings)).toBe(true)
    const findings = validationResult.findings as Array<Record<string, unknown>>
    expect(findings.length).toBe(validationResult.error_count)
    for (const finding of findings) {
      expect(finding).toMatchObject({ severity: 'error', message: expect.any(String) })
    }
  })

  it('returns 404 for an unknown workflow id', async () => {
    const response = await validateInContext(`missing-${uuidv4()}`, VALID_DEFINITION)
    expect(response.status).toBe(404)
  })
})

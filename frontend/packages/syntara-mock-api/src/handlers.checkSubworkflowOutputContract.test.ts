import { createServer } from '@mswjs/http-middleware'
import type { Server } from 'http'
import { v4 as uuidv4 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handlers } from './handlers'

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

// --- builders -------------------------------------------------------------------------------------

function objectSchema(properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> {
  return { type: 'object', properties, required }
}

type TriggerSpec = { id: string; name?: string; outputSchema?: unknown }

/** A workflow definition with a manual entry trigger plus the given sub-workflow triggers. */
function definitionWith(triggers: TriggerSpec[]): Record<string, unknown> {
  return {
    schema_version: '2.0.0',
    triggers: [
      { id: 'manual_entry', type: 'manual_trigger', parameters: {} },
      ...triggers.map((trigger) => ({
        id: trigger.id,
        ...(trigger.name ? { name: trigger.name } : {}),
        type: 'subworkflow_trigger',
        parameters: trigger.outputSchema === undefined ? {} : { output_schema: trigger.outputSchema },
      })),
    ],
    nodes: [{ id: 'child_script', type: 'script_python', parameters: { code: "print('child')" } }],
    edges: [{ from: 'manual_entry', to: 'child_script' }],
  }
}

// --- http helpers ---------------------------------------------------------------------------------

async function createWorkflow(definition: Record<string, unknown>): Promise<string> {
  const name = `contract-${uuidv4()}`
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

async function publishVersion1(workflowId: string): Promise<Response> {
  return fetch(`${baseUrl}/api/v1/workflows/${workflowId}/versions/1/publish`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ expected_version: 1 }),
  })
}

/** Create a workflow at the given baseline definition and publish version 1 as the contract baseline. */
async function createPublished(baseline: Record<string, unknown>): Promise<string> {
  const workflowId = await createWorkflow(baseline)
  const publishResponse = await publishVersion1(workflowId)
  expect(publishResponse.status).toBe(200)
  return workflowId
}

async function reviewContract(
  workflowId: string,
  candidate: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await fetch(`${baseUrl}/api/v1/workflows/${workflowId}/check_subworkflow_output_contract_changes`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ workflow_definition: candidate }),
  })
  // The regression Helen flagged: a missing handler 404s here, the review resolves null, and publish aborts.
  expect(response.status).toBe(200)
  const result: unknown = await response.json()
  if (!isRecord(result)) throw new Error('contract review response was not an object')
  return result
}

/** Flatten every change across trigger groups under the given response key. */
function changesUnder(
  result: Record<string, unknown>,
  key: 'triggers' | 'contract_changes'
): Record<string, unknown>[] {
  const groups = result[key]
  if (!Array.isArray(groups)) return []
  const flattened: Record<string, unknown>[] = []
  for (const group of groups) {
    if (isRecord(group) && Array.isArray(group.changes)) {
      for (const change of group.changes) if (isRecord(change)) flattened.push(change)
    }
  }
  return flattened
}

// --- tests ----------------------------------------------------------------------------------------

describe('check_subworkflow_output_contract_changes mock', () => {
  it('initial publish (no previously published version): no changes, returns 200, publish proceeds', async () => {
    const definition = definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }, ['a']) }])
    const workflowId = await createWorkflow(definition) // created, not yet published -> no baseline

    const review = await reviewContract(workflowId, definition)
    expect(review.has_breaking_changes).toBe(false)
    expect(review.has_contract_changes).toBe(false)
    expect(review.triggers).toEqual([])
    expect(review.contract_changes).toEqual([])
    expect(review.parent_workflows).toEqual([])

    // The retained mock-mode publish regression: the review did not 404, so publish proceeds.
    const publishResponse = await publishVersion1(workflowId)
    expect(publishResponse.status).toBe(200)
  })

  it('unchanged output contract: no breaking or contract changes', async () => {
    const schema = objectSchema({ a: { type: 'string' } }, ['a'])
    const workflowId = await createPublished(definitionWith([{ id: 'child', outputSchema: schema }]))

    const review = await reviewContract(workflowId, definitionWith([{ id: 'child', outputSchema: schema }]))
    expect(review.has_breaking_changes).toBe(false)
    expect(review.has_contract_changes).toBe(false)
  })

  it('removed output: breaking removed_output change', async () => {
    const workflowId = await createPublished(
      definitionWith([
        { id: 'child', outputSchema: objectSchema({ a: { type: 'string' }, b: { type: 'string' } }, ['a', 'b']) },
      ])
    )
    const review = await reviewContract(
      workflowId,
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }, ['a']) }])
    )
    expect(review.has_breaking_changes).toBe(true)
    expect(changesUnder(review, 'triggers')).toContainEqual(
      expect.objectContaining({ change_type: 'removed_output', field_path: 'b', old_type: 'string', new_type: null })
    )
  })

  it('changed output type: breaking type_change', async () => {
    const workflowId = await createPublished(
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }, ['a']) }])
    )
    const review = await reviewContract(
      workflowId,
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'integer' } }, ['a']) }])
    )
    expect(review.has_breaking_changes).toBe(true)
    expect(changesUnder(review, 'triggers')).toContainEqual(
      expect.objectContaining({ change_type: 'type_change', field_path: 'a', old_type: 'string', new_type: 'integer' })
    )
  })

  it('removed sub-workflow trigger: breaking removed_trigger', async () => {
    const workflowId = await createPublished(
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }, ['a']) }])
    )
    const review = await reviewContract(workflowId, definitionWith([])) // candidate drops the sub-workflow trigger
    expect(review.has_breaking_changes).toBe(true)
    expect(changesUnder(review, 'triggers')).toContainEqual(
      expect.objectContaining({ change_type: 'removed_trigger', field_path: 'child' })
    )
  })

  it('newly required output: breaking required_output', async () => {
    const workflowId = await createPublished(
      definitionWith([
        { id: 'child', outputSchema: objectSchema({ a: { type: 'string' }, b: { type: 'string' } }, ['a']) },
      ])
    )
    const review = await reviewContract(
      workflowId,
      definitionWith([
        { id: 'child', outputSchema: objectSchema({ a: { type: 'string' }, b: { type: 'string' } }, ['a', 'b']) },
      ])
    )
    expect(review.has_breaking_changes).toBe(true)
    expect(changesUnder(review, 'triggers')).toContainEqual(
      expect.objectContaining({ change_type: 'required_output', field_path: 'b' })
    )
  })

  it('non-breaking optional output addition: contract change only, publish not blocked', async () => {
    const workflowId = await createPublished(
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }, ['a']) }])
    )
    const review = await reviewContract(
      workflowId,
      definitionWith([
        { id: 'child', outputSchema: objectSchema({ a: { type: 'string' }, c: { type: 'string' } }, ['a']) },
      ])
    )
    expect(review.has_breaking_changes).toBe(false)
    expect(review.has_contract_changes).toBe(true)
    expect(changesUnder(review, 'contract_changes')).toContainEqual(
      expect.objectContaining({ change_type: 'added_output', field_path: 'c', is_breaking: false })
    )
  })

  it('nested output schema change: breaking change on the nested field path', async () => {
    const nestedBaseline = objectSchema({ a: objectSchema({ x: { type: 'string' } }, ['x']) }, ['a'])
    const nestedCandidate = objectSchema({ a: objectSchema({}, []) }, ['a']) // nested x removed
    const workflowId = await createPublished(definitionWith([{ id: 'child', outputSchema: nestedBaseline }]))

    const review = await reviewContract(workflowId, definitionWith([{ id: 'child', outputSchema: nestedCandidate }]))
    expect(review.has_breaking_changes).toBe(true)
    expect(changesUnder(review, 'triggers')).toContainEqual(
      expect.objectContaining({ change_type: 'removed_output', field_path: 'a.x' })
    )
  })

  it('returns a valid 200 (not 404) for an unknown/unpublished workflow, matching the original mock', async () => {
    const review = await reviewContract(
      uuidv4(),
      definitionWith([{ id: 'child', outputSchema: objectSchema({ a: { type: 'string' } }) }])
    )
    expect(review.has_breaking_changes).toBe(false)
    expect(review.has_contract_changes).toBe(false)
    expect(review.triggers).toEqual([])
    expect(review.parent_workflows).toEqual([])
  })
})

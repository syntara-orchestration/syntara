import { createServer } from '@mswjs/http-middleware'
import type { Server } from 'http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handlers } from './handlers'

let server: Server
let baseUrl: string

beforeAll(async () => {
  const app = createServer(...handlers) as unknown as { listen: (port: number) => Server }
  server = app.listen(0)
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('mock API did not bind to a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
})

async function getTargetOptions(username = 'admin', query = ''): Promise<Response> {
  return fetch(`${baseUrl}/api/execution_plane/v1/execution_target_options${query}`, {
    headers: { Authorization: `Bearer mock-token-${username}` },
  })
}

type TargetOption = Record<string, unknown>
type TargetOptionsResponse = { resources: TargetOption[] }

function isTargetOption(value: unknown): value is TargetOption {
  return typeof value === 'object' && value !== null
}

function isTargetOptionsResponse(value: unknown): value is TargetOptionsResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    'resources' in value &&
    Array.isArray(value.resources) &&
    value.resources.every(isTargetOption)
  )
}

describe('GET /api/execution_plane/v1/execution_target_options', () => {
  it('returns minimal enabled options for a project workflow author', async () => {
    const response = await getTargetOptions('puser')
    expect(response.status).toBe(200)
    const body: unknown = await response.json()
    if (!isTargetOptionsResponse(body)) throw new Error('mock API returned an unexpected target options response')
    expect(body.resources.length).toBeGreaterThan(0)
    expect(body.resources.every((target) => Object.keys(target).sort().join() === 'id,is_default,name')).toBe(true)
  })

  it('denies users without workflow authoring permissions', async () => {
    const response = await getTargetOptions('viewer')
    expect(response.status).toBe(403)
  })

  it('rejects unsupported filters', async () => {
    const response = await getTargetOptions('puser', '?labels[env]=prod')
    expect(response.status).toBe(422)
  })
})

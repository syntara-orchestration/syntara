import { createServer } from '@mswjs/http-middleware'
import type { Server } from 'http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handlers } from './handlers'
import { projectWriteDeniedStepTypes, writeDeniedStepTypes } from './resources/stepTypes'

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
  if (address === null || typeof address === 'string') throw new Error('mock API did not bind a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
})

type StepTypePermission = {
  kind: string
  category: string
  can_write: boolean
  blocked_by: {
    kind: string
    label: string
    is_project_scoped: boolean
  } | null
}

const listStepTypes = async (query: string): Promise<Response> => fetch(`${baseUrl}/api/v1/step_types?${query}`)

const FIRST_PROJECT_ID = 'p-001'
const SECOND_PROJECT_ID = 'p-002'

describe('GET /api/v1/step_types', () => {
  it('requires a project_id', async () => {
    const response = await fetch(`${baseUrl}/api/v1/step_types`)
    expect(response.status).toBe(422)
  })

  it('rejects an unknown project', async () => {
    const response = await listStepTypes('project_id=00000000-0000-0000-0000-000000000000')
    expect(response.status).toBe(404)
  })

  it('serves every step type as writable by default', async () => {
    const response = await listStepTypes(`project_id=${FIRST_PROJECT_ID}`)
    expect(response.status).toBe(200)
    const entries = (await response.json()) as StepTypePermission[]
    const byKind = new Map(entries.map((entry) => [entry.kind, entry]))
    expect(byKind.size).toBeGreaterThan(0)
    expect(byKind.get('script_bash')).toMatchObject({ category: 'action', can_write: true, blocked_by: null })
    expect(byKind.get('condition')).toMatchObject({ category: 'flow_control', can_write: true })
    expect(byKind.get('manual_trigger')).toMatchObject({ category: 'trigger', can_write: true })
  })

  it('reports a global deny as blocked in every project', async () => {
    writeDeniedStepTypes.push('script_bash')
    try {
      for (const projectId of [FIRST_PROJECT_ID, SECOND_PROJECT_ID]) {
        const response = await listStepTypes(`project_id=${projectId}`)
        const entries = (await response.json()) as StepTypePermission[]
        const script = entries.find((entry) => entry.kind === 'script_bash')
        expect(script?.can_write).toBe(false)
        expect(script?.blocked_by).toEqual({ kind: 'script_bash', label: 'Bash Script', is_project_scoped: false })
      }
    } finally {
      writeDeniedStepTypes.length = 0
    }
  })

  it('reports a project deny as blocked only in that project', async () => {
    // p-001 is the 'default' project; p-002 is 'alice-sandbox'.
    projectWriteDeniedStepTypes['default'] = ['script_bash']
    try {
      const blocked = (await (await listStepTypes(`project_id=${FIRST_PROJECT_ID}`)).json()) as StepTypePermission[]
      expect(blocked.find((entry) => entry.kind === 'script_bash')?.blocked_by).toEqual({
        kind: 'script_bash',
        label: 'Bash Script',
        is_project_scoped: true,
      })

      const elsewhere = (await (await listStepTypes(`project_id=${SECOND_PROJECT_ID}`)).json()) as StepTypePermission[]
      expect(elsewhere.find((entry) => entry.kind === 'script_bash')).toMatchObject({
        can_write: true,
        blocked_by: null,
      })
    } finally {
      delete projectWriteDeniedStepTypes['default']
    }
  })
})

describe('POST /api/v1/authz/can_i', () => {
  it.each([false, true])(
    'reports the same step-type scope as the palette when a system deny overlaps: %s',
    async (systemDeny) => {
      projectWriteDeniedStepTypes['default'] = ['script_bash']
      if (systemDeny) writeDeniedStepTypes.push('script_bash')
      try {
        const response = await fetch(`${baseUrl}/api/v1/authz/can_i`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'write',
            resource_type: 'step_type',
            resource_project: FIRST_PROJECT_ID,
            resource_labels: { kind: 'script_bash' },
          }),
        })
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          allowed: false,
          denied: true,
          is_project_scoped: !systemDeny,
        })
      } finally {
        delete projectWriteDeniedStepTypes['default']
        writeDeniedStepTypes.length = 0
      }
    }
  )
})

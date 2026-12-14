import { createServer } from '@mswjs/http-middleware'
import type { Server } from 'http'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ActivityTypeEnum, ExecutionStatusEnum } from '@syntara/contracts'

import { handlers } from './handlers'
import { activityExecutions } from './resources/activityExecutions'
import { executions } from './resources/executions'
import { formPrompts } from './resources/formPrompts'

let server: Server | undefined
let baseUrl: string

const execution = executions.find((row) => row.id === 'exec-form-prompt-textarea-layout')
const prompt = formPrompts.find((row) => row.id === 'fp-exec-form-prompt-textarea-layout')
const activity = activityExecutions['exec-form-prompt-textarea-layout']?.find(
  (row) => row.activity_name === 'layout_check'
)

if (!execution || !prompt || !activity) {
  throw new Error('Form-prompt submission mock seeds are missing')
}

const originalExecution = structuredClone(execution)
const originalPrompt = structuredClone(prompt)
const originalActivity = structuredClone(activity)

beforeAll(async () => {
  const app = createServer(...handlers) as unknown as { listen: (port: number, host: string) => Server }
  const listeningServer = app.listen(0, '127.0.0.1')
  server = listeningServer
  await new Promise<void>((resolve, reject) => {
    listeningServer.once('listening', resolve)
    listeningServer.once('error', reject)
  })
  const address = listeningServer.address()
  if (address === null || typeof address === 'string') throw new Error('mock API did not bind a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  const serverToClose = server
  if (serverToClose?.listening) {
    await new Promise<void>((resolve, reject) => serverToClose.close((err) => (err ? reject(err) : resolve())))
  }
  Object.assign(execution, originalExecution)
  Object.assign(prompt, originalPrompt)
  Object.assign(activity, originalActivity)
})

beforeEach(() => {
  Object.assign(execution, {
    status: ExecutionStatusEnum.PAUSED,
    approval_pending: false,
    input_pending: true,
    current_activities: [
      { activity_name: 'layout_check', temporal_activity_id: 'layout_check-activity', iteration: null },
    ],
  })
  Object.assign(prompt, {
    status: 'pending',
    response_data: null,
    responded_at: null,
    responded_by: null,
  })
  Object.assign(activity, {
    node_type: ActivityTypeEnum.FORM_PROMPT,
    status: 'waiting',
    completed_at: null,
    output_data: null,
  })
})

describe('POST /form_prompts/:id/submit', () => {
  it('includes each paused form-prompt seed in the waiting-for-input filter', async () => {
    const response = await fetch(`${baseUrl}/api/v1/executions?input_pending=true&limit=100`)
    const body = (await response.json()) as {
      resources: Array<{ id: string; input_pending?: boolean }>
    }
    const waitingById = new Map(body.resources.map((row) => [row.id, row.input_pending]))

    expect(waitingById.get('exec-form-prompt')).toBe(true)
    expect(waitingById.get('exec-form-prompt-textarea-layout')).toBe(true)
    expect(waitingById.get('exec-form-prompt-alice')).toBe(true)
  })

  it('resumes the execution and removes it from the waiting-for-input list', async () => {
    const response = await fetch(`${baseUrl}/api/v1/form_prompts/${prompt.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response_data: { summary: 'Ready', details: 'Reviewed' } }),
    })

    expect(response.status).toBe(200)
    expect(prompt.status).toBe('submitted')
    expect(execution.input_pending).toBe(false)
    expect(execution.status).toBe(ExecutionStatusEnum.RUNNING)
    expect(execution.current_activities).toEqual([])
    expect(activity.status).toBe('completed')

    const waitingExecutionsResponse = await fetch(`${baseUrl}/api/v1/executions?input_pending=true`)
    const waitingExecutions = (await waitingExecutionsResponse.json()) as { resources: Array<{ id: string }> }
    expect(waitingExecutions.resources.some((row) => row.id === execution.id)).toBe(false)
  })
})

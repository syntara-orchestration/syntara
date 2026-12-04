import { describe, expect, it } from 'vitest'

import {
  formPromptClosedStatusLabel,
  isFormPromptPastResponseTimeout,
  isFormPromptResponsePending,
} from './formPromptResponseState'

const basePrompt = {
  id: 'fp-1',
  execution_id: 'exec-1',
  project_id: 'proj-1',
  prompt_node_id: 'node',
  name: 'Form',
  status: 'pending' as const,
  responders_configured: false,
  form_definition: { fields: [] },
  timeout_at: '2030-01-01T00:00:00.000Z',
}

describe('formPromptResponseState', () => {
  it('treats pending prompt before timeout as open', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z')
    expect(isFormPromptResponsePending({ ...basePrompt, status: 'pending' }, now)).toBe(true)
  })

  it('closes response window after timeout_at even when status is still pending', () => {
    const now = Date.parse('2030-06-01T00:00:00.000Z')
    expect(isFormPromptResponsePending({ ...basePrompt, status: 'pending' }, now)).toBe(false)
  })

  it('closes form when status is expired before timeout_at', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z')
    const expiredPrompt = { ...basePrompt, status: 'expired' as const }

    expect(isFormPromptResponsePending(expiredPrompt, now)).toBe(false)
    expect(formPromptClosedStatusLabel(expiredPrompt, now)).toBe('expired')
  })

  it('closes form when status is cancelled', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z')

    expect(isFormPromptResponsePending({ ...basePrompt, status: 'cancelled' }, now)).toBe(false)
  })

  it('labels closed state as expired when past timeout', () => {
    const now = Date.parse('2030-06-01T00:00:00.000Z')
    expect(isFormPromptPastResponseTimeout(basePrompt.timeout_at, now)).toBe(true)
    expect(formPromptClosedStatusLabel({ ...basePrompt, status: 'pending' }, now)).toBe('expired')
  })
})

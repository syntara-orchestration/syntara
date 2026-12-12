import { describe, expect, it } from 'vitest'

import { aiAgentFormSchema } from './aiAgentFormSchema'

const validBase = {
  name: 'Task Agent',
  prompt: 'Summarize the input',
  llm_model_id: 'model-uuid',
  credential_id: '550e8400-e29b-41d4-a716-446655440000',
}

describe('aiAgentFormSchema', () => {
  it('requires prompt, model, and credential for publish-ready configuration', () => {
    const result = aiAgentFormSchema.safeParse({
      name: 'Task Agent',
      prompt: '',
      llm_model_id: '',
      credential_id: '',
    })
    expect(result.success).toBe(false)
    if (!result.success) {
      const paths = result.error.issues.map((issue) => issue.path[0])
      expect(paths).toContain('prompt')
      expect(paths).toContain('llm_model_id')
      expect(paths).toContain('credential_id')
    }
  })

  it('accepts a complete agent configuration', () => {
    const result = aiAgentFormSchema.safeParse(validBase)
    expect(result.success).toBe(true)
  })
})

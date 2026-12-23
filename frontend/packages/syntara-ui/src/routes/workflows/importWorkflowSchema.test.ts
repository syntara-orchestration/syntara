import { describe, expect, it } from 'vitest'

import {
  IMPORT_WORKFLOW_NAME_MAX_LENGTH,
  importWorkflowSchema,
  normalizeImportedWorkflowName,
} from './importWorkflowSchema'

describe('normalizeImportedWorkflowName', () => {
  it('strips markup-like tags from uploaded names', () => {
    expect(normalizeImportedWorkflowName('<script>alert(1)</script>Imported')).toBe('alert(1)Imported')
  })

  it('removes control characters and trims whitespace', () => {
    expect(normalizeImportedWorkflowName('  safe\u0007name  ')).toBe('safename')
  })

  it('truncates names longer than the import limit', () => {
    const longName = 'a'.repeat(IMPORT_WORKFLOW_NAME_MAX_LENGTH + 10)
    expect(normalizeImportedWorkflowName(longName)).toHaveLength(IMPORT_WORKFLOW_NAME_MAX_LENGTH)
  })
})

describe('importWorkflowSchema', () => {
  it('validates the workflow name without rewriting user-entered text', () => {
    const file = new File(['{}'], 'workflow.json', { type: 'application/json' })

    const result = importWorkflowSchema.safeParse({
      name: 'Run <dev> deploy',
      file,
    })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.name).toBe('Run <dev> deploy')
    }
  })
})

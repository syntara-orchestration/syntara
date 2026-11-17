import { describe, expect, it } from 'vitest'

import { createWorkflowPath } from './createWorkflowPath'

describe('createWorkflowPath', () => {
  it('includes the project that should pre-fill the picker', () => {
    expect(createWorkflowPath('payments')).toBe('/workflow-builder/new?projectId=payments')
  })

  it('opens the picker without pre-filling a project', () => {
    expect(createWorkflowPath()).toBe('/workflow-builder/new')
  })
})

import { describe, expect, it } from 'vitest'

import { getAddModeFormId } from './StepDetailsPanel'

// Regression guard for the add-step Create button. The toolbar submits a step by
// document.getElementById(formId).requestSubmit(), so the id returned here MUST match
// the form's StepFormContainer id. A mismatch makes Create silently no-op (no submit,
// no request, no toast). 'action'/'sub-workflow' are RegistryStepId.ACTION / SUB_WORKFLOW.
describe('getAddModeFormId', () => {
  it('maps the Sub-workflow action subtype to SubWorkflowNodeForm’s container id', () => {
    expect(getAddModeFormId('action', 'sub-workflow')).toBe('sub-workflow-node-form')
  })

  it('maps the script and API action subtypes to the action form', () => {
    expect(getAddModeFormId('action', 'action-script-python')).toBe('action-step-form')
    expect(getAddModeFormId('action', 'action-api')).toBe('action-step-form')
  })
})

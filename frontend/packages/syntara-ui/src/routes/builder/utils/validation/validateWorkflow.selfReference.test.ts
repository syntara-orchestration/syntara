import { describe, expect, it } from 'vitest'

import { validateWorkflow } from './validateWorkflow'

/**
 * Integration: the direct self-reference rule is registered in validateWorkflow's ERROR_RULES
 * and honors ValidationContext.currentWorkflowId (threaded from the explicit Verify path).
 */
describe('validateWorkflow — direct self-reference wiring', () => {
  const selfRefStep = {
    id: 'call_self',
    name: 'Call myself',
    type: 'sub_workflow',
    parameters: { workflow_id: 'wf-1', trigger_node_id: 't' },
  } as never
  const edges = [
    { id: 'e', source: 't0', target: 'call_self', sourceHandle: 'source', targetHandle: 'target' },
  ] as never

  it('surfaces the self-reference error when the current workflow id matches', () => {
    const result = validateWorkflow([selfRefStep], edges, { currentWorkflowId: 'wf-1' })
    const selfRef = result.errors.find((e) => e.rule === 'no-self-referencing-subworkflow')
    expect(selfRef).toBeDefined()
    expect(selfRef?.nodeId).toBe('call_self')
    expect(selfRef?.severity).toBe('error')
  })

  it('does not surface it for a new workflow (no current workflow id)', () => {
    const result = validateWorkflow([selfRefStep], edges, {})
    expect(result.errors.some((e) => e.rule === 'no-self-referencing-subworkflow')).toBe(false)
  })

  it('does not surface it when the step targets a different workflow', () => {
    const other = {
      id: 'call_self',
      name: 'Call myself',
      type: 'sub_workflow',
      parameters: { workflow_id: 'wf-other', trigger_node_id: 't' },
    } as never
    const result = validateWorkflow([other], edges, { currentWorkflowId: 'wf-1' })
    expect(result.errors.some((e) => e.rule === 'no-self-referencing-subworkflow')).toBe(false)
  })
})

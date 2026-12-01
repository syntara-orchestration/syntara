import { describe, expect, it } from 'vitest'

import { validateNoSelfReferencingSubworkflow } from './validateNoSelfReferencingSubworkflow'

const sub = (id: string, workflowId?: unknown, name?: string) =>
  ({ id, name, type: 'sub_workflow', parameters: workflowId === undefined ? {} : { workflow_id: workflowId } }) as never

describe('validateNoSelfReferencingSubworkflow', () => {
  it('flags a sub-workflow step pointing at the workflow being edited (with step name)', () => {
    const errors = validateNoSelfReferencingSubworkflow([sub('n1', 'wf-self', 'Call myself')], [], {
      currentWorkflowId: 'wf-self',
    })
    expect(errors).toHaveLength(1)
    expect(errors[0].severity).toBe('error')
    expect(errors[0].nodeId).toBe('n1')
    expect(errors[0].rule).toBe('no-self-referencing-subworkflow')
    expect(errors[0].message).toContain('Call myself')
    expect(errors[0].message).toContain('call itself')
  })

  it('falls back to the node id when the step has no name', () => {
    const errors = validateNoSelfReferencingSubworkflow([sub('node_42', 'wf-self')], [], {
      currentWorkflowId: 'wf-self',
    })
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toContain('node_42')
  })

  it('allows a sub-workflow step pointing at a different workflow', () => {
    expect(validateNoSelfReferencingSubworkflow([sub('n1', 'wf-other')], [], { currentWorkflowId: 'wf-self' })).toEqual(
      []
    )
  })

  it('flags every offending node when multiple self-reference the workflow', () => {
    const errors = validateNoSelfReferencingSubworkflow(
      [sub('n1', 'wf-self', 'First'), sub('n2', 'wf-other'), sub('n3', 'wf-self', 'Third')],
      [],
      { currentWorkflowId: 'wf-self' }
    )
    expect(errors.map((e) => e.nodeId)).toEqual(['n1', 'n3'])
  })

  it('skips the check when no current workflow id is available (new workflow)', () => {
    expect(validateNoSelfReferencingSubworkflow([sub('n1', 'wf-self')], [], {})).toEqual([])
    expect(validateNoSelfReferencingSubworkflow([sub('n1', 'wf-self')], [], undefined)).toEqual([])
  })

  it('ignores non sub-workflow nodes even if they carry a matching workflow_id', () => {
    const script = { id: 's', type: 'script', parameters: { workflow_id: 'wf-self' } } as never
    expect(validateNoSelfReferencingSubworkflow([script], [], { currentWorkflowId: 'wf-self' })).toEqual([])
  })

  it('tolerates missing or non-string sub-workflow parameters', () => {
    expect(validateNoSelfReferencingSubworkflow([sub('n1')], [], { currentWorkflowId: 'wf-self' })).toEqual([])
    expect(validateNoSelfReferencingSubworkflow([sub('n1', 123)], [], { currentWorkflowId: 'wf-self' })).toEqual([])
  })
})

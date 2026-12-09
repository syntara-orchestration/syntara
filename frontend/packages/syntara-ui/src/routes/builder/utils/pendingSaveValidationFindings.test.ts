import { afterEach, describe, expect, it } from 'vitest'

import type { ValidationError } from '../builderReducer'

import { stashPendingSaveValidationFindings, takePendingSaveValidationFindings } from './pendingSaveValidationFindings'

const sampleErrors: ValidationError[] = [
  {
    message: 'Step "Script" is unreachable from any trigger',
    nodeId: 'script1',
    nodeName: 'Script',
    severity: 'error',
  },
]

describe('pendingSaveValidationFindings', () => {
  afterEach(() => {
    sessionStorage.clear()
  })

  it('round-trips validation errors for a workflow id', () => {
    stashPendingSaveValidationFindings('wf-1', sampleErrors)

    expect(takePendingSaveValidationFindings('wf-1')).toEqual(sampleErrors)
    expect(takePendingSaveValidationFindings('wf-1')).toBeNull()
  })

  it('returns null when nothing was stashed', () => {
    expect(takePendingSaveValidationFindings('missing')).toBeNull()
  })
})

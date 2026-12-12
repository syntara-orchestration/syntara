import { afterEach, describe, expect, it, vi } from 'vitest'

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
    vi.restoreAllMocks()
  })

  it('round-trips validation errors for a workflow id', () => {
    stashPendingSaveValidationFindings('wf-1', sampleErrors)

    expect(takePendingSaveValidationFindings('wf-1')).toEqual(sampleErrors)
    expect(takePendingSaveValidationFindings('wf-1')).toBeNull()
  })

  it('returns null when nothing was stashed', () => {
    expect(takePendingSaveValidationFindings('missing')).toBeNull()
  })

  it('does not throw when sessionStorage.setItem fails', () => {
    sessionStorage.clear()
    vi.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })

    expect(() => stashPendingSaveValidationFindings('wf-1', sampleErrors)).not.toThrow()
    expect(takePendingSaveValidationFindings('wf-1')).toBeNull()
  })
})

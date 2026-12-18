import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import {
  getStepFormReadOnlyReason,
  StepFormReadOnlyContext,
  useIsStepFormReadOnly,
  useIsVersionView,
} from './VersionViewContext'
import { VersionViewProvider } from './VersionViewProvider'

describe('VersionViewContext', () => {
  it('returns false by default (no provider)', () => {
    const { result } = renderHook(() => useIsVersionView())
    expect(result.current).toBe(false)
  })

  it('returns true when provider value is true', () => {
    const { result } = renderHook(() => useIsVersionView(), {
      wrapper: ({ children }) => <VersionViewProvider value={true}>{children}</VersionViewProvider>,
    })
    expect(result.current).toBe(true)
  })

  it('returns false when provider value is false', () => {
    const { result } = renderHook(() => useIsVersionView(), {
      wrapper: ({ children }) => <VersionViewProvider value={false}>{children}</VersionViewProvider>,
    })
    expect(result.current).toBe(false)
  })

  it('updates when provider value changes', () => {
    let currentValue = false

    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <VersionViewProvider value={currentValue}>{children}</VersionViewProvider>
    )

    const { result, rerender } = renderHook(() => useIsVersionView(), {
      wrapper: Wrapper,
    })

    expect(result.current).toBe(false)

    currentValue = true
    rerender()
    expect(result.current).toBe(true)
  })

  it('locks step forms without marking the workflow as a historical version', () => {
    const { result } = renderHook(() => ({ isVersionView: useIsVersionView(), isReadOnly: useIsStepFormReadOnly() }), {
      wrapper: ({ children }) => (
        <StepFormReadOnlyContext.Provider value>
          <VersionViewProvider value={false}>{children}</VersionViewProvider>
        </StepFormReadOnlyContext.Provider>
      ),
    })

    expect(result.current).toEqual({ isVersionView: false, isReadOnly: true })
  })

  describe('getStepFormReadOnlyReason', () => {
    const editTooltip = 'You do not have permission to edit this workflow.'

    it('gives no reason when the workflow can be edited', () => {
      expect(
        getStepFormReadOnlyReason({ canEdit: true, isBuiltin: false, hasBlockedStepTypes: true, editTooltip })
      ).toBe(false)
    })

    it('keeps the edit tooltip for built-in workflows and missing workflow permission', () => {
      expect(
        getStepFormReadOnlyReason({ canEdit: false, isBuiltin: true, hasBlockedStepTypes: true, editTooltip })
      ).toBe(editTooltip)
      expect(
        getStepFormReadOnlyReason({ canEdit: false, isBuiltin: false, hasBlockedStepTypes: false, editTooltip })
      ).toBe(editTooltip)
    })

    it('explains blocked step types with its own notice', () => {
      const reason = getStepFormReadOnlyReason({
        canEdit: false,
        isBuiltin: false,
        hasBlockedStepTypes: true,
        editTooltip,
      })
      expect(reason).not.toBe(editTooltip)
      expect(reason).toBeTruthy()
    })
  })
})

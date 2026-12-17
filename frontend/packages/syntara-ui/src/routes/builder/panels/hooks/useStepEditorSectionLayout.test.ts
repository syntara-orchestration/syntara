import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getStepEditorPanelSizesStorageKey } from './useResizablePanels'
import { useStepEditorSectionLayout } from './useStepEditorSectionLayout'

describe('useStepEditorSectionLayout', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('registers and invokes reset view', () => {
    const onRegisterResetView = vi.fn()
    localStorage.setItem(getStepEditorPanelSizesStorageKey('wf-1', 'node-1'), JSON.stringify([20, 40, 40]))

    const { result } = renderHook(() =>
      useStepEditorSectionLayout({
        panelCount: 3,
        workflowId: 'wf-1',
        nodeId: 'node-1',
        isStepEditorPanelLayoutEnabled: true,
        onRegisterResetView,
      })
    )

    expect(result.current.widths).toEqual([20, 40, 40])

    act(() => {
      result.current.setSectionLayout('input')
    })
    expect(result.current.sectionLayout).toBe('input')

    const registeredReset = onRegisterResetView.mock.calls.at(-1)?.[0] as (() => void) | null
    expect(registeredReset).toEqual(expect.any(Function))

    act(() => {
      registeredReset?.()
    })

    expect(result.current.sectionLayout).toBe('split')
    expect(result.current.widths).toEqual([33.3, 33.3, 33.4])
    expect(localStorage.getItem(getStepEditorPanelSizesStorageKey('wf-1', 'node-1'))).toBeNull()
  })

  it('resets section layout when the step changes', () => {
    const { result, rerender } = renderHook(
      ({ nodeId }: { nodeId: string }) =>
        useStepEditorSectionLayout({
          panelCount: 3,
          workflowId: 'wf-1',
          nodeId,
          isStepEditorPanelLayoutEnabled: true,
        }),
      { initialProps: { nodeId: 'node-1' } }
    )

    act(() => {
      result.current.setSectionLayout('output')
    })
    expect(result.current.sectionLayout).toBe('output')

    rerender({ nodeId: 'node-2' })
    expect(result.current.sectionLayout).toBe('split')
  })
})

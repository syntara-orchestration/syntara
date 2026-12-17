import { render, renderHook, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { StepEditorHeaderLayoutProvider } from './StepEditorHeaderLayoutProvider'
import { useStepEditorHeaderLayout } from './useStepEditorHeaderLayout'

describe('StepEditorHeaderLayoutProvider', () => {
  it('defaults hook to legacy without a provider', () => {
    const { result } = renderHook(() => useStepEditorHeaderLayout())
    expect(result.current).toBe('legacy')
  })

  it('provides qol layout to descendants', () => {
    const { result } = renderHook(() => useStepEditorHeaderLayout(), {
      wrapper: ({ children }) => (
        <StepEditorHeaderLayoutProvider layout="qol">{children}</StepEditorHeaderLayoutProvider>
      ),
    })

    expect(result.current).toBe('qol')
  })

  it('renders children', () => {
    render(
      <StepEditorHeaderLayoutProvider layout="legacy">
        <div>Header layout child</div>
      </StepEditorHeaderLayoutProvider>
    )

    expect(screen.getByText('Header layout child')).toBeInTheDocument()
  })
})

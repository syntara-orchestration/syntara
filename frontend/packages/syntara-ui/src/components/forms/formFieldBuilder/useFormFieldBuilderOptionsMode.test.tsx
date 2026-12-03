import { renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { FormFieldBuilderOptionsModeProvider } from './FormFieldBuilderOptionsModeProvider'
import { useFormFieldBuilderOptionsMode } from './useFormFieldBuilderOptionsMode'

describe('useFormFieldBuilderOptionsMode', () => {
  it('returns default mode outside a provider', () => {
    const { result } = renderHook(() => useFormFieldBuilderOptionsMode())
    expect(result.current).toBe('default')
  })

  it('reads static-only mode from the provider', () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <FormFieldBuilderOptionsModeProvider mode="static-only">{children}</FormFieldBuilderOptionsModeProvider>
    )
    const { result } = renderHook(() => useFormFieldBuilderOptionsMode(), { wrapper })
    expect(result.current).toBe('static-only')
  })
})

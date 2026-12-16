import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { FormPromptRespondPanelFooterStoreContext } from '../formPrompt/formPromptRespondPanelFooterContext'
import { createFormPromptRespondPanelFooterStore } from '../formPrompt/formPromptRespondPanelFooterStore'

import { useFormPromptRespondPanelFooterSnapshot } from './useFormPromptRespondPanelFooterSnapshot'

describe('useFormPromptRespondPanelFooterSnapshot', () => {
  it('returns null when there is no provider', () => {
    const { result } = renderHook(() => useFormPromptRespondPanelFooterSnapshot())
    expect(result.current).toBeNull()
  })

  it('subscribes to provider store updates', () => {
    const store = createFormPromptRespondPanelFooterStore()
    const footerNode = createElement('span', null, 'Submit')

    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(FormPromptRespondPanelFooterStoreContext, { value: store }, children)

    const { result } = renderHook(() => useFormPromptRespondPanelFooterSnapshot(), { wrapper })

    expect(result.current).toBeNull()

    act(() => {
      store.setFooter(footerNode)
    })

    expect(result.current).toBe(footerNode)

    act(() => {
      store.setFooter(null)
    })

    expect(result.current).toBeNull()
  })
})

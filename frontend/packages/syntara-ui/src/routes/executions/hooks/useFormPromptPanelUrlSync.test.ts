import { renderHook, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { FormPromptSummary } from '../formPromptTypes'

import type { FormPromptUrlLookupState } from './useFetchFormPromptForUrlParam'
import { useFormPromptPanelUrlSync } from './useFormPromptPanelUrlSync'

const idleUrlLookup: FormPromptUrlLookupState = {
  formPrompt: undefined,
  isLoading: false,
  isError: false,
  error: null,
  refetch: vi.fn(),
}

describe('useFormPromptPanelUrlSync', () => {
  const handledUrlPromptIdRef = createRef<string | null>()
  const fetchFormPromptsForPanel = vi.fn()
  const setFormPromptsAndIndex = vi.fn()
  const setPanelOpen = vi.fn()
  const showError = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    handledUrlPromptIdRef.current = null
    fetchFormPromptsForPanel.mockResolvedValue([])
  })

  it('clears the handled ref when the URL param is removed', async () => {
    handledUrlPromptIdRef.current = 'fp-old'

    const { rerender } = renderHook<void, { formPromptIdFromUrl: string | null }>(
      ({ formPromptIdFromUrl }) =>
        useFormPromptPanelUrlSync({
          executionId: 'exec-1',
          formPromptIdFromUrl,
          urlFormPromptLookup: idleUrlLookup,
          urlFormPrompt: undefined,
          handledUrlPromptIdRef,
          fetchFormPromptsForPanel,
          setFormPromptsAndIndex,
          setPanelOpen,
          showError,
        }),
      {
        initialProps: { formPromptIdFromUrl: 'fp-old' },
      }
    )

    rerender({ formPromptIdFromUrl: null })
    await waitFor(() => {
      expect(handledUrlPromptIdRef.current).toBeNull()
    })
  })

  it('opens the panel when a URL prompt resolves in the pending list', async () => {
    const summary: FormPromptSummary = {
      id: 'fp-1',
      execution_id: 'exec-1',
      project_id: 'proj-1',
      prompt_node_id: 'node-1',
      name: 'Form',
      status: 'pending',
    }
    fetchFormPromptsForPanel.mockResolvedValue([summary])

    renderHook(() =>
      useFormPromptPanelUrlSync({
        executionId: 'exec-1',
        formPromptIdFromUrl: 'fp-1',
        urlFormPromptLookup: idleUrlLookup,
        urlFormPrompt: {
          id: 'fp-1',
          execution_id: 'exec-1',
          project_id: 'proj-1',
          prompt_node_id: 'node-1',
          name: 'Form',
          status: 'pending',
        } as never,
        handledUrlPromptIdRef,
        fetchFormPromptsForPanel,
        setFormPromptsAndIndex,
        setPanelOpen,
        showError,
      })
    )

    await waitFor(() => {
      expect(setFormPromptsAndIndex).toHaveBeenCalledWith([summary], 0)
      expect(setPanelOpen).toHaveBeenCalledWith(true)
    })
  })
})

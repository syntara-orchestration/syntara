import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { FeatureFlagsProvider } from '../../../providers/feature-flags-provider'
import { toFeatureFlagKey } from '../../../utils/feature-flags'

import { useStepEditorResetViewMenu } from './useStepEditorResetViewMenu'

const workflowBuilderImprovementsFlagStorageKey = toFeatureFlagKey('workflow_builder_qol')

describe('useStepEditorResetViewMenu', () => {
  it('does not expose reset view when the feature flag is disabled', () => {
    const { result } = renderHook(() => useStepEditorResetViewMenu(), {
      wrapper: FeatureFlagsProvider,
    })

    expect(result.current.resetViewAction).toBeUndefined()
  })

  it('exposes reset view when the feature flag is enabled', () => {
    globalThis.localStorage.setItem(workflowBuilderImprovementsFlagStorageKey, 'true')

    const { result } = renderHook(() => useStepEditorResetViewMenu(), {
      wrapper: FeatureFlagsProvider,
    })

    expect(result.current.resetViewAction?.id).toBe('reset-view')
    expect(result.current.resetViewAction?.label).toBe('Reset view')

    globalThis.localStorage.removeItem(workflowBuilderImprovementsFlagStorageKey)
  })
})

import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { FeatureFlagsProvider } from '../../../providers/feature-flags-provider'
import { toFeatureFlagKey } from '../../../utils/feature-flags'

import { useStepEditorResetViewMenu } from './useStepEditorResetViewMenu'

const workflowBuilderImprovementsFlagStorageKey = toFeatureFlagKey('workflow_builder_qol')

describe('useStepEditorResetViewMenu', () => {
  it('does not expose reset view in add mode', () => {
    const { result } = renderHook(() => useStepEditorResetViewMenu('add'), {
      wrapper: FeatureFlagsProvider,
    })

    expect(result.current.resetViewAction).toBeUndefined()
  })

  it('exposes reset view in edit mode when the feature flag is enabled', () => {
    globalThis.localStorage.setItem(workflowBuilderImprovementsFlagStorageKey, 'true')

    const { result } = renderHook(() => useStepEditorResetViewMenu('edit'), {
      wrapper: FeatureFlagsProvider,
    })

    expect(result.current.resetViewAction?.id).toBe('reset-view')
    expect(result.current.resetViewAction?.label).toBe('Reset view')

    globalThis.localStorage.removeItem(workflowBuilderImprovementsFlagStorageKey)
  })
})

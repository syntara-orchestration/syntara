import { RhUiCompressArrowsIcon } from '@patternfly/react-icons'
import { createElement, useCallback, useMemo, useRef } from 'react'

import { useFeatureFlag } from '../../../providers/use-feature-flag'
import type { StepMenuAction } from '../../workflows/canvas/nodes/hooks/useStepMenuActions'

export function useStepEditorResetViewMenu() {
  const isStepEditorPanelLayoutEnabled = useFeatureFlag('workflow_builder_qol')
  const resetViewRef = useRef<(() => void) | null>(null)

  const handleRegisterResetView = useCallback((resetView: (() => void) | null) => {
    resetViewRef.current = resetView
  }, [])

  const handleResetView = useCallback(() => {
    resetViewRef.current?.()
  }, [])

  const resetViewAction = useMemo((): StepMenuAction | undefined => {
    if (!isStepEditorPanelLayoutEnabled) return undefined
    return {
      id: 'reset-view',
      label: 'Reset view',
      onClick: handleResetView,
      icon: createElement(RhUiCompressArrowsIcon),
    }
  }, [handleResetView, isStepEditorPanelLayoutEnabled])

  return { handleRegisterResetView, resetViewAction }
}

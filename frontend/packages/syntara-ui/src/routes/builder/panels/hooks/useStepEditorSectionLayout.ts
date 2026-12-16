import { useCallback, useEffect, useState } from 'react'

import type { StepEditorSectionLayout } from '../stepEditorSectionLayout'

import { useResizablePanels } from './useResizablePanels'

type UseStepEditorSectionLayoutParams = {
  panelCount: 2 | 3
  workflowId: string | undefined
  nodeId: string | undefined
  isStepEditorPanelLayoutEnabled: boolean
  onRegisterResetView?: (resetView: (() => void) | null) => void
}

export function useStepEditorSectionLayout({
  panelCount,
  workflowId,
  nodeId,
  isStepEditorPanelLayoutEnabled,
  onRegisterResetView,
}: UseStepEditorSectionLayoutParams) {
  const nodeIdentity = `${panelCount}-${workflowId ?? ''}-${nodeId ?? ''}`
  const [sectionLayout, setSectionLayout] = useState<StepEditorSectionLayout>('split')
  const [sectionLayoutIdentity, setSectionLayoutIdentity] = useState(nodeIdentity)

  if (nodeIdentity !== sectionLayoutIdentity) {
    setSectionLayoutIdentity(nodeIdentity)
    setSectionLayout('split')
  }

  const { widths, handleResize, handleResizeEnd, resetToDefaults, containerRef } = useResizablePanels({
    panelCount,
    workflowId,
    nodeId,
  })

  const resetView = useCallback(() => {
    setSectionLayout('split')
    if (isStepEditorPanelLayoutEnabled) {
      resetToDefaults()
    }
  }, [isStepEditorPanelLayoutEnabled, resetToDefaults])

  useEffect(() => {
    if (!isStepEditorPanelLayoutEnabled || !onRegisterResetView) return
    onRegisterResetView(resetView)
    return () => onRegisterResetView(null)
  }, [isStepEditorPanelLayoutEnabled, onRegisterResetView, resetView])

  return {
    sectionLayout,
    setSectionLayout,
    resetView,
    widths,
    handleResize,
    handleResizeEnd,
    containerRef,
  }
}

import { useCallback, useEffect, useRef, useState } from 'react'

const RESIZABLE_PANEL_DEFAULTS_3 = [33.3, 33.3, 33.4] as const
const RESIZABLE_PANEL_DEFAULTS_2 = [33.3, 66.7] as const
const STEP_EDITOR_PANEL_MIN_WIDTH_PERCENT = 15
const MIN_WIDTH = STEP_EDITOR_PANEL_MIN_WIDTH_PERCENT

/** Min/max for the left panel in a pair when the right panel must stay at least `minWidth`. */
export function getResizablePanelPairBounds(
  leftWidth: number,
  rightWidth: number,
  minWidth: number = STEP_EDITOR_PANEL_MIN_WIDTH_PERCENT
): { min: number; max: number } {
  const pairTotal = leftWidth + rightWidth
  return {
    min: Math.round(minWidth),
    max: Math.round(pairTotal - minWidth),
  }
}
const STORAGE_PREFIX = 'syntara-panel-sizes-'

export function getStepEditorPanelSizesStorageKey(workflowId: string, nodeId: string): string {
  return `${STORAGE_PREFIX}${workflowId}-${nodeId}`
}

function getStorageKey(workflowId: string, nodeId: string): string {
  return getStepEditorPanelSizesStorageKey(workflowId, nodeId)
}

function clearStepEditorPanelSizesStorage(workflowId: string | undefined, nodeId: string | undefined): void {
  if (!workflowId || !nodeId) return
  try {
    localStorage.removeItem(getStorageKey(workflowId, nodeId))
  } catch {
    // localStorage unavailable — silently ignore
  }
}

function readSavedWidths(
  workflowId: string | undefined,
  nodeId: string | undefined,
  panelCount: 2 | 3
): number[] | null {
  if (!workflowId || !nodeId) return null
  try {
    const raw = localStorage.getItem(getStorageKey(workflowId, nodeId))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length !== panelCount) return null
    if (!parsed.every((v): v is number => typeof v === 'number' && v >= MIN_WIDTH)) return null
    return parsed
  } catch {
    return null
  }
}

function saveWidths(workflowId: string | undefined, nodeId: string | undefined, widths: number[]): void {
  if (!workflowId || !nodeId) return
  try {
    localStorage.setItem(getStorageKey(workflowId, nodeId), JSON.stringify(widths))
  } catch {
    // localStorage full or unavailable — silently ignore
  }
}

function getDefaults(panelCount: 2 | 3): number[] {
  return panelCount === 3 ? [...RESIZABLE_PANEL_DEFAULTS_3] : [...RESIZABLE_PANEL_DEFAULTS_2]
}

export function useResizablePanels({
  panelCount,
  workflowId,
  nodeId,
}: {
  panelCount: 2 | 3
  workflowId: string | undefined
  nodeId: string | undefined
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const containerWidthRef = useRef<number>(0)

  const identityKey = `${panelCount}-${workflowId ?? ''}-${nodeId ?? ''}`

  const [widths, setWidths] = useState<number[]>(() => {
    return readSavedWidths(workflowId, nodeId, panelCount) ?? getDefaults(panelCount)
  })
  const [widthsIdentityKey, setWidthsIdentityKey] = useState(identityKey)

  if (identityKey !== widthsIdentityKey) {
    setWidthsIdentityKey(identityKey)
    setWidths(readSavedWidths(workflowId, nodeId, panelCount) ?? getDefaults(panelCount))
  }

  useEffect(() => {
    containerWidthRef.current = 0
  }, [identityKey])

  const handleResize = useCallback((dividerIndex: number, deltaX: number) => {
    if (!containerRef.current) return

    if (containerWidthRef.current === 0) {
      containerWidthRef.current = containerRef.current.getBoundingClientRect().width
    }

    const containerWidth = containerWidthRef.current
    if (containerWidth === 0) return

    const deltaPercent = (deltaX / containerWidth) * 100

    setWidths((prev) => {
      const next = [...prev]

      let newLeft = next[dividerIndex] + deltaPercent
      let newRight = next[dividerIndex + 1] - deltaPercent

      if (newLeft < MIN_WIDTH) {
        newRight -= MIN_WIDTH - newLeft
        newLeft = MIN_WIDTH
      }
      if (newRight < MIN_WIDTH) {
        newLeft -= MIN_WIDTH - newRight
        newRight = MIN_WIDTH
      }

      next[dividerIndex] = newLeft
      next[dividerIndex + 1] = newRight
      return next
    })
  }, [])

  const handleResizeEnd = useCallback(() => {
    containerWidthRef.current = 0
    setWidths((current) => {
      saveWidths(workflowId, nodeId, current)
      return current
    })
  }, [workflowId, nodeId])

  const resetToDefaults = useCallback(() => {
    setWidths(getDefaults(panelCount))
    clearStepEditorPanelSizesStorage(workflowId, nodeId)
  }, [panelCount, workflowId, nodeId])

  return { widths, handleResize, handleResizeEnd, resetToDefaults, containerRef }
}

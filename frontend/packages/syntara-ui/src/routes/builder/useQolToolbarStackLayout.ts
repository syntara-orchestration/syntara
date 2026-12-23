import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { resetToolbarDetailsBaseline, type ToolbarDetailsBaselineState } from './builderQolToolbarLayout'
import { runQolToolbarStackLayoutMeasure } from './qolToolbarStackLayoutUpdater'

/** Dock width settles after paint when session restores an expanded nav — remasure past that. */
const DOCK_LAYOUT_REMEASURE_MS = [0, 100, 200, 350] as const

export type QolToolbarLayoutParams = Readonly<{
  toolbarRef: RefObject<HTMLDivElement | null>
  leftPillRef: RefObject<HTMLDivElement | null>
  rightPillRef: RefObject<HTMLDivElement | null>
  layoutContentKey: string
  nameLayoutKey: string
  canvasObstructed: boolean
  companionPanelsOpen: boolean
  dockObstructed: boolean
  isNew: boolean
  projectDisplayName?: string | null
}>

export function useQolToolbarStackLayout({
  toolbarRef,
  leftPillRef,
  rightPillRef,
  layoutContentKey,
  nameLayoutKey,
  canvasObstructed,
  companionPanelsOpen,
  dockObstructed,
  isNew,
  projectDisplayName,
}: QolToolbarLayoutParams): boolean {
  const companionPanelsOpenRef = useRef(companionPanelsOpen)
  const dockObstructedRef = useRef(dockObstructed)
  const canvasObstructedRef = useRef(canvasObstructed)
  const isStackedRef = useRef(false)
  const isMeasuringRef = useRef(false)
  const pendingRemeasureRef = useRef(false)
  const updateStackRef = useRef<() => void>(() => {})
  const baselineRef = useRef<ToolbarDetailsBaselineState>({
    baselineContentKey: '',
    baselineAvailable: 0,
    frozenDetailsWidth: 0,
    tightestToolbarPhysicalPx: 0,
    referenceDetailsWidthPx: 0,
    newWorkflowDetailsPillWidthPx: 0,
  })
  const [isStacked, setIsStacked] = useState(false)

  useLayoutEffect(() => {
    companionPanelsOpenRef.current = companionPanelsOpen
    dockObstructedRef.current = dockObstructed
    canvasObstructedRef.current = canvasObstructed
  }, [companionPanelsOpen, dockObstructed, canvasObstructed])

  useLayoutEffect(() => {
    resetToolbarDetailsBaseline(baselineRef)
  }, [layoutContentKey])

  useLayoutEffect(() => {
    updateStackRef.current()
  }, [canvasObstructed, companionPanelsOpen, dockObstructed])

  useLayoutEffect(() => {
    updateStackRef.current()
  }, [projectDisplayName])

  useLayoutEffect(() => {
    const node = toolbarRef.current
    const left = leftPillRef.current
    const right = rightPillRef.current
    if (!node || !left || !right) return

    const updateStack = () => {
      if (isMeasuringRef.current) {
        pendingRemeasureRef.current = true
        return
      }

      const physicalAvailable = node.clientWidth
      if (physicalAvailable <= 0) {
        left.style.flex = ''
        left.style.overflow = ''
        left.style.maxWidth = ''
        left.style.minWidth = ''
        left.style.width = ''
        right.style.maxWidth = ''
        right.style.width = ''
        isStackedRef.current = false
        setIsStacked(false)
        return
      }

      isMeasuringRef.current = true
      try {
        runQolToolbarStackLayoutMeasure({
          node,
          left,
          right,
          layoutContentKey,
          isNew,
          physicalAvailable,
          canvasObstructed: canvasObstructedRef.current,
          companionPanelsOpen: companionPanelsOpenRef.current,
          dockObstructed: dockObstructedRef.current,
          baselineRef,
          isStackedRef,
          setIsStacked,
        })
      } finally {
        isMeasuringRef.current = false
        if (pendingRemeasureRef.current) {
          pendingRemeasureRef.current = false
          updateStack()
        }
      }
    }

    updateStackRef.current = updateStack
    updateStack()
    const rafId = requestAnimationFrame(() => {
      updateStack()
      requestAnimationFrame(updateStack)
    })
    const timeoutIds = DOCK_LAYOUT_REMEASURE_MS.map((ms) => window.setTimeout(updateStack, ms))

    const observer = new ResizeObserver(updateStack)
    observer.observe(node)
    observer.observe(left)
    observer.observe(right)
    const host = node.parentElement
    if (host) observer.observe(host)
    const dock = document.getElementById('docked-masthead')
    if (dock) observer.observe(dock)

    return () => {
      cancelAnimationFrame(rafId)
      for (const id of timeoutIds) window.clearTimeout(id)
      observer.disconnect()
      left.style.flex = ''
      left.style.overflow = ''
      left.style.maxWidth = ''
      left.style.minWidth = ''
      left.style.width = ''
      right.style.maxWidth = ''
      right.style.width = ''
    }
  }, [toolbarRef, leftPillRef, rightPillRef, layoutContentKey, isNew])

  useLayoutEffect(() => {
    updateStackRef.current()
  }, [nameLayoutKey])

  return isStacked
}

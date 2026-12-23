import type { Dispatch, MutableRefObject, SetStateAction } from 'react'

import styles from './BuilderQolFloatingToolbar.module.css'
import {
  applyDetailsPillLayout,
  clearDetailsProjectNameBudget,
  computeDetailsPillWidthPx,
  isActionsClipped,
  isQolNewWorkflowTypeaheadPill,
  isTightestBuilderToolbarCanvasLayout,
  isToolbarCanvasLayoutObstructed,
  measureDetailsMinWidth,
  measureDetailsPreferredWidth,
  measureMaxContentWidth,
  measureNewWorkflowTypeaheadDetailsPreferredWidth,
  readFlexGapPx,
  readToolbarPhysicalDetailsMaxPx,
  resolveAppliedDetailsPillWidthPx,
  resolveStandardDetailsPillWidthPx,
  resolveTightestToolbarPhysicalPx,
  resolveToolbarDetailsBudgetWidth,
  resolveToolbarFrozenDetailsWidthPx,
  shouldHugSavedQolDetailsPill,
  type ToolbarDetailsBaselineState,
  withPreservedWorkflowNameCaret,
} from './builderQolToolbarLayout'

export type QolToolbarStackLayoutMeasureCtx = Readonly<{
  node: HTMLDivElement
  left: HTMLElement
  right: HTMLElement
  layoutContentKey: string
  isNew: boolean
  physicalAvailable: number
  canvasObstructed: boolean
  companionPanelsOpen: boolean
  dockObstructed: boolean
  baselineRef: MutableRefObject<ToolbarDetailsBaselineState>
  isStackedRef: MutableRefObject<boolean>
  setIsStacked: Dispatch<SetStateAction<boolean>>
}>

function pinNewWorkflowTypeaheadDetailsWidth(
  baselineRef: QolToolbarStackLayoutMeasureCtx['baselineRef'],
  appliedDetailsWidth: number
): number {
  const pinned = baselineRef.current.newWorkflowDetailsPillWidthPx
  let width = appliedDetailsWidth
  if (pinned > 0) {
    width = Math.max(pinned, width)
  }
  if (width > pinned) {
    baselineRef.current = {
      ...baselineRef.current,
      newWorkflowDetailsPillWidthPx: width,
    }
  }
  return width
}

type RefreshFrozenDetailsBaselineParams = Readonly<{
  baselineRef: QolToolbarStackLayoutMeasureCtx['baselineRef']
  physicalAvailable: number
  layoutObstructed: boolean
  leftPreferred: number
  leftMin: number
  detailsBudgetWidth: number
  rightNeeded: number
  gap: number
}>

function refreshFrozenDetailsBaselineWhenStable(ctx: RefreshFrozenDetailsBaselineParams): void {
  const {
    baselineRef,
    layoutObstructed,
    physicalAvailable,
    leftPreferred,
    leftMin,
    detailsBudgetWidth,
    rightNeeded,
    gap,
  } = ctx
  const baselineAvail = baselineRef.current.baselineAvailable
  const canRefreshFrozen = !layoutObstructed && (baselineAvail <= 0 || physicalAvailable >= baselineAvail - 8)
  if (!canRefreshFrozen) return
  const measured = resolveToolbarFrozenDetailsWidthPx(leftPreferred, leftMin, detailsBudgetWidth, rightNeeded, gap)
  if (measured > 0) {
    baselineRef.current = {
      ...baselineRef.current,
      frozenDetailsWidth: measured,
    }
  }
}

type QolStackLayoutSizing = Readonly<{
  gap: number
  rightNeeded: number
  leftMin: number
  leftPreferred: number
  layoutObstructed: boolean
  detailsBudgetWidth: number
  referenceCapPx: number
  physicalLeftMax: number
  newWorkflowTypeaheadPill: boolean
  hugSavedDetailsPill: boolean
}>

function resolveQolStackLayoutSizing(
  ctx: QolToolbarStackLayoutMeasureCtx,
  compactCanvas: boolean
): QolStackLayoutSizing {
  const {
    node,
    left,
    right,
    layoutContentKey,
    isNew,
    physicalAvailable,
    canvasObstructed: obstructed,
    companionPanelsOpen,
    dockObstructed,
    baselineRef,
  } = ctx
  const gap = readFlexGapPx(node)
  const rightNeeded = measureMaxContentWidth(right)
  const leftMin = measureDetailsMinWidth(left)
  const newWorkflowTypeaheadPill = isNew && isQolNewWorkflowTypeaheadPill(left)
  const leftPreferred = newWorkflowTypeaheadPill
    ? measureNewWorkflowTypeaheadDetailsPreferredWidth(left)
    : measureDetailsPreferredWidth(left, compactCanvas)
  const physicallyObstructed = isToolbarCanvasLayoutObstructed(
    physicalAvailable,
    rightNeeded,
    gap,
    leftPreferred,
    leftMin
  )
  const layoutObstructed = obstructed || physicallyObstructed
  const detailsBudgetWidth = resolveToolbarDetailsBudgetWidth(node, layoutContentKey, layoutObstructed, baselineRef)
  const row = node.parentElement?.parentElement
  const rowGap = row ? readFlexGapPx(row) : 0
  const physicalLeftMax = readToolbarPhysicalDetailsMaxPx(physicalAvailable, rightNeeded, gap)
  const isTightestLayout = isTightestBuilderToolbarCanvasLayout(companionPanelsOpen, dockObstructed)
  const tightToolbarPhysical = resolveTightestToolbarPhysicalPx(
    physicalAvailable,
    companionPanelsOpen,
    dockObstructed,
    rowGap,
    baselineRef
  )
  const referenceCapPx = resolveStandardDetailsPillWidthPx(
    tightToolbarPhysical,
    physicalLeftMax,
    rightNeeded,
    gap,
    leftMin,
    leftPreferred,
    baselineRef,
    isTightestLayout
  )
  const hugSavedDetailsPill = !newWorkflowTypeaheadPill && shouldHugSavedQolDetailsPill(left, layoutObstructed)
  return {
    gap,
    rightNeeded,
    leftMin,
    leftPreferred,
    layoutObstructed,
    detailsBudgetWidth,
    referenceCapPx,
    physicalLeftMax,
    newWorkflowTypeaheadPill,
    hugSavedDetailsPill,
  }
}

function resolveQolStackAppliedDetailsWidth(
  sizing: QolStackLayoutSizing,
  baselineRef: QolToolbarStackLayoutMeasureCtx['baselineRef']
): number {
  let appliedDetailsWidth = sizing.newWorkflowTypeaheadPill
    ? Math.max(sizing.leftMin, Math.min(sizing.leftPreferred, sizing.physicalLeftMax || sizing.leftPreferred))
    : resolveAppliedDetailsPillWidthPx(
        sizing.referenceCapPx,
        sizing.leftMin,
        sizing.leftPreferred,
        sizing.hugSavedDetailsPill
      )
  if (sizing.newWorkflowTypeaheadPill) {
    appliedDetailsWidth = pinNewWorkflowTypeaheadDetailsWidth(baselineRef, appliedDetailsWidth)
  }
  return appliedDetailsWidth
}

function applyQolToolbarStackLayoutMeasure(ctx: QolToolbarStackLayoutMeasureCtx): void {
  const { node, left, right, physicalAvailable, baselineRef, isStackedRef, setIsStacked } = ctx
  clearDetailsProjectNameBudget(left)
  const compactCanvas = true
  const sizing = resolveQolStackLayoutSizing(ctx, compactCanvas)
  const { gap, rightNeeded, leftMin, leftPreferred, layoutObstructed, detailsBudgetWidth } = sizing
  const appliedDetailsWidth = resolveQolStackAppliedDetailsWidth(sizing, baselineRef)
  const frozen = appliedDetailsWidth > 0 ? appliedDetailsWidth : null
  const sizingBudget = layoutObstructed ? physicalAvailable : detailsBudgetWidth
  const planned = frozen ?? computeDetailsPillWidthPx(sizingBudget, rightNeeded, gap, leftMin, leftPreferred).leftWidth
  const shouldStack =
    planned + rightNeeded + gap > physicalAvailable ||
    leftMin + rightNeeded + gap > physicalAvailable ||
    isActionsClipped(node, right)
  applyDetailsPillLayout({
    node,
    left,
    right,
    stackedClassName: styles.toolbarRowStacked,
    args: {
      shouldStack,
      detailsBudgetWidth: sizingBudget,
      rightNeeded,
      gap,
      leftMin,
      leftPreferred,
      frozenDetailsWidth: frozen,
      compactCanvas,
    },
  })
  refreshFrozenDetailsBaselineWhenStable({
    physicalAvailable,
    baselineRef,
    layoutObstructed,
    leftPreferred,
    leftMin,
    detailsBudgetWidth,
    rightNeeded,
    gap,
  })
  if (shouldStack !== isStackedRef.current) {
    isStackedRef.current = shouldStack
    setIsStacked(shouldStack)
  }
}

export function runQolToolbarStackLayoutMeasure(ctx: QolToolbarStackLayoutMeasureCtx): void {
  withPreservedWorkflowNameCaret(ctx.left, () => {
    applyQolToolbarStackLayoutMeasure(ctx)
  })
}

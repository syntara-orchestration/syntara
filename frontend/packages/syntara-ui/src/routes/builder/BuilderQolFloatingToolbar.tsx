import { Flex, FlexItem, Title, TitleSizes } from '@patternfly/react-core'
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { useDockState } from '../../app/useDockState'
import { DocLinkButton } from '../../components/layout/SynPageHeader'
import { SynPanel } from '../../components/layout/SynPanel'
import { useDocLink } from '../../utils/docs/useDocLink'

import { BuilderEditorTitleSlot } from './BuilderEditorTitleSlot'
import styles from './BuilderQolFloatingToolbar.module.css'
import {
  applyDetailsPillLayout,
  isActionsClipped,
  measureDetailsMinWidth,
  measureDetailsPreferredWidth,
  measureMaxContentWidth,
  readFlexGapPx,
  withPreservedWorkflowNameCaret,
} from './builderQolToolbarLayout'
import { BuilderToolbarContent, type BuilderWorkflowPageHeaderProps } from './BuilderWorkflowPageHeader'
import { BuilderVersionViewTitleRowAddons } from './BuilderWorkflowPageHeaderParts'
import { builderVersionViewHasTitleRowExtras } from './builderWorkflowPageHeaderTitle'

/** Dock width settles after paint when session restores an expanded nav — remasure past that. */
const DOCK_LAYOUT_REMEASURE_MS = [0, 100, 200, 350] as const

type BuilderQolFloatingToolbarProps = BuilderWorkflowPageHeaderProps &
  Readonly<{
    onPublishClick: () => void
    /** When the step editor covers the canvas, keep toolbar out of the tab order. */
    isCoveredByStepEditor?: boolean
  }>

type QolToolbarLayoutParams = Readonly<{
  toolbarRef: RefObject<HTMLDivElement | null>
  leftPillRef: RefObject<HTMLDivElement | null>
  rightPillRef: RefObject<HTMLDivElement | null>
  layoutKey: string
  /** Remasure when the name changes without tearing down ResizeObserver (avoids caret flash). */
  nameLayoutKey: string
}>

function useQolToolbarStackLayout({
  toolbarRef,
  leftPillRef,
  rightPillRef,
  layoutKey,
  nameLayoutKey,
}: QolToolbarLayoutParams): boolean {
  const isStackedRef = useRef(false)
  const isMeasuringRef = useRef(false)
  const pendingRemeasureRef = useRef(false)
  const updateStackRef = useRef<() => void>(() => {})
  const [isStacked, setIsStacked] = useState(false)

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

      const available = node.clientWidth
      if (available <= 0) {
        left.style.maxWidth = ''
        left.style.minWidth = ''
        left.style.width = ''
        right.style.maxWidth = ''
        right.style.width = ''
        node.classList.remove(styles.toolbarRowStacked)
        isStackedRef.current = false
        setIsStacked(false)
        return
      }

      isMeasuringRef.current = true
      try {
        withPreservedWorkflowNameCaret(left, () => {
          const gap = readFlexGapPx(node)
          const rightNeeded = measureMaxContentWidth(right)
          const leftMin = measureDetailsMinWidth(left)
          const leftPreferred = measureDetailsPreferredWidth(left)
          const shouldStack = leftMin + rightNeeded + gap > available || isActionsClipped(node, right)
          applyDetailsPillLayout({
            node,
            left,
            right,
            stackedClassName: styles.toolbarRowStacked,
            args: {
              shouldStack,
              available,
              rightNeeded,
              gap,
              leftMin,
              leftPreferred,
            },
          })
          if (shouldStack !== isStackedRef.current) {
            isStackedRef.current = shouldStack
            setIsStacked(shouldStack)
          }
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
    // Persisted expanded dock applies width after first paint; catch that settle.
    const timeoutIds = DOCK_LAYOUT_REMEASURE_MS.map((ms) => window.setTimeout(updateStack, ms))

    const observer = new ResizeObserver(updateStack)
    observer.observe(node)
    observer.observe(left)
    observer.observe(right)
    const host = node.parentElement
    if (host) observer.observe(host)
    // Dock column resize when session restores expanded nav before this page mounts.
    const dock = document.getElementById('docked-masthead')
    if (dock) observer.observe(dock)

    return () => {
      cancelAnimationFrame(rafId)
      for (const id of timeoutIds) window.clearTimeout(id)
      observer.disconnect()
      left.style.maxWidth = ''
      left.style.minWidth = ''
      left.style.width = ''
      right.style.maxWidth = ''
      right.style.width = ''
      node.classList.remove(styles.toolbarRowStacked)
    }
  }, [toolbarRef, leftPillRef, rightPillRef, layoutKey])

  // Name length changes preferred width; remasure without resetting dock observers/timeouts.
  useLayoutEffect(() => {
    updateStackRef.current()
  }, [nameLayoutKey])

  return isStacked
}

export function BuilderQolFloatingToolbar({
  onPublishClick,
  isCoveredByStepEditor = false,
  ...headerProps
}: BuilderQolFloatingToolbarProps) {
  const builderDocLink = useDocLink('builder')
  const { isDockExpanded } = useDockState()
  const {
    workflowName,
    workflowDescription,
    isNew,
    publishedVersionId,
    currentVersionId,
    isBuiltin,
    builderPermissions,
    ProjectSelector,
    projectDisplayName,
    dispatch,
    markDirty,
    isViewingVersion,
    viewedVersionDate,
    viewedVersionStatus,
    onPendingDescriptionChange,
    pendingDescriptionResetKey,
  } = headerProps

  const toolbarRef = useRef<HTMLDivElement>(null)
  const leftPillRef = useRef<HTMLDivElement>(null)
  const rightPillRef = useRef<HTMLDivElement>(null)
  // Omit workflowName here — remasuring it remounts observers and flashes the name field.
  const layoutKey = [
    projectDisplayName,
    publishedVersionId,
    isNew,
    isViewingVersion,
    isDockExpanded,
    headerProps.isDirty,
    headerProps.hasNoWorkflowSteps,
    headerProps.isAddStepPanelOpen,
  ].join('|')
  const isStacked = useQolToolbarStackLayout({
    toolbarRef,
    leftPillRef,
    rightPillRef,
    layoutKey,
    nameLayoutKey: workflowName,
  })

  const leftPanel = isViewingVersion ? (
    <Flex gap={{ default: 'gapMd' }} alignItems={{ default: 'alignItemsCenter' }} flexWrap={{ default: 'nowrap' }}>
      <FlexItem>
        <Title headingLevel="h2" size={TitleSizes.lg} className={styles.versionTitle}>
          {workflowName}
        </Title>
      </FlexItem>
      {builderDocLink !== undefined ? (
        <FlexItem>
          <DocLinkButton href={builderDocLink} size="sm" />
        </FlexItem>
      ) : null}
      {builderVersionViewHasTitleRowExtras(viewedVersionDate, viewedVersionStatus) ? (
        <FlexItem>
          <BuilderVersionViewTitleRowAddons
            viewedVersionDate={viewedVersionDate}
            viewedVersionStatus={viewedVersionStatus}
          />
        </FlexItem>
      ) : null}
    </Flex>
  ) : (
    <BuilderEditorTitleSlot
      workflowName={workflowName}
      workflowDescription={workflowDescription}
      isNew={isNew}
      publishedVersionId={publishedVersionId}
      currentVersionId={currentVersionId}
      isBuiltin={isBuiltin}
      builderPermissions={builderPermissions}
      ProjectSelector={ProjectSelector}
      projectDisplayName={projectDisplayName}
      dispatch={dispatch}
      markDirty={markDirty}
      keepControlsOnOneRow
      builderDocLink={builderDocLink}
      onPendingDescriptionChange={onPendingDescriptionChange}
      pendingDescriptionResetKey={pendingDescriptionResetKey}
    />
  )

  return (
    <div
      ref={toolbarRef}
      className={isStacked ? `${styles.toolbarRow} ${styles.toolbarRowStacked}` : styles.toolbarRow}
      data-testid="builder-qol-floating-toolbar"
      aria-hidden={isCoveredByStepEditor || undefined}
      inert={isCoveredByStepEditor || undefined}
    >
      <SynPanel
        ref={leftPillRef}
        isPill
        opaqueFloatingFill
        isGlass={false}
        className={`${styles.toolbarGroup} ${styles.toolbarGroupLeft}`}
        hasNoPadding
        data-testid="builder-qol-toolbar-left-pill"
        role="group"
        aria-label="Workflow details"
      >
        <div className={`${styles.toolbarGroupBody} ${styles.toolbarGroupBodyLeft}`}>{leftPanel}</div>
      </SynPanel>
      <SynPanel
        ref={rightPillRef}
        isPill
        opaqueFloatingFill
        isGlass={false}
        className={`${styles.toolbarGroup} ${styles.toolbarGroupRight}`}
        hasNoPadding
        data-testid="builder-qol-toolbar-right-pill"
        role="group"
        aria-label="Workflow actions"
      >
        <Flex
          className={`${styles.toolbarGroupBody} ${styles.toolbarGroupBodyRight}`}
          alignItems={{ default: 'alignItemsCenter' }}
          flexWrap={{ default: 'nowrap' }}
          columnGap={{ default: 'columnGapSm' }}
          rowGap={{ default: 'rowGapXs' }}
        >
          <BuilderToolbarContent {...headerProps} onPublishClick={onPublishClick} toolbarControlSize="sm" />
        </Flex>
      </SynPanel>
    </div>
  )
}

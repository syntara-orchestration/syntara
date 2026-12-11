import { Flex, FlexItem, Title, TitleSizes } from '@patternfly/react-core'
import { useLayoutEffect, useRef, useState } from 'react'

import { DocLinkButton } from '../../components/layout/SynPageHeader'
import { SynPanel } from '../../components/layout/SynPanel'
import { useDocLink } from '../../utils/docs/useDocLink'

import { BuilderEditorTitleSlot } from './BuilderEditorTitleSlot'
import styles from './BuilderQolFloatingToolbar.module.css'
import { BuilderToolbarContent, type BuilderWorkflowPageHeaderProps } from './BuilderWorkflowPageHeader'
import { BuilderVersionViewTitleRowAddons } from './BuilderWorkflowPageHeaderParts'
import { builderVersionViewHasTitleRowExtras } from './builderWorkflowPageHeaderTitle'

type BuilderQolFloatingToolbarProps = BuilderWorkflowPageHeaderProps &
  Readonly<{
    onPublishClick: () => void
    /** When the step editor covers the canvas, keep toolbar out of the tab order. */
    isCoveredByStepEditor?: boolean
  }>

function readFlexGapPx(node: HTMLElement): number {
  const styles = getComputedStyle(node)
  const gap = styles.columnGap !== 'normal' ? styles.columnGap : styles.gap
  const parsed = Number.parseFloat(gap)
  return Number.isFinite(parsed) ? parsed : 0
}

export function BuilderQolFloatingToolbar({
  onPublishClick,
  isCoveredByStepEditor = false,
  ...headerProps
}: BuilderQolFloatingToolbarProps) {
  const builderDocLink = useDocLink('builder')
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
  } = headerProps

  const toolbarRef = useRef<HTMLDivElement>(null)
  const leftPillRef = useRef<HTMLDivElement>(null)
  const rightPillRef = useRef<HTMLDivElement>(null)
  const isStackedRef = useRef(false)
  const [isStacked, setIsStacked] = useState(false)

  useLayoutEffect(() => {
    const node = toolbarRef.current
    const left = leftPillRef.current
    const right = rightPillRef.current
    if (!node || !left || !right) return

    const updateStack = () => {
      const available = node.clientWidth
      // jsdom reports 0; keep one-row default until layout has a real measured width.
      if (available <= 0) {
        isStackedRef.current = false
        setIsStacked(false)
        return
      }

      const gap = readFlexGapPx(node)
      // max-content pills: offsetWidth is the true side-by-side requirement.
      const needed = left.offsetWidth + right.offsetWidth + gap
      const toolbarRect = node.getBoundingClientRect()
      const rightRect = right.getBoundingClientRect()
      // Catch clipping by the canvas host even if width math rounds oddly.
      const clippedPastEdge = rightRect.right > toolbarRect.right + 1
      const shouldStack = needed > available || clippedPastEdge

      if (shouldStack === isStackedRef.current) return
      isStackedRef.current = shouldStack
      setIsStacked(shouldStack)
    }

    updateStack()
    const observer = new ResizeObserver(updateStack)
    observer.observe(node)
    observer.observe(left)
    observer.observe(right)
    return () => observer.disconnect()
  }, [])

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
    />
  )

  return (
    <div
      ref={toolbarRef}
      className={isStacked ? `${styles.toolbarRow} ${styles.toolbarRowStacked}` : styles.toolbarRow}
      data-testid="builder-qol-floating-toolbar"
      role="toolbar"
      aria-label="Workflow builder"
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

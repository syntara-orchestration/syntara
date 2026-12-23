import { Flex, FlexItem, Title, TitleSizes } from '@patternfly/react-core'
import { useRef } from 'react'

import { useDockState } from '../../app/useDockState'
import { DocLinkButton } from '../../components/layout/SynPageHeader'
import { SynPanel } from '../../components/layout/SynPanel'
import { useDocLink } from '../../utils/docs/useDocLink'

import { BuilderEditorTitleSlot } from './BuilderEditorTitleSlot'
import styles from './BuilderQolFloatingToolbar.module.css'
import { BuilderToolbarContent, type BuilderWorkflowPageHeaderProps } from './BuilderWorkflowPageHeader'
import { BuilderVersionViewTitleRowAddons } from './BuilderWorkflowPageHeaderParts'
import { builderVersionViewHasTitleRowExtras } from './builderWorkflowPageHeaderTitle'
import { useQolToolbarStackLayout } from './useQolToolbarStackLayout'

type BuilderQolFloatingToolbarProps = BuilderWorkflowPageHeaderProps &
  Readonly<{
    onPublishClick: () => void
    /** When the step editor covers the canvas, keep toolbar out of the tab order. */
    isCoveredByStepEditor?: boolean
    companionPanelsOpen?: boolean
  }>

export function BuilderQolFloatingToolbar({
  onPublishClick,
  isCoveredByStepEditor = false,
  companionPanelsOpen = false,
  ...headerProps
}: BuilderQolFloatingToolbarProps) {
  const builderDocLink = useDocLink('builder')
  const { isDockExpanded, isDockOverlay } = useDockState()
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
  // Exclude projectDisplayName — selecting a project must not re-freeze details pill width.
  const layoutContentKey = [
    publishedVersionId,
    isNew,
    isViewingVersion,
    headerProps.isDirty,
    headerProps.hasNoWorkflowSteps,
  ].join('|')
  const dockObstructed = isDockExpanded || isDockOverlay
  const canvasObstructed = dockObstructed || companionPanelsOpen
  const isStacked = useQolToolbarStackLayout({
    toolbarRef,
    leftPillRef,
    rightPillRef,
    layoutContentKey,
    nameLayoutKey: workflowName,
    canvasObstructed,
    companionPanelsOpen,
    dockObstructed,
    isNew,
    projectDisplayName,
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

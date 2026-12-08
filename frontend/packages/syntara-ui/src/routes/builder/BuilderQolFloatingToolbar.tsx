import { Flex, FlexItem, Title, TitleSizes } from '@patternfly/react-core'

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
      className={styles.toolbarRow}
      data-testid="builder-qol-floating-toolbar"
      role="toolbar"
      aria-label="Workflow builder"
      aria-hidden={isCoveredByStepEditor || undefined}
      inert={isCoveredByStepEditor || undefined}
    >
      <SynPanel
        isPill
        opaqueFloatingFill
        isGlass={false}
        className={`${styles.toolbarGroup} ${styles.toolbarGroupLeft}`}
        hasNoPadding
      >
        <div className={`${styles.toolbarGroupBody} ${styles.toolbarGroupBodyLeft}`}>{leftPanel}</div>
      </SynPanel>
      <SynPanel
        isPill
        opaqueFloatingFill
        isGlass={false}
        className={`${styles.toolbarGroup} ${styles.toolbarGroupRight}`}
        hasNoPadding
      >
        <Flex
          className={`${styles.toolbarGroupBody} ${styles.toolbarGroupBodyRight}`}
          alignItems={{ default: 'alignItemsCenter' }}
          flexWrap={{ default: 'wrap' }}
          columnGap={{ default: 'columnGapSm' }}
          rowGap={{ default: 'rowGapXs' }}
        >
          <BuilderToolbarContent {...headerProps} onPublishClick={onPublishClick} toolbarControlSize="sm" />
        </Flex>
      </SynPanel>
    </div>
  )
}

import { Button, Icon, TitleSizes } from '@patternfly/react-core'
import { RhUiClockIcon, RhUiUndoIcon } from '@patternfly/react-icons'
import type { ExecutionStatus } from '@syntara/contracts'
import { type Dispatch, type ReactNode } from 'react'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynPageTitle } from '../../components/SynPageTitle'
import { useDocLink } from '../../utils/docs/useDocLink'
import { CancelExecutionButton } from '../executions/CancelExecutionButton'
import { isExecutionCancellable } from '../executions/executionCancellable'

import { BuilderEditorTitleSlot } from './BuilderEditorTitleSlot'
import { BuilderEditorToolbar } from './BuilderEditorToolbar'
import type { BuilderAction } from './builderReducer'
import { BuilderVersionViewTitleRowAddons } from './BuilderWorkflowPageHeaderParts'
import { builderVersionViewHasTitleRowExtras } from './builderWorkflowPageHeaderTitle'
import type { BuilderPermissions } from './useBuilderPermissions'
import type { BuilderPublishDialogControls } from './useBuilderPublishWorkflowDialog'
import type { PendingImportData } from './useWorkflowImportExport'

export type BuilderToolbarControlSize = 'sm'

type BuilderToolbarContentProps = Readonly<{
  isLiveRunActive?: boolean
  executionId?: string | null
  executionStatus?: ExecutionStatus | null
  projectId?: string
  hasApprovalPending?: boolean
  isApprovalLoading?: boolean
  isApprovalPanelOpen?: boolean
  onBackToEditor?: () => void
  onReviewApproval?: () => void
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  handleToggleHistory: () => void
  handleToggleVersionHistory: () => void
  isNew: boolean
  workflow: { id: string } | undefined
  isPending: boolean
  isDirty: boolean
  lastSavedAt?: string | null
  isKebabOpen: boolean
  publishedVersionId: string | null
  currentVersionId?: string | null
  handleToggleDetails: () => void
  handleSaveWorkflow: () => Promise<boolean>
  onPublishClick: () => void
  onUnpublish: () => void
  onDuplicate: () => void
  onPendingImport: (data: PendingImportData) => void
  triggers?: { id: string; name?: string }[]
  isBuiltin: boolean
  isAddStepPanelOpen: boolean
  hasNoWorkflowSteps: boolean
  workflowName: string
  workflowDescription: string
  builderPermissions: BuilderPermissions
  isViewingVersion?: boolean
  versionHistoryOpen?: boolean
  onExitVersionView?: () => void
  onRestoreVersion?: () => void
  onToggleVersionHistory?: () => void
  isStepEditorOpen?: boolean
  toolbarControlSize?: BuilderToolbarControlSize
}>

/**
 * Renders appropriate toolbar based on builder state:
 * - Version view active: restore + back to editor + version history toggle
 * - Live run active: optional approval review + back button
 * - Default: full editor toolbar
 */
export function BuilderToolbarContent({
  isBuiltin,
  isLiveRunActive,
  executionId,
  executionStatus,
  projectId,
  hasApprovalPending,
  isApprovalLoading,
  isApprovalPanelOpen,
  onBackToEditor,
  onReviewApproval,
  dispatch,
  markDirty,
  handleToggleHistory,
  handleToggleVersionHistory,
  isNew,
  workflow,
  isPending,
  isDirty,
  lastSavedAt,
  isKebabOpen,
  publishedVersionId,
  currentVersionId,
  handleToggleDetails,
  handleSaveWorkflow,
  onPublishClick,
  onUnpublish,
  onDuplicate,
  onPendingImport,
  triggers,
  isAddStepPanelOpen,
  hasNoWorkflowSteps,
  workflowName,
  workflowDescription,
  builderPermissions,
  isViewingVersion,
  versionHistoryOpen,
  onExitVersionView,
  onRestoreVersion,
  onToggleVersionHistory,
  isStepEditorOpen,
  toolbarControlSize,
}: BuilderToolbarContentProps) {
  const controlSize = toolbarControlSize ?? undefined

  if (isViewingVersion && onExitVersionView) {
    return (
      <>
        {onRestoreVersion && (
          <DisabledWithTooltip isDisabled={!builderPermissions.canEdit} content={builderPermissions.tooltips.edit}>
            <Button
              size={controlSize}
              variant="secondary"
              onClick={onRestoreVersion}
              isAriaDisabled={!builderPermissions.canEdit}
              icon={
                <Icon isInline>
                  <RhUiUndoIcon />
                </Icon>
              }
            >
              Restore version
            </Button>
          </DisabledWithTooltip>
        )}
        <Button size={controlSize} variant="primary" onClick={onExitVersionView}>
          Back to editor
        </Button>
        {onToggleVersionHistory && (
          <Button
            size={controlSize}
            variant="plain"
            onClick={onToggleVersionHistory}
            isClicked={versionHistoryOpen}
            aria-pressed={versionHistoryOpen}
            aria-label="Version history"
          >
            <Icon isInline>
              <RhUiClockIcon />
            </Icon>
          </Button>
        )}
      </>
    )
  }

  if (isLiveRunActive && onBackToEditor) {
    const isCancellable = isExecutionCancellable(executionStatus)
    return (
      <>
        {hasApprovalPending && onReviewApproval && (
          <Button
            size={controlSize}
            variant="primary"
            isLoading={isApprovalLoading}
            isAriaDisabled={isApprovalPanelOpen}
            onClick={isApprovalPanelOpen ? undefined : onReviewApproval}
          >
            Review approval
          </Button>
        )}
        {isCancellable && executionId && projectId && (
          <CancelExecutionButton executionId={executionId} projectId={projectId} />
        )}
        <Button size={controlSize} variant="primary" onClick={onBackToEditor}>
          Back to editor
        </Button>
      </>
    )
  }

  return (
    <BuilderEditorToolbar
      toolbarControlSize={toolbarControlSize}
      isBuiltin={isBuiltin}
      isNew={isNew}
      workflow={workflow}
      isPending={isPending}
      isDirty={isDirty}
      lastSavedAt={lastSavedAt}
      isKebabOpen={isKebabOpen}
      publishedVersionId={publishedVersionId}
      currentVersionId={currentVersionId}
      workflowName={workflowName}
      workflowDescription={workflowDescription}
      dispatch={dispatch}
      markDirty={markDirty}
      handleToggleHistory={handleToggleHistory}
      handleToggleVersionHistory={handleToggleVersionHistory}
      handleToggleDetails={handleToggleDetails}
      handleSaveWorkflow={handleSaveWorkflow}
      onPublishClick={onPublishClick}
      onUnpublish={onUnpublish}
      onDuplicate={onDuplicate}
      onPendingImport={onPendingImport}
      triggers={triggers}
      isAddStepPanelOpen={isAddStepPanelOpen}
      hasNoWorkflowSteps={hasNoWorkflowSteps}
      builderPermissions={builderPermissions}
      isStepEditorOpen={isStepEditorOpen}
    />
  )
}

/** Header props mirror `BuilderContent` state; grouping may move to builder context later. */
export type BuilderWorkflowPageHeaderProps = Readonly<{
  workflowName: string
  workflowDescription: string
  isNew: boolean
  workflow: { id: string } | undefined
  isPending: boolean
  isDirty: boolean
  lastSavedAt?: string | null
  isKebabOpen: boolean
  publishedVersionId: string | null
  currentVersionId?: string | null
  isPublishing: boolean
  isLiveRunActive?: boolean
  executionId?: string | null
  executionStatus?: ExecutionStatus | null
  projectId?: string
  onBackToEditor?: () => void
  hasApprovalPending?: boolean
  isApprovalLoading?: boolean
  isApprovalPanelOpen?: boolean
  onReviewApproval?: () => void
  triggers?: { id: string; name?: string }[]
  isAddStepPanelOpen: boolean
  hasNoWorkflowSteps: boolean
  isBuiltin: boolean
  builderPermissions: BuilderPermissions
  ProjectSelector: ReactNode
  projectDisplayName?: string | null
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  handleToggleHistory: () => void
  handleToggleVersionHistory: () => void
  handleToggleDetails: () => void
  handleSaveWorkflow: () => Promise<boolean>
  onPublish: (publishName?: string, description?: string, onSettled?: () => void) => void
  onUnpublish: () => void
  onDuplicate: () => void
  isViewingVersion?: boolean
  versionHistoryOpen?: boolean
  viewedVersionDate?: string | null
  viewedVersionStatus?: string | null
  onExitVersionView?: () => void
  onRestoreVersion?: () => void
  onPendingImport: (data: PendingImportData) => void
  isStepEditorOpen?: boolean
  /** When false, only document title metadata is rendered (QoL full-height canvas layout). */
  showCompassPageHeader?: boolean
  /** Shared publish dialog state (QoL floating toolbar + document title chrome). */
  publishDialogControls: BuilderPublishDialogControls
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  pendingDescriptionResetKey?: number
}>

/**
 * Builder page title row (name, project, details) and primary toolbar actions.
 */
export function BuilderWorkflowPageHeader({
  workflowName,
  workflowDescription,
  isNew,
  workflow,
  isPending,
  isDirty,
  lastSavedAt,
  isKebabOpen,
  publishedVersionId,
  currentVersionId,
  isLiveRunActive,
  executionId,
  executionStatus,
  projectId,
  onBackToEditor,
  hasApprovalPending,
  isApprovalLoading,
  isApprovalPanelOpen,
  onReviewApproval,
  triggers,
  isAddStepPanelOpen,
  hasNoWorkflowSteps,
  isBuiltin,
  builderPermissions,
  ProjectSelector,
  projectDisplayName,
  dispatch,
  markDirty,
  handleToggleHistory,
  handleToggleVersionHistory,
  handleToggleDetails,
  handleSaveWorkflow,
  onUnpublish,
  onDuplicate,
  isViewingVersion,
  versionHistoryOpen,
  viewedVersionDate,
  viewedVersionStatus,
  onExitVersionView,
  onRestoreVersion,
  onPendingImport,
  isStepEditorOpen,
  showCompassPageHeader = true,
  publishDialogControls,
  onPendingDescriptionChange,
  pendingDescriptionResetKey,
}: BuilderWorkflowPageHeaderProps) {
  const builderDocLink = useDocLink('builder')
  const { openPublishDialog, publishWorkflowDialog } = publishDialogControls

  const toolbar = (
    <BuilderToolbarContent
      isBuiltin={isBuiltin}
      isLiveRunActive={isLiveRunActive}
      executionId={executionId}
      executionStatus={executionStatus}
      projectId={projectId}
      hasApprovalPending={hasApprovalPending}
      isApprovalLoading={isApprovalLoading}
      isApprovalPanelOpen={isApprovalPanelOpen}
      onBackToEditor={onBackToEditor}
      onReviewApproval={onReviewApproval}
      dispatch={dispatch}
      markDirty={markDirty}
      handleToggleHistory={handleToggleHistory}
      handleToggleVersionHistory={handleToggleVersionHistory}
      isNew={isNew}
      workflow={workflow}
      isPending={isPending}
      isDirty={isDirty}
      lastSavedAt={lastSavedAt}
      isKebabOpen={isKebabOpen}
      publishedVersionId={publishedVersionId}
      currentVersionId={currentVersionId}
      handleToggleDetails={handleToggleDetails}
      handleSaveWorkflow={handleSaveWorkflow}
      onPublishClick={openPublishDialog}
      onUnpublish={onUnpublish}
      onDuplicate={onDuplicate}
      onPendingImport={onPendingImport}
      triggers={triggers}
      isAddStepPanelOpen={isAddStepPanelOpen}
      hasNoWorkflowSteps={hasNoWorkflowSteps}
      workflowName={workflowName}
      workflowDescription={workflowDescription}
      builderPermissions={builderPermissions}
      isViewingVersion={isViewingVersion}
      versionHistoryOpen={versionHistoryOpen}
      onExitVersionView={onExitVersionView}
      onRestoreVersion={onRestoreVersion}
      onToggleVersionHistory={handleToggleVersionHistory}
      isStepEditorOpen={isStepEditorOpen}
    />
  )

  const titleSegment = isNew ? 'New Workflow' : workflowName
  const dirtyTitle = isDirty ? `● ${titleSegment}` : titleSegment

  let compassPageHeader = null
  if (showCompassPageHeader && isViewingVersion) {
    compassPageHeader = (
      <SynPageHeader
        title={workflowName}
        docLink={builderDocLink}
        titleProps={{ size: TitleSizes['2xl'] }}
        titleAddons={
          builderVersionViewHasTitleRowExtras(viewedVersionDate, viewedVersionStatus) ? (
            <BuilderVersionViewTitleRowAddons
              viewedVersionDate={viewedVersionDate}
              viewedVersionStatus={viewedVersionStatus}
            />
          ) : undefined
        }
        toolbar={toolbar}
      />
    )
  } else if (showCompassPageHeader) {
    compassPageHeader = (
      <SynPageHeader
        title={workflowName}
        docLink={builderDocLink}
        titleSlot={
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
            builderDocLink={builderDocLink}
            onPendingDescriptionChange={onPendingDescriptionChange}
            pendingDescriptionResetKey={pendingDescriptionResetKey}
          />
        }
        toolbar={toolbar}
      />
    )
  }

  return (
    <>
      <SynPageTitle segments={[dirtyTitle, 'Workflows']} />
      {compassPageHeader}
      {publishWorkflowDialog}
    </>
  )
}

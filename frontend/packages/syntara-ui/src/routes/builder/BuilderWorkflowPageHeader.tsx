import { Button, Flex, FlexItem, Icon, TextInput, TitleSizes, Tooltip } from '@patternfly/react-core'
import { RhUiClockIcon, RhUiUndoIcon } from '@patternfly/react-icons'
import type { ExecutionStatus } from '@syntara/contracts'
import { type Dispatch, type ReactNode } from 'react'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { SynPageHeader } from '../../components/layout/SynPageHeader'
import { SynPageTitle } from '../../components/SynPageTitle'
import { WorkflowPublishStatusBadge } from '../../components/WorkflowPublishStatusBadge'
import { useDialogState } from '../../hooks/useDialogState'
import { detachPromise } from '../../utils/detachPromise'
import { useDocLink } from '../../utils/docs/useDocLink'
import { CancelExecutionButton } from '../executions/CancelExecutionButton'
import { isExecutionCancellable } from '../executions/executionCancellable'

import { BuilderEditorToolbar } from './BuilderEditorToolbar'
import type { BuilderAction } from './builderReducer'
import styles from './BuilderWorkflowPageHeader.module.css'
import { BuilderVersionViewTitleRowAddons } from './BuilderWorkflowPageHeaderParts'
import { builderVersionViewHasTitleRowExtras } from './builderWorkflowPageHeaderTitle'
import { EditWorkflowDetailsPopover } from './EditWorkflowDetailsPopover'
import { PublishWorkflowDialog } from './PublishWorkflowDialog'
import type { BuilderPermissions } from './useBuilderPermissions'
import type { GetImportRefusal, PendingImportData } from './useWorkflowImportExport'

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
  getImportRefusal?: GetImportRefusal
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
  isRestoreDisabled?: boolean
  restoreTooltip?: string
  onToggleVersionHistory?: () => void
  isStepEditorOpen?: boolean
}>

/**
 * Renders appropriate toolbar based on builder state:
 * - Version view active: restore + back to editor + version history toggle
 * - Live run active: optional approval review + back button
 * - Default: full editor toolbar
 */
function BuilderToolbarContent({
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
  getImportRefusal,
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
  isRestoreDisabled = false,
  restoreTooltip,
  onToggleVersionHistory,
  isStepEditorOpen,
}: BuilderToolbarContentProps) {
  if (isViewingVersion && onExitVersionView) {
    return (
      <>
        {onRestoreVersion && (
          <DisabledWithTooltip
            isDisabled={!builderPermissions.canEdit || isRestoreDisabled}
            content={
              isRestoreDisabled
                ? (restoreTooltip ?? builderPermissions.tooltips.edit)
                : builderPermissions.tooltips.edit
            }
          >
            <Button
              variant="secondary"
              onClick={builderPermissions.canEdit && !isRestoreDisabled ? onRestoreVersion : undefined}
              isAriaDisabled={!builderPermissions.canEdit || isRestoreDisabled}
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
        <Button variant="primary" onClick={onExitVersionView}>
          Back to editor
        </Button>
        {onToggleVersionHistory && (
          <Button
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
        <Button variant="primary" onClick={onBackToEditor}>
          Back to editor
        </Button>
      </>
    )
  }

  return (
    <BuilderEditorToolbar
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
      getImportRefusal={getImportRefusal}
      triggers={triggers}
      isAddStepPanelOpen={isAddStepPanelOpen}
      hasNoWorkflowSteps={hasNoWorkflowSteps}
      builderPermissions={builderPermissions}
      isStepEditorOpen={isStepEditorOpen}
    />
  )
}

function BuilderEditorTitleSlot({
  workflowName,
  workflowDescription,
  isNew,
  publishedVersionId,
  currentVersionId,
  isBuiltin,
  builderPermissions,
  ProjectSelector,
  dispatch,
  markDirty,
}: Readonly<{
  workflowName: string
  workflowDescription: string
  isNew: boolean
  publishedVersionId: string | null
  currentVersionId?: string | null
  isBuiltin: boolean
  builderPermissions: BuilderPermissions
  ProjectSelector: ReactNode
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
}>) {
  return (
    <Flex
      className={styles.titleSlot}
      data-testid="builder-title-slot"
      gap={{ default: 'gapMd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      flexWrap={{ default: 'wrap' }}
    >
      <FlexItem className={styles.workflowName} data-testid="builder-workflow-name">
        <Tooltip
          content={builderPermissions.tooltips.edit}
          trigger={builderPermissions.canEdit ? 'manual' : 'mouseenter focus'}
        >
          <TextInput
            id="workflow-name-input"
            type="text"
            aria-label="Workflow name"
            value={workflowName}
            isDisabled={!builderPermissions.canEdit}
            onChange={(_event, value) => {
              if (!builderPermissions.canEdit) return
              dispatch({ type: 'SET_WORKFLOW_NAME', payload: value })
              markDirty()
            }}
            placeholder="Workflow name"
          />
        </Tooltip>
      </FlexItem>
      {builderPermissions.canEdit && (
        <FlexItem flex={{ default: 'flexNone' }}>
          <EditWorkflowDetailsPopover
            name={workflowName}
            description={workflowDescription}
            onApply={(name, description) => {
              if (!builderPermissions.canEdit) return
              const nameChanged = name !== workflowName
              const descriptionChanged = description !== workflowDescription
              if (nameChanged) dispatch({ type: 'SET_WORKFLOW_NAME', payload: name })
              if (descriptionChanged) dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: description })
              if (nameChanged || descriptionChanged) markDirty()
            }}
          />
        </FlexItem>
      )}
      {!isNew && (
        <FlexItem flex={{ default: 'flexNone' }}>
          <WorkflowPublishStatusBadge publishedVersionId={publishedVersionId} currentVersionId={currentVersionId} />
        </FlexItem>
      )}
      {(!isNew || builderPermissions.canEdit || isBuiltin) && (
        <FlexItem flex={{ default: 'flexNone' }}>{ProjectSelector}</FlexItem>
      )}
    </Flex>
  )
}

/**
 * Header props are intentionally flat for this extraction; many fields mirror `BuilderContent` state.
 * Follow-up: consider grouping (e.g. `toolbarHandlers`) or builder-scoped context to trim prop drilling
 * without re-inflating `BuilderContent` cognitive complexity — see PR review discussion.
 */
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
  dispatch: Dispatch<BuilderAction>
  markDirty: () => void
  handleToggleHistory: () => void
  handleToggleVersionHistory: () => void
  handleToggleDetails: () => void
  handleSaveWorkflow: () => Promise<boolean>
  onPublish: (publishName?: string, description?: string, onSettled?: () => void) => void
  onCancelPublish?: () => void
  onUnpublish: () => void
  onDuplicate: () => void
  isViewingVersion?: boolean
  versionHistoryOpen?: boolean
  viewedVersionDate?: string | null
  viewedVersionStatus?: string | null
  onExitVersionView?: () => void
  onRestoreVersion?: () => void
  isRestoreDisabled?: boolean
  restoreTooltip?: string
  onPendingImport: (data: PendingImportData) => void
  getImportRefusal?: GetImportRefusal
  isStepEditorOpen?: boolean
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
  isPublishing,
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
  dispatch,
  markDirty,
  handleToggleHistory,
  handleToggleVersionHistory,
  handleToggleDetails,
  handleSaveWorkflow,
  onPublish,
  onCancelPublish,
  onUnpublish,
  onDuplicate,
  isViewingVersion,
  versionHistoryOpen,
  viewedVersionDate,
  viewedVersionStatus,
  onExitVersionView,
  onRestoreVersion,
  isRestoreDisabled,
  restoreTooltip,
  onPendingImport,
  getImportRefusal,
  isStepEditorOpen,
}: BuilderWorkflowPageHeaderProps) {
  const builderDocLink = useDocLink('builder')
  const publishDialog = useDialogState<true>()
  const retryStepTypePermissions = builderPermissions.retryStepTypePermissions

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
      onPublishClick={() => publishDialog.open(true)}
      onUnpublish={onUnpublish}
      onDuplicate={onDuplicate}
      onPendingImport={onPendingImport}
      getImportRefusal={getImportRefusal}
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
      isRestoreDisabled={isRestoreDisabled}
      restoreTooltip={restoreTooltip}
      onToggleVersionHistory={handleToggleVersionHistory}
      isStepEditorOpen={isStepEditorOpen}
    />
  )

  const titleSegment = isNew ? 'New Workflow' : workflowName
  const dirtyTitle = isDirty ? `● ${titleSegment}` : titleSegment

  return (
    <>
      <SynPageTitle segments={[dirtyTitle, 'Workflows']} />
      {isViewingVersion ? (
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
      ) : (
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
              dispatch={dispatch}
              markDirty={markDirty}
            />
          }
          toolbar={toolbar}
        />
      )}

      <PublishWorkflowDialog
        isOpen={publishDialog.isOpen}
        isPublishing={isPublishing}
        onClose={() => {
          onCancelPublish?.()
          publishDialog.close()
        }}
        canPublish={builderPermissions.canEdit}
        editTooltip={builderPermissions.tooltips.publish}
        permissionCheckError={builderPermissions.stepTypePermissionError}
        permissionCheckLoading={builderPermissions.stepTypePermissionLoading}
        blockedStepTypes={builderPermissions.blockedStepTypes}
        isProjectScoped={builderPermissions.isProjectScoped}
        onRetryPermissionCheck={retryStepTypePermissions ? () => detachPromise(retryStepTypePermissions()) : undefined}
        onPublish={(publishName, description) => {
          onPublish(publishName, description, publishDialog.close)
        }}
      />
    </>
  )
}

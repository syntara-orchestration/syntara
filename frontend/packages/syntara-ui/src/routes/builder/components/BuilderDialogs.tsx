import { Checkbox, Content, Stack, StackItem } from '@patternfly/react-core'
import { useEffect, useMemo, useRef, useState, type Dispatch } from 'react'

import { SynConfirmationDialog } from '../../../components/dialogs/SynConfirmationDialog'
import type { DialogState } from '../../../hooks/useDialogState'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { selectActivities, selectTriggers } from '../../../stores/workflowStoreSelectors'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import {
  formTriggerRequiresInputCollection,
  type FormTriggerPresentation,
} from '../../workflows/formTrigger/formTriggerRunUtils'
import { WorkflowDeleteDialog } from '../../workflows/WorkflowDeleteDialog'
import type { BuilderAction } from '../builderReducer'
import { useBuilderImportHandlers, type UseBuilderImportHandlersParams } from '../hooks/useBuilderImportHandlers'
import type { PendingImportData } from '../useWorkflowImportExport'
import { activitiesReferenceTrigger, hasNonEmptyInputSchema } from '../utils/triggerReferenceCheck'
import type { ConflictAction, ConflictInfo } from '../VersionConflictDialog'
import { VersionConflictDialog } from '../VersionConflictDialog'

import { BuilderRunInputStep } from './BuilderRunInputStep'
import { ImportConfirmationDialog } from './ImportConfirmationDialog'
import type { RunStepDialogData, RunStepExecutionCreatedOptions } from './RunStepDialog'
import { RunStepDialog } from './RunStepDialog'

const RUN_CONFIRM_DISMISSED_KEY = 'syntara-run-workflow-confirm-dismissed'

function getRunConfirmDismissed(): boolean {
  try {
    return localStorage.getItem(RUN_CONFIRM_DISMISSED_KEY) === 'true'
  } catch {
    return false
  }
}

function setRunConfirmDismissed(): void {
  try {
    localStorage.setItem(RUN_CONFIRM_DISMISSED_KEY, 'true')
  } catch {
    // ignore – storage unavailable
  }
}

type BuilderDialogsProps = Readonly<{
  workflowName: string
  workflowId: string | null
  confirmDialogOpen: boolean
  deleteDialogOpen: boolean
  dispatch: Dispatch<BuilderAction>
  handleRunWorkflow: (inputData?: Record<string, unknown>, triggerNodeId?: string) => void
  handleDeleteWorkflow: () => void
  isDeleting: boolean
  triggerName: string
  triggerNodeId?: string
  triggerInputSchema?: Record<string, unknown>
  runWorkflow?: WorkflowDefinition | null
  runReadOnly?: boolean
  formTrigger?: FormTriggerPresentation
  canRun: boolean
  runTooltip: string
  pendingImport: PendingImportData | null
  setPendingImport: (data: PendingImportData | null) => void
  importDeps: Omit<
    UseBuilderImportHandlersParams,
    'dispatch' | 'markDirty' | 'showAlert' | 'showSuccess' | 'showError' | 'showInfo'
  >
  runStepDialog: DialogState<RunStepDialogData>
  runStepTriggerNodeId?: string
  runStepTriggerInputSchema?: Record<string, unknown>
  onRunStepExecutionCreated?: (executionId: string, options: RunStepExecutionCreatedOptions) => void
  pinnedMockData?: Record<string, Record<string, unknown>>
  conflictDialogProps?: {
    isOpen: boolean
    onClose: () => void
    conflictAction: ConflictAction
    conflictInfo?: ConflictInfo | null
    onSaveAsNewest: (action: ConflictAction) => void
    onDuplicate: (action: ConflictAction) => void
    onRefreshToLatest: () => void
    isLoading: boolean
  }
}>

type UseRunConfirmStateParams = {
  confirmDialogOpen: boolean
  showInputDialog: boolean
  skipRunConfirmation: boolean
  dispatch: Dispatch<BuilderAction>
  handleRunWorkflow: (inputData?: Record<string, unknown>, triggerNodeId?: string) => void
  triggerNodeId?: string
}

function useRunConfirmState({
  confirmDialogOpen,
  showInputDialog,
  skipRunConfirmation,
  dispatch,
  handleRunWorkflow,
  triggerNodeId,
}: UseRunConfirmStateParams) {
  const [confirmedRun, setConfirmedRun] = useState(false)
  const [doNotShowAgain, setDoNotShowAgain] = useState(false)
  const [prevOpen, setPrevOpen] = useState(confirmDialogOpen)

  // getDerivedStateFromProps pattern — reset state on open/close transitions
  if (confirmDialogOpen && !prevOpen) {
    setPrevOpen(true)
    setConfirmedRun(false)
    setDoNotShowAgain(false)
  } else if (!confirmDialogOpen && prevOpen) {
    setPrevOpen(false)
  }

  const skipConfirm = confirmDialogOpen && (getRunConfirmDismissed() || skipRunConfirmation)

  // Auto-run when confirmation is skipped and no input dialog is needed
  const autoRanRef = useRef(false)
  useEffect(() => {
    if (skipConfirm && !showInputDialog && confirmDialogOpen && !autoRanRef.current) {
      autoRanRef.current = true
      handleRunWorkflow(undefined, triggerNodeId)
      dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
    }
    if (!confirmDialogOpen) {
      autoRanRef.current = false
    }
  }, [skipConfirm, showInputDialog, confirmDialogOpen, handleRunWorkflow, dispatch, triggerNodeId])

  return {
    showConfirmStep: confirmDialogOpen && !skipConfirm && !confirmedRun,
    showInputStep: showInputDialog && confirmDialogOpen && (skipConfirm || confirmedRun),
    doNotShowAgain,
    setDoNotShowAgain,
    closeAll: () => {
      dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
      setConfirmedRun(false)
      setDoNotShowAgain(false)
    },
    handleConfirmRun: () => {
      if (doNotShowAgain) setRunConfirmDismissed()
      if (showInputDialog) {
        setConfirmedRun(true)
      } else {
        handleRunWorkflow(undefined, triggerNodeId)
        dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
      }
    },
  }
}

function workflowNeedsRunInput(workflow: WorkflowDefinition | null | undefined) {
  const triggerNodeIds = workflow?.triggers?.map((trigger) => trigger.id) ?? []
  return activitiesReferenceTrigger(workflow?.workflow.activities ?? [], triggerNodeIds)
}

export function BuilderDialogs({
  workflowName,
  workflowId,
  confirmDialogOpen,
  deleteDialogOpen,
  dispatch,
  handleRunWorkflow,
  handleDeleteWorkflow,
  isDeleting,
  triggerName,
  triggerNodeId,
  triggerInputSchema,
  runWorkflow,
  runReadOnly,
  formTrigger,
  canRun,
  runTooltip,
  pendingImport,
  setPendingImport,
  importDeps,
  runStepDialog,
  runStepTriggerNodeId,
  runStepTriggerInputSchema,
  onRunStepExecutionCreated,
  pinnedMockData,
  conflictDialogProps,
}: BuilderDialogsProps) {
  const isDirty = useWorkflowStore((state) => state.isDirty)
  const markDirty = useWorkflowStore((state) => state.markDirty)
  const { showAlert, showSuccess, showError: showImportError, showInfo } = useAlerts()
  const { handleImportCurrent, handleImportNew, clearPendingImport, clearStepTypeDenial, stepTypeDenial } =
    useBuilderImportHandlers(
      { ...importDeps, dispatch, markDirty, showAlert, showSuccess, showError: showImportError, showInfo },
      pendingImport,
      setPendingImport
    )
  const willSaveChanges = isDirty && !runReadOnly
  const activities = useWorkflowStore(selectActivities)
  const triggers = useWorkflowStore(selectTriggers)
  const triggerNodeIds = useMemo(() => (triggers ?? []).map((t) => t.id).filter(Boolean), [triggers])
  const showFormTriggerDialog = formTriggerRequiresInputCollection(formTrigger)
  const showJsonInputDialog =
    !showFormTriggerDialog &&
    (hasNonEmptyInputSchema(triggerInputSchema) ||
      activitiesReferenceTrigger(activities ?? [], triggerNodeIds) ||
      workflowNeedsRunInput(runWorkflow))
  const showInputDialog = showFormTriggerDialog || showJsonInputDialog
  const { showConfirmStep, showInputStep, doNotShowAgain, setDoNotShowAgain, closeAll, handleConfirmRun } =
    useRunConfirmState({
      confirmDialogOpen,
      showInputDialog,
      skipRunConfirmation: showFormTriggerDialog,
      dispatch,
      handleRunWorkflow,
      triggerNodeId,
    })
  return (
    <>
      <SynConfirmationDialog
        isOpen={showConfirmStep}
        onClose={closeAll}
        onConfirm={handleConfirmRun}
        title="Run workflow?"
        confirmLabel={willSaveChanges ? 'Save and run' : 'Run now'}
        aria-labelledby="run-workflow-modal-title"
        aria-describedby="run-workflow-modal-description"
      >
        <Stack hasGutter>
          <StackItem>
            <Content component="p">
              You are about to manually run the workflow <strong>{workflowName}</strong>.
              {willSaveChanges
                ? ' Unsaved changes will be saved before the workflow starts, bypassing its normal trigger conditions.'
                : ` This action will immediately start the workflow from ${triggerName}, bypassing its normal trigger conditions.`}
            </Content>
          </StackItem>
          <StackItem>
            <Checkbox
              id="run-workflow-do-not-show-again"
              label="Don't show again for all manual workflow runs"
              isChecked={doNotShowAgain}
              onChange={(_event, checked) => setDoNotShowAgain(checked)}
            />
          </StackItem>
        </Stack>
      </SynConfirmationDialog>
      <BuilderRunInputStep
        showInputStep={showInputStep}
        showFormTriggerDialog={showFormTriggerDialog}
        formTrigger={formTrigger}
        workflowId={workflowId}
        triggerNodeId={triggerNodeId}
        workflowName={workflowName}
        triggerName={triggerName}
        triggerInputSchema={triggerInputSchema}
        canRun={canRun}
        runTooltip={runTooltip}
        onClose={closeAll}
        onRunWorkflow={handleRunWorkflow}
      />
      <WorkflowDeleteDialog
        isOpen={deleteDialogOpen}
        workflowName={workflowName}
        onClose={() => dispatch({ type: 'SET_DELETE_DIALOG', payload: false })}
        onConfirm={handleDeleteWorkflow}
        confirmLoading={isDeleting}
        aria-labelledby="delete-workflow-modal-title"
        aria-describedby="delete-workflow-modal-body"
      />
      <RunStepDialog
        isOpen={runStepDialog.isOpen}
        onClose={runStepDialog.close}
        onExecutionCreated={onRunStepExecutionCreated}
        nodeId={runStepDialog.item?.nodeId ?? null}
        nodeName={runStepDialog.item?.nodeName ?? ''}
        workflowId={workflowId ?? ''}
        predecessors={runStepDialog.item?.predecessors}
        pinnedMockData={pinnedMockData}
        triggerInputSchema={runStepTriggerInputSchema}
        triggerNodeId={runStepTriggerNodeId}
      />
      <ImportConfirmationDialog
        isOpen={pendingImport != null}
        onClose={clearPendingImport}
        onImportCurrent={handleImportCurrent}
        onImportNew={handleImportNew}
        onClearDenial={clearStepTypeDenial}
        stepTypeDenial={stepTypeDenial}
        workflowName={pendingImport?.name ?? ''}
        isDirty={isDirty}
        isPending={false}
      />
      {conflictDialogProps && <VersionConflictDialog {...conflictDialogProps} />}
    </>
  )
}

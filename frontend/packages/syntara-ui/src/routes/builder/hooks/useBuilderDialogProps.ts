import type { Dispatch, SetStateAction } from 'react'

import type { DialogState } from '../../../hooks/useDialogState'
import { parseTriggerIndex } from '../../../utils/triggerNodeIds'
import { isFormTriggerType, readFormTriggerPresentation } from '../../workflows/formTrigger/formTriggerRunUtils'
import type { BuilderAction } from '../builderReducer'
import type { RunStepDialogData } from '../components/RunStepDialog'
import type { PendingImportData } from '../useWorkflowImportExport'

import type { UseBuilderSaveWorkflowParams } from './useBuilderSaveWorkflow'

export type BuilderDialogPropsParams = {
  workflowName: string
  workflowId: string | null
  confirmDialogOpen: boolean
  deleteDialogOpen: boolean
  selectedTriggerIndex: number
  currentWorkflow: { triggers?: unknown[] } | null
  dispatch: Dispatch<BuilderAction>
  handleRunWorkflow: (inputData?: Record<string, unknown>, triggerNodeId?: string) => void
  handleDeleteWorkflow: () => void
  isDeleting: boolean
  runStepDialog: DialogState<RunStepDialogData>
  lastRunStepNodeIdRef: React.MutableRefObject<string | null>
  pendingImport: PendingImportData | null
  setPendingImport: Dispatch<SetStateAction<PendingImportData | null>>
  selectedProject: { id: string } | null
  createWorkflow: UseBuilderSaveWorkflowParams['createWorkflow']
  setLocation: (path: string) => void
  pinnedMockDataForDialog: Record<string, Record<string, unknown>> | undefined
  /** Refuses pasting an import containing a blocked step type onto the canvas. */
  getImportRefusal?: (data: PendingImportData) => string | null
}

export function useBuilderDialogProps(params: BuilderDialogPropsParams) {
  const {
    workflowName,
    workflowId,
    confirmDialogOpen,
    deleteDialogOpen,
    selectedTriggerIndex,
    currentWorkflow,
    dispatch,
    handleRunWorkflow,
    handleDeleteWorkflow,
    isDeleting,
    runStepDialog,
    lastRunStepNodeIdRef,
    pendingImport,
    setPendingImport,
    selectedProject,
    createWorkflow,
    setLocation,
    pinnedMockDataForDialog,
    getImportRefusal,
  } = params

  const triggers = currentWorkflow?.triggers ?? []
  const selectedTrigger = triggers[selectedTriggerIndex] ?? triggers[0]
  const selectedTriggerRecord = selectedTrigger as
    { id?: string; name?: string; type?: string; parameters?: Record<string, unknown> } | undefined
  const formTrigger = isFormTriggerType(selectedTriggerRecord?.type)
    ? readFormTriggerPresentation(selectedTriggerRecord?.parameters)
    : undefined

  const triggerPred = runStepDialog.item?.predecessors?.find((p) => p.isTrigger)
  const runStepTriggerNodeId = triggerPred
    ? (triggers[parseTriggerIndex(triggerPred.id) ?? -1] as { id?: string } | undefined)?.id
    : undefined

  return {
    workflowName,
    workflowId,
    confirmDialogOpen,
    deleteDialogOpen,
    dispatch,
    handleRunWorkflow,
    handleDeleteWorkflow,
    isDeleting,
    triggerName: selectedTriggerRecord?.name ?? 'Trigger',
    triggerNodeId: selectedTriggerRecord?.id,
    triggerInputSchema: (selectedTriggerRecord?.parameters?.input_schema ?? undefined) as
      Record<string, unknown> | undefined,
    formTrigger,
    runStepDialog,
    runStepTriggerNodeId,
    onRunStepExecutionCreated: (executionId: string, { clearMocksOnComplete }: { clearMocksOnComplete: boolean }) => {
      lastRunStepNodeIdRef.current = clearMocksOnComplete ? (runStepDialog.item?.nodeId ?? null) : null
      dispatch({ type: 'SET_MOST_RECENT_EXECUTION', payload: { executionId } })
    },
    pendingImport,
    setPendingImport,
    importDeps: {
      selectedProject: selectedProject?.id ? { id: selectedProject.id } : null,
      createWorkflow,
      setLocation,
      getImportRefusal,
    },
    pinnedMockData: pinnedMockDataForDialog,
  }
}

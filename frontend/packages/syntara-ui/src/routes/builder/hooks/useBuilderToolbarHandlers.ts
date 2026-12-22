import { ActivityTypeEnum } from '@syntara/contracts'
import type { ReactFlowInstance } from '@xyflow/react'
import { useCallback, type Dispatch } from 'react'

import { workflowFetchClient } from '../../../client'
import { useReferencedDeleteConfirm } from '../../../hooks/useReferencedDeleteConfirm'
import type { AlertMessage } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { getErrorMessage } from '../../../utils/apiErrors'
import { formatDateTime } from '../../../utils/dateUtils'
import { detachPromise } from '../../../utils/detachPromise'
import type { BuilderAction } from '../builderReducer'
import { DEFAULT_MAX_WAIT_SECONDS, fetchMaxWaitDuration } from '../step-forms/useMaxWaitDuration'
import {
  countBlockingValidationErrors,
  mapUtilsValidationErrorsToBanner,
} from '../utils/validation/mapFrontendValidationErrorsToBanner'
import { validateMinimumWorkflow } from '../utils/validation/rules/validateMinimumWorkflow'
import type { ValidationError as UtilsValidationError } from '../utils/validation/types'
import { validateWorkflow } from '../utils/validation/validateWorkflow'
import type { ConflictInfo } from '../VersionConflictDialog'

import type { SaveWorkflowOptions } from './useBuilderSaveWorkflow'
import { useWorkflowEngineDefaults } from './useWorkflowEngineDefaults'

type ShowAlert = (options: AlertMessage) => void

type CheckVersionConflictBeforeRunOptions = {
  workflowId: string
  loadedVersion: number
  onRunConflict: (info: ConflictInfo) => void
  loadedVersionName?: string | null
  loadedVersionCreatedAt?: string | null
}

async function checkVersionConflictBeforeRun({
  workflowId,
  loadedVersion,
  onRunConflict,
  loadedVersionName,
  loadedVersionCreatedAt,
}: CheckVersionConflictBeforeRunOptions): Promise<boolean> {
  const { data: latest } = await workflowFetchClient.GET('/workflows/{workflow_id}', {
    params: { path: { workflow_id: workflowId } },
  })
  const serverVersion = latest?.current_version ?? latest?.version?.version
  if (serverVersion != null && serverVersion > loadedVersion) {
    onRunConflict({
      currentVersion: serverVersion,
      currentVersionName: latest?.version?.name ?? formatDateTime(latest?.version?.created_at) ?? null,
      expectedVersion: loadedVersion,
      expectedVersionName: loadedVersionName ?? null,
      expectedVersionCreatedAt: loadedVersionCreatedAt ?? null,
      createdByUsername: 'another user',
      createdAt: latest?.updated_at ?? '',
    })
    return true
  }
  return false
}

function applyRunValidationFailures(dispatch: Dispatch<BuilderAction>, errors: UtilsValidationError[]): void {
  const bannerErrors = mapUtilsValidationErrorsToBanner(errors, { activityIdFallback: true })
  if (bannerErrors.length === 0) return
  dispatch({ type: 'SET_VALIDATION_ERRORS', payload: bannerErrors, source: 'verify' })
  useWorkflowStore.getState().setValidationErrorCount(countBlockingValidationErrors(bannerErrors))
}

type ExecuteWorkflowMutate = (
  variables: { body: { workflow_id: string; input_data?: Record<string, unknown>; trigger_node_id: string } },
  options?: {
    onSuccess?: (data: { id?: string }) => void
    onError?: (error: unknown) => void
  }
) => void

type DeleteWorkflowMutate = (
  variables: { params: { path: { workflow_id: string }; query?: { confirm?: boolean } } },
  options?: {
    onSuccess?: () => void
    onError?: (error: unknown) => void
  }
) => void

type RunWorkflowAfterSaveOptions = {
  workflowId: string
  workflowName: string
  inputData?: Record<string, unknown>
  triggerNodeId?: string
  executeWorkflow: ExecuteWorkflowMutate
  dispatch: Dispatch<BuilderAction>
  showError: ShowAlert
  setLocation: (to: string) => void
  systemContinueOnFailure: boolean
}

async function runWorkflowAfterSave({
  workflowId,
  workflowName,
  inputData,
  triggerNodeId,
  executeWorkflow,
  dispatch,
  showError,
  setLocation,
  systemContinueOnFailure,
}: RunWorkflowAfterSaveOptions): Promise<void> {
  // Read the graph from the store at run time so a deferred Save-and-run (after
  // output-contract confirmation) validates the definition that was just saved,
  // not the activities/triggers closed over when Run was first clicked.
  const { currentWorkflow, edges } = useWorkflowStore.getState()
  if (!currentWorkflow) {
    showError({ title: 'Run not started', description: 'No workflow data is available to run.' })
    dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
    return
  }

  const activities = currentWorkflow.workflow.activities
  const triggers = currentWorkflow.triggers

  const minimumValidation = validateMinimumWorkflow(activities, edges, triggers)
  if (minimumValidation.length > 0) {
    applyRunValidationFailures(dispatch, minimumValidation)
    const errorMessages = minimumValidation.map((error) => error.message).join('\n• ')
    showError({
      title: 'Run not started',
      description: `No execution was started because the workflow is incomplete:\n• ${errorMessages}`,
    })
    dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
    return
  }

  const validationResult = validateWorkflow(activities, edges, { triggers, systemContinueOnFailure })
  if (!validationResult.valid) {
    applyRunValidationFailures(dispatch, validationResult.errors)
    const errorMessages = validationResult.errors.map((error) => error.message).join('\n• ')
    showError({
      title: 'Run not started',
      description: `No execution was started because workflow validation failed:\n• ${errorMessages}`,
    })
    dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
    return
  }

  const waitErrors = await validateWaitNodeDurations(activities)
  if (waitErrors.length > 0) {
    showError({
      title: 'Run not started',
      description: `No execution was started because a Wait step is invalid:\n• ${waitErrors.join('\n• ')}`,
    })
    dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
    return
  }

  executeWorkflow(
    {
      body: {
        workflow_id: workflowId,
        input_data: inputData ?? {},
        trigger_node_id: triggerNodeId ?? '',
      },
    },
    {
      onSuccess: (data) => {
        dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
        if (data.id) {
          setLocation(`/executions/${data.id}?history=closed`)
        }
      },
      onError: (error) => {
        showError({
          title: 'Failed to run workflow',
          description: `Failed to start workflow "${workflowName}": ${getErrorMessage(error)}`,
        })
        dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
      },
    }
  )
}

export type UseBuilderToolbarHandlersOptions = {
  workflow: { id?: string } | undefined
  workflowName: string
  detailsOpen: boolean
  historyCardOpen: boolean
  reactFlowInstance: ReactFlowInstance
  executionsQuery: { refetch: () => Promise<unknown> }
  dispatch: Dispatch<BuilderAction>
  executeWorkflow: ExecuteWorkflowMutate
  deleteWorkflow: DeleteWorkflowMutate
  showSuccess: ShowAlert
  showError: ShowAlert
  setLocation: (to: string) => void
  handleSaveWorkflow: (options?: SaveWorkflowOptions) => Promise<boolean>
  currentWorkflow: WorkflowDefinition | null
  loadedVersion: number | null
  loadedVersionName?: string | null
  loadedVersionCreatedAt?: string | null
  onRunConflict?: (info: ConflictInfo) => void
}

/**
 * Header toolbar actions: details/history toggles, run, delete workflow.
 */
export function useBuilderToolbarHandlers({
  workflow,
  workflowName,
  detailsOpen,
  historyCardOpen,
  reactFlowInstance,
  executionsQuery,
  dispatch,
  executeWorkflow,
  deleteWorkflow,
  showSuccess,
  showError,
  setLocation,
  handleSaveWorkflow,
  loadedVersion,
  loadedVersionName,
  loadedVersionCreatedAt,
  onRunConflict,
}: UseBuilderToolbarHandlersOptions) {
  const { defaults } = useWorkflowEngineDefaults()

  const handleRunWorkflow = useCallback(
    async (
      inputData?: Record<string, unknown>,
      triggerNodeId?: string,
      runOptions?: { skipPreflightCheck?: boolean }
    ) => {
      if (!workflow?.id) return
      const workflowId = workflow.id

      if (loadedVersion != null && !runOptions?.skipPreflightCheck && onRunConflict) {
        const hasConflict = await checkVersionConflictBeforeRun({
          workflowId,
          loadedVersion,
          onRunConflict,
          loadedVersionName,
          loadedVersionCreatedAt,
        })
        if (hasConflict) {
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }
      }

      const runAfterSave = () =>
        runWorkflowAfterSave({
          workflowId,
          workflowName,
          inputData,
          triggerNodeId,
          executeWorkflow,
          dispatch,
          showError,
          setLocation,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
        })

      let outputContractReviewConflict = false
      let outputContractReviewBlockedByValidation = false
      const explainRunNotStartedAfterFailedSave = () => {
        dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
        if (outputContractReviewConflict) return
        showError({
          title: 'Run not started',
          description: outputContractReviewBlockedByValidation
            ? 'Workflow saved with issues. No run started. Fix the issues shown in the validation banner before running.'
            : 'The workflow changes could not be saved, so no execution was started. Review the save error or version conflict and try again.',
        })
      }
      const onOutputContractReviewResolved = (saved: boolean) => {
        if (saved) {
          detachPromise(runAfterSave())
          return
        }
        explainRunNotStartedAfterFailedSave()
      }

      // Always save before running to ensure node positions are persisted.
      // Auto-layout positions don't mark isDirty, so we save unconditionally.
      // blockOnWarnings prevents execution when the save reports validation issues or stale tools were auto-cleared.
      let outputContractReviewPending = false
      try {
        const saved = await handleSaveWorkflow({
          blockOnWarnings: true,
          onSaveConflict: () => {
            outputContractReviewConflict = true
          },
          onSaveBlockedByValidation: () => {
            outputContractReviewBlockedByValidation = true
          },
          onOutputContractReviewRequired: () => {
            outputContractReviewPending = true
          },
          onOutputContractReviewResolved,
        })
        if (!saved) {
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          if (outputContractReviewPending) return
          // Only explain when we know this run path was blocked by validation or a
          // version conflict. Other false returns (open step editor, "no workflow",
          // project required) already surfaced their own UI — do not stack a
          // misleading "could not be saved / version conflict" toast on top.
          if (outputContractReviewConflict || outputContractReviewBlockedByValidation) {
            explainRunNotStartedAfterFailedSave()
          }
          return
        }
      } catch {
        dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
        if (!outputContractReviewPending) {
          showError({
            title: 'Run not started',
            description:
              'The workflow changes could not be saved, so no execution was started. Review the save error or version conflict and try again.',
          })
        }
        return
      }

      await runAfterSave()
    },
    [
      workflow,
      workflowName,
      executeWorkflow,
      handleSaveWorkflow,
      showError,
      dispatch,
      setLocation,
      loadedVersion,
      loadedVersionName,
      loadedVersionCreatedAt,
      onRunConflict,
      defaults?.continueOnFailure,
    ]
  )

  const { guardDeleteError, referencedDeleteConfirmDialog } = useReferencedDeleteConfirm()

  const handleDeleteWorkflow = useCallback(() => {
    if (!workflow?.id) return
    const workflowId = workflow.id

    // Start unconfirmed so the referenced-by-published-parents gate is honored; retry with
    // confirm=true only after the user explicitly confirms via guardDeleteError.
    const doDelete = (confirm: boolean) => {
      deleteWorkflow(
        { params: { path: { workflow_id: workflowId }, query: { confirm } } },
        {
          onSuccess: () => {
            showSuccess({ title: 'Workflow deleted', description: `Workflow "${workflowName}" has been deleted.` })
            dispatch({ type: 'SET_DELETE_DIALOG', payload: false })
            setLocation('/workflows')
          },
          onError: (error) => {
            if (guardDeleteError(error, () => doDelete(true))) {
              dispatch({ type: 'SET_DELETE_DIALOG', payload: false })
              return
            }
            showError({
              title: 'Failed to delete workflow',
              description: `Failed to delete workflow "${workflowName}": ${getErrorMessage(error)}`,
            })
            dispatch({ type: 'SET_DELETE_DIALOG', payload: false })
          },
        }
      )
    }

    doDelete(false)
  }, [workflow, workflowName, deleteWorkflow, guardDeleteError, showSuccess, showError, setLocation, dispatch])

  const handleToggleDetails = useCallback(() => {
    dispatch({ type: 'TOGGLE_DETAILS' })
    if (!detailsOpen) {
      reactFlowInstance.setNodes((nodes) => nodes.map((node) => ({ ...node, selected: false })))
    }
  }, [reactFlowInstance, detailsOpen, dispatch])

  const handleToggleHistory = useCallback(() => {
    dispatch({ type: 'TOGGLE_HISTORY' })
    if (!historyCardOpen) {
      detachPromise(executionsQuery.refetch())
    }
  }, [historyCardOpen, executionsQuery, dispatch])

  const handleToggleVersionHistory = useCallback(() => {
    dispatch({ type: 'TOGGLE_VERSION_HISTORY' })
  }, [dispatch])

  return {
    handleRunWorkflow,
    handleDeleteWorkflow,
    handleToggleDetails,
    handleToggleHistory,
    handleToggleVersionHistory,
    referencedDeleteConfirmDialog,
  }
}

async function validateWaitNodeDurations(activities: WorkflowDefinition['workflow']['activities']): Promise<string[]> {
  const waitNodes = activities.filter((a) => a.type === ActivityTypeEnum.WAIT)
  if (waitNodes.length === 0) return []

  const maxWaitSeconds = await fetchMaxWaitDuration().catch(() => DEFAULT_MAX_WAIT_SECONDS)
  const errors: string[] = []

  for (const node of waitNodes) {
    const total = (node.parameters as { duration?: number } | undefined)?.duration ?? 0
    if (total > maxWaitSeconds) {
      errors.push(
        `Wait step "${node.name || 'Untitled'}" duration (${total}s) exceeds maximum allowed (${maxWaitSeconds}s)`
      )
    }
  }

  return errors
}

import { ActivityTypeEnum } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import type { ReactFlowInstance } from '@xyflow/react'
import { useCallback, useRef, type Dispatch, type MutableRefObject } from 'react'

import { workflowFetchClient } from '../../../client'
import type { AlertMessage } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { getErrorMessage } from '../../../utils/apiErrors'
import { formatDateTime } from '../../../utils/dateUtils'
import { detachPromise } from '../../../utils/detachPromise'
import type { BuilderAction } from '../builderReducer'
import {
  resolveResponderEligibilityForRun,
  type ResponderEligibilitySnapshot,
} from '../step-forms/responderEligibilityQueries'
import { DEFAULT_MAX_WAIT_SECONDS, fetchMaxWaitDuration } from '../step-forms/useMaxWaitDuration'
import {
  countBlockingValidationErrors,
  mapUtilsValidationErrorsToBanner,
} from '../utils/validation/mapFrontendValidationErrorsToBanner'
import { validateMinimumWorkflow } from '../utils/validation/rules/validateMinimumWorkflow'
import type { ValidationError as UtilsValidationError } from '../utils/validation/types'
import { validateWorkflow } from '../utils/validation/validateWorkflow'
import type { ConflictInfo } from '../VersionConflictDialog'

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

type RunVersionConflictCheckOptions = Readonly<{
  workflowId: string
  loadedVersion: number | null
  onRunConflict?: (info: ConflictInfo) => void
  loadedVersionName?: string | null
  loadedVersionCreatedAt?: string | null
  skipPreflightCheck?: boolean
}>

async function hasRunVersionConflict({
  workflowId,
  loadedVersion,
  onRunConflict,
  loadedVersionName,
  loadedVersionCreatedAt,
  skipPreflightCheck,
}: RunVersionConflictCheckOptions): Promise<boolean> {
  if (loadedVersion == null || skipPreflightCheck || !onRunConflict) return false
  return checkVersionConflictBeforeRun({
    workflowId,
    loadedVersion,
    onRunConflict,
    loadedVersionName,
    loadedVersionCreatedAt,
  })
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
  variables: { params: { path: { workflow_id: string } } },
  options?: {
    onSuccess?: () => void
    onError?: (error: unknown) => void
  }
) => void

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
  handleSaveWorkflow: (options?: { expectedVersionOverride?: number; blockOnWarnings?: boolean }) => Promise<boolean>
  currentWorkflow: WorkflowDefinition | null
  projectId?: string | null
  responderEligibilitySnapshotRef?: MutableRefObject<ResponderEligibilitySnapshot | null>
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
  currentWorkflow,
  projectId,
  responderEligibilitySnapshotRef,
  loadedVersion,
  loadedVersionName,
  loadedVersionCreatedAt,
  onRunConflict,
}: UseBuilderToolbarHandlersOptions) {
  const { defaults } = useWorkflowEngineDefaults()
  const queryClient = useQueryClient()
  const runInProgressRef = useRef(false)

  const handleRunWorkflow = useCallback(
    async (
      inputData?: Record<string, unknown>,
      triggerNodeId?: string,
      runOptions?: { skipPreflightCheck?: boolean }
    ) => {
      if (!workflow?.id || runInProgressRef.current) return

      runInProgressRef.current = true
      let waitingForExecutionResult = false

      try {
        const hasConflict = await hasRunVersionConflict({
          workflowId: workflow.id,
          loadedVersion,
          onRunConflict,
          loadedVersionName,
          loadedVersionCreatedAt,
          skipPreflightCheck: runOptions?.skipPreflightCheck,
        })
        if (hasConflict) {
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        // Always save before running to ensure node positions are persisted.
        // Auto-layout positions don't mark isDirty, so we save unconditionally.
        // blockOnWarnings prevents execution when stale tools were auto-cleared.
        try {
          const saved = await handleSaveWorkflow({ blockOnWarnings: true })
          if (!saved) {
            dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
            return
          }
        } catch {
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        // Validate workflow has minimum requirements to run (after save)
        if (!currentWorkflow) {
          showError({ title: 'Cannot run workflow', description: 'No workflow data available' })
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        const edges = useWorkflowStore.getState().edges
        const activities = currentWorkflow.workflow.activities
        const triggers = currentWorkflow.triggers

        // Check minimum workflow requirements (trigger + node + connection)
        const minimumValidation = validateMinimumWorkflow(activities, edges, triggers)
        if (minimumValidation.length > 0) {
          applyRunValidationFailures(dispatch, minimumValidation)
          const errorMessages = minimumValidation.map((error) => error.message).join('\n• ')
          showError({ title: 'Cannot run workflow', description: `${errorMessages}` })
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        // Check all other validation rules (dangling nodes, invalid connections, etc.)
        const responderEligibilityProjectId = projectId ?? useWorkflowStore.getState().projectId
        const responderEligibility = await resolveResponderEligibilityForRun(
          queryClient,
          responderEligibilityProjectId,
          activities,
          responderEligibilitySnapshotRef?.current
        )
        const validationResult = validateWorkflow(activities, edges, {
          triggers,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
          responderEligibility,
        })
        if (!validationResult.valid) {
          applyRunValidationFailures(dispatch, validationResult.errors)
          const errorMessages = validationResult.errors.map((error) => error.message).join('\n• ')
          showError({ title: 'Cannot run workflow', description: `Workflow validation failed:\n• ${errorMessages}` })
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        const waitErrors = await validateWaitNodeDurations(activities)
        if (waitErrors.length > 0) {
          showError({ title: 'Cannot run workflow', description: waitErrors.join('\n• ') })
          dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
          return
        }

        executeWorkflow(
          {
            body: {
              workflow_id: workflow.id,
              input_data: inputData ?? {},
              trigger_node_id: triggerNodeId ?? '',
            },
          },
          {
            onSuccess: (data) => {
              runInProgressRef.current = false
              dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
              if (data.id) {
                setLocation(`/executions/${data.id}?history=closed`)
              }
            },
            onError: (error) => {
              runInProgressRef.current = false
              showError({
                title: 'Failed to run workflow',
                description: `Failed to start workflow "${workflowName}": ${getErrorMessage(error)}`,
              })
              dispatch({ type: 'SET_CONFIRM_DIALOG', payload: false })
            },
          }
        )
        waitingForExecutionResult = true
      } finally {
        if (!waitingForExecutionResult) runInProgressRef.current = false
      }
    },
    [
      workflow,
      workflowName,
      executeWorkflow,
      handleSaveWorkflow,
      showError,
      dispatch,
      currentWorkflow,
      projectId,
      responderEligibilitySnapshotRef,
      queryClient,
      setLocation,
      loadedVersion,
      loadedVersionName,
      loadedVersionCreatedAt,
      onRunConflict,
      defaults?.continueOnFailure,
    ]
  )

  const handleDeleteWorkflow = useCallback(() => {
    if (!workflow?.id) return

    deleteWorkflow(
      { params: { path: { workflow_id: workflow.id } } },
      {
        onSuccess: () => {
          showSuccess({ title: 'Workflow deleted', description: `Workflow "${workflowName}" has been deleted.` })
          dispatch({ type: 'SET_DELETE_DIALOG', payload: false })
          setLocation('/workflows')
        },
        onError: (error) => {
          showError({
            title: 'Failed to delete workflow',
            description: `Failed to delete workflow "${workflowName}": ${getErrorMessage(error)}`,
          })
          dispatch({ type: 'SET_DELETE_DIALOG', payload: false })
        },
      }
    )
  }, [workflow, workflowName, deleteWorkflow, showSuccess, showError, setLocation, dispatch])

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

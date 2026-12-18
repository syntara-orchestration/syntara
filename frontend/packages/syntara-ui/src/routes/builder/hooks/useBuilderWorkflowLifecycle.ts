import type { WorkflowAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type Dispatch } from 'react'

import { workflowClient } from '../../../client'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { detachPromise } from '../../../utils/detachPromise'
import type { BuilderAction, ValidationError } from '../builderReducer'
import type { EdgeConnection } from '../types/edge'
import {
  bindFilterValidationSources,
  extractValidationErrors,
  useWorkflowVerification,
} from '../useWorkflowVerification'
import { processExistingWorkflow } from '../utils/processExistingWorkflow'
import { WORKFLOWS_LIST_PARAMS_FOR_DEFAULT_NAME } from '../utils/workflowListQuery'
import { DEFAULT_WORKFLOW_NAME, getNextDefaultWorkflowName } from '../utils/workflowNaming'

type WorkflowWithVersion = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']

export function useBuilderWorkflowLifecycle(options: {
  workflowId: string | null
  isNew: boolean
  workflow: WorkflowWithVersion | undefined
  workflowName: string
  initialViewVersion?: number | null
  workflowsListResources: { name: string }[] | undefined
  workflowsListDataUndefined: boolean
  workflowsListIsPending: boolean
  workflowsListError: unknown
  dispatch: Dispatch<BuilderAction>
  setWorkflow: (def: WorkflowDefinition | null) => void
  setStoredEdges: (edges: EdgeConnection[]) => void
  loadWorkflowWithEdges: (
    def: WorkflowDefinition,
    edges: EdgeConnection[],
    nodePositions?: Record<string, { x: number; y: number }>,
    projectId?: string | null
  ) => void
  /** Copy-to-editor navigation: avoid INIT clearing a run panel that was just pinned. */
  pendingExecutionCopy?: boolean
}): { isWorkflowInitialized: boolean } {
  const {
    workflowId,
    isNew,
    workflow,
    workflowName,
    initialViewVersion,
    workflowsListResources,
    workflowsListDataUndefined,
    workflowsListIsPending,
    workflowsListError,
    dispatch,
    setWorkflow,
    setStoredEdges,
    loadWorkflowWithEdges,
    pendingExecutionCopy = false,
  } = options

  const queryClient = useQueryClient()
  const { handleVerifySilent } = useWorkflowVerification({ dispatch })

  const hasLoadedRef = useRef(false)
  const loadGenerationRef = useRef(0)
  /** Start null so the first mount after leaving the builder always clears stale store data. */
  const prevWorkflowIdRef = useRef<string | null>(null)
  const hasInitedNewWorkflowRef = useRef(false)
  const hasAppliedDefaultNameRef = useRef(false)
  const hasRefetchedWorkflowsOnceRef = useRef(false)
  const [isWorkflowInitialized, setIsWorkflowInitialized] = useState(false)

  useEffect(() => {
    if (prevWorkflowIdRef.current !== workflowId) {
      setWorkflow(null)
      setStoredEdges([])
      hasLoadedRef.current = false
      hasInitedNewWorkflowRef.current = false
      hasAppliedDefaultNameRef.current = false
      hasRefetchedWorkflowsOnceRef.current = false
      setIsWorkflowInitialized(false)
      prevWorkflowIdRef.current = workflowId
    }
  }, [workflowId, setWorkflow, setStoredEdges])

  useEffect(() => {
    if (isNew) {
      if (hasInitedNewWorkflowRef.current) return
      hasInitedNewWorkflowRef.current = true
      const resources = workflowsListResources ?? []
      const defaultName = getNextDefaultWorkflowName(resources)
      const newWorkflow: WorkflowDefinition = {
        schema_version: '2.1.0',
        name: defaultName,
        description: 'New workflow',
        workflow: {
          activities: [],
        },
      }
      queueMicrotask(() => {
        loadWorkflowWithEdges(newWorkflow, [])
        dispatch({
          type: 'INIT_WORKFLOW',
          payload: { name: defaultName, description: 'New workflow' },
        })
        setIsWorkflowInitialized(true)
      })
    } else if (workflow?.version?.workflow_definition && !hasLoadedRef.current && workflow.id === workflowId) {
      const { flattenedWorkflow, generatedEdges, nodePositions, initPayload } = processExistingWorkflow(workflow)
      const generation = ++loadGenerationRef.current
      const copyPending = pendingExecutionCopy

      queueMicrotask(() => {
        // A newer workflow snapshot superseded this load. Drop the stale task so it cannot
        // INIT_WORKFLOW after copy navigation and clear the run panel.
        if (generation !== loadGenerationRef.current || hasLoadedRef.current) return
        loadWorkflowWithEdges(flattenedWorkflow, generatedEdges, nodePositions, workflow.project_id ?? null)
        if (copyPending) {
          // Fresh reducer on copy navigation — metadata only; INIT_WORKFLOW clears pinned run state.
          dispatch({ type: 'SET_WORKFLOW_NAME', payload: initPayload.name })
          dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: initPayload.description })
        } else {
          dispatch({
            type: 'INIT_WORKFLOW',
            payload: { ...initPayload, initialViewVersion },
          })
        }
        hasLoadedRef.current = true
        if (workflow.has_validation_issues) {
          // GET retains the issue flag but omits findings. Keep actions gated
          // while restoring the details from the loaded definition.
          const findings = extractValidationErrors(workflow)
          const errors: ValidationError[] = findings?.length
            ? bindFilterValidationSources(findings, flattenedWorkflow.triggers)
            : [
                {
                  message: 'This saved workflow has validation issues. Verify the workflow to view details.',
                  nodeId: null,
                  severity: 'error',
                },
              ]
          dispatch({ type: 'SET_VALIDATION_ERRORS', payload: errors, source: 'save' })
          useWorkflowStore.getState().setValidationErrorCount(errors.length)
          if (!findings?.length) handleVerifySilent(undefined, errors)
        }
        setIsWorkflowInitialized(true)
      })
    }
  }, [
    isNew,
    workflow,
    workflowId,
    loadWorkflowWithEdges,
    workflowsListResources,
    dispatch,
    initialViewVersion,
    pendingExecutionCopy,
    handleVerifySilent,
  ])

  useEffect(() => {
    if (!workflow || isNew || hasLoadedRef.current || workflow.id !== workflowId) {
      return
    }
    const name = workflow.name
    const description = workflow.description ?? workflow.name ?? DEFAULT_WORKFLOW_NAME
    queueMicrotask(() => {
      if (hasLoadedRef.current) {
        return
      }
      // Metadata only — do not INIT_WORKFLOW here; it clears pinned run panel during copy-to-editor.
      dispatch({ type: 'SET_WORKFLOW_NAME', payload: name })
      dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: description })
    })
  }, [workflow, workflowId, isNew, dispatch])

  useEffect(() => {
    if (!isNew) return
    if (workflowsListResources === undefined) return
    if (workflowName !== DEFAULT_WORKFLOW_NAME) return
    if (hasAppliedDefaultNameRef.current) return
    const nextName = getNextDefaultWorkflowName(workflowsListResources)
    if (nextName === DEFAULT_WORKFLOW_NAME) return
    hasAppliedDefaultNameRef.current = true
    dispatch({ type: 'SET_WORKFLOW_NAME', payload: nextName })
  }, [isNew, workflowsListResources, workflowName, dispatch])

  useEffect(() => {
    if (!isNew) return
    if (!workflowsListDataUndefined) return
    if (workflowsListIsPending) return
    if (workflowsListError) return
    if (hasRefetchedWorkflowsOnceRef.current) return
    hasRefetchedWorkflowsOnceRef.current = true
    detachPromise(
      queryClient.refetchQueries({
        queryKey: workflowClient.queryOptions('get', '/workflows', WORKFLOWS_LIST_PARAMS_FOR_DEFAULT_NAME).queryKey,
      })
    )
  }, [isNew, queryClient, workflowsListDataUndefined, workflowsListIsPending, workflowsListError])

  return { isWorkflowInitialized }
}

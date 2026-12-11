import type { WorkflowAPI } from '@syntara/contracts'
import type { Query, QueryClient } from '@tanstack/react-query'
import { useCallback, useRef, type MutableRefObject } from 'react'

import type { AlertMessage } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../../stores/workflowStoreTypes'
import { extractVersionConflictInfo, getErrorMessage, isWorkflowVersionConflictError } from '../../../utils/apiErrors'
import type { ValidationError } from '../builderReducer'
import type { ResponderEligibility } from '../step-forms/formPromptResponderStatus'
import {
  resolveResponderEligibilityForActivities,
  type ResponderEligibilitySnapshot,
} from '../step-forms/responderEligibilityQueries'
import { extractValidationErrors, extractValidationErrorsFromUnknown } from '../useWorkflowVerification'
import { collectStoredWorkflowSaveCanvasFindings } from '../utils/validation/collectStoredWorkflowCanvasValidation'
import { buildWorkflowDefinition } from '../utils/workflowDefinitionBuilder'
import { DEFAULT_WORKFLOW_NAME, getNextDefaultWorkflowName } from '../utils/workflowNaming'
import type { ConflictInfo } from '../VersionConflictDialog'

import { useWorkflowEngineDefaults } from './useWorkflowEngineDefaults'

type CleanedNode = { id: string; parameters?: Record<string, unknown> }
type SaveWorkflowOptions = { expectedVersionOverride?: number; blockOnWarnings?: boolean }

function getStoredWorkflowResponderEligibilityPromise(
  queryClient: QueryClient,
  projectId: string | null | undefined,
  fallbackWorkflow: WorkflowDefinition
) {
  const store = useWorkflowStore.getState()
  const effectiveProjectId = projectId ?? store.projectId
  const activities = store.currentWorkflow?.workflow.activities ?? fallbackWorkflow.workflow.activities
  return resolveResponderEligibilityForActivities(queryClient, effectiveProjectId, activities)
}

function updateResponderEligibilitySnapshot(
  snapshotRef: MutableRefObject<ResponderEligibilitySnapshot | null> | undefined,
  eligibility: ResponderEligibility | undefined
): void {
  if (!snapshotRef) return
  snapshotRef.current = eligibility ? { eligibility } : null
}

function getCleanedNodes(data: SaveResponseData | undefined): CleanedNode[] | undefined {
  if (!data || !('version' in data) || !data.version?.workflow_definition) return undefined
  const nodes = data.version.workflow_definition.nodes as CleanedNode[] | undefined
  return nodes
}

function syncToolSelectionsFromResponse(responseData: SaveResponseData | undefined): void {
  const cleanedNodes = getCleanedNodes(responseData)
  if (!cleanedNodes) return

  const store = useWorkflowStore.getState()
  const activities = store.currentWorkflow?.workflow.activities
  if (!activities) return

  let updated = false
  for (const activity of activities) {
    const activityParams = (activity as { parameters?: Record<string, unknown> }).parameters
    if (!activityParams || !('tool_selections' in activityParams)) continue

    const node = cleanedNodes.find((n) => n.id === activity.id)
    if (!node?.parameters) continue

    const nodeToolSelections = node.parameters.tool_selections as string[] | undefined
    const nodeStrategy = node.parameters.tool_selection_strategy as string | undefined

    if (
      JSON.stringify(activityParams.tool_selections) !== JSON.stringify(nodeToolSelections) ||
      activityParams.tool_selection_strategy !== nodeStrategy
    ) {
      const newParams: Record<string, unknown> = { ...activityParams, tool_selection_strategy: nodeStrategy }
      if (nodeToolSelections !== undefined) {
        newParams.tool_selections = nodeToolSelections
      } else {
        delete newParams.tool_selections
      }
      store.updateActivity(activity.id, { parameters: newParams })
      updated = true
    }
  }
  if (updated) store.markClean()
}

function formatSaveFailureDescription(error: unknown, action: string): string {
  const findings = extractValidationErrorsFromUnknown(error)
  if (findings && findings.length > 0) {
    const findingText = findings.map((f) => f.message).join('\n• ')
    return `Failed to ${action} workflow:\n• ${findingText}`
  }
  return `Failed to ${action} workflow: ${getErrorMessage(error)}`
}

function reportSaveError(
  error: unknown,
  action: 'update' | 'create',
  showError: (options: AlertMessage) => void,
  onValidationFindings?: (errors: ValidationError[]) => void
): void {
  const findings = extractValidationErrorsFromUnknown(error)
  showError({
    title: `Failed to ${action} workflow`,
    description: formatSaveFailureDescription(error, action),
  })
  if (findings && findings.length > 0) {
    onValidationFindings?.(findings)
  }
}

function buildSavePayloads(opts: {
  nameToSave: string
  workflowDescription: string
  workflowDef: Record<string, unknown>
  selectedProjectId: string
  expectedVersion: number | null | undefined
}) {
  const { nameToSave, workflowDescription, workflowDef, selectedProjectId, expectedVersion } = opts
  const createPayload: CreateWorkflowBodyExtended = {
    name: nameToSave,
    description: workflowDescription,
    workflow_definition: workflowDef,
    project_id: selectedProjectId,
  }
  const patchPayload: PatchWorkflowBody = {
    name: nameToSave,
    description: workflowDescription,
    workflow_definition: workflowDef,
    ...(expectedVersion != null ? { expected_version: expectedVersion } : {}),
  }
  return { createPayload, patchPayload }
}

type WorkflowCreateResponse = WorkflowAPI.components['schemas']['WorkflowRead']
type WorkflowUpdateResponse = WorkflowAPI.components['schemas']['WorkflowReadWithVersion']
type SaveResponseData = WorkflowCreateResponse | WorkflowUpdateResponse

function reportSaveValidationIssues(
  data: SaveResponseData | undefined,
  onValidationFindings?: (errors: ValidationError[]) => void,
  onSaveWithValidationIssues?: () => void
): void {
  const inlineFindings = extractValidationErrors({
    validation_result: data?.validation_result as Record<string, unknown> | undefined,
  })
  if (inlineFindings && inlineFindings.length > 0) {
    onValidationFindings?.(inlineFindings)
    return
  }
  onSaveWithValidationIssues?.()
}

type CreateWorkflowBody = WorkflowAPI.paths['/workflows']['post']['requestBody']['content']['application/json']
/**
 * Create payload extensions the backend accepts; OpenAPI `CreateWorkflowRequest` may omit fields.
 * Keep create as one round-trip (labels + project) — avoid POST-then-PATCH partial failure.
 */
type CreateWorkflowBodyExtended = CreateWorkflowBody & {
  labels?: Record<string, string>
}
type PatchWorkflowBody =
  WorkflowAPI.paths['/workflows/{workflow_id}']['patch']['requestBody']['content']['application/json']

function isWorkflowQuery(query: Query): boolean {
  return (
    query.queryKey[0] === 'get' && typeof query.queryKey[1] === 'string' && query.queryKey[1].startsWith('/workflows')
  )
}

export type UseBuilderSaveWorkflowParams = {
  currentWorkflow: WorkflowDefinition | null
  workflowName: string
  workflowDescription: string
  workflowId: string | null
  isNew: boolean
  projectId?: string | null
  responderEligibilitySnapshotRef?: MutableRefObject<ResponderEligibilitySnapshot | null>
  onSavePendingChange?: (isPending: boolean) => void
  /** When creating a workflow, scopes the resource to this project (access control). */
  selectedProject: { id: string } | null
  workflowsListResources: { name: string }[] | undefined
  queryClient: QueryClient
  setLocation: (to: string) => void
  showSuccess: (options: AlertMessage) => void
  showWarning: (options: AlertMessage) => void
  showError: (options: AlertMessage) => void
  /** Called when saving on create path without a project (UI can highlight the project selector). */
  onMissingProjectForCreate?: () => void
  markClean: () => void
  expectedVersion: number | null
  onConflict?: (info: ConflictInfo) => void
  onVersionUpdated?: (newVersion: number) => void
  /** Called after a successful save when the response indicates validation issues. */
  onSaveWithValidationIssues?: () => void
  /**
   * Called when the API returns structured validation findings — either inline on a
   * successful save (`validation_result`) or on a validation problem error body.
   * Used to populate the validation banner with node-level messages.
   */
  onValidationFindings?: (errors: ValidationError[]) => void
  createWorkflow: (
    args: { body: CreateWorkflowBodyExtended },
    opts?: {
      onSuccess?: (data: WorkflowCreateResponse) => void | Promise<void>
      onError?: (error: unknown) => void
    }
  ) => void
  updateWorkflow: (
    args: {
      params: { path: { workflow_id: string } }
      body: PatchWorkflowBody
    },
    opts?: {
      onSuccess?: (data: WorkflowUpdateResponse) => void | Promise<void>
      onError?: (error: unknown) => void
    }
  ) => void
}

function promisifyCreate(
  createWorkflow: UseBuilderSaveWorkflowParams['createWorkflow'],
  payload: CreateWorkflowBodyExtended
): Promise<{ data?: WorkflowCreateResponse; error?: unknown }> {
  return new Promise((resolve) => {
    createWorkflow(
      { body: payload },
      {
        onSuccess: (data) => resolve({ data }),
        onError: (error) => resolve({ error }),
      }
    )
  })
}

function promisifyUpdate(
  updateWorkflow: UseBuilderSaveWorkflowParams['updateWorkflow'],
  workflowId: string,
  payload: PatchWorkflowBody
): Promise<{ data?: WorkflowUpdateResponse; error?: unknown }> {
  return new Promise((resolve) => {
    updateWorkflow(
      { params: { path: { workflow_id: workflowId } }, body: payload },
      {
        onSuccess: (data) => resolve({ data }),
        onError: (error) => resolve({ error }),
      }
    )
  })
}

async function completeSave(
  queryClient: QueryClient,
  markClean: () => void,
  navigateToId: string | undefined,
  setLocation: (to: string) => void
): Promise<void> {
  markClean()
  await queryClient.invalidateQueries({ predicate: isWorkflowQuery })
  if (navigateToId) {
    setLocation(`/workflow-builder/${navigateToId}`)
  }
}

type ProcessSaveResultContext = {
  willPatchExisting: boolean
  isNew: boolean
  nameToSave: string
  showError: (options: AlertMessage) => void
  showSuccess: (options: AlertMessage) => void
  showWarning: (options: AlertMessage) => void
  markClean: () => void
  queryClient: QueryClient
  setLocation: (to: string) => void
  onVersionUpdated?: (newVersion: number) => void
  onSaveWithValidationIssues?: () => void
  onValidationFindings?: (errors: ValidationError[]) => void
  shouldBlockOnWarnings?: () => boolean
  collectFrontendFindings?: () => ValidationError[]
}

function saveValidationIssueState(
  data: SaveResponseData | undefined,
  collectFrontendFindings?: () => ValidationError[]
): { hasBackendIssues: boolean; frontendFindings: ValidationError[]; hasIssues: boolean } {
  const hasBackendIssues = data?.has_validation_issues === true
  const frontendFindings = hasBackendIssues ? [] : (collectFrontendFindings?.() ?? [])
  return {
    hasBackendIssues,
    frontendFindings,
    hasIssues: hasBackendIssues || frontendFindings.length > 0,
  }
}

function reportSuccessfulSaveFindings(
  data: SaveResponseData | undefined,
  hasBackendIssues: boolean,
  frontendFindings: ValidationError[],
  ctx: Pick<ProcessSaveResultContext, 'onValidationFindings' | 'onSaveWithValidationIssues'>
): void {
  if (hasBackendIssues) {
    reportSaveValidationIssues(data, ctx.onValidationFindings, ctx.onSaveWithValidationIssues)
  } else {
    ctx.onValidationFindings?.(frontendFindings)
  }
  syncToolSelectionsFromResponse(data)
}

function notifyWorkflowSaved(hasIssues: boolean, ctx: ProcessSaveResultContext, verb: 'created' | 'saved'): void {
  if (hasIssues) {
    ctx.showWarning({ title: `Workflow ${verb} with warnings`, description: `${ctx.nameToSave} has been saved.` })
    return
  }
  ctx.showSuccess({ title: `Workflow ${verb}`, description: `${ctx.nameToSave} has been saved.` })
}

async function finalizeSuccessfulSave(
  data: SaveResponseData | undefined,
  hasIssues: boolean,
  ctx: ProcessSaveResultContext
): Promise<boolean> {
  await completeSave(ctx.queryClient, ctx.markClean, ctx.isNew ? data?.id : undefined, ctx.setLocation)
  const newVersion = data?.current_version
  if (ctx.willPatchExisting && newVersion != null) ctx.onVersionUpdated?.(newVersion)
  if (!hasIssues) ctx.onValidationFindings?.([])
  if (hasIssues && ctx.shouldBlockOnWarnings?.()) return false
  return true
}

async function processSaveResult(
  saveResult: { data?: SaveResponseData; error?: unknown },
  ctx: ProcessSaveResultContext
): Promise<boolean> {
  if (saveResult.error) {
    reportSaveError(
      saveResult.error,
      ctx.willPatchExisting ? 'update' : 'create',
      ctx.showError,
      ctx.onValidationFindings
    )
    return false
  }

  const { hasBackendIssues, frontendFindings, hasIssues } = saveValidationIssueState(
    saveResult.data,
    ctx.collectFrontendFindings
  )
  const verb = ctx.isNew ? 'created' : 'saved'
  notifyWorkflowSaved(hasIssues, ctx, verb)
  if (hasIssues) {
    reportSuccessfulSaveFindings(saveResult.data, hasBackendIssues, frontendFindings, ctx)
  }

  return finalizeSuccessfulSave(saveResult.data, hasIssues, ctx)
}

export function useBuilderSaveWorkflow(
  params: UseBuilderSaveWorkflowParams
): (options?: SaveWorkflowOptions) => Promise<boolean> {
  const {
    currentWorkflow,
    workflowName,
    workflowDescription,
    workflowId,
    isNew,
    projectId,
    responderEligibilitySnapshotRef,
    onSavePendingChange,
    selectedProject,
    workflowsListResources,
    queryClient,
    setLocation,
    showSuccess,
    showWarning,
    showError,
    onMissingProjectForCreate,
    markClean,
    expectedVersion,
    onConflict,
    onVersionUpdated,
    onSaveWithValidationIssues,
    onValidationFindings,
    createWorkflow,
    updateWorkflow,
  } = params

  const { defaults } = useWorkflowEngineDefaults()
  const responderEligibilityRef = useRef<ResponderEligibility | undefined>(undefined)
  const inFlightSaveRef = useRef<{ promise: Promise<boolean>; options: SaveWorkflowOptions } | null>(null)

  const collectFrontendFindings = useCallback(
    () =>
      collectStoredWorkflowSaveCanvasFindings({
        systemContinueOnFailure: defaults?.continueOnFailure ?? false,
        responderEligibility: responderEligibilityRef.current,
      }),
    [defaults?.continueOnFailure]
  )

  const getWorkflowDefinition = useCallback(() => {
    const { edges, nodePositions, currentWorkflow: freshWorkflow } = useWorkflowStore.getState()
    const activities = freshWorkflow?.workflow.activities ?? []
    const triggers = freshWorkflow?.triggers ?? []

    return buildWorkflowDefinition({
      workflowName: workflowName,
      workflowDescription: workflowDescription,
      activities: activities,
      triggers: triggers,
      edges,
      nodePositions,
    })
  }, [workflowName, workflowDescription])

  const saveWorkflow = useCallback(
    async (options: SaveWorkflowOptions): Promise<boolean> => {
      const effectiveExpectedVersion = options?.expectedVersionOverride ?? expectedVersion
      const willPatchExisting = Boolean(workflowId && !isNew)
      if (!currentWorkflow) {
        showError({ title: 'Failed to save workflow', description: 'No workflow to save' })
        return false
      }
      if (!willPatchExisting && !selectedProject?.id) {
        showError({ title: 'Project required', description: 'Select a project to save this workflow.' })
        if (onMissingProjectForCreate) onMissingProjectForCreate()
        return false
      }

      responderEligibilityRef.current = await getStoredWorkflowResponderEligibilityPromise(
        queryClient,
        projectId,
        currentWorkflow
      )
      updateResponderEligibilitySnapshot(responderEligibilitySnapshotRef, responderEligibilityRef.current)

      const nameToSave =
        isNew && workflowName === DEFAULT_WORKFLOW_NAME && workflowsListResources
          ? getNextDefaultWorkflowName(workflowsListResources)
          : workflowName

      const workflowDef = getWorkflowDefinition()
      workflowDef.name = nameToSave
      const { createPayload, patchPayload } = buildSavePayloads({
        nameToSave,
        workflowDescription,
        workflowDef,
        selectedProjectId: selectedProject?.id ?? '',
        expectedVersion: effectiveExpectedVersion,
      })

      const saveResult = willPatchExisting
        ? // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- safe: willPatchExisting = Boolean(workflowId && !isNew) ensures workflowId is non-null when this branch executes
          await promisifyUpdate(updateWorkflow, workflowId!, patchPayload)
        : await promisifyCreate(createWorkflow, createPayload)

      // Check for version conflict
      if (saveResult.error && isWorkflowVersionConflictError(saveResult.error) && onConflict) {
        onConflict(extractVersionConflictInfo(saveResult.error))
        return false
      }

      return processSaveResult(saveResult, {
        willPatchExisting,
        isNew,
        nameToSave,
        showError,
        showSuccess,
        showWarning,
        markClean,
        queryClient,
        setLocation,
        onVersionUpdated,
        onSaveWithValidationIssues,
        onValidationFindings,
        shouldBlockOnWarnings: () => options.blockOnWarnings === true,
        collectFrontendFindings,
      })
    },
    [
      currentWorkflow,
      workflowName,
      workflowDescription,
      getWorkflowDefinition,
      workflowId,
      isNew,
      projectId,
      responderEligibilitySnapshotRef,
      selectedProject,
      workflowsListResources,
      updateWorkflow,
      createWorkflow,
      showSuccess,
      showWarning,
      showError,
      onMissingProjectForCreate,
      expectedVersion,
      onConflict,
      onVersionUpdated,
      onSaveWithValidationIssues,
      onValidationFindings,
      setLocation,
      queryClient,
      markClean,
      collectFrontendFindings,
    ]
  )

  return useCallback(
    (options?: SaveWorkflowOptions): Promise<boolean> => {
      if (inFlightSaveRef.current) {
        if (options?.blockOnWarnings) inFlightSaveRef.current.options.blockOnWarnings = true
        return inFlightSaveRef.current.promise
      }

      onSavePendingChange?.(true)
      const activeOptions: SaveWorkflowOptions = { ...options }
      const savePromise = saveWorkflow(activeOptions).finally(() => {
        inFlightSaveRef.current = null
        onSavePendingChange?.(false)
      })
      inFlightSaveRef.current = { promise: savePromise, options: activeOptions }
      return savePromise
    },
    [onSavePendingChange, saveWorkflow]
  )
}

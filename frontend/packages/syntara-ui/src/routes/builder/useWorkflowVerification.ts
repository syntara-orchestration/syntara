import { ActivityTypeEnum } from '@syntara/contracts'
import type { WorkflowAPI } from '@syntara/contracts'
import { useCallback, useEffect, useRef, useState } from 'react'

import { workflowFetchClient } from '../../client'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { getErrorMessage } from '../../utils/apiErrors'
import { detachPromise } from '../../utils/detachPromise'

import type { BuilderAction, ValidationError, ValidationSeverity } from './builderReducer'
import { useWorkflowEngineDefaults } from './hooks/useWorkflowEngineDefaults'
import { formatValidationFindingMessage } from './utils/validation/formatValidationFindingMessage'
import {
  filterFrontendFormDefinitionErrorsCoveredByBackend,
  lookupValidationNodeName,
  lookupValidationNodeTypeLabel,
  mapUtilsValidationErrorsToBanner,
} from './utils/validation/mapFrontendValidationErrorsToBanner'
import { validateMinimumWorkflow } from './utils/validation/rules/validateMinimumWorkflow'
import type { ValidationError as UtilsValidationError } from './utils/validation/types'
import { validateWorkflow } from './utils/validation/validateWorkflow'
import { buildWorkflowDefinition } from './utils/workflowDefinitionBuilder'
import { countBlockingValidationErrors } from './validationPolicy'

type ValidationFinding = { message: string; node_id?: string | null; severity?: string; field_path?: string | null }

function collectStringValues(value: unknown, result: string[] = []): string[] {
  if (typeof value === 'string') {
    result.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, result)
  } else if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value)) collectStringValues(item, result)
  }
  return result
}

function findOutputConsumers(subworkflowNodeId: string, outputPath: string): Array<{ id: string; name: string }> {
  const reference = `${subworkflowNodeId}.outputs.${outputPath}`
  const currentWorkflow = useWorkflowStore.getState().currentWorkflow
  const activities = currentWorkflow?.workflow.activities ?? []
  const subworkflowNode = activities.find((activity) => activity.id === subworkflowNodeId)
  if (subworkflowNode?.type !== ActivityTypeEnum.SUB_WORKFLOW) return []

  const consumers = [...activities, ...(currentWorkflow?.triggers ?? [])]
    .filter((element) => element.id !== subworkflowNodeId)
    .filter((element) =>
      collectStringValues(element.parameters).some((value) =>
        [...value.matchAll(/\$\{([^}]+)\}/g)].some((match) => match[1].trim() === reference)
      )
    )
  const uniqueConsumers = new Map(consumers.map((consumer) => [consumer.id, consumer]))
  return [...uniqueConsumers.values()].flatMap((consumer) => {
    const name = lookupValidationNodeName(consumer.id, { activityIdFallback: true }) || consumer.id
    return [{ id: consumer.id, name }]
  })
}

function mapFindings(findings: ValidationFinding[] | undefined): ValidationError[] {
  if (!findings?.length) return []
  return findings.flatMap((f) => {
    const severity: ValidationSeverity = f.severity === 'warning' ? 'warning' : 'error'
    const nodeId = f.node_id ?? null
    const nodeName = lookupValidationNodeName(nodeId) ?? lookupValidationNodeTypeLabel(nodeId)
    const fieldPath = f.field_path ?? null
    const outputPath = fieldPath?.startsWith('outputs.') ? fieldPath.slice('outputs.'.length) : null
    const consumers = nodeId && outputPath ? findOutputConsumers(nodeId, outputPath) : []
    const sourceName = nodeName ?? nodeId ?? 'child workflow'
    const findingForNode: ValidationError = {
      message: formatValidationFindingMessage(f.message, nodeId, nodeName),
      nodeId,
      nodeName,
      severity,
      fieldPath,
    }
    const consumerFindings = consumers.map(({ id, name }): ValidationError => ({
      message: `Step "${name}" uses child output "${outputPath}" from "${sourceName}", which is not declared by the selected Subworkflow Trigger.`,
      nodeId: id,
      nodeName: name,
      severity,
      fieldPath,
    }))
    return [findingForNode, ...consumerFindings]
  })
}

function applyValidationState(dispatch: (action: BuilderAction) => void, findings: ValidationError[]): void {
  if (findings.length > 0) {
    dispatch({ type: 'SET_VALIDATION_ERRORS', payload: findings })
  } else {
    dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })
  }
  useWorkflowStore.getState().setValidationErrorCount(countBlockingValidationErrors(findings))
}

/** Paint client findings on a cold banner; keep an existing child-contract banner intact. */
function applyFrontendFindingsIfBannerEmpty(
  dispatch: (action: BuilderAction) => void,
  frontendUtilsErrors: UtilsValidationError[]
): void {
  if (useWorkflowStore.getState().validationErrorCount !== 0 || frontendUtilsErrors.length === 0) return
  applyValidationState(dispatch, mapUtilsValidationErrorsToBanner(frontendUtilsErrors, { activityIdFallback: true }))
}

function getCurrentWorkflowDefinitionSnapshot(currentWorkflowId?: string): string | null {
  const { currentWorkflow, edges } = useWorkflowStore.getState()
  if (!currentWorkflow) return null

  try {
    const definition = buildWorkflowDefinition({
      workflowName: currentWorkflow.name ?? 'workflow',
      workflowDescription: currentWorkflow.description ?? '',
      activities: currentWorkflow.workflow.activities,
      triggers: currentWorkflow.triggers ?? [],
      edges,
    })
    return JSON.stringify({ workflowId: currentWorkflowId, definition })
  } catch {
    return null
  }
}

export function extractValidationErrors(err: Record<string, unknown> | undefined): ValidationError[] | null {
  if (!err) return null

  const validationResult = err.validation_result as
    | {
        findings?: ValidationFinding[]
      }
    | undefined

  if (!validationResult) return null

  if (validationResult.findings && Array.isArray(validationResult.findings)) {
    return mapFindings(validationResult.findings)
  }

  return null
}

/**
 * Like extractValidationErrors, but also unwraps openapi-fetch / TanStack mutation
 * wrappers that nest the RFC 9457 body under `cause` or `data`.
 */
export function extractValidationErrorsFromUnknown(error: unknown): ValidationError[] | null {
  if (!error || typeof error !== 'object') return null

  const err = error as Record<string, unknown>
  const direct = extractValidationErrors(err)
  if (direct) return direct

  if (err.cause && typeof err.cause === 'object') {
    const fromCause = extractValidationErrors(err.cause as Record<string, unknown>)
    if (fromCause) return fromCause
  }

  if (err.data && typeof err.data === 'object') {
    return extractValidationErrors(err.data as Record<string, unknown>)
  }

  return null
}

type ValidateResponse = {
  data?: { is_valid?: boolean; findings?: ValidationFinding[] }
  error?: unknown
  response: { ok: boolean }
}

function processValidateResponse(
  { data, error, response }: ValidateResponse,
  dispatch: (action: BuilderAction) => void,
  callbacks: {
    frontendUtilsErrors: UtilsValidationError[]
    onValid?: () => void
    silent: boolean
    showSuccess: (opts: { title: string }) => void
    showError: (opts: { title: string; description: string }) => void
  }
): void {
  let backendErrors: ValidationError[]

  if (response.ok && data) {
    backendErrors = mapFindings(data.findings)
  } else {
    const err = error as Record<string, unknown> | undefined
    const extracted = extractValidationErrors(err)
    if (extracted) {
      backendErrors = extracted
    } else {
      // Preserve an existing child-contract banner on transport / non-validation
      // failures. When the banner is empty (cold verify / silent verify on load),
      // still paint the frontend findings computed for this attempt.
      applyFrontendFindingsIfBannerEmpty(dispatch, callbacks.frontendUtilsErrors)
      if (!callbacks.silent) {
        callbacks.showError({ title: 'Verification failed', description: getErrorMessage(err) })
      }
      return
    }
  }

  const filteredFrontendUtils = filterFrontendFormDefinitionErrorsCoveredByBackend(
    callbacks.frontendUtilsErrors,
    backendErrors
  )
  const frontendBanner = mapUtilsValidationErrorsToBanner(filteredFrontendUtils, { activityIdFallback: true })
  const allIssues = [...frontendBanner, ...backendErrors]
  applyValidationState(dispatch, allIssues)

  if (countBlockingValidationErrors(allIssues) > 0) {
    return
  }

  if (callbacks.onValid) {
    callbacks.onValid()
  } else if (!callbacks.silent) {
    const hasWarnings = allIssues.some((issue) => issue.severity === 'warning')
    callbacks.showSuccess({ title: hasWarnings ? 'Workflow verified with warnings' : 'Workflow verified' })
  }
}

type BeforeVerifyFn = () => Promise<boolean>

type UseWorkflowVerificationOptions = Readonly<{
  dispatch: (action: BuilderAction) => void
  /** Id of the workflow being edited; enables the self-reference verify rule (undefined for a new workflow). */
  currentWorkflowId?: string
  /** Flush open step editor state into the store before building the definition (matches save). */
  beforeVerify?: BeforeVerifyFn
}>

type VerificationRequestCounter = { current: number }
type WorkflowIdRef = { current: string | undefined }

type VerificationPlan = {
  definition: ReturnType<typeof buildWorkflowDefinition>
  frontendUtilsErrors: UtilsValidationError[]
  // True when the serialized definition submitted for validation contains a
  // Sub-workflow node, which needs project-aware (contextual) validation of
  // published child contracts. Derived from the same `definition` that is sent.
  hasSubWorkflowReference: boolean
}

type RunWorkflowVerificationOptions = {
  requestId: number
  latestVerificationRequest: VerificationRequestCounter
  currentWorkflowIdRef: WorkflowIdRef
  currentWorkflowId?: string
  beforeVerify?: BeforeVerifyFn
  dispatch: (action: BuilderAction) => void
  onValid?: () => void
  silent: boolean
  showError: (opts: { title: string; description: string }) => void
  showSuccess: (opts: { title: string }) => void
  systemContinueOnFailure: boolean
  setIsVerifying: (value: boolean) => void
}

function prepareWorkflowVerification(
  options: Pick<
    RunWorkflowVerificationOptions,
    'currentWorkflowId' | 'systemContinueOnFailure' | 'dispatch' | 'showError' | 'silent'
  >
): VerificationPlan | null {
  const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
  if (!currentWorkflow) {
    options.dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
    return null
  }

  options.dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
  const activities = currentWorkflow.workflow.activities
  const triggers = currentWorkflow.triggers ?? []
  let definition: ReturnType<typeof buildWorkflowDefinition>
  try {
    definition = buildWorkflowDefinition({
      workflowName: currentWorkflow.name ?? 'workflow',
      workflowDescription: currentWorkflow.description ?? '',
      activities,
      triggers,
      edges,
      nodePositions,
    })
  } catch (error: unknown) {
    if (!options.silent) {
      options.showError({ title: 'Verification failed', description: getErrorMessage(error) })
    }
    return null
  }

  const frontendResult = validateWorkflow(activities, edges, {
    triggers,
    currentWorkflowId: options.currentWorkflowId,
    systemContinueOnFailure: options.systemContinueOnFailure,
  })
  const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
  const hasSubWorkflowReference = definition.nodes.some((node) => node.type === ActivityTypeEnum.SUB_WORKFLOW)
  return {
    definition,
    frontendUtilsErrors: [...frontendResult.errors, ...minimumErrors],
    hasSubWorkflowReference,
  }
}

function isCurrentVerificationRequest(options: RunWorkflowVerificationOptions, requestSnapshot: string): boolean {
  if (options.requestId !== options.latestVerificationRequest.current) return false
  if (options.currentWorkflowIdRef.current !== options.currentWorkflowId) return false
  return getCurrentWorkflowDefinitionSnapshot(options.currentWorkflowId) === requestSnapshot
}

async function requestAndApplyWorkflowValidation(
  options: RunWorkflowVerificationOptions,
  plan: VerificationPlan,
  requestSnapshot: string
): Promise<void> {
  const workflowDefinition = plan.definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition']
  // Saved workflow whose draft has a Sub-workflow node -> contextual endpoint
  // (inspects published child contracts, project references, self-reference).
  // Every other draft (new, or no Sub-workflow reference) keeps the stateless
  // endpoint and its established authorization and response contract.
  const request =
    options.currentWorkflowId && plan.hasSubWorkflowReference
      ? workflowFetchClient.POST('/workflows/{workflow_id}/validate', {
          params: { path: { workflow_id: options.currentWorkflowId } },
          body: { workflow_definition: workflowDefinition },
        })
      : workflowFetchClient.POST('/workflows/validate', {
          body: { workflow_definition: workflowDefinition },
        })

  try {
    const response = await request
    if (!isCurrentVerificationRequest(options, requestSnapshot)) return
    processValidateResponse(response, options.dispatch, {
      frontendUtilsErrors: plan.frontendUtilsErrors,
      onValid: options.onValid,
      silent: options.silent,
      showSuccess: options.showSuccess,
      showError: options.showError,
    })
  } catch (error: unknown) {
    if (!isCurrentVerificationRequest(options, requestSnapshot)) return
    applyFrontendFindingsIfBannerEmpty(options.dispatch, plan.frontendUtilsErrors)
    if (!options.silent) {
      options.showError({ title: 'Verification failed', description: getErrorMessage(error) })
    }
  } finally {
    if (options.requestId === options.latestVerificationRequest.current) options.setIsVerifying(false)
  }
}

async function runWorkflowVerification(options: RunWorkflowVerificationOptions): Promise<void> {
  if (options.beforeVerify) {
    const ready = await options.beforeVerify()
    if (options.requestId !== options.latestVerificationRequest.current) return
    if (!ready) {
      options.dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
      options.setIsVerifying(false)
      return
    }
  }
  if (options.requestId !== options.latestVerificationRequest.current) return

  const plan = prepareWorkflowVerification(options)
  if (!plan) {
    options.setIsVerifying(false)
    return
  }

  const requestSnapshot = getCurrentWorkflowDefinitionSnapshot(options.currentWorkflowId)
  if (requestSnapshot === null) {
    options.setIsVerifying(false)
    return
  }

  options.setIsVerifying(true)
  await requestAndApplyWorkflowValidation(options, plan, requestSnapshot)
}

export function useWorkflowVerification({ dispatch, currentWorkflowId, beforeVerify }: UseWorkflowVerificationOptions) {
  const { showError, showSuccess } = useAlerts()
  const { defaults } = useWorkflowEngineDefaults()
  const [isVerifying, setIsVerifying] = useState(false)
  const latestVerificationRequest = useRef(0)
  const currentWorkflowIdRef = useRef(currentWorkflowId)
  const validationErrorCount = useWorkflowStore((state) => state.validationErrorCount)

  useEffect(() => {
    currentWorkflowIdRef.current = currentWorkflowId
  }, [currentWorkflowId])

  const handleVerify = useCallback(
    (onValid?: () => void, options?: { silent?: boolean }) => {
      const requestId = ++latestVerificationRequest.current
      detachPromise(
        runWorkflowVerification({
          requestId,
          latestVerificationRequest,
          currentWorkflowIdRef,
          currentWorkflowId,
          beforeVerify,
          dispatch,
          onValid,
          silent: options?.silent ?? false,
          showError,
          showSuccess,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
          setIsVerifying,
        })
      )
    },
    [beforeVerify, dispatch, showError, showSuccess, defaults?.continueOnFailure, currentWorkflowId]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void) => handleVerify(onValid, { silent: true }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

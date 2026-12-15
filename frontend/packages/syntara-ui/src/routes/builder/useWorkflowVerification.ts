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
  mapUtilsValidationErrorsToBanner,
} from './utils/validation/mapFrontendValidationErrorsToBanner'
import { validateMinimumWorkflow } from './utils/validation/rules/validateMinimumWorkflow'
import type { ValidationError as UtilsValidationError } from './utils/validation/types'
import { validateWorkflow } from './utils/validation/validateWorkflow'
import { buildWorkflowDefinition } from './utils/workflowDefinitionBuilder'
import { countBlockingValidationErrors } from './validationPolicy'

type ValidationFinding = { message: string; node_id?: string | null; severity?: string; field_path?: string | null }

type LookupNodeNameOptions = Readonly<{
  activityIdFallback?: boolean
}>

function lookupNodeName(nodeId: string | null, options?: LookupNodeNameOptions): string | undefined {
  if (!nodeId) return undefined
  const currentWorkflow = useWorkflowStore.getState().currentWorkflow
  const activity = currentWorkflow?.workflow?.activities?.find((item) => item.id === nodeId)
  if (activity) {
    return activity.name ?? (options?.activityIdFallback ? nodeId : undefined)
  }
  const trigger = currentWorkflow?.triggers?.find((item) => item.id === nodeId)
  if (trigger) {
    return trigger.name ?? nodeId
  }
  return undefined
}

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
    const name = lookupNodeName(consumer.id, { activityIdFallback: true }) || consumer.id
    return [{ id: consumer.id, name }]
  })
}
function mapFindings(findings: ValidationFinding[] | undefined): ValidationError[] {
  if (!findings?.length) return []
  return findings.flatMap((f) => {
    const severity: ValidationSeverity = f.severity === 'warning' ? 'warning' : 'error'
    const nodeId = f.node_id ?? null
    const nodeName = lookupValidationNodeName(nodeId)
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

function getCurrentWorkflowDefinitionSnapshot(currentWorkflowId?: string): string | null {
  const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
  if (!currentWorkflow) return null

  try {
    const definition = buildWorkflowDefinition({
      workflowName: currentWorkflow.name ?? 'workflow',
      workflowDescription: currentWorkflow.description ?? '',
      activities: currentWorkflow.workflow.activities,
      triggers: currentWorkflow.triggers ?? [],
      edges,
      nodePositions,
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
      const silent = options?.silent ?? false
      const run = async () => {
        if (beforeVerify) {
          const ready = await beforeVerify()
          if (!ready) {
            dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
            if (requestId === latestVerificationRequest.current) setIsVerifying(false)
            return
          }
        }
        if (requestId !== latestVerificationRequest.current) return

        const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
        if (!currentWorkflow) {
          dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
          if (requestId === latestVerificationRequest.current) setIsVerifying(false)
          return
        }

        dispatch({ type: 'SET_KEBAB_OPEN', payload: false })

        const { activities } = currentWorkflow.workflow
        const triggers = currentWorkflow.triggers ?? []
        const name = currentWorkflow.name ?? 'workflow'
        const description = currentWorkflow.description ?? ''

        let definition: ReturnType<typeof buildWorkflowDefinition>
        try {
          definition = buildWorkflowDefinition({
            workflowName: name,
            workflowDescription: description,
            activities: activities,
            triggers: triggers,
            edges,
            nodePositions,
          })
        } catch (err: unknown) {
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
          if (requestId === latestVerificationRequest.current) setIsVerifying(false)
          return
        }

        const frontendResult = validateWorkflow(activities, edges, {
          triggers,
          currentWorkflowId,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
        })
        const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
        const frontendUtilsErrors: UtilsValidationError[] = [...frontendResult.errors, ...minimumErrors]

        setIsVerifying(true)
        const workflowDefinition = definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition']
        const requestSnapshot = JSON.stringify({ workflowId: currentWorkflowId, definition })
        const validationRequest = currentWorkflowId
          ? workflowFetchClient.POST('/workflows/{workflow_id}/validate', {
              params: { path: { workflow_id: currentWorkflowId } },
              body: { workflow_definition: workflowDefinition },
            })
          : workflowFetchClient.POST('/workflows/validate', {
              body: { workflow_definition: workflowDefinition },
            })
        try {
          const resp = await validationRequest
          if (
            requestId !== latestVerificationRequest.current ||
            currentWorkflowIdRef.current !== currentWorkflowId ||
            getCurrentWorkflowDefinitionSnapshot(currentWorkflowId) !== requestSnapshot
          ) {
            return
          }
          processValidateResponse(resp, dispatch, {
            frontendUtilsErrors,
            onValid,
            silent,
            showSuccess,
            showError,
          })
        } catch (err: unknown) {
          if (
            requestId !== latestVerificationRequest.current ||
            currentWorkflowIdRef.current !== currentWorkflowId ||
            getCurrentWorkflowDefinitionSnapshot(currentWorkflowId) !== requestSnapshot
          ) {
            return
          }
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
        } finally {
          if (requestId === latestVerificationRequest.current) setIsVerifying(false)
        }
      }

      detachPromise(run())
    },
    [beforeVerify, dispatch, showError, showSuccess, defaults?.continueOnFailure, currentWorkflowId]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void) => handleVerify(onValid, { silent: true }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

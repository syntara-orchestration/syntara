import type { WorkflowAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useRef, useState } from 'react'

import { workflowFetchClient } from '../../client'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { getErrorMessage } from '../../utils/apiErrors'
import { detachPromise } from '../../utils/detachPromise'

import type { BuilderAction, ValidationError, ValidationSeverity } from './builderReducer'
import { useWorkflowEngineDefaults } from './hooks/useWorkflowEngineDefaults'
import { resolveResponderEligibilityForActivities } from './step-forms/responderEligibilityQueries'
import { formatValidationFindingMessage } from './utils/validation/formatValidationFindingMessage'
import {
  filterFrontendFormDefinitionErrorsCoveredByBackend,
  filterFrontendResponderErrorsCoveredByBackend,
  lookupValidationNodeName,
  mapUtilsValidationErrorsToBanner,
} from './utils/validation/mapFrontendValidationErrorsToBanner'
import { validateMinimumWorkflow } from './utils/validation/rules/validateMinimumWorkflow'
import type { ValidationError as UtilsValidationError } from './utils/validation/types'
import { validateWorkflow } from './utils/validation/validateWorkflow'
import { buildWorkflowDefinition } from './utils/workflowDefinitionBuilder'

type ValidationFinding = { message: string; node_id?: string | null; severity?: string; field_path?: string | null }

function mapFindings(findings: ValidationFinding[] | undefined): ValidationError[] {
  if (!findings?.length) return []
  return findings.map((f) => {
    const severity: ValidationSeverity = f.severity === 'warning' ? 'warning' : 'error'
    const nodeId = f.node_id ?? null
    const nodeName = lookupValidationNodeName(nodeId)
    return {
      message: formatValidationFindingMessage(f.message, nodeId, nodeName),
      nodeId,
      nodeName,
      severity,
      fieldPath: f.field_path ?? null,
    }
  })
}

function applyValidationState(dispatch: (action: BuilderAction) => void, errors: ValidationError[]): void {
  if (errors.length > 0) {
    dispatch({ type: 'SET_VALIDATION_ERRORS', payload: errors })
    useWorkflowStore.getState().setValidationErrorCount(errors.length)
  } else {
    dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })
    useWorkflowStore.getState().setValidationErrorCount(0)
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

export function getWorkflowValidationFailureDescription(error: unknown): string | undefined {
  const findings = extractValidationErrorsFromUnknown(error)
  if (!findings?.length) return undefined

  return `Workflow validation failed:\n• ${findings.map((finding) => finding.message).join('\n• ')}`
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
      const frontendBanner = mapUtilsValidationErrorsToBanner(callbacks.frontendUtilsErrors, {
        activityIdFallback: true,
      })
      applyValidationState(dispatch, frontendBanner)
      if (!callbacks.silent) {
        callbacks.showError({ title: 'Verification failed', description: getErrorMessage(err) })
      }
      return
    }
  }

  const filteredFrontendUtils = filterFrontendResponderErrorsCoveredByBackend(
    filterFrontendFormDefinitionErrorsCoveredByBackend(callbacks.frontendUtilsErrors, backendErrors),
    backendErrors
  )
  const frontendBanner = mapUtilsValidationErrorsToBanner(filteredFrontendUtils, { activityIdFallback: true })
  const allIssues = [...frontendBanner, ...backendErrors]
  applyValidationState(dispatch, allIssues)

  if (allIssues.length > 0) {
    return
  }

  if (callbacks.onValid) {
    callbacks.onValid()
  } else if (!callbacks.silent) {
    callbacks.showSuccess({ title: 'Workflow verified' })
  }
}

type BeforeVerifyFn = () => Promise<boolean>

type UseWorkflowVerificationOptions = Readonly<{
  dispatch: (action: BuilderAction) => void
  projectId?: string | null
  /** Flush open step editor state into the store before building the definition (matches save). */
  beforeVerify?: BeforeVerifyFn
}>

export function useWorkflowVerification({ dispatch, projectId, beforeVerify }: UseWorkflowVerificationOptions) {
  const queryClient = useQueryClient()
  const { showError, showSuccess } = useAlerts()
  const { defaults } = useWorkflowEngineDefaults()
  const [isVerifying, setIsVerifying] = useState(false)
  const verificationInProgressRef = useRef(false)
  const validationErrorCount = useWorkflowStore((state) => state.validationErrorCount)

  const handleVerify = useCallback(
    (onValid?: () => void, options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false
      if (verificationInProgressRef.current) return

      verificationInProgressRef.current = true
      setIsVerifying(true)

      const run = async () => {
        try {
          if (beforeVerify) {
            const ready = await beforeVerify()
            if (!ready) {
              dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
              return
            }
          }

          const { currentWorkflow, edges, nodePositions, projectId: storeProjectId } = useWorkflowStore.getState()
          if (!currentWorkflow) {
            dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
            return
          }

          dispatch({ type: 'SET_KEBAB_OPEN', payload: false })

          const { activities } = currentWorkflow.workflow
          const triggers = currentWorkflow.triggers ?? []
          const responderEligibilityProjectId = projectId ?? storeProjectId
          const responderEligibilityPromise = resolveResponderEligibilityForActivities(
            queryClient,
            responderEligibilityProjectId,
            activities
          )
          const responderEligibility = responderEligibilityPromise ? await responderEligibilityPromise : undefined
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
            dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })
            useWorkflowStore.getState().setValidationErrorCount(0)
            if (!silent) {
              showError({ title: 'Verification failed', description: getErrorMessage(err) })
            }
            return
          }

          dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })

          const frontendResult = validateWorkflow(activities, edges, {
            triggers,
            systemContinueOnFailure: defaults?.continueOnFailure ?? false,
            responderEligibility,
          })
          const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
          const frontendUtilsErrors: UtilsValidationError[] = [...frontendResult.errors, ...minimumErrors]

          try {
            const resp = await workflowFetchClient.POST('/workflows/validate', {
              body: {
                workflow_definition: definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition'],
              },
            })
            processValidateResponse(resp, dispatch, {
              frontendUtilsErrors,
              onValid,
              silent,
              showSuccess,
              showError,
            })
          } catch (err: unknown) {
            applyValidationState(
              dispatch,
              mapUtilsValidationErrorsToBanner(frontendUtilsErrors, { activityIdFallback: true })
            )
            if (!silent) {
              showError({ title: 'Verification failed', description: getErrorMessage(err) })
            }
          }
        } finally {
          verificationInProgressRef.current = false
          setIsVerifying(false)
        }
      }

      detachPromise(run())
    },
    [beforeVerify, dispatch, showError, showSuccess, defaults?.continueOnFailure, queryClient, projectId]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void) => handleVerify(onValid, { silent: true }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

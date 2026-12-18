import type { WorkflowAPI } from '@syntara/contracts'
import { useCallback, useState } from 'react'

import { workflowFetchClient } from '../../client'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import type { Trigger } from '../../stores/workflowStoreTypes'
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

/** Bind findings to the submitted source, so delayed Save/Verify responses cannot label newer edits. */
export function bindFilterValidationSources(
  errors: ValidationError[],
  triggers: readonly Trigger[] = []
): ValidationError[] {
  return errors.map((error) => {
    if (error.fieldPath !== 'parameters.filter.expression') return error
    const filter = triggers.find((trigger) => trigger.id === error.nodeId)?.parameters?.filter
    if (!filter || typeof filter !== 'object' || !('expression' in filter) || typeof filter.expression !== 'string')
      return error
    return { ...error, filterExpression: filter.expression }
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
    fallbackErrors: ValidationError[]
    triggers: Trigger[]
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
      applyValidationState(dispatch, [
        ...mapUtilsValidationErrorsToBanner(callbacks.frontendUtilsErrors, { activityIdFallback: true }),
        ...callbacks.fallbackErrors,
      ])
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
  const allIssues = [...frontendBanner, ...bindFilterValidationSources(backendErrors, callbacks.triggers)]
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
  /** Flush open step editor state into the store before building the definition (matches save). */
  beforeVerify?: BeforeVerifyFn
}>

export function useWorkflowVerification({ dispatch, beforeVerify }: UseWorkflowVerificationOptions) {
  const { showError, showSuccess } = useAlerts()
  const { defaults } = useWorkflowEngineDefaults()
  const [isVerifying, setIsVerifying] = useState(false)
  const validationErrorCount = useWorkflowStore((state) => state.validationErrorCount)

  const handleVerify = useCallback(
    (onValid?: () => void, options?: { silent?: boolean; fallbackErrors?: ValidationError[] }) => {
      const silent = options?.silent ?? false
      const fallbackErrors = options?.fallbackErrors ?? []

      const run = async () => {
        if (beforeVerify) {
          const ready = await beforeVerify()
          if (!ready) {
            dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
            return
          }
        }

        const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
        if (!currentWorkflow) {
          dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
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
          applyValidationState(dispatch, fallbackErrors)
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
          return
        }

        dispatch({ type: 'CLEAR_VALIDATION_ERRORS' })

        const frontendResult = validateWorkflow(activities, edges, {
          triggers,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
        })
        const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
        const frontendUtilsErrors: UtilsValidationError[] = [...frontendResult.errors, ...minimumErrors]

        setIsVerifying(true)
        try {
          const resp = await workflowFetchClient.POST('/workflows/validate', {
            body: {
              workflow_definition: definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition'],
            },
          })
          processValidateResponse(resp, dispatch, {
            frontendUtilsErrors,
            fallbackErrors,
            triggers,
            onValid,
            silent,
            showSuccess,
            showError,
          })
        } catch (err: unknown) {
          applyValidationState(dispatch, [
            ...mapUtilsValidationErrorsToBanner(frontendUtilsErrors, { activityIdFallback: true }),
            ...fallbackErrors,
          ])
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
        } finally {
          setIsVerifying(false)
        }
      }

      detachPromise(run())
    },
    [beforeVerify, dispatch, showError, showSuccess, defaults?.continueOnFailure]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void, fallbackErrors?: ValidationError[]) =>
      handleVerify(onValid, { silent: true, fallbackErrors }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

import type { WorkflowAPI } from '@syntara/contracts'
import { useCallback, useState } from 'react'

import { workflowFetchClient } from '../../client'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import { getErrorMessage } from '../../utils/apiErrors'

import type { BuilderAction, ValidationError, ValidationSeverity } from './builderReducer'
import { formatValidationFindingMessage } from './utils/validation/formatValidationFindingMessage'
import { validateMinimumWorkflow } from './utils/validation/rules/validateMinimumWorkflow'
import { validateWorkflow } from './utils/validation/validateWorkflow'
import { buildWorkflowDefinition } from './utils/workflowDefinitionBuilder'

type ValidationFinding = { message: string; node_id?: string | null; severity?: string; field_path?: string | null }

type LookupStepNameOptions = Readonly<{
  activityIdFallback?: boolean
}>

function lookupStepName(nodeId: string | null, options?: LookupStepNameOptions): string | undefined {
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

function mapFindings(findings: ValidationFinding[] | undefined): ValidationError[] {
  if (!findings?.length) return []
  return findings.map((f) => {
    const severity: ValidationSeverity = f.severity === 'warning' ? 'warning' : 'error'
    const nodeId = f.node_id ?? null
    const nodeName = lookupStepName(nodeId)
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

// Monotonic id of the most recently started verification. The builder mounts
// several `useWorkflowVerification` instances (toolbar kebab, save flow), so an
// instance-local ref cannot coordinate them; a module-scoped counter lets every
// response ask "am I the latest request?" and drop itself when it is not. This
// keeps a slow earlier verification from clobbering the verdict of a newer one.
let latestVerificationId = 0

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
    frontendErrors: ValidationError[]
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
      // A failed verification with no structured findings has nothing to
      // replace the current banner with. Keep the existing errors (and the
      // error count in the store) instead of unmounting the banner, and let
      // the toast report the failure.
      if (callbacks.frontendErrors.length > 0) {
        applyValidationState(dispatch, callbacks.frontendErrors)
      }
      if (!callbacks.silent) {
        callbacks.showError({ title: 'Verification failed', description: getErrorMessage(err) })
      }
      return
    }
  }

  const allIssues = [...callbacks.frontendErrors, ...backendErrors]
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

type UseWorkflowVerificationOptions = Readonly<{
  dispatch: (action: BuilderAction) => void
}>

export function useWorkflowVerification({ dispatch }: UseWorkflowVerificationOptions) {
  const { showError, showSuccess } = useAlerts()
  const [isVerifying, setIsVerifying] = useState(false)
  const validationErrorCount = useWorkflowStore((state) => state.validationErrorCount)

  const handleVerify = useCallback(
    (onValid?: () => void, options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false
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
        // This attempt supersedes any in-flight request, whose verdict would
        // describe an older graph. No verdict was produced here, so keep the
        // existing banner rather than discarding the last real findings; the
        // toast reports the failure.
        ++latestVerificationId
        if (!silent) {
          showError({ title: 'Verification failed', description: getErrorMessage(err) })
        }
        return
      }

      const frontendResult = validateWorkflow(activities, edges, { triggers })
      const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
      const allFrontendErrors: ValidationError[] = [...frontendResult.errors, ...minimumErrors].map((e) => ({
        message: e.message,
        nodeId: e.nodeId ?? null,
        nodeName: lookupStepName(e.nodeId ?? null, { activityIdFallback: true }),
        severity: (e.severity ?? 'error') as ValidationSeverity,
      }))

      // Validation state is applied exactly once, when the response arrives.
      // Clearing eagerly before the request would unmount the banner (empty
      // errors render as null) and re-mount it on the verdict, detaching its
      // interactive elements mid-click whenever verifications overlap — the
      // save flow's silent verify and a user-triggered verify run concurrently.
      const verificationId = ++latestVerificationId

      setIsVerifying(true)
      workflowFetchClient
        .POST('/workflows/validate', {
          body: {
            workflow_definition: definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition'],
          },
        })
        .then((resp) => {
          if (verificationId !== latestVerificationId) return
          processValidateResponse(resp, dispatch, {
            frontendErrors: allFrontendErrors,
            onValid,
            silent,
            showSuccess,
            showError,
          })
        })
        .catch((err: unknown) => {
          if (verificationId !== latestVerificationId) return
          // Same policy as an error response without findings: only replace
          // the banner when there are local findings to show, otherwise keep
          // the current one and report the failure through the toast.
          if (allFrontendErrors.length > 0) {
            applyValidationState(dispatch, allFrontendErrors)
          }
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
        })
        .finally(() => setIsVerifying(false))
    },
    [dispatch, showError, showSuccess]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void) => handleVerify(onValid, { silent: true }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

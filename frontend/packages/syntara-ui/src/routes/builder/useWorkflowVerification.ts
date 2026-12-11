import type { WorkflowAPI } from '@syntara/contracts'
import { useCallback, useRef, useState } from 'react'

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

// Monotonic id of the most recently started verification attempt. The builder
// mounts several `useWorkflowVerification` instances (toolbar kebab, save
// flow), so an instance-local ref cannot coordinate them; a module-scoped
// counter lets every response ask "am I from the latest attempt?" and drop
// itself when it is not. Every attempt reserves an id up front — even one
// that exits without a verdict — so a slow earlier verification can never
// clobber the verdict of a newer attempt.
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
      // A failed verification with no structured findings has nothing to
      // replace the current banner with. Keep the existing errors (and the
      // error count in the store) instead of unmounting the banner, and let
      // the toast report the failure.
      const frontendBanner = mapUtilsValidationErrorsToBanner(callbacks.frontendUtilsErrors, {
        activityIdFallback: true,
      })
      if (frontendBanner.length > 0) {
        applyValidationState(dispatch, frontendBanner)
      }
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

  if (allIssues.length > 0) {
    return
  }

  if (callbacks.onValid) {
    callbacks.onValid()
  } else if (!callbacks.silent) {
    callbacks.showSuccess({ title: 'Workflow verified' })
  }
}

type SendVerificationParams = Readonly<{
  definition: ReturnType<typeof buildWorkflowDefinition>
  frontendUtilsErrors: UtilsValidationError[]
  verificationId: number
  dispatch: (action: BuilderAction) => void
  onValid?: () => void
  silent: boolean
  showSuccess: (opts: { title: string }) => void
  showError: (opts: { title: string; description: string }) => void
  /** Runs from the `finally` after the request settles, superseded or not. */
  retireSpinner: () => void
}>

/** Sends the validate request and applies its verdict, unless superseded. */
async function sendVerification({
  definition,
  frontendUtilsErrors,
  verificationId,
  dispatch,
  onValid,
  silent,
  showSuccess,
  showError,
  retireSpinner,
}: SendVerificationParams): Promise<void> {
  try {
    const resp = await workflowFetchClient.POST('/workflows/validate', {
      body: {
        workflow_definition: definition as unknown as WorkflowAPI.components['schemas']['WorkflowDefinition'],
      },
    })
    // Superseded: a newer attempt owns the outcome. Drop the response
    // without applying state, invoking onValid, or toasting — a stale
    // verdict must not drive flows like Publish.
    if (verificationId !== latestVerificationId) return
    processValidateResponse(resp, dispatch, {
      frontendUtilsErrors,
      onValid,
      silent,
      showSuccess,
      showError,
    })
  } catch (err: unknown) {
    // Superseded: same drop policy as the success path — this failure
    // belongs to an outdated graph and must not clobber the newer
    // attempt's state or surface a stale toast.
    if (verificationId !== latestVerificationId) return
    // Same policy as an error response without findings: only replace
    // the banner when there are local findings to show, otherwise keep
    // the current one and report the failure through the toast.
    const frontendBanner = mapUtilsValidationErrorsToBanner(frontendUtilsErrors, {
      activityIdFallback: true,
    })
    if (frontendBanner.length > 0) {
      applyValidationState(dispatch, frontendBanner)
    }
    if (!silent) {
      showError({ title: 'Verification failed', description: getErrorMessage(err) })
    }
  } finally {
    retireSpinner()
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
  const inFlightCount = useRef(0)
  const validationErrorCount = useWorkflowStore((state) => state.validationErrorCount)

  const handleVerify = useCallback(
    (onValid?: () => void, options?: { silent?: boolean }) => {
      const silent = options?.silent ?? false

      const run = async () => {
        // Reserve the id up front: every attempt supersedes any in-flight
        // request, even one that later exits without a verdict (gated out by
        // beforeVerify, no current workflow, definition build failure), since
        // the in-flight verdict would describe an older graph.
        const verificationId = ++latestVerificationId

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
          // No verdict was produced here, so keep the existing banner rather
          // than discarding the last real findings; the toast reports the
          // failure. The id reserved at the start of the attempt already
          // supersedes any in-flight request.
          if (!silent) {
            showError({ title: 'Verification failed', description: getErrorMessage(err) })
          }
          return
        }

        const frontendResult = validateWorkflow(activities, edges, {
          triggers,
          systemContinueOnFailure: defaults?.continueOnFailure ?? false,
        })
        const minimumErrors = validateMinimumWorkflow(activities, edges, triggers)
        const frontendUtilsErrors: UtilsValidationError[] = [...frontendResult.errors, ...minimumErrors]

        // Validation state is applied exactly once, when the response arrives.
        // Clearing eagerly before the request would unmount the banner (empty
        // errors render as null) and re-mount it on the verdict, detaching its
        // interactive elements mid-click whenever verifications overlap — the
        // save flow's silent verify and a user-triggered verify run concurrently.
        const retireSpinner = () => {
          inFlightCount.current -= 1
          // Only the last in-flight request may retire the spinner: a
          // superseded request settling early must not stop it while a newer
          // one is still pending.
          if (inFlightCount.current === 0) {
            setIsVerifying(false)
          }
        }

        setIsVerifying(true)
        inFlightCount.current += 1
        await sendVerification({
          definition,
          frontendUtilsErrors,
          verificationId,
          dispatch,
          onValid,
          silent,
          showSuccess,
          showError,
          retireSpinner,
        })
      }

      detachPromise(run())
    },
    [beforeVerify, dispatch, showError, showSuccess, defaults?.continueOnFailure]
  )

  const handleVerifySilent = useCallback(
    (onValid?: () => void) => handleVerify(onValid, { silent: true }),
    [handleVerify]
  )

  return { handleVerify, handleVerifySilent, isVerifying, validationErrorCount }
}

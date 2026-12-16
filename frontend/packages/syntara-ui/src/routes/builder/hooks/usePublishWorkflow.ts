import type { Query } from '@tanstack/react-query'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'

import { workflowClient } from '../../../client'
import { useTriggerRemovalPublishConfirm } from '../../../hooks/useTriggerRemovalPublishConfirm'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { extractVersionConflictInfo, getErrorMessage, isWorkflowVersionConflictError } from '../../../utils/apiErrors'
import { detachPromise } from '../../../utils/detachPromise'
import type { ValidationError } from '../builderReducer'
import { extractValidationErrorsFromUnknown } from '../useWorkflowVerification'
import { buildWorkflowDefinition } from '../utils/workflowDefinitionBuilder'
import type { ConflictInfo } from '../VersionConflictDialog'

import { formatSaveFailureDescription } from './useBuilderSaveWorkflow'
import { useOutputContractReview } from './useOutputContractReview'

export function isWorkflowQuery(query: Query): boolean {
  return (
    query.queryKey[0] === 'get' && typeof query.queryKey[1] === 'string' && query.queryKey[1].startsWith('/workflows')
  )
}

function getCurrentWorkflowDefinition(
  workflowName: string | undefined,
  workflowDescription: string | undefined
): Record<string, unknown> | undefined {
  const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
  if (!currentWorkflow) return undefined
  const wf = currentWorkflow.workflow as { name?: string; description?: string } | undefined
  return buildWorkflowDefinition({
    workflowName: workflowName || String(wf?.name ?? ''),
    workflowDescription: workflowDescription || String(wf?.description ?? ''),
    activities: currentWorkflow.workflow.activities ?? [],
    triggers: currentWorkflow.triggers ?? [],
    edges,
    nodePositions,
  })
}

type PendingPublish = {
  publishName?: string
  description?: string
  onSettled?: () => void
  version: number
  expectedVersion?: number
  workflowDefinition?: Record<string, unknown>
  /**
   * Trigger-removal confirmation computed at publish() time (from the publish form). Carried here so
   * a publish routed through the output-contract-change dialog keeps it: confirmPublish passes it to
   * publishNow instead of defaulting to false, so one informed confirmation covers both the contract
   * change and the trigger removal rather than surfacing a second trigger-removal dialog afterwards.
   */
  confirm?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type UsePublishWorkflowOptions = {
  workflowId: string | null
  currentVersion: number | undefined
  workflowName?: string
  workflowDescription?: string
  expectedVersion?: number | null
  onConflict?: (info: ConflictInfo) => void
  onVersionUpdated?: (version: number) => void
  onValidationFindings?: (errors: ValidationError[]) => void
}

function usePublishMutation({
  workflowId,
  onConflict,
  onVersionUpdated,
  onValidationFindings,
}: Pick<UsePublishWorkflowOptions, 'workflowId' | 'onConflict' | 'onVersionUpdated' | 'onValidationFindings'>) {
  const queryClient = useQueryClient()
  const { showSuccess, showError, showWarning } = useAlerts()
  const { guardPublishError, triggerRemovalConfirmDialog } = useTriggerRemovalPublishConfirm()
  const { mutate: publishMutation, isPending: isPublishing } = workflowClient.useMutation(
    'post',
    '/workflows/{workflow_id}/versions/{version}/publish'
  )

  const publishNow = useCallback(
    (pending: PendingPublish, confirm = false) => {
      // `attempt` is hoisted so the 409 retry doesn't capture a callback in the retry closure.
      function attempt(useConfirm: boolean) {
        publishMutation(
          {
            params: {
              path: { workflow_id: workflowId ?? '', version: pending.version },
              query: { confirm: useConfirm },
            },
            body: {
              name: pending.publishName ?? null,
              change_description: pending.description ?? null,
              ...(pending.workflowDefinition ? { workflow_definition: pending.workflowDefinition } : {}),
              ...(pending.expectedVersion != null ? { expected_version: pending.expectedVersion } : {}),
            },
          },
          {
            onSuccess: (data) => {
              if (data.warning) {
                showWarning({ title: 'Workflow published with warnings', description: data.warning })
              } else {
                showSuccess({ title: 'Workflow published' })
              }
              if (useWorkflowStore.getState().isDirty) useWorkflowStore.getState().markClean()
              if (data?.current_version != null) onVersionUpdated?.(data.current_version)
              detachPromise(queryClient.invalidateQueries({ predicate: isWorkflowQuery }))
            },
            onError: (error: unknown) => {
              if (isWorkflowVersionConflictError(error) && onConflict) {
                onConflict(extractVersionConflictInfo(error))
                return
              }
              if (guardPublishError(error, () => attempt(true))) return
              // Surface publish-validation findings the way save does: a bulleted toast plus the
              // canvas ValidationBanner (with step names), rather than a flat message.
              const findings = extractValidationErrorsFromUnknown(error)
              showError({
                title: 'Failed to publish workflow',
                description: formatSaveFailureDescription(error, 'publish'),
              })
              if (findings && findings.length > 0) {
                onValidationFindings?.(findings)
              }
            },
            onSettled: pending.onSettled,
          }
        )
      }
      attempt(confirm)
    },
    [
      workflowId,
      publishMutation,
      showWarning,
      showSuccess,
      onVersionUpdated,
      queryClient,
      onConflict,
      showError,
      guardPublishError,
      onValidationFindings,
    ]
  )

  return { publishNow, isPublishing, showError, triggerRemovalConfirmDialog }
}

export function usePublishWorkflow({
  workflowId,
  currentVersion,
  workflowName,
  workflowDescription,
  expectedVersion: optionsExpectedVersion,
  onConflict,
  onVersionUpdated,
  onValidationFindings,
}: UsePublishWorkflowOptions) {
  const { publishNow, isPublishing, showError, triggerRemovalConfirmDialog } = usePublishMutation({
    workflowId,
    onConflict,
    onVersionUpdated,
    onValidationFindings,
  })
  const {
    breakingChanges,
    contractChanges,
    parentWorkflows,
    isChecking: isCheckingBreakingChanges,
    clearReview: clearContractReview,
    reviewOutputContract: reviewContract,
  } = useOutputContractReview(workflowId)
  const [pendingPublish, setPendingPublish] = useState<PendingPublish | null>(null)
  const [isPublishReviewFailed, setIsPublishReviewFailed] = useState(false)

  const reviewOutputContract = useCallback(
    (workflowDefinition?: unknown) => {
      const candidate = workflowDefinition ?? getCurrentWorkflowDefinition(workflowName, workflowDescription)
      if (!workflowId || !isRecord(candidate)) return Promise.resolve(null)
      return reviewContract(candidate, (error) => {
        showError({ title: 'Could not check output contract changes', description: getErrorMessage(error) })
      })
    },
    [workflowId, workflowName, workflowDescription, reviewContract, showError]
  )

  const reviewOutputContractForPublish = useCallback(
    async (workflowDefinition?: unknown) => {
      setIsPublishReviewFailed(false)
      clearContractReview()
      try {
        const response = await reviewOutputContract(workflowDefinition)
        setIsPublishReviewFailed(response === null)
        return response
      } catch (error) {
        setIsPublishReviewFailed(true)
        throw error
      }
    },
    [clearContractReview, reviewOutputContract]
  )

  const publish = useCallback(
    (
      publishName?: string,
      description?: string,
      onSettled?: () => void,
      callOptions?: { expectedVersionOverride?: number; versionOverride?: number; confirm?: boolean }
    ) => {
      const versionToPublish = callOptions?.versionOverride ?? currentVersion
      if (!workflowId || versionToPublish == null) return

      const workflowDefinition = getCurrentWorkflowDefinition(workflowName, workflowDescription)
      const expectedVersion = callOptions?.expectedVersionOverride ?? optionsExpectedVersion
      const confirm = callOptions?.confirm ?? false
      const pending: PendingPublish = {
        publishName,
        description,
        onSettled,
        version: versionToPublish,
        workflowDefinition,
        confirm,
        ...(expectedVersion != null ? { expectedVersion } : {}),
      }
      if (!workflowDefinition) {
        setIsPublishReviewFailed(false)
        publishNow(pending, confirm)
        return
      }
      setPendingPublish(pending)
      detachPromise(
        reviewOutputContractForPublish(workflowDefinition).then((response) => {
          if (!response) {
            setPendingPublish(null)
            return
          }
          // Parent references are visibility-filtered, so an empty list does not guarantee no consumers are affected.
          if (response.has_breaking_changes || response.has_contract_changes) {
            return
          }
          setPendingPublish(null)
          publishNow(pending, confirm)
        })
      )
    },
    [
      workflowId,
      currentVersion,
      workflowName,
      workflowDescription,
      optionsExpectedVersion,
      reviewOutputContractForPublish,
      publishNow,
    ]
  )

  const confirmPublish = useCallback(
    (publishName?: string, description?: string, onSettled?: () => void, callOptions?: { confirm?: boolean }) => {
      let pending = pendingPublish
      if (!pending) {
        if (!workflowId || currentVersion == null) return
        const workflowDefinition = getCurrentWorkflowDefinition(workflowName, workflowDescription)
        pending = {
          publishName,
          description,
          version: currentVersion,
          confirm: callOptions?.confirm ?? false,
          ...(workflowDefinition ? { workflowDefinition } : {}),
          ...(optionsExpectedVersion != null ? { expectedVersion: optionsExpectedVersion } : {}),
          ...(onSettled ? { onSettled } : {}),
        }
      } else {
        pending = {
          ...pending,
          publishName: publishName ?? pending.publishName,
          description: description ?? pending.description,
          confirm: callOptions?.confirm ?? pending.confirm,
          ...(onSettled ? { onSettled } : {}),
        }
      }

      clearContractReview()
      setPendingPublish(null)
      setIsPublishReviewFailed(false)
      publishNow(pending, pending.confirm ?? false)
    },
    [
      pendingPublish,
      workflowId,
      currentVersion,
      workflowName,
      workflowDescription,
      optionsExpectedVersion,
      clearContractReview,
      publishNow,
    ]
  )

  const cancelBreakingChangeWarning = useCallback(() => {
    clearContractReview()
    setPendingPublish(null)
    setIsPublishReviewFailed(false)
  }, [clearContractReview])

  return {
    publish,
    isPublishing: isPublishing || isCheckingBreakingChanges,
    isCheckingBreakingChanges,
    breakingChanges,
    contractChanges,
    parentWorkflows,
    isPublishReviewFailed,
    confirmPublish,
    cancelBreakingChangeWarning,
    reviewOutputContract,
    reviewOutputContractForPublish,
    triggerRemovalConfirmDialog,
  }
}

export function useUnpublishWorkflow(workflowId: string | null) {
  const queryClient = useQueryClient()
  const { showSuccess, showError } = useAlerts()

  const { mutate: unpublishMutation, isPending: isUnpublishing } = workflowClient.useMutation(
    'post',
    '/workflows/{workflow_id}/unpublish'
  )

  const unpublish = useCallback(() => {
    if (!workflowId) return

    unpublishMutation(
      {
        params: { path: { workflow_id: workflowId } },
      },
      {
        onSuccess: () => {
          showSuccess({ title: 'Workflow unpublished' })
          detachPromise(queryClient.invalidateQueries({ predicate: isWorkflowQuery }))
        },
        onError: (error: unknown) => {
          showError({ title: 'Failed to unpublish workflow', description: getErrorMessage(error) })
        },
      }
    )
  }, [workflowId, unpublishMutation, queryClient, showSuccess, showError])

  return { unpublish, isUnpublishing }
}

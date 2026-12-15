import type { WorkflowAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'

import { workflowClient } from '../../../client'
import { useTriggerRemovalPublishConfirm } from '../../../hooks/useTriggerRemovalPublishConfirm'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import type { AlertMessage } from '../../../providers/alerts/AlertContext'
import { getErrorMessage } from '../../../utils/apiErrors'
import { detachPromise } from '../../../utils/detachPromise'
import { getWorkflowValidationFailureDescription } from '../useWorkflowVerification'

import { useOutputContractReview } from './useOutputContractReview'
import { isWorkflowQuery } from './usePublishWorkflow'

type WorkflowVersion = WorkflowAPI.components['schemas']['WorkflowVersionRead']

type PendingVersionPublish = {
  version: number
  publishName?: string
  changeDescription?: string
  workflowDefinition: Record<string, unknown>
  review?: WorkflowAPI.components['schemas']['BreakingChangesResponse']
  onSettled?: () => void
}

type UseVersionHistoryPublishingParams = Readonly<{
  workflowId: string | null
  versions: WorkflowVersion[] | undefined
  refetchVersions: () => Promise<unknown>
  onVersionUpdated?: (version: number) => void
}>

function showMissingVersionDefinition(showError: (options: AlertMessage) => void): void {
  showError({
    title: 'Failed to check output contract changes',
    description: 'Version definition is unavailable',
  })
}

export function useVersionHistoryPublishing({
  workflowId,
  versions,
  refetchVersions,
  onVersionUpdated,
}: UseVersionHistoryPublishingParams) {
  const queryClient = useQueryClient()
  const { showSuccess, showError } = useAlerts()
  const { guardPublishError, triggerRemovalConfirmDialog } = useTriggerRemovalPublishConfirm()
  const {
    breakingChanges,
    contractChanges,
    parentWorkflows,
    isChecking: isCheckingOutputContract,
    clearReview: clearOutputContractReview,
    reviewOutputContract: runOutputContractReview,
  } = useOutputContractReview(workflowId)
  const [pendingPublish, setPendingPublish] = useState<PendingVersionPublish | null>(null)
  const [reviewFailedVersion, setReviewFailedVersion] = useState<number | null>(null)
  const publishMutation = workflowClient.useMutation('post', '/workflows/{workflow_id}/versions/{version}/publish')

  const publishVersionNow = useCallback(
    (pending: PendingVersionPublish, confirm = false) => {
      // Retry only after the user confirms the trigger-removal warning.
      function attempt(useConfirm: boolean) {
        publishMutation.mutate(
          {
            params: {
              path: { workflow_id: workflowId ?? '', version: pending.version },
              query: { confirm: useConfirm },
            },
            body: {
              name: pending.publishName ?? null,
              change_description: pending.changeDescription ?? null,
            },
          },
          {
            onSuccess: (data) => {
              showSuccess({ title: 'Version published' })
              if (data?.current_version != null) onVersionUpdated?.(data.current_version)
              detachPromise(refetchVersions())
              detachPromise(queryClient.invalidateQueries({ predicate: isWorkflowQuery }))
            },
            onError: (error: unknown) => {
              if (guardPublishError(error, () => attempt(true))) return
              showError({
                title: 'Failed to publish version',
                description: getWorkflowValidationFailureDescription(error) ?? getErrorMessage(error),
              })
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
      showSuccess,
      showError,
      onVersionUpdated,
      refetchVersions,
      queryClient,
      guardPublishError,
    ]
  )

  const reviewVersionForPublish = useCallback(
    (version: number) => {
      clearOutputContractReview()
      setReviewFailedVersion(null)
      if (!workflowId) return

      const workflowDefinition = versions?.find((item) => item.version === version)?.workflow_definition
      if (!workflowDefinition) {
        setPendingPublish(null)
        showMissingVersionDefinition(showError)
        return
      }

      const pending: PendingVersionPublish = { version, workflowDefinition }
      setPendingPublish(pending)
      detachPromise(
        runOutputContractReview(workflowDefinition, (error) => {
          setPendingPublish((current) => (current?.version === version ? null : current))
          setReviewFailedVersion(version)
          showError({ title: 'Failed to check output contract changes', description: getErrorMessage(error) })
        }).then((review) => {
          if (!review) {
            setPendingPublish((current) => (current?.version === version ? null : current))
            setReviewFailedVersion(version)
            return
          }
          setReviewFailedVersion(null)
          setPendingPublish((current) =>
            current?.version === version && current.workflowDefinition === workflowDefinition
              ? { ...current, review }
              : current
          )
        })
      )
    },
    [workflowId, versions, clearOutputContractReview, runOutputContractReview, showError]
  )

  const publishVersion = useCallback(
    (version: number, publishName?: string, changeDescription?: string, onSettled?: () => void) => {
      if (!workflowId) return
      if (pendingPublish?.version === version) {
        if (!pendingPublish.review) return
        const reviewedPending = { ...pendingPublish, publishName, changeDescription, onSettled }
        if (pendingPublish.review.has_breaking_changes || pendingPublish.review.has_contract_changes) {
          setPendingPublish(reviewedPending)
          return
        }
        setPendingPublish(null)
        publishVersionNow(reviewedPending)
        return
      }

      const workflowDefinition = versions?.find((item) => item.version === version)?.workflow_definition
      if (!workflowDefinition) {
        showMissingVersionDefinition(showError)
        return
      }
      const pending: PendingVersionPublish = {
        version,
        publishName,
        changeDescription,
        workflowDefinition,
        onSettled,
      }
      clearOutputContractReview()
      setReviewFailedVersion(null)
      setPendingPublish(pending)
      detachPromise(
        runOutputContractReview(workflowDefinition, (error) => {
          setPendingPublish(null)
          setReviewFailedVersion(version)
          showError({ title: 'Failed to check output contract changes', description: getErrorMessage(error) })
        }).then((review) => {
          if (!review) {
            setPendingPublish(null)
            setReviewFailedVersion(version)
            return
          }
          setReviewFailedVersion(null)
          const reviewedPending = { ...pending, review }
          if (review.has_breaking_changes || review.has_contract_changes) {
            setPendingPublish(reviewedPending)
            return
          }
          setPendingPublish(null)
          publishVersionNow(reviewedPending)
        })
      )
    },
    [
      workflowId,
      versions,
      pendingPublish,
      clearOutputContractReview,
      runOutputContractReview,
      publishVersionNow,
      showError,
    ]
  )

  const confirmPublishVersion = useCallback(
    (publishName?: string, changeDescription?: string, onSettled?: () => void) => {
      if (!pendingPublish?.review) return
      const pending = {
        ...pendingPublish,
        publishName: publishName ?? pendingPublish.publishName,
        changeDescription: changeDescription ?? pendingPublish.changeDescription,
        onSettled: onSettled ?? pendingPublish.onSettled,
      }
      clearOutputContractReview()
      setPendingPublish(null)
      setReviewFailedVersion(null)
      publishVersionNow(pending)
    },
    [pendingPublish, clearOutputContractReview, publishVersionNow]
  )

  const cancelBreakingChangeWarning = useCallback(() => {
    clearOutputContractReview()
    setPendingPublish(null)
    setReviewFailedVersion(null)
  }, [clearOutputContractReview])

  return {
    publishVersion,
    reviewVersionForPublish,
    isPublishingVersion: publishMutation.isPending || isCheckingOutputContract,
    isCheckingOutputContract,
    reviewedPublishVersion: pendingPublish?.review ? pendingPublish.version : null,
    reviewFailedVersion,
    breakingChanges,
    contractChanges,
    parentWorkflows,
    confirmPublishVersion,
    cancelBreakingChangeWarning,
    triggerRemovalConfirmDialog,
  }
}

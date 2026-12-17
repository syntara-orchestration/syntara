import type { Query } from '@tanstack/react-query'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'

import { workflowClient } from '../../../client'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { extractVersionConflictInfo, getErrorMessage, isWorkflowVersionConflictError } from '../../../utils/apiErrors'
import { detachPromise } from '../../../utils/detachPromise'
import { getStepTypeWriteDenialAlert } from '../../../utils/stepTypeWriteDenialAlert'
import { configuredKafkaGroup } from '../step-forms/kafkaPublishedGroups'
import { buildWorkflowDefinition } from '../utils/workflowDefinitionBuilder'
import type { ConflictInfo } from '../VersionConflictDialog'

import { useKafkaPublishGroups, type PreparedPublishOptions } from './useKafkaPublishGroups'

function isWorkflowQuery(query: Query): boolean {
  return (
    query.queryKey[0] === 'get' && typeof query.queryKey[1] === 'string' && query.queryKey[1].startsWith('/workflows')
  )
}

function getDirtyWorkflowDefinition(
  workflowName: string | undefined,
  workflowDescription: string | undefined
): Record<string, unknown> | undefined {
  const { currentWorkflow, isDirty, edges, nodePositions } = useWorkflowStore.getState()
  if (!isDirty || !currentWorkflow) return undefined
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

type UsePublishWorkflowOptions = {
  workflowId: string | null
  currentVersion: number | undefined
  workflowName?: string
  workflowDescription?: string
  expectedVersion?: number | null
  onConflict?: (info: ConflictInfo) => void
  onVersionUpdated?: (version: number) => void
}

export function usePublishWorkflow({
  workflowId,
  currentVersion,
  workflowName,
  workflowDescription,
  expectedVersion: optionsExpectedVersion,
  onConflict,
  onVersionUpdated,
}: UsePublishWorkflowOptions) {
  const queryClient = useQueryClient()
  const { showSuccess, showError, showWarning } = useAlerts()

  const { mutate: publishMutation, isPending: isPublishing } = workflowClient.useMutation(
    'post',
    '/workflows/{workflow_id}/versions/{version}/publish'
  )

  const submit = useCallback(
    (publishName?: string, description?: string, onSettled?: () => void, callOptions?: PreparedPublishOptions) => {
      const versionToPublish = callOptions?.versionOverride ?? currentVersion
      if (!workflowId || versionToPublish == null) return

      const workflowDefinition = callOptions?.workflowDefinition
      const submittedWorkflow = useWorkflowStore.getState().currentWorkflow
      const expectedVersion = callOptions?.expectedVersionOverride ?? optionsExpectedVersion
      publishMutation(
        {
          params: { path: { workflow_id: workflowId, version: versionToPublish } },
          body: {
            name: publishName ?? null,
            change_description: description ?? null,
            ...(workflowDefinition ? { workflow_definition: workflowDefinition } : {}),
            ...(expectedVersion != null ? { expected_version: expectedVersion } : {}),
          },
        },
        {
          onSuccess: (data) => {
            if (data.warning) {
              showWarning({
                title: 'Workflow published with warnings',
                description: data.warning,
              })
            } else {
              showSuccess({ title: 'Workflow published' })
            }
            const state = useWorkflowStore.getState()
            if (
              workflowDefinition &&
              callOptions?.versionOverride === undefined &&
              state.currentWorkflow === submittedWorkflow
            ) {
              submittedWorkflow?.triggers?.forEach((trigger, index) => {
                const source = data.kafka_subscription_sources?.find(
                  (item) =>
                    item.trigger_node_id === trigger.id &&
                    item.integration_id === trigger.parameters?.integration_id &&
                    item.topic === trigger.parameters?.topic
                )
                if (source && trigger.parameters?.group_id !== configuredKafkaGroup(source)) {
                  state.updateTrigger(index, {
                    ...trigger,
                    parameters: { ...trigger.parameters, group_id: configuredKafkaGroup(source) },
                  })
                }
              })
              state.markClean()
            }
            if (data?.current_version != null) {
              onVersionUpdated?.(data.current_version)
            }
            detachPromise(queryClient.invalidateQueries({ predicate: isWorkflowQuery }))
          },
          onError: (error: unknown) => {
            if (isWorkflowVersionConflictError(error) && onConflict) {
              onConflict(extractVersionConflictInfo(error))
              return
            }
            const title = 'Failed to publish workflow'
            showError(getStepTypeWriteDenialAlert(error, title) ?? { title, description: getErrorMessage(error) })
          },
          onSettled,
        }
      )
    },
    [
      workflowId,
      currentVersion,
      optionsExpectedVersion,
      onConflict,
      onVersionUpdated,
      publishMutation,
      queryClient,
      showSuccess,
      showError,
      showWarning,
    ]
  )

  const getDefinition = useCallback(
    () => getDirtyWorkflowDefinition(workflowName, workflowDescription),
    [workflowName, workflowDescription]
  )
  const groups = useKafkaPublishGroups({ workflowId, currentVersion, getDefinition, submit })
  return { ...groups, isPublishing: isPublishing || groups.isCheckingGroups }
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
          const title = 'Failed to unpublish workflow'
          showError(getStepTypeWriteDenialAlert(error, title) ?? { title, description: getErrorMessage(error) })
        },
      }
    )
  }, [workflowId, unpublishMutation, queryClient, showSuccess, showError])

  return { unpublish, isUnpublishing }
}

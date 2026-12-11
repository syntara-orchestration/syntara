import type { ReactNode } from 'react'

import type { AlertContextType } from '../../../providers/alerts/AlertContext'
import {
  getActivityMetadata,
  useWorkflowStore,
  type Activity,
  type ActivityMetadata,
} from '../../../stores/useWorkflowStore'
import type { WorkflowStoreActions } from '../../../stores/workflowStoreSelectors'
import { StepRegistry, type StepTypeDefinition } from '../registry/StepRegistry'

import { getDefaultStepBaseName, getStepDisplayName } from './stepNaming'

type StepActions = Pick<
  WorkflowStoreActions,
  'moveActivityAfter' | 'removeActivity' | 'replaceActivity' | 'updateActivity'
>

type RenderAddStepContentParams = {
  stepTypeId?: string | null
  stepSubtypeId?: string | null
  sourceNodeId?: string | null
  replacementNodeId?: string | null
  projectId?: string
  projectName?: string | null
  onConnect?: (sourceId: string, targetId: string) => void
  onClose: () => void
  onStepAdded?: () => void
  onHeaderContentChange: (content: ReactNode | null) => void
  actions: StepActions
  showError: AlertContextType['showError']
}

/** Removes __isGeneric from already-sanitized metadata; does not enforce the allowlist. */
function cleanMetadata(metadata: ActivityMetadata | undefined): ActivityMetadata | undefined {
  if (!metadata) return undefined
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { __isGeneric: _isGeneric, ...rest } = metadata
  return Object.keys(rest).length > 0 ? rest : undefined
}

function findActivityInCurrentWorkflow(activityId: string): Activity | undefined {
  const current = useWorkflowStore.getState().currentWorkflow
  return current?.workflow.activities.find((activity) => activity.id === activityId)
}

function replaceStep(params: {
  newStepId: string | undefined
  replacementNodeId: string | null | undefined
  actions: StepActions
}): boolean {
  const { newStepId, replacementNodeId, actions } = params
  if (!replacementNodeId) return false

  if (newStepId) {
    const newActivity = findActivityInCurrentWorkflow(newStepId)
    if (!newActivity) return false

    actions.removeActivity(newStepId)
    const cleaned = cleanMetadata(getActivityMetadata(newActivity))
    actions.replaceActivity(replacementNodeId, {
      ...newActivity,
      id: replacementNodeId,
      metadata: cleaned,
    })
  } else {
    const genericActivity = findActivityInCurrentWorkflow(replacementNodeId)
    if (!genericActivity) return false

    const cleaned = cleanMetadata(getActivityMetadata(genericActivity))
    actions.updateActivity(replacementNodeId, {
      metadata: cleaned,
    })
  }
  return true
}

function createStep(params: {
  data: Record<string, unknown>
  stepType: StepTypeDefinition
  stepSubtypeId?: string | null
  sourceNodeId?: string | null
  replacementNodeId?: string | null
  onConnect?: (sourceId: string, targetId: string) => void
  onClose: () => void
  onStepAdded?: () => void
  actions: StepActions
  showError: AlertContextType['showError']
}): Promise<boolean> {
  const {
    data,
    stepType,
    stepSubtypeId,
    sourceNodeId,
    replacementNodeId,
    onConnect,
    onClose,
    onStepAdded,
    actions,
    showError,
  } = params

  return new Promise((resolve) => {
    let settled = false
    const settle = (success: boolean) => {
      if (settled) return
      settled = true
      resolve(success)
    }

    try {
      stepType.onSubmit(
        data,
        (newStepId?: string) => {
          if (replacementNodeId) {
            if (!replaceStep({ newStepId, replacementNodeId, actions })) {
              showError({ title: 'Replacement failed', description: 'Failed to replace step — step not found' })
              settle(false)
              return
            }
          } else if (sourceNodeId && newStepId) {
            actions.moveActivityAfter(newStepId, sourceNodeId)
            if (onConnect) {
              onConnect(sourceNodeId, newStepId)
            }
          }

          onClose()
          onStepAdded?.()
          settle(true)
        },
        (error: string) => {
          showError({ title: 'Add step failed', description: error })
          settle(false)
        },
        stepSubtypeId ?? undefined
      )
      // Registry onSubmit is callback-based and sync. If neither callback ran,
      // fail closed so AIAgentStepForm does not hang waiting to markPersisted.
      if (!settled) settle(false)
    } catch (error) {
      showError({
        title: 'Add step failed',
        description: error instanceof Error ? error.message : 'Failed to add step',
      })
      settle(false)
    }
  })
}

export function renderAddStepContent(params: RenderAddStepContentParams): ReactNode {
  const {
    stepTypeId,
    stepSubtypeId,
    sourceNodeId,
    replacementNodeId,
    projectId,
    projectName,
    onClose,
    onStepAdded,
  } = params
  const selectedStepType = stepTypeId ? StepRegistry.get(stepTypeId) : undefined
  const selectedStepSubtype = selectedStepType?.subtypes?.find((subtype) => subtype.id === stepSubtypeId)

  if (!selectedStepType) return null

  const initialData: Record<string, unknown> = selectedStepSubtype?.initialData
    ? { ...selectedStepSubtype.initialData }
    : {}

  initialData.name ??= getStepDisplayName(
    getDefaultStepBaseName({
      stepTypeId: selectedStepType.id,
      stepSubtypeId: selectedStepSubtype?.id,
      initialData,
      label: selectedStepSubtype?.label ?? selectedStepType.label,
    })
  )

  const FormComponent = selectedStepSubtype?.formComponent ?? selectedStepType.formComponent
  const subtypeFormProps = selectedStepSubtype?.formProps ?? {}

  return (
    <FormComponent
      {...subtypeFormProps}
      initialData={initialData}
      submitButtonText="Add step"
      onCancel={onClose}
      onSubmit={(data) =>
        createStep({
          data: data as Record<string, unknown>,
          stepType: selectedStepType,
          stepSubtypeId,
          sourceNodeId,
          replacementNodeId,
          onConnect: params.onConnect,
          onClose,
          onStepAdded,
          actions: params.actions,
          showError: params.showError,
        })
      }
      onHeaderContentChange={params.onHeaderContentChange}
      projectId={projectId}
      projectName={projectName}
    />
  )
}

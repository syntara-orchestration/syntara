import { AlertActionLink } from '@patternfly/react-core'
import { createElement, useCallback, useRef } from 'react'

import { MY_PROFILE_PERMISSIONS_PATH } from '../../app/AppRoute'
import { useAlerts } from '../../providers/alerts/AlertContext'
import { useWorkflowStore } from '../../stores/useWorkflowStore'
import type { WorkflowDefinition } from '../../stores/workflowStoreTypes'
import { getErrorMessage } from '../../utils/apiErrors'
import { downloadWorkflowDefinition, parseWorkflowFile, validateFileSize } from '../../utils/downloadWorkflowExport'
import {
  CHECK_PERMISSIONS_LABEL,
  NEW_WORKFLOW_IMPORT_DENIED_TITLE,
  type ImportWorkflowRefusal,
} from '../workflows/importWorkflowErrors'

import type { BuilderAction } from './builderReducer'
import type { EdgeConnection } from './types/edge'
import { useWorkflowVerification } from './useWorkflowVerification'
import { parseImportedDefinition } from './utils/parseImportedDefinition'
import { buildWorkflowDefinition } from './utils/workflowDefinitionBuilder'

export type PendingImportData = Readonly<{
  workflowDef: WorkflowDefinition
  edges: EdgeConnection[]
  nodePositions: Record<string, { x: number; y: number }>
  name: string
  description: string
}>

export type GetImportRefusal = (data: PendingImportData) => ImportWorkflowRefusal | null

type UseWorkflowImportExportOptions = Readonly<{
  dispatch: (action: BuilderAction) => void
  markDirty: () => void
  isNew: boolean
  workflowName: string
  workflowDescription: string
  onPendingImport: (data: PendingImportData) => void
  /** Flush open step editor into the store before manual Verify (same as silent verify on load). */
  beforeVerify?: () => Promise<boolean>
  /**
   * Refuse applying an import to an unsaved workflow's canvas when it would
   * introduce a step type the caller may not author. Returns the refusal,
   * or null to allow the import.
   */
  getImportRefusal?: GetImportRefusal
  canEdit?: boolean
}>

export function applyImportToCanvas(
  data: PendingImportData,
  dispatch: (action: BuilderAction) => void,
  markDirty: () => void,
  showInfo: (options: { title: string; description: string }) => void
): void {
  useWorkflowStore.getState().replaceWorkflowContent(data.workflowDef, data.edges, data.nodePositions)

  if (data.name) {
    const name = data.name.slice(0, 255)
    dispatch({ type: 'SET_WORKFLOW_NAME', payload: name })
    if (data.name.length > 255) {
      showInfo({ title: 'Import note', description: 'Workflow name was truncated to 255 characters' })
    }
  }
  if (data.description) {
    const description = data.description.slice(0, 1024)
    dispatch({ type: 'SET_WORKFLOW_DESCRIPTION', payload: description })
    if (data.description.length > 1024) {
      showInfo({ title: 'Import note', description: 'Workflow description was truncated to 1024 characters' })
    }
  }

  markDirty()
}

export function useWorkflowImportExport({
  dispatch,
  markDirty,
  isNew,
  workflowName,
  workflowDescription,
  onPendingImport,
  beforeVerify,
  getImportRefusal,
  canEdit = true,
}: UseWorkflowImportExportOptions) {
  const importFileRef = useRef<HTMLInputElement>(null)
  const { showAlert, showError } = useAlerts()
  const verification = useWorkflowVerification({ dispatch, beforeVerify })

  const handleImportFile = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      if (!canEdit) {
        event.target.value = ''
        return
      }
      const file = event.target.files?.[0]
      if (!file) return

      Promise.resolve()
        .then(() => validateFileSize(file))
        .then(() => file.text())
        .then((content) => {
          const definition = parseWorkflowFile(content, file.name)
          const { workflowDef, edges, nodePositions } = parseImportedDefinition(definition)

          const name =
            definition.name && typeof definition.name === 'string'
              ? definition.name
              : file.name.replace(/\.json$/i, '').replace(/[^a-zA-Z0-9-_]/g, '_')
          const description =
            definition.description && typeof definition.description === 'string' ? definition.description : ''

          const pendingData: PendingImportData = { workflowDef, edges, nodePositions, name, description }

          if (isNew) {
            const refusal = getImportRefusal?.(pendingData) ?? null
            if (refusal) {
              const alert = { title: NEW_WORKFLOW_IMPORT_DENIED_TITLE, description: refusal.description }
              if (refusal.isWriteDenied) {
                showAlert({
                  ...alert,
                  variant: 'danger',
                  autoDismiss: true,
                  actionLinks: createElement(
                    AlertActionLink,
                    { component: 'a', href: MY_PROFILE_PERMISSIONS_PATH },
                    CHECK_PERMISSIONS_LABEL
                  ),
                })
              } else {
                showError(alert)
              }
              return
            }
            applyImportToCanvas(pendingData, dispatch, markDirty, showError)
          } else {
            onPendingImport(pendingData)
          }
        })
        .catch((err: unknown) => {
          showError({ title: 'Failed to import workflow', description: getErrorMessage(err) })
        })

      event.target.value = ''
    },
    [dispatch, markDirty, showAlert, showError, isNew, onPendingImport, getImportRefusal, canEdit]
  )

  const handleExport = useCallback(() => {
    const { currentWorkflow, edges, nodePositions } = useWorkflowStore.getState()
    if (!currentWorkflow) {
      dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
      return
    }
    try {
      const { activities } = currentWorkflow.workflow
      const triggers = currentWorkflow.triggers ?? []
      const name = workflowName || 'workflow'
      const description = workflowDescription
      const definition = buildWorkflowDefinition({
        workflowName: name,
        workflowDescription: description,
        activities: activities,
        triggers: triggers,
        edges,
        nodePositions,
      })
      downloadWorkflowDefinition(definition, name)
    } catch (err: unknown) {
      showError({ title: 'Failed to export workflow', description: getErrorMessage(err) })
    }
    dispatch({ type: 'SET_KEBAB_OPEN', payload: false })
  }, [dispatch, showError, workflowName, workflowDescription])

  return { importFileRef, handleImportFile, handleExport, ...verification }
}

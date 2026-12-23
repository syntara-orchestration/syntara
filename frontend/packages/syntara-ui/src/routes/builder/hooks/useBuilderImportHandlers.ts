import { useCallback, useState } from 'react'

import type { AlertConfig, AlertMessage } from '../../../providers/alerts/AlertContext'
import { getErrorMessage } from '../../../utils/apiErrors'
import { getImportWorkflowApiErrorAlert, type ImportWorkflowErrorAlert } from '../../workflows/importWorkflowErrors'
import type { BuilderAction } from '../builderReducer'
import { applyImportToCanvas, type GetImportRefusal, type PendingImportData } from '../useWorkflowImportExport'
import { buildWorkflowDefinition } from '../utils/workflowDefinitionBuilder'

import type { UseBuilderSaveWorkflowParams } from './useBuilderSaveWorkflow'

export type UseBuilderImportHandlersParams = {
  dispatch: (action: BuilderAction) => void
  markDirty: () => void
  selectedProject: { id: string } | null
  createWorkflow: UseBuilderSaveWorkflowParams['createWorkflow']
  setLocation: (to: string) => void
  showAlert: (config: AlertConfig) => void
  showSuccess: (options: AlertMessage) => void
  showError: (options: AlertMessage) => void
  showInfo: (options: AlertMessage) => void
  /**
   * Refuse pasting an import onto the current canvas when it would introduce
   * a step type the caller may not author. Returns the refusal, or
   * null to allow the import.
   */
  getImportRefusal?: GetImportRefusal
}

export function useBuilderImportHandlers(
  params: UseBuilderImportHandlersParams,
  pendingImport: PendingImportData | null,
  setPendingImport: (data: PendingImportData | null) => void
) {
  const {
    dispatch,
    markDirty,
    selectedProject,
    createWorkflow,
    setLocation,
    showAlert,
    showSuccess,
    showError,
    showInfo,
    getImportRefusal,
  } = params
  const [importAttempt, setImportAttempt] = useState<{ data: PendingImportData; alert?: ImportWorkflowErrorAlert }>()

  const clearStepTypeDenial = useCallback(() => setImportAttempt(undefined), [])

  const handleImportCurrent = useCallback(() => {
    if (!pendingImport) return
    clearStepTypeDenial()
    const refusal = getImportRefusal?.(pendingImport) ?? null
    if (refusal) {
      const alert = { title: 'Cannot import into this workflow', ...refusal }
      if (refusal.isWriteDenied) {
        setImportAttempt({ data: pendingImport, alert })
      } else {
        showError(alert)
      }
      return
    }
    applyImportToCanvas(pendingImport, dispatch, markDirty, showInfo)
    setPendingImport(null)
  }, [pendingImport, clearStepTypeDenial, getImportRefusal, showError, dispatch, markDirty, showInfo, setPendingImport])

  const handleImportNew = useCallback(() => {
    if (!pendingImport) return
    const projectId = selectedProject?.id
    if (!projectId) {
      clearStepTypeDenial()
      showError({ title: 'Project required', description: 'Select a project to import this workflow.' })
      return
    }
    const attempt = { data: pendingImport }
    setImportAttempt(attempt)
    const importName = pendingImport.name || 'imported-workflow'
    const importDescription = pendingImport.description || importName
    const activities = pendingImport.workflowDef.workflow.activities ?? []
    const triggers = pendingImport.workflowDef.triggers ?? []
    let fullDefinition: ReturnType<typeof buildWorkflowDefinition>
    try {
      fullDefinition = buildWorkflowDefinition({
        workflowName: importName,
        workflowDescription: importDescription,
        activities: activities,
        triggers: triggers,
        edges: pendingImport.edges,
        nodePositions: pendingImport.nodePositions,
      })
    } catch (error: unknown) {
      showError({ title: 'Import failed', description: getErrorMessage(error) })
      return
    }
    createWorkflow(
      {
        body: {
          name: importName,
          description: importDescription,
          workflow_definition: fullDefinition,
          project_id: projectId,
          is_import: true,
        },
      },
      {
        onSuccess: (data) => {
          setPendingImport(null)
          const { validation_result: validationResult } = data
          if (validationResult?.warning_count) {
            const warnings = (validationResult.findings ?? []).map((f) => f.message).join('; ')
            showAlert({
              variant: 'warning',
              autoDismiss: false,
              title: 'Workflow imported with warnings',
              description: warnings || `Created "${importName}" with ${validationResult.warning_count} warning(s)`,
            })
          } else {
            showSuccess({ title: 'Workflow imported', description: `Created "${importName}"` })
          }
          if (data.id) {
            setLocation(`/workflow-builder/${data.id}`)
          }
        },
        onError: (error) => {
          const alert = getImportWorkflowApiErrorAlert(error, getErrorMessage)
          if (alert.isWriteDenied) {
            setImportAttempt((current) => (current === attempt ? { ...attempt, alert } : current))
          } else {
            showError(alert)
          }
        },
      }
    )
  }, [
    pendingImport,
    selectedProject,
    clearStepTypeDenial,
    createWorkflow,
    showAlert,
    showSuccess,
    showError,
    setLocation,
    setPendingImport,
  ])

  const clearPendingImport = useCallback(() => {
    clearStepTypeDenial()
    setPendingImport(null)
  }, [clearStepTypeDenial, setPendingImport])

  const stepTypeDenial = importAttempt?.data === pendingImport ? importAttempt.alert : undefined
  return { handleImportCurrent, handleImportNew, clearPendingImport, clearStepTypeDenial, stepTypeDenial }
}

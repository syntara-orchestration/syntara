import type { IntegrationsAPI } from '@syntara/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'

import { AppRoute } from '../../../app/AppRoute'
import { integrationsClient } from '../../../client'
import { useDialogState } from '../../../hooks/useDialogState'
import { useAlerts } from '../../../providers/alerts/AlertContext'
import { getErrorMessage } from '../../../utils/apiErrors'
import { detachPromise } from '../../../utils/detachPromise'

import { OPENSHIFT_INTEGRATION_EXISTS_QUERY_KEY } from './form/useOpenShiftIntegrationExists'
import { isExecutionPlaneInfrastructure } from './integrationUtils'

type IntegrationRead = IntegrationsAPI.components['schemas']['CatalogIntegrationRead']

export function useIntegrationActions(refetch: () => Promise<unknown>) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { showAlert } = useAlerts()

  const validateDialog = useDialogState<IntegrationRead>()
  const deleteDialog = useDialogState<IntegrationRead>()
  const disableDialog = useDialogState<IntegrationRead>()

  const { mutate: validateIntegration } = integrationsClient.useMutation(
    'post',
    '/integrations/{integration_id}/validate'
  )
  const { mutate: deleteIntegration } = integrationsClient.useMutation(
    'delete',
    deleteDialog.item?.integration_type === 'http'
      ? '/http_integrations/{integration_id}'
      : '/integrations/{integration_id}'
  )
  const { mutate: patchIntegration } = integrationsClient.useMutation('patch', '/integrations/{integration_id}')

  const httpPatch = integrationsClient.useMutation('patch', '/http_integrations/{integration_id}')

  function handleValidate() {
    const item = validateDialog.item
    if (!item?.id) return

    validateIntegration(
      { params: { path: { integration_id: item.id } } },
      {
        onSuccess: (result) => {
          showAlert({
            title: result.success ? 'Validation successful' : 'Validation failed',
            description: result.success
              ? `"${item.name}" validated successfully.`
              : (result.error ?? `"${item.name}" could not be validated.`),
            variant: result.success ? 'success' : 'danger',
            autoDismiss: true,
          })
          detachPromise(refetch())
        },
        onError: (error: unknown) => {
          showAlert({
            title: 'Validation failed',
            description: `Failed to validate "${item.name}": ${getErrorMessage(error)}`,
            variant: 'danger',
            autoDismiss: true,
          })
          detachPromise(refetch())
        },
        onSettled: () => validateDialog.close(),
      }
    )
  }

  function handleDelete() {
    const item = deleteDialog.item
    if (!item?.id) return

    deleteIntegration(
      { params: { path: { integration_id: item.id } } },
      {
        onSuccess: () => {
          showAlert({
            title: 'Integration deleted',
            description: `"${item.name}" has been deleted.`,
            variant: 'success',
            autoDismiss: true,
          })
          detachPromise(queryClient.invalidateQueries({ queryKey: OPENSHIFT_INTEGRATION_EXISTS_QUERY_KEY }))
          detachPromise(refetch())
          detachPromise(navigate({ to: AppRoute.Configuration.Integrations.Root }))
        },
        onError: (error: unknown) => {
          showAlert({
            title: 'Delete failed',
            description: `Failed to delete "${item.name}": ${getErrorMessage(error)}`,
            variant: 'danger',
            autoDismiss: true,
          })
        },
        onSettled: () => deleteDialog.close(),
      }
    )
  }

  function handleToggleEnabled(integration: IntegrationRead) {
    if (!integration.id) return
    // MVP: Execution plane infrastructure cannot be disabled in the UI.
    if (isExecutionPlaneInfrastructure(integration)) return

    if (integration.enabled) {
      disableDialog.open(integration)
      return
    }

    const patch = integration.integration_type === 'http' ? httpPatch.mutate : patchIntegration
    patch(
      {
        params: { path: { integration_id: integration.id } },
        body: { enabled: true },
      },
      {
        onSuccess: () => detachPromise(refetch()),
        onError: (error: unknown) => {
          showAlert({
            title: 'Update failed',
            description: `Failed to enable "${integration.name}": ${getErrorMessage(error)}`,
            variant: 'danger',
            autoDismiss: true,
          })
        },
      }
    )
  }

  function handleDisable() {
    const item = disableDialog.item
    if (!item?.id) return

    const patch = item.integration_type === 'http' ? httpPatch.mutate : patchIntegration
    patch(
      {
        params: { path: { integration_id: item.id } },
        body: { enabled: false },
      },
      {
        onSuccess: () => detachPromise(refetch()),
        onError: (error: unknown) => {
          showAlert({
            title: 'Update failed',
            description: `Failed to disable "${item.name}": ${getErrorMessage(error)}`,
            variant: 'danger',
            autoDismiss: true,
          })
        },
        onSettled: () => disableDialog.close(),
      }
    )
  }

  return {
    validateDialog,
    deleteDialog,
    disableDialog,
    handleValidate,
    handleDelete,
    handleToggleEnabled,
    handleDisable,
  }
}

import { RhUiCheckCircleIcon, RhUiEditIcon, RhUiTrashIcon } from '@patternfly/react-icons'
import type { IntegrationsAPI } from '@syntara/contracts'

import { AppRoute } from '../../../app/AppRoute'
import { IconLabel } from '../../../components/IconLabel'
import type { KebabAction } from '../../../components/SynKebabMenu'

import { isExecutionPlaneInfrastructure } from './integrationUtils'
import type { useIntegrationPermissions } from './useIntegrationPermissions'

type IntegrationRead = IntegrationsAPI.components['schemas']['IntegrationRead']

export type IntegrationRowActionsContext = {
  validateDialog: { open: (item: IntegrationRead) => void }
  deleteDialog: { open: (item: IntegrationRead) => void }
  permissions: ReturnType<typeof useIntegrationPermissions>
}

export function buildIntegrationRowActions(
  integration: IntegrationRead,
  ctx: IntegrationRowActionsContext
): KebabAction[] {
  const { validateDialog, deleteDialog, permissions } = ctx
  const editPath =
    integration.id != null
      ? AppRoute.Configuration.Integrations.Edit.replace(':integrationId', integration.id)
      : undefined

  const actions: KebabAction[] = [
    {
      key: 'edit',
      title: <IconLabel icon={<RhUiEditIcon />}>Edit integration</IconLabel>,
      isAriaDisabled: !permissions.canUpdate || !editPath,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.update },
      href: permissions.canUpdate && editPath ? editPath : undefined,
    },
    {
      key: 'validate',
      title: <IconLabel icon={<RhUiCheckCircleIcon />}>Validate integration</IconLabel>,
      isAriaDisabled: !permissions.canUpdate,
      tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.validate },
      onClick: permissions.canUpdate ? () => validateDialog.open(integration) : undefined,
    },
  ]

  if (!isExecutionPlaneInfrastructure(integration)) {
    actions.push(
      { key: 'separator', isSeparator: true },
      {
        key: 'delete',
        title: <IconLabel icon={<RhUiTrashIcon />}>Delete integration</IconLabel>,
        isDanger: true,
        isAriaDisabled: !permissions.canDelete,
        tooltipProps: permissions.canDelete ? undefined : { content: permissions.tooltips.delete },
        onClick: permissions.canDelete ? () => deleteDialog.open(integration) : undefined,
      }
    )
  }

  return actions
}

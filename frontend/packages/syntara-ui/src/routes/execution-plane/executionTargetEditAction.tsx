import { RhUiEditIcon } from '@patternfly/react-icons'
import type { ExecutionPlaneAPI } from '@syntara/contracts'

import { AppRoute } from '../../app/AppRoute'
import { IconLabel } from '../../components/IconLabel'
import type { KebabAction } from '../../components/SynKebabMenu'

import type { ExecutionTargetPermissions } from './useExecutionTargetPermissions'

type ExecutionTarget = ExecutionPlaneAPI.components['schemas']['ExecutionTargetRead']

export function buildExecutionTargetEditAction(
  target: ExecutionTarget,
  permissions: ExecutionTargetPermissions
): KebabAction {
  return {
    key: 'edit',
    title: <IconLabel icon={<RhUiEditIcon />}>Edit execution target</IconLabel>,
    href: AppRoute.ExecutionPlane.Edit.replace(':executionTargetId', target.id),
    isAriaDisabled: !permissions.canUpdate,
    tooltipProps: permissions.canUpdate ? undefined : { content: permissions.tooltips.update },
  }
}

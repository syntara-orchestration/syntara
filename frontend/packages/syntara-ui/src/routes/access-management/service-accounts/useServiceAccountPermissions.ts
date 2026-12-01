import { useMemo } from 'react'

import { permissionTooltip } from '../../../hooks/permissionUtils'
import { useCanI } from '../../../hooks/useCanI'

type ServiceAccountPermissions = {
  canCreate: boolean
  canUpdate: boolean
  canEnable: boolean
  canDisable: boolean
  canDelete: boolean
  canRotateSecret: boolean
  isLoading: boolean
  isError: boolean
  tooltips: {
    create: string
    update: string
    delete: string
    rotateSecret: string
  }
}

type UseServiceAccountPermissionsOptions = {
  /**
   * Use the owner UUID for a project account and null for a global account.
   * The hub omits the owner and checks create across projects.
   */
  resourceProject?: string | null
}

export function useServiceAccountPermissions(options?: UseServiceAccountPermissionsOptions): ServiceAccountPermissions {
  const resourceType = 'service_account' as const
  const resourceProject = options?.resourceProject
  const hasProject = typeof resourceProject === 'string' && resourceProject.length > 0

  const createOptions = hasProject ? { resourceProject } : { checkAnyProject: resourceProject === undefined }
  const destructiveOptions = hasProject ? { resourceProject, enabled: true } : { enabled: resourceProject === null }

  const {
    allowed: canCreate,
    isChecking: isCheckingCreate,
    isError: isErrorCreate,
  } = useCanI('create', resourceType, createOptions)
  const {
    allowed: canUpdate,
    isChecking: isCheckingUpdate,
    isError: isErrorUpdate,
  } = useCanI('update', resourceType, destructiveOptions)
  const {
    allowed: canDelete,
    isChecking: isCheckingDelete,
    isError: isErrorDelete,
  } = useCanI('delete', resourceType, destructiveOptions)
  const {
    allowed: canRotateSecret,
    isChecking: isCheckingRotate,
    isError: isErrorRotate,
  } = useCanI('rotate_secret', resourceType, destructiveOptions)

  const enable = useCanI('enable', resourceType, destructiveOptions)
  const disable = useCanI('disable', resourceType, destructiveOptions)

  return useMemo(
    () => ({
      canCreate,
      canUpdate,
      canEnable: enable.allowed,
      canDisable: disable.allowed,
      canDelete,
      canRotateSecret,
      isLoading:
        isCheckingCreate ||
        isCheckingUpdate ||
        isCheckingDelete ||
        isCheckingRotate ||
        enable.isChecking ||
        disable.isChecking,
      isError: isErrorCreate || isErrorUpdate || isErrorDelete || isErrorRotate || enable.isError || disable.isError,
      tooltips: {
        create: permissionTooltip('create a service account', `${resourceType}:create`),
        update: permissionTooltip('edit this service account', `${resourceType}:update`),
        delete: permissionTooltip('delete this service account', `${resourceType}:delete`),
        rotateSecret: permissionTooltip('rotate this credential secret', `${resourceType}:rotate_secret`),
      },
    }),
    [
      canCreate,
      canUpdate,
      canDelete,
      canRotateSecret,
      isCheckingCreate,
      isCheckingUpdate,
      isCheckingDelete,
      isCheckingRotate,
      isErrorCreate,
      isErrorUpdate,
      isErrorDelete,
      isErrorRotate,
      enable.allowed,
      enable.isChecking,
      enable.isError,
      disable.allowed,
      disable.isChecking,
      disable.isError,
    ]
  )
}

import { permissionTooltip } from '../../../hooks/permissionUtils'
import { useCanI } from '../../../hooks/useCanI'

type UserIdentityPermissions = {
  canDetach: boolean
  isLoading: boolean
  tooltips: {
    detach: string
  }
}

/**
 * Permission checks for user identity management actions.
 *
 * Checks whether the current user can disconnect an identity.
 * All values default to `false` (safe-false) until the checks resolve.
 */
export function useUserIdentityPermissions(): UserIdentityPermissions {
  const { allowed: canDetach, isChecking: isCheckingDetach } = useCanI('detach', 'user_identity')

  return {
    canDetach,
    isLoading: isCheckingDetach,
    tooltips: {
      detach: permissionTooltip('detach this identity', 'user_identity:detach'),
    },
  }
}

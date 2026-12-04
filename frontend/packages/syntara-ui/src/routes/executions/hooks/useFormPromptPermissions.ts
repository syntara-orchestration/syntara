import { useMemo } from 'react'

import { isSystemScope, permissionTooltip, projectScopedNames } from '../../../hooks/permissionUtils'
import { useCanI } from '../../../hooks/useCanI'
import { useAllPermissions } from '../../access/useAllPermissions'

/** Permission checks for form prompt read/submit in execution and tasks flows. */
export function useFormPromptPermissions(projectId?: string | null) {
  const canReadGlobalQuery = useCanI('read', 'form_prompt')
  const canSubmitGlobalQuery = useCanI('submit', 'form_prompt')
  const canSubmitProjectQuery = useCanI('submit', 'form_prompt', projectId ? { resourceProject: projectId } : undefined)

  const canReadProjectQuery = useCanI('read', 'form_prompt', projectId ? { resourceProject: projectId } : undefined)
  const { permissions, isLoading: isLoadingAllPermissions, error: allPermissionsError } = useAllPermissions()

  const { canReadAnyProject, canSubmitAnyProject, canReadSystemFromAllPerms, canSubmitSystemFromAllPerms } =
    useMemo(() => {
      const readEntries = permissions.filter((p) => p.effect === 'allow' && p.actions.includes('form_prompt:read'))
      const submitEntries = permissions.filter((p) => p.effect === 'allow' && p.actions.includes('form_prompt:submit'))
      const readSystem = readEntries.some(isSystemScope)
      const submitSystem = submitEntries.some(isSystemScope)
      return {
        canReadAnyProject: readSystem || projectScopedNames(readEntries).size > 0,
        canSubmitAnyProject: submitSystem || projectScopedNames(submitEntries).size > 0,
        canReadSystemFromAllPerms: readSystem,
        canSubmitSystemFromAllPerms: submitSystem,
      }
    }, [permissions])

  const hasKnownProject = Boolean(projectId)

  return useMemo(() => {
    // When the prompt's project is known, skip project-scoped rows from useAllPermissions
    // (same- and other-project rows); project scope is decided by `can_i`, system rows still apply.
    const canSubmit = hasKnownProject
      ? canSubmitGlobalQuery.allowed || canSubmitProjectQuery.allowed || canSubmitSystemFromAllPerms
      : canSubmitGlobalQuery.allowed || canSubmitProjectQuery.allowed || canSubmitAnyProject

    const canRead = hasKnownProject
      ? canReadGlobalQuery.allowed || canReadProjectQuery.allowed || canReadSystemFromAllPerms
      : canReadGlobalQuery.allowed || canReadProjectQuery.allowed || canReadAnyProject

    return {
      canRead,
      canSubmit,
      isChecking:
        canReadGlobalQuery.isChecking ||
        canReadProjectQuery.isChecking ||
        canSubmitGlobalQuery.isChecking ||
        canSubmitProjectQuery.isChecking ||
        isLoadingAllPermissions,
      isError:
        canReadGlobalQuery.isError ||
        canReadProjectQuery.isError ||
        canSubmitGlobalQuery.isError ||
        canSubmitProjectQuery.isError ||
        allPermissionsError != null,
      tooltips: {
        submit: permissionTooltip('submit this form', 'form_prompt:submit'),
      },
    }
  }, [
    canReadGlobalQuery.allowed,
    canReadGlobalQuery.isChecking,
    canReadGlobalQuery.isError,
    canReadProjectQuery.allowed,
    canReadProjectQuery.isChecking,
    canReadProjectQuery.isError,
    canSubmitGlobalQuery.allowed,
    canSubmitGlobalQuery.isChecking,
    canSubmitGlobalQuery.isError,
    canSubmitProjectQuery.allowed,
    canSubmitProjectQuery.isChecking,
    canSubmitProjectQuery.isError,
    canReadAnyProject,
    canSubmitAnyProject,
    canReadSystemFromAllPerms,
    canSubmitSystemFromAllPerms,
    hasKnownProject,
    isLoadingAllPermissions,
    allPermissionsError,
  ])
}

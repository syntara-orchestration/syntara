import { useMemo, useState } from 'react'

import { permissionTooltip } from '../../hooks/permissionUtils'
import { useCanI } from '../../hooks/useCanI'

export type BuilderPermissions = {
  canEdit: boolean
  canCreate: boolean
  canRun: boolean
  canDelete: boolean
  isLoading: boolean
  /**
   * True while can_i refetches for a new project scope after grants were already
   * resolved once. Editor stays editable on prior grants; Save should wait.
   */
  isCheckingProjectPermissions: boolean
  tooltips: {
    edit: string
    save: string
    publish: string
    unpublish: string
    run: string
    delete: string
    create: string
  }
}

type ResolvedCanI = {
  canCreate: boolean
  canUpdate: boolean
  canDelete: boolean
  canRun: boolean
}

/**
 * Aggregates permission checks for the workflow builder.
 *
 * For new workflows `canEdit` reflects `workflow:create`;
 * for existing workflows it reflects `workflow:update`.
 * All values default to `false` (safe-false) until the checks resolve,
 * so the builder starts in read-only mode until permissions confirm edit access.
 *
 * Pass `projectId` so project-scoped grants (`workflow:create:project`,
 * `workflow:update:project`, etc.) are evaluated via `resourceProject`.
 * For new workflows without a selected project yet, create uses
 * `checkAnyProject` so project-user/project-admin are not stuck read-only
 * before picking a project. Update/delete/run stay project-scoped only.
 *
 * After the first successful resolve, keep showing those grants while can_i
 * refetches for a new project scope — otherwise picking a project on a new
 * workflow flashes the whole builder back to read-only (safe-false) mid-edit.
 */
export function useBuilderPermissions(
  isNew: boolean,
  isBuiltin = false,
  projectId?: string | null
): BuilderPermissions {
  const createOptions = projectId ? { resourceProject: projectId } : { checkAnyProject: true as const }
  const scopedOptions = projectId ? { resourceProject: projectId } : undefined

  const { allowed: canCreate, isChecking: c1 } = useCanI('create', 'workflow', createOptions)
  const { allowed: canUpdate, isChecking: c2 } = useCanI('update', 'workflow', scopedOptions)
  const { allowed: canDelete, isChecking: c3 } = useCanI('delete', 'workflow', scopedOptions)
  const { allowed: canRun, isChecking: c4 } = useCanI('run', 'execution', scopedOptions)

  const isChecking = c1 || c2 || c3 || c4
  const [lastResolved, setLastResolved] = useState<ResolvedCanI | null>(null)
  if (!isChecking) {
    const next = { canCreate, canUpdate, canDelete, canRun }
    if (
      lastResolved?.canCreate !== next.canCreate ||
      lastResolved?.canUpdate !== next.canUpdate ||
      lastResolved?.canDelete !== next.canDelete ||
      lastResolved?.canRun !== next.canRun
    ) {
      setLastResolved(next)
    }
  }

  const effective = isChecking && lastResolved ? lastResolved : { canCreate, canUpdate, canDelete, canRun }
  // Initial load still reports loading; project-scope refetches do not.
  const isLoading = isChecking && lastResolved === null
  const isCheckingProjectPermissions = isChecking && lastResolved !== null

  return useMemo(() => {
    const rbacCanEdit = isNew ? effective.canCreate : effective.canUpdate
    const canEdit = isBuiltin ? false : rbacCanEdit
    const editTooltip = isNew
      ? permissionTooltip('create a workflow', 'workflow:create')
      : permissionTooltip('edit this workflow', 'workflow:update')
    const saveTooltip = isNew
      ? permissionTooltip('save a new workflow', 'workflow:create')
      : permissionTooltip('save changes to this workflow', 'workflow:update')

    return {
      canEdit,
      canCreate: isBuiltin ? false : effective.canCreate,
      canRun: effective.canRun,
      canDelete: isBuiltin ? false : effective.canDelete,
      isLoading,
      isCheckingProjectPermissions,
      tooltips: {
        edit: editTooltip,
        save: saveTooltip,
        publish: permissionTooltip('publish this workflow', 'workflow:update'),
        unpublish: permissionTooltip('unpublish this workflow', 'workflow:update'),
        run: permissionTooltip('run this workflow', 'execution:run'),
        delete: permissionTooltip('delete this workflow', 'workflow:delete'),
        create: permissionTooltip('duplicate this workflow', 'workflow:create'),
      },
    }
  }, [
    isNew,
    isBuiltin,
    effective.canCreate,
    effective.canUpdate,
    effective.canDelete,
    effective.canRun,
    isLoading,
    isCheckingProjectPermissions,
  ])
}

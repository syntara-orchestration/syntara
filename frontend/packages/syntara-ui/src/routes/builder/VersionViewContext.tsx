import { createContext, isValidElement, use, type ReactNode } from 'react'

import { StepTypesReadOnlyReason } from './BuilderReadOnlyBanner'

export const VersionViewContext = createContext(false)
export const StepFormReadOnlyContext = createContext<ReactNode>(false)
/**
 * True while the step header can't yet tell which action to offer: the builder's permission checks
 * are still running, or a previous version is selected but its steps are not on the canvas yet.
 */
export const StepActionsPendingContext = createContext(false)

export function useIsVersionView(): boolean {
  return use(VersionViewContext)
}

export function useIsStepActionsPending(): boolean {
  return use(StepActionsPendingContext)
}

export function useIsStepFormReadOnly(): boolean {
  return useIsVersionView() || Boolean(use(StepFormReadOnlyContext))
}

export function useStepFormReadOnlyReason(readOnly?: boolean): ReactNode {
  const reason = use(StepFormReadOnlyContext)
  if (useIsVersionView()) return 'You are viewing a previous version. Return to the editor to make changes.'
  if (!readOnly) return null
  return typeof reason === 'string' || isValidElement(reason)
    ? reason
    : 'You do not have permission to edit this workflow.'
}

/** Why the step editor's fields are locked, or false when the workflow can be edited. */
export function getStepFormReadOnlyReason(options: {
  canEdit: boolean
  isBuiltin: boolean
  hasBlockedStepTypes: boolean
  isProjectScoped?: boolean
  editTooltip: string
}): ReactNode {
  if (options.canEdit) return false
  if (options.isBuiltin || !options.hasBlockedStepTypes) return options.editTooltip
  return <StepTypesReadOnlyReason isProjectScoped={options.isProjectScoped} />
}

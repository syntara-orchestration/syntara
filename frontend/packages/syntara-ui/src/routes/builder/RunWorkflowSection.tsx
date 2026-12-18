import { Button, Dropdown, Icon, MenuToggle, type MenuToggleElement } from '@patternfly/react-core'
import { RhUiPlayIcon } from '@patternfly/react-icons'
import { useCallback, useState, type Dispatch, type ReactElement, type Ref } from 'react'

import { DisabledWithTooltip } from '../../components/DisabledWithTooltip'
import { RunWorkflowTriggerDropdownList } from '../workflows/RunWorkflowTriggerDropdownList'

import type { BuilderAction } from './builderReducer'
import styles from './RunWorkflowSection.module.css'
import type { BuilderPermissions } from './useBuilderPermissions'
import { workflowVerificationBlockedTooltip } from './workflowVerificationBlockedTooltip'

type RunMenuToggleProps = Readonly<{
  toggleRef: Ref<MenuToggleElement>
  isExpanded: boolean
  isRunDisabled: boolean
  onClick: (() => void) | undefined
  keepFocusableWhenDisabled?: boolean
}>

function RunMenuToggle({
  toggleRef,
  isExpanded,
  isRunDisabled,
  onClick,
  keepFocusableWhenDisabled = false,
}: RunMenuToggleProps) {
  const useNativeDisabled = isRunDisabled && !keepFocusableWhenDisabled
  const showDisabledVisual = isRunDisabled && keepFocusableWhenDisabled
  return (
    <MenuToggle
      ref={toggleRef}
      variant="plainText"
      onClick={onClick}
      isExpanded={isExpanded}
      isDisabled={useNativeDisabled}
      aria-disabled={keepFocusableWhenDisabled && isRunDisabled ? true : undefined}
      aria-label="Run workflow"
      className={showDisabledVisual ? styles.runActionDisabled : undefined}
      icon={
        <Icon isInline>
          <RhUiPlayIcon />
        </Icon>
      }
    >
      Run
    </MenuToggle>
  )
}

export type RunWorkflowSectionProps = Readonly<{
  triggers?: { id: string; name?: string }[]
  isSaved: boolean
  validationErrorCount: number
  /** Blocking errors from the builder banner when store count is stale. */
  bannerBlockingValidationErrorCount?: number
  dispatch: Dispatch<BuilderAction>
  builderPermissions: BuilderPermissions
  isStepEditorOpen?: boolean
}>

const NO_TRIGGERS_TOOLTIP = 'At least one trigger step needs to be placed on the canvas for this workflow to run'
const SAVE_FIRST_TOOLTIP = 'Save workflow before running'
const NODE_EDITOR_TOOLTIP = 'Finish editing the current step before running'

function wrapRunControlWithDisabledTooltip(
  isRunDisabled: boolean,
  tooltipContent: string,
  control: ReactElement
): ReactElement {
  if (!isRunDisabled || !tooltipContent) {
    return control
  }

  return (
    <DisabledWithTooltip isDisabled content={tooltipContent} position="bottom">
      {control}
    </DisabledWithTooltip>
  )
}

/** MenuToggle uses native disabled; use aria-disabled when the tooltip must stay keyboard reachable. */
function wrapMenuToggleWithTooltip(isRunDisabled: boolean, tooltipContent: string, toggle: ReactElement): ReactElement {
  if (!isRunDisabled || !tooltipContent) {
    return toggle
  }

  return (
    <DisabledWithTooltip isDisabled content={tooltipContent} position="bottom">
      {toggle}
    </DisabledWithTooltip>
  )
}

function resolveRunTooltipContent(options: {
  canRun: boolean
  runTooltip: string
  isStepEditorOpen: boolean
  isSaved: boolean
  hasTriggers: boolean
  readOnly: boolean
  hasValidationErrors: boolean
  effectiveValidationErrorCount: number
}): string {
  if (!options.canRun) return options.runTooltip
  if (options.isStepEditorOpen) return NODE_EDITOR_TOOLTIP
  if (!options.isSaved) return SAVE_FIRST_TOOLTIP
  if (!options.hasTriggers) return options.readOnly ? 'No saved trigger is available.' : NO_TRIGGERS_TOOLTIP
  if (options.hasValidationErrors)
    return workflowVerificationBlockedTooltip('running', options.effectiveValidationErrorCount)
  return ''
}

export function RunWorkflowSection({
  triggers,
  isSaved,
  validationErrorCount,
  bannerBlockingValidationErrorCount = 0,
  dispatch,
  builderPermissions,
  isStepEditorOpen,
}: RunWorkflowSectionProps) {
  const [isRunDropdownOpen, setIsRunDropdownOpen] = useState(false)
  const firstTrigger = triggers?.[0]
  const hasTriggers = firstTrigger !== undefined
  const hasMultipleTriggers = (triggers?.length ?? 0) > 1
  const readOnly = !builderPermissions.canEdit
  const effectiveValidationErrorCount = Math.max(validationErrorCount, bannerBlockingValidationErrorCount)
  const hasValidationErrors = !readOnly && effectiveValidationErrorCount > 0
  const openRunDialog = (triggerId: string) => {
    dispatch({ type: 'OPEN_RUN_DIALOG', payload: { triggerId, readOnly } })
  }

  const isRunDisabled =
    !builderPermissions.canRun || !!isStepEditorOpen || !hasTriggers || !isSaved || hasValidationErrors

  const runTooltipContent = resolveRunTooltipContent({
    canRun: builderPermissions.canRun,
    runTooltip: builderPermissions.tooltips.run ?? '',
    isStepEditorOpen: !!isStepEditorOpen,
    isSaved: isSaved === true,
    hasTriggers,
    readOnly,
    hasValidationErrors,
    effectiveValidationErrorCount,
  })

  const renderRunToggle = useCallback(
    (toggleRef: Ref<MenuToggleElement>) => {
      const toggle = (
        <RunMenuToggle
          toggleRef={toggleRef}
          isExpanded={isRunDropdownOpen}
          isRunDisabled={isRunDisabled}
          keepFocusableWhenDisabled={isRunDisabled && Boolean(runTooltipContent)}
          onClick={!isRunDisabled ? () => setIsRunDropdownOpen((prev) => !prev) : undefined}
        />
      )
      return wrapMenuToggleWithTooltip(isRunDisabled, runTooltipContent, toggle)
    },
    [isRunDropdownOpen, isRunDisabled, runTooltipContent]
  )

  if (hasMultipleTriggers) {
    return (
      <Dropdown
        isOpen={isRunDropdownOpen}
        onOpenChange={setIsRunDropdownOpen}
        toggle={renderRunToggle}
        popperProps={{ position: 'left' }}
      >
        <RunWorkflowTriggerDropdownList
          options={(triggers ?? []).map((trigger, index) => ({
            id: trigger.id,
            label: trigger.name ?? `Trigger ${index + 1}`,
          }))}
          onSelect={(option) => {
            if (isRunDisabled) return
            openRunDialog(option.id)
            setIsRunDropdownOpen(false)
          }}
        />
      </Dropdown>
    )
  }

  const runButton = (
    <Button
      variant="plain"
      isAriaDisabled={isRunDisabled}
      className={isRunDisabled ? styles.runActionDisabled : undefined}
      onClick={!isRunDisabled && firstTrigger ? () => openRunDialog(firstTrigger.id) : undefined}
      icon={
        <Icon isInline>
          <RhUiPlayIcon />
        </Icon>
      }
      iconPosition="start"
    >
      Run
    </Button>
  )

  return wrapRunControlWithDisabledTooltip(isRunDisabled, runTooltipContent, runButton)
}

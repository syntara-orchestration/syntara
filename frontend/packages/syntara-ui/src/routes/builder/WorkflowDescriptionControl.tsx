import { Button, Popover, Tooltip, type ButtonProps } from '@patternfly/react-core'
import { RhUiInformationIcon } from '@patternfly/react-icons'

import { useWorkflowDescriptionPopover } from './useWorkflowDescriptionPopover'

export type WorkflowDescriptionControlProps = Readonly<{
  description: string
  canEdit: boolean
  controlSize?: ButtonProps['size']
  builderDocLink?: string
  onSaveDescription: (description: string) => void
  /**
   * Reports an un-Applied popover draft so version-switch / save can treat it as
   * unsaved work. `null` means there is no pending draft.
   */
  onPendingDescriptionChange?: (pendingDescription: string | null) => void
  /** Increment to force-discard any in-progress draft (e.g. view version without saving). */
  pendingDescriptionResetKey?: number
}>

export function WorkflowDescriptionControl({
  description,
  canEdit,
  controlSize,
  builderDocLink,
  onSaveDescription,
  onPendingDescriptionChange,
  pendingDescriptionResetKey = 0,
}: WorkflowDescriptionControlProps) {
  const {
    triggerRef,
    isPopoverOpen,
    handleShouldOpen,
    handleShouldClose,
    handlePopoverHidden,
    bodyContent,
    isEditMode,
    editPopoverWidth,
  } = useWorkflowDescriptionPopover({
    description,
    canEdit,
    builderDocLink,
    onSaveDescription,
    onPendingDescriptionChange,
    pendingDescriptionResetKey,
  })

  return (
    <>
      <Popover
        isVisible={isPopoverOpen}
        shouldOpen={handleShouldOpen}
        shouldClose={handleShouldClose}
        headerContent="Workflow description"
        bodyContent={bodyContent}
        triggerAction="click"
        showClose
        aria-label="Workflow description"
        onHidden={handlePopoverHidden}
        minWidth={isEditMode ? editPopoverWidth : undefined}
        maxWidth={isEditMode ? editPopoverWidth : undefined}
      >
        <Button
          ref={triggerRef}
          variant="plain"
          size={controlSize}
          icon={<RhUiInformationIcon />}
          aria-label="View workflow description"
          aria-expanded={isPopoverOpen}
        />
      </Popover>
      {/* Sibling triggerRef + mouseenter only — wrap breaks click; focus-after-close must not show tip. */}
      <Tooltip
        content="View or edit workflow description"
        position="bottom"
        trigger="mouseenter"
        triggerRef={triggerRef}
        isVisible={isPopoverOpen ? false : undefined}
      />
    </>
  )
}

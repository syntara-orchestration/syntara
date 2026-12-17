import { Button, Flex, FlexItem } from '@patternfly/react-core'
import { RhUiExternalLinkIcon } from '@patternfly/react-icons'
import type { ReactNode } from 'react'

function DocumentationButton({ href }: Readonly<{ href: string }>) {
  return (
    <Button
      variant="link"
      icon={<RhUiExternalLinkIcon />}
      iconPosition="end"
      component="a"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Documentation (opens in a new tab)"
    >
      Documentation
    </Button>
  )
}

export type StepEditorToolbarProps = Readonly<{
  closeAriaLabel: string
  docLink?: string
  formId?: string
  headerActions?: ReactNode
  isStepEditorQolEnabled: boolean
  mode: 'add' | 'edit'
  onClose?: () => void
  readOnly?: boolean
  showClose: boolean
}>

export function StepEditorToolbar({
  closeAriaLabel,
  docLink,
  formId,
  headerActions,
  isStepEditorQolEnabled,
  mode,
  onClose,
  readOnly,
  showClose,
}: StepEditorToolbarProps) {
  const showHeaderActions = Boolean(headerActions) && (!readOnly || isStepEditorQolEnabled)
  const handleUpdateClick = () => {
    if (formId) {
      const element = document.getElementById(formId)
      if (element instanceof HTMLFormElement) {
        element.requestSubmit()
        return
      }
    }
    onClose?.()
  }

  return (
    <Flex
      justifyContent={{ default: 'justifyContentFlexEnd' }}
      alignItems={{ default: 'alignItemsCenter' }}
      gap={{ default: 'gapSm' }}
    >
      {docLink ? (
        <FlexItem>
          <DocumentationButton href={docLink} />
        </FlexItem>
      ) : null}
      {showHeaderActions ? <FlexItem data-testid="step-editor-header-actions">{headerActions}</FlexItem> : null}
      {showClose && (
        <>
          <FlexItem>
            <Button
              variant={readOnly ? 'secondary' : 'link'}
              size={readOnly ? 'sm' : undefined}
              onClick={() => {
                onClose?.()
              }}
              aria-label={closeAriaLabel}
              type="button"
            >
              {readOnly ? 'Close' : 'Cancel'}
            </Button>
          </FlexItem>
          {!readOnly && (
            <FlexItem>
              <Button variant="secondary" size="sm" onClick={handleUpdateClick} type="button">
                {mode === 'add' ? 'Create' : 'Update'}
              </Button>
            </FlexItem>
          )}
        </>
      )}
    </Flex>
  )
}

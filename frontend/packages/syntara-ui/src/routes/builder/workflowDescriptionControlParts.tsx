import {
  Button,
  Content,
  ContentVariants,
  Flex,
  FlexItem,
  HelperText,
  HelperTextItem,
  Stack,
  StackItem,
  TextArea,
} from '@patternfly/react-core'
import type { RefObject } from 'react'
import { Controller, type Control, type FieldError } from 'react-hook-form'

import { DocumentationLinkButton } from '../../components/DocumentationLinkButton'

import styles from './WorkflowDescriptionControl.module.css'
import { WORKFLOW_DESCRIPTION_MAX_LENGTH, type WorkflowDescriptionFormData } from './workflowDescriptionSchema'

export function DescriptionViewBody({
  displayDescription,
  canEdit,
  builderDocLink,
  editLinkRef,
  onEdit,
}: Readonly<{
  displayDescription: string
  canEdit: boolean
  builderDocLink?: string
  editLinkRef: RefObject<HTMLButtonElement | null>
  onEdit: () => void
}>) {
  const showViewActions = canEdit || builderDocLink !== undefined
  return (
    <>
      <Content component={ContentVariants.p}>{displayDescription}</Content>
      {showViewActions ? (
        <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }} flexWrap={{ default: 'wrap' }}>
          {canEdit ? (
            <FlexItem>
              <Button ref={editLinkRef} variant="link" isInline onClick={onEdit}>
                Edit description
              </Button>
            </FlexItem>
          ) : null}
          {builderDocLink !== undefined ? (
            <FlexItem>
              <DocumentationLinkButton href={builderDocLink} isInline />
            </FlexItem>
          ) : null}
        </Flex>
      ) : null}
    </>
  )
}

export function DescriptionEditBody({
  control,
  descriptionFieldId,
  descriptionFieldRef,
  descriptionInputRef,
  descriptionError,
  onEscape,
  onApply,
  onCancel,
  onDraftChange,
}: Readonly<{
  control: Control<WorkflowDescriptionFormData>
  descriptionFieldId: string
  descriptionFieldRef: RefObject<HTMLDivElement | null>
  descriptionInputRef: RefObject<HTMLTextAreaElement | null>
  descriptionError: FieldError | undefined
  onEscape: () => void
  onApply: () => void
  onCancel: () => void
  onDraftChange: (value: string) => void
}>) {
  return (
    <Stack hasGutter className={styles.editBody}>
      <StackItem className={styles.descriptionField}>
        <div ref={descriptionFieldRef}>
          <Controller
            name="description"
            control={control}
            render={({ field }) => (
              <TextArea
                {...field}
                id={descriptionFieldId}
                ref={(element) => {
                  field.ref(element)
                  descriptionInputRef.current = element
                }}
                placeholder="Enter description"
                rows={3}
                resizeOrientation="both"
                maxLength={WORKFLOW_DESCRIPTION_MAX_LENGTH}
                aria-label="Description"
                validated={descriptionError ? 'error' : 'default'}
                onChange={(_event, value) => {
                  field.onChange(value)
                  onDraftChange(value)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    onEscape()
                  }
                }}
              />
            )}
          />
        </div>
        <HelperText>
          <HelperTextItem variant={descriptionError ? 'error' : 'default'}>
            {descriptionError?.message ?? 'Save the workflow to keep this change.'}
          </HelperTextItem>
        </HelperText>
      </StackItem>
      <StackItem className={styles.editActions}>
        <Flex
          className={styles.editActionsRow}
          alignItems={{ default: 'alignItemsCenter' }}
          gap={{ default: 'gapMd' }}
          flexWrap={{ default: 'nowrap' }}
        >
          <FlexItem flex={{ default: 'flexNone' }}>
            <Button variant="primary" onClick={onApply}>
              Apply
            </Button>
          </FlexItem>
          <FlexItem flex={{ default: 'flexNone' }}>
            <Button variant="link" onClick={onCancel}>
              Cancel
            </Button>
          </FlexItem>
        </Flex>
      </StackItem>
    </Stack>
  )
}

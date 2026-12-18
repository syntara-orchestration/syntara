import { Button, TextInput, Title, TitleSizes, Tooltip } from '@patternfly/react-core'
import { useCallback, useRef, useState, type ReactElement } from 'react'
import { useController, type Control, type FieldPath, type FieldValues } from 'react-hook-form'

import styles from './StepEditorInlineTitleField.module.css'
import { buildStepEditorInlineTitleEditAriaLabel } from './stepEditorInlineTitleA11y'

function readNameFieldValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

type StepEditorInlineTitleFieldProps<T extends FieldValues & { name?: string }> = {
  control?: Control<T>
  fieldId: string
  placeholder?: string
  ariaLabel?: string
}

export function StepEditorInlineTitleField<T extends FieldValues & { name?: string }>({
  control,
  fieldId,
  placeholder = 'Enter activity name',
  ariaLabel,
}: StepEditorInlineTitleFieldProps<T>) {
  const { field } = useController({
    control,
    name: 'name' as FieldPath<T>,
  })
  const [isEditing, setIsEditing] = useState(false)
  const [valueAtEditStart, setValueAtEditStart] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const label = ariaLabel ?? 'Name'

  const rawValue = readNameFieldValue(field.value)
  const displayText = rawValue.trim() || placeholder

  const focusButton = useCallback(() => {
    requestAnimationFrame(() => buttonRef.current?.focus())
  }, [])

  const startEditing = useCallback(() => {
    setValueAtEditStart(rawValue)
    setIsEditing(true)
    requestAnimationFrame(() => inputRef.current?.select())
  }, [rawValue])

  const finishEditing = useCallback(
    (restoreFocusToButton: boolean) => {
      setIsEditing(false)
      if (restoreFocusToButton) {
        focusButton()
      }
    },
    [focusButton]
  )

  const confirmEdit = useCallback(
    (restoreFocusToButton = false) => {
      finishEditing(restoreFocusToButton)
    },
    [finishEditing]
  )

  const discardEdit = useCallback(() => {
    field.onChange(valueAtEditStart)
    finishEditing(true)
  }, [field, finishEditing, valueAtEditStart])

  if (isEditing) {
    return (
      <TextInput
        ref={inputRef}
        id={fieldId}
        value={rawValue}
        onChange={(_event, value) => field.onChange(value)}
        onBlur={() => confirmEdit(false)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            confirmEdit(true)
          }
          if (event.key === 'Escape') {
            event.preventDefault()
            discardEdit()
          }
        }}
        aria-label={label}
        className={styles.editInput}
      />
    )
  }

  const title = (
    <Title headingLevel="h2" size={TitleSizes.md} className={styles.titleText}>
      {displayText}
    </Title>
  )

  const button = (
    <Button
      ref={buttonRef}
      type="button"
      variant="plain"
      className={styles.titleButton}
      onClick={startEditing}
      aria-label={buildStepEditorInlineTitleEditAriaLabel(rawValue)}
    >
      <span className={styles.titleClamp}>{title}</span>
    </Button>
  )

  if (rawValue.trim().length > 0) {
    return (
      <Tooltip content={rawValue.trim()} trigger={['mouseenter', 'focus']} entryDelay={300}>
        {button as ReactElement}
      </Tooltip>
    )
  }

  return button
}

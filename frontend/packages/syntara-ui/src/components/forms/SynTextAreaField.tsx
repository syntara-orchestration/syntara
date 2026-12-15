import { TextArea } from '@patternfly/react-core'
import type { ReactElement } from 'react'
import type { Control, FieldPath, FieldValues } from 'react-hook-form'

import { SynFormField } from './SynFormField'

export type SynTextAreaFieldProps<
  TFieldValues extends FieldValues = FieldValues,
  TName extends FieldPath<TFieldValues> = FieldPath<TFieldValues>,
> = {
  /** RHF field name — must match a key in the form schema. */
  name: TName
  /**
   * RHF `control` object from `useForm` or `useSynForm`. When omitted the
   * field reads from the nearest `FormProvider` context.
   */
  control?: Control<TFieldValues>
  /** Label text rendered above the textarea. */
  label: string
  /**
   * HTML `id` used as `FormGroup.fieldId` and on the `TextArea`.
   * Defaults to the `name` prop.
   */
  fieldId?: string
  /** Marks the field as required with a visual indicator. */
  isRequired?: boolean
  /**
   * Popover content shown next to the label via PatternFly `FormGroup.labelHelp`.
   * Must be a `ReactElement` — PF6 does not accept plain nodes.
   */
  labelHelp?: ReactElement
  /**
   * Static helper text shown below the textarea when there is no validation error.
   * Replaced by the error message when a validation error is present.
   */
  hint?: string
  /** Placeholder text shown inside the textarea when empty. */
  placeholder?: string
  /** Number of visible text rows. */
  rows?: number
  /** Controls which directions the textarea can be resized. Passed to PatternFly `TextArea`. */
  resizeOrientation?: 'vertical' | 'horizontal' | 'both' | 'none'
  /** Maximum number of characters the user may enter. */
  maxLength?: number
  /** Disables the textarea. */
  isDisabled?: boolean
  /** Accessible name when the visible `FormGroup` label is not exposed to assistive tech. */
  ariaLabel?: string
  /** Called after the field value changes (user input). */
  onValueChange?: () => void
  /** Applied to the PatternFly `TextArea` root (the resizable form-control wrapper in PF6). */
  className?: string
}

/**
 * A multi-line text area bound to a react-hook-form field.
 *
 * Combines `SynFormField` + PatternFly `TextArea` with all RHF bindings
 * (`value`, `onChange`, `onBlur`, `name`, `validated`) pre-wired.
 *
 * @example
 * ```tsx
 * <SynTextAreaField
 *   name="description"
 *   control={control}
 *   label="Description"
 *   placeholder="Enter description"
 *   rows={3}
 * />
 * ```
 */
export function SynTextAreaField<
  TFieldValues extends FieldValues = FieldValues,
  TName extends FieldPath<TFieldValues> = FieldPath<TFieldValues>,
>({
  name,
  control,
  label,
  fieldId,
  isRequired,
  labelHelp,
  hint,
  placeholder,
  rows,
  resizeOrientation,
  maxLength,
  isDisabled,
  ariaLabel,
  onValueChange,
  className,
}: Readonly<SynTextAreaFieldProps<TFieldValues, TName>>) {
  const resolvedFieldId = fieldId ?? name

  return (
    <SynFormField
      name={name}
      control={control}
      label={label}
      fieldId={resolvedFieldId}
      isRequired={isRequired}
      labelHelp={labelHelp}
      hint={hint}
    >
      {({ field, fieldState, describedBy }) => (
        <TextArea
          className={className}
          id={resolvedFieldId}
          placeholder={placeholder}
          validated={fieldState.error ? 'error' : 'default'}
          value={field.value ?? ''}
          onChange={(_event, value) => {
            field.onChange(value)
            onValueChange?.()
          }}
          onBlur={field.onBlur}
          name={field.name}
          rows={rows}
          resizeOrientation={resizeOrientation}
          maxLength={maxLength}
          isDisabled={isDisabled}
          aria-label={ariaLabel}
          aria-describedby={describedBy}
          aria-required={isRequired ? true : undefined}
        />
      )}
    </SynFormField>
  )
}

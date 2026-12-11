import {
  FormGroup,
  FormHelperText,
  HelperText,
  HelperTextItem,
  MenuToggle,
  type MenuToggleElement,
  SelectList,
  SelectOption,
} from '@patternfly/react-core'
import { RhUiErrorIcon } from '@patternfly/react-icons'
import type { FormDefinition } from '@syntara/contracts'
import { useState } from 'react'
import type { MouseEvent, Ref } from 'react'
import { useController, useFormContext, useWatch } from 'react-hook-form'

import {
  coerceDateValueShape,
  DATE_COMPONENT_NAMES,
  dateIncludesFromField,
  isUnsupportedRfc3339DateFieldCombination,
  normalizeDateDefaultForIncludes,
  type DateComponentName,
} from '../../../forms/dateFieldUtils'
import { DATE_FIELD_RFC3339_COMBINATION_MESSAGE } from '../../../forms/dateFieldValidationMessages'
import { formDefinitionInlineFieldMessage } from '../../../forms/formDefinitionValidationMessage'
import { FormFieldTypeEnum } from '../../../forms/formFieldTypeEnum'
import { SynSelect } from '../../SynSelect'

import styles from './formFieldBuilder.module.css'
import { useFormFieldBuilderCommit } from './formFieldBuilderCommitContext'
import { useFormFieldBuilderDraftMode } from './formFieldBuilderDraftModeContext'
import { formFieldBuilderLabelHelp } from './formFieldBuilderFieldHelp'

type FormFieldBuilderDateShowInFormSectionProps = Readonly<{
  index: number
  idPrefix: string
  isDisabled?: boolean
}>

const SHOW_IN_FORM_LABEL = 'Show in form'
const SHOW_IN_FORM_PLACEHOLDER = 'Select date components'

const DATE_FIELD_MODE_OPTIONS = [
  {
    value: 'date',
    label: 'Date',
    includes: { date: true, time: false, timezone: false },
  },
  {
    value: 'time-timezone',
    label: 'Time and timezone',
    includes: { date: false, time: true, timezone: true },
  },
  {
    value: 'date-time-timezone',
    label: 'Date, time, and timezone',
    includes: { date: true, time: true, timezone: true },
  },
] as const satisfies ReadonlyArray<{
  value: string
  label: string
  includes: Record<DateComponentName, boolean>
}>
type DateFieldMode = (typeof DATE_FIELD_MODE_OPTIONS)[number]['value']

function resolvedFieldMessage(error: { message?: unknown } | undefined): string | undefined {
  return typeof error?.message === 'string' && error.message.length > 0 ? error.message : undefined
}

function getDateFieldMode(includes: Record<DateComponentName, boolean>): DateFieldMode | undefined {
  return DATE_FIELD_MODE_OPTIONS.find((option) =>
    DATE_COMPONENT_NAMES.every((name) => option.includes[name] === includes[name])
  )?.value
}

type DateFieldModeToggleProps = Readonly<{
  toggleRef: Ref<MenuToggleElement>
  id: string
  isOpen: boolean
  isDisabled?: boolean
  label: string
  isInvalid: boolean
  describedBy?: string
  labelledBy: string
  onToggle: () => void
}>

function DateFieldModeToggle({
  toggleRef,
  id,
  isOpen,
  isDisabled,
  label,
  isInvalid,
  describedBy,
  labelledBy,
  onToggle,
}: DateFieldModeToggleProps) {
  return (
    <MenuToggle
      ref={toggleRef}
      id={id}
      onClick={onToggle}
      isExpanded={isOpen}
      isDisabled={isDisabled}
      isFullWidth
      status={isInvalid ? 'danger' : undefined}
      aria-labelledby={`${labelledBy} ${id}-value`}
      aria-describedby={describedBy}
      aria-invalid={isInvalid || undefined}
    >
      <span id={`${id}-value`}>{label}</span>
    </MenuToggle>
  )
}

export function FormFieldBuilderDateShowInFormSection({
  index,
  idPrefix,
  isDisabled,
}: FormFieldBuilderDateShowInFormSectionProps) {
  const commit = useFormFieldBuilderCommit()
  const isDraftBuilder = useFormFieldBuilderDraftMode()
  const { control, getValues, setValue } = useFormContext<FormDefinition>()
  const [isOpen, setIsOpen] = useState(false)
  const {
    fieldState: { error: includeTimeFieldError },
  } = useController({
    control,
    name: `fields.${index}.include_time`,
  })
  const {
    fieldState: { error: includeDateFieldError },
  } = useController({
    control,
    name: `fields.${index}.include_date`,
  })
  const field = useWatch({ control, name: `fields.${index}` })

  if (field?.type !== FormFieldTypeEnum.DATE) {
    return null
  }

  const includes = dateIncludesFromField(field)
  const unsupportedCombination = isUnsupportedRfc3339DateFieldCombination(field)
  const selectedMode = getDateFieldMode(includes)
  const resolvedIncludeTimeMessage = resolvedFieldMessage(includeTimeFieldError)
  const resolvedIncludeDateMessage = resolvedFieldMessage(includeDateFieldError)
  const resolvedServerMessageRaw = resolvedIncludeTimeMessage ?? resolvedIncludeDateMessage
  const resolvedServerMessage =
    resolvedServerMessageRaw != null ? formDefinitionInlineFieldMessage(resolvedServerMessageRaw) : undefined

  const showCombinationError = resolvedServerMessage != null || (!isDraftBuilder && unsupportedCombination)

  const combinationErrorMessage =
    resolvedServerMessage ?? (unsupportedCombination ? DATE_FIELD_RFC3339_COMBINATION_MESSAGE : undefined)

  const showInFormFieldId = `${idPrefix}-show-in-form`
  const showInFormGroupLabelId = `${showInFormFieldId}-label`
  const showInFormErrorId = `${showInFormFieldId}-error`
  const showInFormHelp = formFieldBuilderLabelHelp('dateShowInForm', SHOW_IN_FORM_LABEL)

  const applyIncludes = (next: Record<DateComponentName, boolean>) => {
    // Do not run the zod resolver on each selection — incomplete date combinations are allowed
    // in the builder and are enforced on canvas validation / run / publish instead.
    setValue(`fields.${index}.include_date`, next.date, { shouldValidate: false, shouldDirty: true })
    setValue(`fields.${index}.include_time`, next.time, { shouldValidate: false, shouldDirty: true })
    setValue(`fields.${index}.include_timezone`, next.timezone, { shouldValidate: false, shouldDirty: true })

    const normalized = normalizeDateDefaultForIncludes(coerceDateValueShape(getValues(`fields.${index}.default`)), next)
    setValue(`fields.${index}.default`, normalized, { shouldValidate: false, shouldDirty: true })
    commit()
  }

  const handleSelect = (_event: MouseEvent | undefined, selected: string | number | undefined) => {
    const option = DATE_FIELD_MODE_OPTIONS.find((candidate) => candidate.value === selected)
    if (option) {
      applyIncludes(option.includes)
    }
    setIsOpen(false)
  }

  const handleToggle = () => setIsOpen((open) => !open)
  const selectedLabel = DATE_FIELD_MODE_OPTIONS.find((option) => option.value === selectedMode)?.label
  const renderToggle = (toggleRef: Ref<MenuToggleElement>) => (
    <DateFieldModeToggle
      toggleRef={toggleRef}
      id={showInFormFieldId}
      isOpen={isOpen}
      isDisabled={isDisabled}
      label={selectedLabel ?? SHOW_IN_FORM_PLACEHOLDER}
      isInvalid={showCombinationError}
      describedBy={showCombinationError ? showInFormErrorId : undefined}
      labelledBy={showInFormGroupLabelId}
      onToggle={handleToggle}
    />
  )

  return (
    <FormGroup
      label={<span id={showInFormGroupLabelId}>{SHOW_IN_FORM_LABEL}</span>}
      fieldId={showInFormFieldId}
      labelHelp={showInFormHelp}
      isRequired
      className={showCombinationError ? styles.formGroupLabelError : undefined}
    >
      <SynSelect
        id={`${showInFormFieldId}-select`}
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        selected={selectedMode}
        onSelect={handleSelect}
        toggle={renderToggle}
        shouldFocusToggleOnSelect
      >
        <SelectList aria-label={`${SHOW_IN_FORM_LABEL} options`}>
          {DATE_FIELD_MODE_OPTIONS.map((option) => (
            <SelectOption key={option.value} value={option.value} isSelected={option.value === selectedMode}>
              {option.label}
            </SelectOption>
          ))}
        </SelectList>
      </SynSelect>
      {showCombinationError ? (
        <FormHelperText>
          <HelperText isLiveRegion>
            <HelperTextItem id={showInFormErrorId} icon={<RhUiErrorIcon />} variant="error">
              {combinationErrorMessage}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      ) : null}
    </FormGroup>
  )
}

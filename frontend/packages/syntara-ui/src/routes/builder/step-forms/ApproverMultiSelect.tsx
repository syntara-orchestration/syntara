/**
 * Generic multi-select component for approvers (users or groups) with typeahead filtering
 */

import {
  FormHelperText,
  HelperText,
  HelperTextItem,
  LabelGroup,
  MenuToggle,
  SelectList,
  SelectOption,
  TextInputGroup,
  TextInputGroupMain,
  TextInputGroupUtilities,
  Tooltip,
} from '@patternfly/react-core'
import { RhUiCloseIcon, RhUiErrorIcon, RhUiWarningIcon } from '@patternfly/react-icons'
import { useCallback, useId, useMemo, useRef, useState } from 'react'

import { SynLabel } from '../../../components/labels/SynLabel'
import { SynButton } from '../../../components/SynButton'
import { SynSelect } from '../../../components/SynSelect'

import {
  getResponderIssueSuffix,
  getResponderIssueTooltip,
  getResponderRemoveAriaLabel,
} from './formPromptResponderConstants'
import type { ResponderIssue } from './formPromptResponderStatus'

// Generic item type for multi-select
export type SelectableItem = {
  id: string
  [key: string]: unknown
}

type SelectedChip = Readonly<{ key: string; label: string; value: string }>

function renderSelectedChip(
  chip: SelectedChip,
  issue: ResponderIssue | undefined,
  onClose: (event: React.MouseEvent) => void
) {
  const removeButtonLabel = issue ? getResponderRemoveAriaLabel(chip.label) : `Close ${chip.label}`
  return (
    <SynLabel
      key={chip.key}
      color={issue ? 'grey' : 'blue'}
      icon={issue ? <RhUiWarningIcon aria-hidden /> : undefined}
      onClose={onClose}
      closeBtn={
        <Tooltip
          content={issue ? getResponderIssueTooltip(issue) : ''}
          trigger={issue ? 'mouseenter focus' : 'manual'}
          isVisible={issue ? undefined : false}
        >
          <SynButton
            type="button"
            variant="plain"
            hasNoPadding
            onClick={onClose}
            aria-label={removeButtonLabel}
            icon={<RhUiCloseIcon />}
          />
        </Tooltip>
      }
    >
      {issue ? `${chip.label} ${getResponderIssueSuffix(issue)}` : chip.label}
    </SynLabel>
  )
}

type ApproverMultiSelectProps<T extends SelectableItem> = Readonly<{
  value: readonly string[]
  onChange: (value: string[]) => void
  items: readonly T[]
  isLoading: boolean
  validationError?: Readonly<{ message?: string }>
  getItemId: (item: T) => string
  getItemValue: (item: T) => string
  getItemLabel: (item: T) => string
  placeholderText: string
  emptyText: string
  loadingText: string
  helperText: string
  allowCustomValue?: boolean
  getValueIssue?: (value: string) => ResponderIssue | undefined
  statusHelperText?: string
  isStatusChecking?: boolean
}>

function StatusHelperText({ id, text }: Readonly<{ id: string; text: string }>) {
  return (
    <FormHelperText>
      <HelperText>
        <HelperTextItem id={id} role="note">
          {text}
        </HelperTextItem>
      </HelperText>
    </FormHelperText>
  )
}

function StatusAnnouncement({ text, isChecking }: Readonly<{ text?: string; isChecking: boolean }>) {
  const announcement = !isChecking && text ? `Responder status checked. ${text}` : ''

  return (
    <span className="pf-v6-u-screen-reader" role="status" aria-live="polite" aria-atomic="true">
      {announcement}
    </span>
  )
}

export function ApproverMultiSelect<T extends SelectableItem>({
  value,
  onChange,
  items,
  isLoading,
  validationError,
  getItemId,
  getItemValue,
  getItemLabel,
  placeholderText,
  emptyText,
  loadingText,
  helperText,
  allowCustomValue,
  getValueIssue,
  statusHelperText,
  isStatusChecking = false,
}: ApproverMultiSelectProps<T>) {
  const [isOpen, setIsOpen] = useState(false)
  const [filterValue, setFilterValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const statusHelperTextId = `${useId()}-status`
  const selectedValues = useMemo(() => value ?? [], [value])

  const handleSelect = useCallback(
    (_event: React.MouseEvent | undefined, selection: string | number | undefined) => {
      if (!selection) return
      const itemValue = String(selection)

      const newValues = selectedValues.includes(itemValue)
        ? selectedValues.filter((v) => v !== itemValue)
        : [...selectedValues, itemValue]

      onChange(newValues)
      setFilterValue('')
    },
    [selectedValues, onChange]
  )

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (!allowCustomValue) return
      if (e.key === 'Enter' && filterValue.trim()) {
        e.preventDefault()
        const customValue = filterValue.trim()
        if (!selectedValues.includes(customValue)) {
          onChange([...selectedValues, customValue])
          setFilterValue('')
        }
      }
    },
    [allowCustomValue, filterValue, selectedValues, onChange]
  )

  const clearAll = useCallback(() => {
    onChange([])
    setFilterValue('')
    inputRef.current?.focus()
  }, [onChange])

  // Filter items based on search input
  const filteredItems = useMemo(() => {
    if (!filterValue) return items
    const lowerFilter = filterValue.toLowerCase()
    return items.filter((item) => getItemLabel(item).toLowerCase().includes(lowerFilter))
  }, [items, filterValue, getItemLabel])

  // Reset filter when menu closes
  const handleOpenChange = useCallback((isOpen: boolean) => {
    setIsOpen(isOpen)
    if (!isOpen) {
      setFilterValue('')
    }
  }, [])

  const selectedChips = useMemo(
    () =>
      selectedValues.map((val) => {
        const item = items.find((i) => getItemValue(i) === val)
        if (item) {
          return { key: val, label: getItemLabel(item), value: getItemValue(item) }
        }
        return { key: val, label: val, value: val }
      }),
    [selectedValues, items, getItemValue, getItemLabel]
  )

  const handleRemoveSelection = useCallback(
    (valueToRemove: string) => {
      onChange(selectedValues.filter((v) => v !== valueToRemove))
    },
    [selectedValues, onChange]
  )

  const toggle = useCallback(
    (toggleRef: React.Ref<HTMLButtonElement>) => (
      <MenuToggle
        ref={toggleRef}
        variant="typeahead"
        onClick={() => setIsOpen((prev) => !prev)}
        isExpanded={isOpen}
        isFullWidth
        isDisabled={isLoading}
        status={validationError ? 'danger' : undefined}
      >
        <TextInputGroup isPlain isDisabled={isLoading}>
          <TextInputGroupMain
            value={filterValue}
            inputProps={statusHelperText ? { 'aria-describedby': statusHelperTextId } : undefined}
            onChange={(_event, val) => {
              setFilterValue(val)
              if (!isOpen) setIsOpen(true)
            }}
            onClick={() => {
              if (!isOpen) setIsOpen(true)
            }}
            onKeyDown={handleKeyDown}
            placeholder={selectedValues.length === 0 ? placeholderText : ''}
            autoComplete="off"
            innerRef={inputRef}
          >
            {selectedChips.length > 0 && (
              <LabelGroup numLabels={3}>
                {selectedChips.map((chip) => {
                  const issue = getValueIssue?.(chip.value)
                  const onClose = (event: React.MouseEvent) => {
                    event.stopPropagation()
                    handleRemoveSelection(chip.value)
                  }
                  return renderSelectedChip(chip, issue, onClose)
                })}
              </LabelGroup>
            )}
          </TextInputGroupMain>
          {selectedValues.length > 0 && (
            <TextInputGroupUtilities>
              <SynButton
                variant="plain"
                onClick={(e) => {
                  e.stopPropagation()
                  clearAll()
                }}
                aria-label="Clear all"
              >
                <RhUiCloseIcon />
              </SynButton>
            </TextInputGroupUtilities>
          )}
        </TextInputGroup>
      </MenuToggle>
    ),
    [
      isOpen,
      isLoading,
      selectedValues.length,
      placeholderText,
      filterValue,
      validationError,
      clearAll,
      handleKeyDown,
      selectedChips,
      handleRemoveSelection,
      getValueIssue,
      statusHelperText,
      statusHelperTextId,
    ]
  )

  return (
    <>
      <SynSelect
        isOpen={isOpen}
        selected={selectedValues}
        onSelect={handleSelect}
        onOpenChange={handleOpenChange}
        toggle={toggle}
        shouldFocusToggleOnSelect
      >
        <SelectList>
          {filteredItems.map((item) => (
            <SelectOption
              key={getItemId(item)}
              value={getItemValue(item)}
              hasCheckbox
              isSelected={selectedValues.includes(getItemValue(item))}
            >
              {getItemLabel(item)}
            </SelectOption>
          ))}
          {filteredItems.length === 0 && !isLoading && <SelectOption isDisabled>{emptyText}</SelectOption>}
          {isLoading && <SelectOption isDisabled>{loadingText}</SelectOption>}
        </SelectList>
      </SynSelect>

      {validationError && (
        <FormHelperText>
          <HelperText>
            <HelperTextItem icon={<RhUiErrorIcon />} variant="error">
              {validationError.message}
            </HelperTextItem>
          </HelperText>
        </FormHelperText>
      )}
      <FormHelperText>
        <HelperText>
          <HelperTextItem>{helperText}</HelperTextItem>
        </HelperText>
      </FormHelperText>
      {statusHelperText && <StatusHelperText id={statusHelperTextId} text={statusHelperText} />}
      <StatusAnnouncement text={statusHelperText} isChecking={isStatusChecking} />
    </>
  )
}

import {
  Button,
  Content,
  InputGroupItem,
  MenuToggle,
  type MenuToggleElement,
  Spinner,
  TextInputGroup,
  TextInputGroupMain,
  TextInputGroupUtilities,
  Tooltip,
} from '@patternfly/react-core'
import { RhUiCloseIcon } from '@patternfly/react-icons'
import type { Dispatch, MutableRefObject, ReactNode, Ref, RefObject, SetStateAction } from 'react'

import type { ProjectRead } from '../routes/access/types'

import {
  focusAdjacentTabStopSoon,
  focusOpenTypeaheadMenuOption,
  getProjectTogglePrefixLabelStyle,
  handleTypeaheadChange,
  PROJECT_SELECTOR_WIDTH,
  projectSelectorUx,
} from './projectSelectorUtils'
import { cancelProjectTypeaheadFocusLoop, projectTypeaheadInputRefCallback } from './projectTypeaheadFocus'

/**
 * Class matches `.pf-v6-c-input-group__text`; a string avoids importing `input-group.mjs` (pulls `.css`, breaks Vitest).
 */
const PROJECT_TOGGLE_PREFIX_TEXT_CLASS = 'pf-v6-c-input-group__text' as const

function renderInputUtilities(isOpen: boolean, filterValue: string, isFilterFetching: boolean, onClear: () => void) {
  // Only mount utilities when they have content so the typeahead input sits flush
  // against the MenuToggle caret (no reserved gap for a hidden clear control).
  if (!isOpen || (!isFilterFetching && !filterValue)) return null
  return (
    <TextInputGroupUtilities>
      {isFilterFetching && <Spinner size="sm" aria-label="Filtering projects" />}
      {filterValue ? (
        <Button variant="plain" aria-label="Clear filter" onClick={onClear} icon={<RhUiCloseIcon aria-hidden />} />
      ) : null}
    </TextInputGroupUtilities>
  )
}

export type ProjectSelectorTypeaheadToggleArgs = Readonly<{
  toggleRef: Ref<MenuToggleElement>
  isDisabled: boolean
  hideTogglePrefixLabel: boolean
  isOpen: boolean
  setIsOpen: Dispatch<SetStateAction<boolean>>
  isToggleHovered: boolean
  setIsToggleHovered: (hovered: boolean) => void
  clearTypeaheadOnly: () => void
  selectedProject: ProjectRead | null | undefined
  toggleLabel: string
  filterValue: string
  updateFilter: (value: string) => void
  menuToggleStatus: 'danger' | undefined
  isFilterFetching: boolean
  suppressFilterUpdateOnCloseRef: MutableRefObject<boolean>
  typeaheadInputRef: MutableRefObject<HTMLInputElement | null>
  /** Optional root used to resolve this select's portal menu via aria-controls. */
  selectorRootRef?: RefObject<HTMLElement | null>
  focusTypeaheadInputSoon: () => void
  closedByTabRef: MutableRefObject<boolean>
}>

/**
 * PF `TextInputGroupMain.innerRef` requires a RefObject; use a proxy so assign also
 * completes pending focus restore (same idea as a callback ref).
 */
function createTypeaheadInputRefProxy(
  typeaheadInputRef: MutableRefObject<HTMLInputElement | null>
): RefObject<HTMLInputElement | null> {
  return {
    get current() {
      return typeaheadInputRef.current
    },
    set current(element: HTMLInputElement | null) {
      typeaheadInputRef.current = element
      projectTypeaheadInputRefCallback(element)
    },
  }
}

export function renderProjectSelectorTypeaheadToggle({
  toggleRef,
  isDisabled,
  hideTogglePrefixLabel,
  isOpen,
  setIsOpen,
  isToggleHovered,
  setIsToggleHovered,
  clearTypeaheadOnly,
  selectedProject,
  toggleLabel,
  filterValue,
  updateFilter,
  menuToggleStatus,
  isFilterFetching,
  suppressFilterUpdateOnCloseRef,
  typeaheadInputRef,
  selectorRootRef,
  focusTypeaheadInputSoon,
  closedByTabRef,
}: ProjectSelectorTypeaheadToggleArgs): ReactNode {
  // Stable per-render proxy; the outer toggle function remounts with the dropdown.
  const typeaheadInputRefProxy = createTypeaheadInputRefProxy(typeaheadInputRef)

  const menuToggle = (
    <MenuToggle
      ref={toggleRef}
      variant="typeahead"
      onClick={() => {
        if (isDisabled) return
        setIsOpen(!isOpen)
      }}
      isExpanded={isOpen}
      isDisabled={isDisabled}
      status={menuToggleStatus}
      /* Masthead keeps a stable width; QoL external-label layout hugs the value + caret. */
      style={hideTogglePrefixLabel ? undefined : { minWidth: PROJECT_SELECTOR_WIDTH }}
      onMouseEnter={() => {
        if (!hideTogglePrefixLabel && !isDisabled) setIsToggleHovered(true)
      }}
      onMouseLeave={() => {
        if (!hideTogglePrefixLabel) setIsToggleHovered(false)
      }}
    >
      <TextInputGroup isPlain isDisabled={isDisabled}>
        {!hideTogglePrefixLabel ? (
          <InputGroupItem isPlain isBox={false}>
            <Content className={PROJECT_TOGGLE_PREFIX_TEXT_CLASS} style={getProjectTogglePrefixLabelStyle(isDisabled)}>
              {projectSelectorUx.togglePrefixLabel}
            </Content>
          </InputGroupItem>
        ) : null}
        <TextInputGroupMain
          value={isOpen ? filterValue : toggleLabel}
          aria-label="Project"
          aria-invalid={menuToggleStatus === 'danger'}
          // Proxy RefObject completes pending focus restore after a selection remount.
          innerRef={typeaheadInputRefProxy}
          // Disabled must use the real disabled attribute — readOnly stays focusable/clickable.
          inputProps={isDisabled ? { disabled: true, tabIndex: -1 } : undefined}
          onChange={(_e, val) =>
            handleTypeaheadChange({
              val,
              suppressRef: suppressFilterUpdateOnCloseRef,
              isOpen,
              updateFilter,
              setIsOpen,
            })
          }
          onClick={(event) => {
            if (isDisabled) {
              event.preventDefault()
              event.stopPropagation()
              return
            }
            if (isOpen) return
            suppressFilterUpdateOnCloseRef.current = false
            setIsOpen(true)
          }}
          onKeyDown={(event) => {
            if (isDisabled) {
              event.preventDefault()
              return
            }
            if (!isOpen) {
              if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
                event.preventDefault()
                suppressFilterUpdateOnCloseRef.current = false
                setIsOpen(true)
              }
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              suppressFilterUpdateOnCloseRef.current = true
              setIsOpen(false)
              clearTypeaheadOnly()
              focusTypeaheadInputSoon()
              return
            }
            if (event.key === 'Tab') {
              event.preventDefault()
              closedByTabRef.current = true
              cancelProjectTypeaheadFocusLoop()
              suppressFilterUpdateOnCloseRef.current = true
              clearTypeaheadOnly()
              setIsOpen(false)
              const from = event.currentTarget
              const direction = event.shiftKey ? 'backward' : 'forward'
              if (from instanceof HTMLElement) {
                focusAdjacentTabStopSoon(from, direction)
              }
              return
            }
            // Typeahead keeps focus in the input; move into the menu so options are operable.
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              focusOpenTypeaheadMenuOption(event.key, selectorRootRef?.current)
            }
          }}
          placeholder={toggleLabel}
          autoComplete="off"
        />
        {renderInputUtilities(isOpen, filterValue, isFilterFetching, () => updateFilter(''))}
      </TextInputGroup>
    </MenuToggle>
  )

  if (hideTogglePrefixLabel) {
    return menuToggle
  }

  return (
    <Tooltip
      content={selectedProject?.name ?? ''}
      trigger="manual"
      isVisible={!isDisabled && isToggleHovered && !isOpen && !!selectedProject}
      position="bottom"
    >
      {menuToggle}
    </Tooltip>
  )
}

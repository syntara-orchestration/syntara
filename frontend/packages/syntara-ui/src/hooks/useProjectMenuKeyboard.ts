/**
 * Keyboard navigation for the project picker's typeahead input.
 *
 * Focus stays in the textbox while the arrow keys move a highlight through the menu
 * options, and `aria-activedescendant` names the highlighted option for assistive
 * technology (the PatternFly typeahead pattern).
 */

import { useId, useState } from 'react'
import type { KeyboardEvent } from 'react'

import type { ProjectRead } from '../routes/access/types'

import { ALL_PROJECTS_VALUE, CREATE_PROJECT_VALUE, VIEW_MORE_VALUE } from './useProjectSelector.constants'

/** Where an option sits in the menu. A favorite project is listed under both groups. */
export type ProjectMenuOptionGroup = 'all' | 'fav' | 'proj' | 'more' | 'create'

/** An option the arrow keys can reach. */
export type ProjectMenuOption = { id: string; value: string }

export function projectMenuOptionId(idPrefix: string, group: ProjectMenuOptionGroup, value: string): string {
  return `${idPrefix}-${group}-${value}`
}

type ListProjectMenuOptionsArgs = {
  idPrefix: string
  requireProject: boolean
  noResults: boolean
  favoriteProjectsOrdered: ProjectRead[]
  projects: ProjectRead[]
  hasMore: boolean
  isLoadingMore: boolean
}

/** The options the arrow keys can reach, in the order the menu shows them. */
export function listProjectMenuOptions({
  idPrefix,
  requireProject,
  noResults,
  favoriteProjectsOrdered,
  projects,
  hasMore,
  isLoadingMore,
}: ListProjectMenuOptionsArgs): ProjectMenuOption[] {
  const option = (group: ProjectMenuOptionGroup, value: string): ProjectMenuOption => ({
    id: projectMenuOptionId(idPrefix, group, value),
    value,
  })
  const projectOptions = (group: ProjectMenuOptionGroup, list: ProjectRead[]) =>
    list.flatMap((p) => (p.id ? [option(group, p.id)] : []))

  return [
    ...(requireProject ? [] : [option('all', ALL_PROJECTS_VALUE)]),
    ...(noResults ? [] : projectOptions('fav', favoriteProjectsOrdered)),
    ...(noResults ? [] : projectOptions('proj', projects)),
    ...(!noResults && hasMore && !isLoadingMore ? [option('more', VIEW_MORE_VALUE)] : []),
    option('create', CREATE_PROJECT_VALUE),
  ]
}

/**
 * The option to highlight after Arrow Down (`next`) or Arrow Up (`previous`). With nothing
 * highlighted, Arrow Down starts at the first option and Arrow Up at the last; both wrap.
 */
export function getNextProjectMenuOptionId(
  options: readonly ProjectMenuOption[],
  currentId: string | null,
  direction: 'next' | 'previous'
): string | null {
  const count = options.length
  if (count === 0) return null
  const index = options.findIndex((o) => o.id === currentId)
  let nextIndex: number
  if (index === -1) nextIndex = direction === 'next' ? 0 : count - 1
  else nextIndex = direction === 'next' ? (index + 1) % count : (index - 1 + count) % count
  return options[nextIndex]?.id ?? null
}

type UseProjectMenuKeyboardArgs = Omit<ListProjectMenuOptionsArgs, 'idPrefix'> & {
  isOpen: boolean
  isDisabled?: boolean
  /** Opens the menu. The returned `openMenu` calls it with no option highlighted. */
  onOpen: () => void
  /** Chooses an option, as a click on it would. */
  onSelect: (value: string) => void
  /** Loads the next page of projects (the View more option). */
  onLoadMore: () => void
}

/**
 * Arrow Up, Arrow Down and Enter for the project picker's typeahead input. Returns the ids
 * that wire the combobox to its listboxes and the option the arrow keys highlighted.
 */
export function useProjectMenuKeyboard({
  isOpen,
  isDisabled,
  onOpen,
  onSelect,
  onLoadMore,
  ...listArgs
}: UseProjectMenuKeyboardArgs) {
  const idPrefix = useId()
  const [highlightedOptionId, setHighlightedOptionId] = useState<string | null>(null)
  const options = listProjectMenuOptions({ ...listArgs, idPrefix })
  // A highlight left over from an earlier list or a closed menu is dropped.
  const activeOption = isOpen ? options.find((o) => o.id === highlightedOptionId) : undefined

  const openMenu = () => {
    setHighlightedOptionId(null)
    onOpen()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isDisabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const direction = event.key === 'ArrowDown' ? 'next' : 'previous'
      const nextId = getNextProjectMenuOptionId(options, activeOption?.id ?? null, direction)
      if (!isOpen) onOpen()
      setHighlightedOptionId(nextId)
      if (nextId) document.getElementById(nextId)?.scrollIntoView?.({ block: 'nearest' })
      return
    }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (!isOpen) {
      openMenu()
      return
    }
    if (!activeOption) return
    if (activeOption.value === VIEW_MORE_VALUE) {
      onLoadMore()
      return
    }
    setHighlightedOptionId(null)
    onSelect(activeOption.value)
  }

  return {
    listboxId: `${idPrefix}-projects`,
    actionsListboxId: `${idPrefix}-actions`,
    activeOptionId: activeOption?.id,
    /** Gives each option its DOM id and marks the highlighted one. */
    optionFocus: { idPrefix, focusedOptionId: activeOption?.id },
    openMenu,
    clearHighlight: () => setHighlightedOptionId(null),
    handleKeyDown,
  }
}

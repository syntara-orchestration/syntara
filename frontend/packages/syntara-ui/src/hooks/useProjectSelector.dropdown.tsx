import {
  Button,
  Content,
  ContentVariants,
  Divider,
  InputGroupItem,
  MenuFooter,
  MenuToggle,
  SelectGroup,
  SelectList,
  SelectOption,
  Spinner,
  TextInputGroup,
  TextInputGroupMain,
  TextInputGroupUtilities,
  Tooltip,
} from '@patternfly/react-core'
import { RhUiAddIcon, RhUiCloseIcon } from '@patternfly/react-icons'
import type { CSSProperties, Dispatch, MouseEvent, ReactNode, RefObject, SetStateAction } from 'react'

import { SynSelect } from '../components/SynSelect'
import type { ProjectRead } from '../routes/access/types'
import { ProjectFormModal } from '../routes/access-management/ProjectFormModal'
import { detachPromise } from '../utils/detachPromise'

import {
  getProjectTogglePrefixLabelStyle,
  handleTypeaheadChange,
  PROJECT_SELECTOR_LIST_MAX_HEIGHT,
  PROJECT_SELECTOR_WIDTH,
  projectSelectorUx,
} from './projectSelectorUtils'
import { projectMenuOptionId, useProjectMenuKeyboard, type ProjectMenuOptionGroup } from './useProjectMenuKeyboard'
import { ALL_PROJECTS_VALUE, CREATE_PROJECT_VALUE, VIEW_MORE_VALUE } from './useProjectSelector.constants'

/**
 * Class matches `.pf-v6-c-input-group__text`; a string avoids importing `input-group.mjs` (pulls `.css`, breaks Vitest).
 */
const PROJECT_TOGGLE_PREFIX_TEXT_CLASS = 'pf-v6-c-input-group__text' as const

const descriptionStyle: CSSProperties = {
  display: 'block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: '100%',
}

/** Gives each option its DOM id and marks the one the arrow keys highlighted. */
type OptionFocus = { idPrefix: string; focusedOptionId: string | undefined }

function optionFocusProps({ idPrefix, focusedOptionId }: OptionFocus, group: ProjectMenuOptionGroup, value: string) {
  const id = projectMenuOptionId(idPrefix, group, value)
  return { id, isFocused: id === focusedOptionId }
}

function renderProjectOption(
  p: ProjectRead,
  reactKeyPrefix: 'fav' | 'proj',
  favoriteProjectIdSet: Set<string>,
  focus: OptionFocus
) {
  const projectId = p.id ?? ''
  const trimmedDescription = p.description?.trim() || undefined
  const description = trimmedDescription ? (
    <Content component={ContentVariants.small} style={descriptionStyle}>
      {trimmedDescription}
    </Content>
  ) : undefined
  return (
    <SelectOption
      key={`${reactKeyPrefix}-${projectId}`}
      value={projectId}
      {...optionFocusProps(focus, reactKeyPrefix, projectId)}
      description={description}
      isFavorited={projectId !== '' && favoriteProjectIdSet.has(projectId)}
    >
      {p.name}
    </SelectOption>
  )
}

type ProjectGroupsArgs = {
  projects: ProjectRead[]
  favoriteProjectsOrdered: ProjectRead[]
  favoriteProjectIdSet: Set<string>
  hasMore: boolean
  isLoadingMore: boolean
  loadMore: () => void
  focus: OptionFocus
}

function renderProjectGroups({
  projects,
  favoriteProjectsOrdered,
  favoriteProjectIdSet,
  hasMore,
  isLoadingMore,
  loadMore,
  focus,
}: ProjectGroupsArgs) {
  const hasFavorites = favoriteProjectsOrdered.length > 0
  const hasProjects = projects.length > 0 || hasMore
  return (
    <>
      {hasFavorites && (
        <SelectGroup key="group-favorites" label={projectSelectorUx.favoritesGroupLabel} labelHeadingLevel="h2">
          {favoriteProjectsOrdered.map((p) => renderProjectOption(p, 'fav', favoriteProjectIdSet, focus))}
        </SelectGroup>
      )}
      {hasFavorites && hasProjects && <Divider key="divider-favorites-projects" />}
      {hasProjects && (
        <SelectGroup key="group-projects" label={projectSelectorUx.projectsGroupLabel} labelHeadingLevel="h2">
          {projects.map((p) => renderProjectOption(p, 'proj', favoriteProjectIdSet, focus))}
          {hasMore && (
            <SelectOption
              key={VIEW_MORE_VALUE}
              value={VIEW_MORE_VALUE}
              {...optionFocusProps(focus, 'more', VIEW_MORE_VALUE)}
              isLoadButton={!isLoadingMore}
              isLoading={isLoadingMore}
              onClick={loadMore}
            >
              {isLoadingMore ? <Spinner size="lg" /> : 'View more'}
            </SelectOption>
          )}
        </SelectGroup>
      )}
    </>
  )
}

type FilteredContentArgs = ProjectGroupsArgs & {
  noResults: boolean
  debouncedFilter: string
}

function renderFilteredContent({ noResults, debouncedFilter, ...groupArgs }: FilteredContentArgs) {
  if (noResults) {
    return (
      <SelectOption key="no-results" isAriaDisabled value="no-results">
        {`No results found for "${debouncedFilter}"`}
      </SelectOption>
    )
  }
  return renderProjectGroups(groupArgs)
}

function renderInputUtilities(isOpen: boolean, filterValue: string, isFilterFetching: boolean, onClear: () => void) {
  return (
    <TextInputGroupUtilities style={{ visibility: isOpen ? undefined : 'hidden' }}>
      {isFilterFetching && <Spinner size="sm" aria-label="Filtering projects" />}
      <Button
        variant="plain"
        aria-label="Clear filter"
        onClick={onClear}
        style={{ visibility: filterValue ? 'visible' : 'hidden' }}
        tabIndex={filterValue && isOpen ? 0 : -1}
        icon={<RhUiCloseIcon aria-hidden />}
      />
    </TextInputGroupUtilities>
  )
}

export type ProjectSelectorDropdownProps = {
  isDisabled?: boolean
  isOpen: boolean
  setIsOpen: Dispatch<SetStateAction<boolean>>
  createDialogOpen: boolean
  setCreateDialogOpen: Dispatch<SetStateAction<boolean>>
  isToggleHovered: boolean
  setIsToggleHovered: Dispatch<SetStateAction<boolean>>
  clearTypeaheadOnly: () => void
  handleSelect: (event: MouseEvent | undefined, value: string | number | undefined) => void
  handleFavoriteAction: (
    event: MouseEvent | undefined,
    itemId: string | number | undefined,
    actionId?: string | number
  ) => void
  selectedProjectId: string | null
  requireProject: boolean
  selectedProject: ProjectRead | null
  toggleLabel: string
  filterValue: string
  updateFilter: (val: string) => void
  menuToggleStatus: 'danger' | undefined
  isFilterFetching: boolean
  noResults: boolean
  debouncedFilter: string
  projects: ProjectRead[]
  favoriteProjectsOrdered: ProjectRead[]
  favoriteProjectIdSet: Set<string>
  hasMore: boolean
  isLoadingMore: boolean
  loadMore: () => void
  projectsQueryRefetch: () => Promise<unknown>
  setSelectedProjectId: (id: string | null, name?: string | null) => void
  /** Called after the user creates a project from the dropdown, which also selects it. */
  onProjectSelect?: (project: ProjectRead | null) => void
  /** When false, hides the "Project:" prefix inside the toggle (e.g. when a form label already names the field). */
  showTogglePrefix: boolean
  /** Where the menu is attached instead of `document.body` (inside a modal: the modal's focus trap). */
  menuAppendTo?: () => HTMLElement
  /** The typeahead input, so the caller can return focus to it. */
  inputRef: RefObject<HTMLInputElement | null>
  /**
   * When the dropdown closes, `TextInputGroupMain` value switches from `filterValue`
   * to `toggleLabel` (the selected project name). This programmatic value change can
   * fire `onChange`, which would call `updateFilter` and reset pagination — dropping
   * View-more pages and triggering the stale-selection guard. This ref suppresses that
   * single spurious `onChange` so only genuine user input reaches `updateFilter`.
   */
  suppressFilterUpdateOnCloseRef: RefObject<boolean>
}

export function ProjectSelectorDropdown(props: Readonly<ProjectSelectorDropdownProps>): ReactNode {
  const {
    isDisabled,
    isOpen,
    setIsOpen,
    createDialogOpen,
    setCreateDialogOpen,
    isToggleHovered,
    setIsToggleHovered,
    clearTypeaheadOnly,
    handleSelect,
    handleFavoriteAction,
    selectedProjectId,
    requireProject,
    selectedProject,
    toggleLabel,
    filterValue,
    updateFilter,
    menuToggleStatus,
    isFilterFetching,
    noResults,
    debouncedFilter,
    projects,
    favoriteProjectsOrdered,
    favoriteProjectIdSet,
    hasMore,
    isLoadingMore,
    loadMore,
    projectsQueryRefetch,
    setSelectedProjectId,
    onProjectSelect,
    showTogglePrefix,
    menuAppendTo,
    inputRef,
    suppressFilterUpdateOnCloseRef,
  } = props

  const keyboard = useProjectMenuKeyboard({
    isOpen,
    isDisabled,
    requireProject,
    noResults,
    favoriteProjectsOrdered,
    projects,
    hasMore,
    isLoadingMore,
    onOpen: () => {
      suppressFilterUpdateOnCloseRef.current = false
      setIsOpen(true)
    },
    onSelect: (value) => handleSelect(undefined, value),
    onLoadMore: loadMore,
  })
  const { listboxId, actionsListboxId, activeOptionId, openMenu, optionFocus: focus } = keyboard

  return (
    <>
      <SynSelect
        isOpen={isOpen}
        variant="typeahead"
        shouldFocusFirstItemOnOpen={false}
        // Only the project list scrolls (it has its own maximum height). A scrollable menu would
        // also shrink the "Create project" row below its height and make it scroll in place.
        isScrollable={false}
        onOpenChange={(open) => {
          if (!open) suppressFilterUpdateOnCloseRef.current = true
          setIsOpen(open)
          if (!open) clearTypeaheadOnly()
        }}
        popperProps={{
          minWidth: PROJECT_SELECTOR_WIDTH,
          maxWidth: PROJECT_SELECTOR_WIDTH,
          // A modal hides everything outside it from assistive technology, including a body-attached menu.
          ...(menuAppendTo ? { appendTo: menuAppendTo } : {}),
        }}
        onSelect={handleSelect}
        onActionClick={handleFavoriteAction}
        selected={selectedProjectId ?? (requireProject ? undefined : ALL_PROJECTS_VALUE)}
        toggle={(toggleRef) => (
          <Tooltip
            content={selectedProject?.name ?? ''}
            trigger="manual"
            isVisible={isToggleHovered && !isOpen && !!selectedProject}
            position="bottom"
          >
            <MenuToggle
              ref={toggleRef}
              variant="typeahead"
              onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
              isExpanded={isOpen}
              isDisabled={isDisabled}
              status={menuToggleStatus}
              style={{ minWidth: PROJECT_SELECTOR_WIDTH }}
              onMouseEnter={() => setIsToggleHovered(true)}
              onMouseLeave={() => setIsToggleHovered(false)}
            >
              <TextInputGroup isPlain isDisabled={isDisabled}>
                {showTogglePrefix && (
                  <InputGroupItem isPlain isBox={false}>
                    <Content
                      className={PROJECT_TOGGLE_PREFIX_TEXT_CLASS}
                      style={getProjectTogglePrefixLabelStyle(isDisabled)}
                    >
                      {projectSelectorUx.togglePrefixLabel}
                    </Content>
                  </InputGroupItem>
                )}
                <TextInputGroupMain
                  value={isOpen ? filterValue : toggleLabel}
                  aria-label="Project"
                  innerRef={inputRef}
                  aria-invalid={menuToggleStatus === 'danger'}
                  role="combobox"
                  isExpanded={isOpen}
                  aria-controls={`${listboxId} ${actionsListboxId}`}
                  {...(activeOptionId ? { 'aria-activedescendant': activeOptionId } : {})}
                  onKeyDown={keyboard.handleKeyDown}
                  onChange={(_e, val) => {
                    keyboard.clearHighlight()
                    handleTypeaheadChange({
                      val,
                      suppressRef: suppressFilterUpdateOnCloseRef,
                      isOpen,
                      updateFilter,
                      setIsOpen,
                    })
                  }}
                  onClick={() => {
                    if (!isOpen) openMenu()
                  }}
                  placeholder={toggleLabel}
                  autoComplete="off"
                />
                {renderInputUtilities(isOpen, filterValue, isFilterFetching, () => updateFilter(''))}
              </TextInputGroup>
            </MenuToggle>
          </Tooltip>
        )}
      >
        <SelectList
          id={listboxId}
          aria-label={projectSelectorUx.projectsGroupLabel}
          style={{ maxHeight: PROJECT_SELECTOR_LIST_MAX_HEIGHT, overflow: 'auto' }}
        >
          {!requireProject && (
            <>
              <SelectOption
                key={ALL_PROJECTS_VALUE}
                value={ALL_PROJECTS_VALUE}
                {...optionFocusProps(focus, 'all', ALL_PROJECTS_VALUE)}
                description={projectSelectorUx.allProjectsOptionDescription}
              >
                {projectSelectorUx.allProjectsOptionLabel}
              </SelectOption>
              <Divider key="divider-all" />
            </>
          )}
          {renderFilteredContent({
            noResults,
            debouncedFilter,
            projects,
            favoriteProjectsOrdered,
            favoriteProjectIdSet,
            hasMore,
            isLoadingMore,
            loadMore,
            focus,
          })}
        </SelectList>
        <Divider key="divider-create" />
        <SelectList id={actionsListboxId} aria-label="Project actions">
          <SelectOption
            key={CREATE_PROJECT_VALUE}
            value={CREATE_PROJECT_VALUE}
            {...optionFocusProps(focus, 'create', CREATE_PROJECT_VALUE)}
            icon={<RhUiAddIcon />}
          >
            Create project
          </SelectOption>
        </SelectList>
        {hasMore && !noResults && !isFilterFetching && (
          <MenuFooter>
            <Content component={ContentVariants.small}>Type to refine results</Content>
          </MenuFooter>
        )}
      </SynSelect>

      <ProjectFormModal
        isOpen={createDialogOpen}
        onClose={() => setCreateDialogOpen(false)}
        onSuccess={() => {}}
        onCreated={(created) => {
          setCreateDialogOpen(false)
          const newId = created.id ?? null
          onProjectSelect?.(created)
          detachPromise(
            projectsQueryRefetch().finally(() => {
              setSelectedProjectId(newId)
            })
          )
        }}
      />
    </>
  )
}

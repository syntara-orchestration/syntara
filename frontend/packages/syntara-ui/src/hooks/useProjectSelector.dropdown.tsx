import {
  Button,
  Content,
  ContentVariants,
  Divider,
  InputGroupItem,
  MenuFooter,
  MenuToggle,
  type MenuToggleElement,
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
import { useRef } from 'react'
import type { CSSProperties, Dispatch, MouseEvent, ReactNode, Ref, SetStateAction } from 'react'

import { SynSelect } from '../components/SynSelect'
import type { ProjectRead } from '../routes/access/types'
import { ProjectFormModal } from '../routes/access-management/ProjectFormModal'
import { detachPromise } from '../utils/detachPromise'

import {
  focusOpenTypeaheadMenuOption,
  getProjectTogglePrefixLabelStyle,
  handleTypeaheadChange,
  PROJECT_SELECTOR_LIST_MAX_HEIGHT,
  PROJECT_SELECTOR_WIDTH,
  projectSelectorUx,
} from './projectSelectorUtils'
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

function renderProjectOption(p: ProjectRead, reactKeyPrefix: string, favoriteProjectIdSet: Set<string>) {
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
}

function renderProjectGroups({
  projects,
  favoriteProjectsOrdered,
  favoriteProjectIdSet,
  hasMore,
  isLoadingMore,
  loadMore,
}: ProjectGroupsArgs) {
  const hasFavorites = favoriteProjectsOrdered.length > 0
  const hasProjects = projects.length > 0 || hasMore
  return (
    <>
      {hasFavorites && (
        <SelectGroup key="group-favorites" label={projectSelectorUx.favoritesGroupLabel} labelHeadingLevel="h2">
          {favoriteProjectsOrdered.map((p) => renderProjectOption(p, 'fav', favoriteProjectIdSet))}
        </SelectGroup>
      )}
      {hasFavorites && hasProjects && <Divider key="divider-favorites-projects" />}
      {hasProjects && (
        <SelectGroup key="group-projects" label={projectSelectorUx.projectsGroupLabel} labelHeadingLevel="h2">
          {projects.map((p) => renderProjectOption(p, 'proj', favoriteProjectIdSet))}
          {hasMore && (
            <SelectOption
              key={VIEW_MORE_VALUE}
              value={VIEW_MORE_VALUE}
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

export type ProjectSelectorDropdownProps = {
  isDisabled?: boolean
  /** Omit in-toggle "Project:" when the caller renders it as an external label. */
  hideTogglePrefixLabel?: boolean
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
}

export function ProjectSelectorDropdown(props: Readonly<ProjectSelectorDropdownProps>): ReactNode {
  const {
    isDisabled,
    hideTogglePrefixLabel = false,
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
  } = props

  /**
   * When the dropdown closes, `TextInputGroupMain` value switches from `filterValue`
   * to `toggleLabel` (the selected project name). This programmatic value change can
   * fire `onChange`, which would call `updateFilter` and reset pagination — dropping
   * View-more pages and triggering the stale-selection guard. This ref suppresses that
   * single spurious `onChange` so only genuine user input reaches `updateFilter`.
   */
  const suppressFilterUpdateOnCloseRef = useRef(false)

  const typeaheadToggle = (toggleRef: Ref<MenuToggleElement>) => (
    <Tooltip
      content={selectedProject?.name ?? ''}
      trigger="manual"
      isVisible={!isDisabled && isToggleHovered && !isOpen && !!selectedProject}
      position="bottom"
    >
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
          if (!isDisabled) setIsToggleHovered(true)
        }}
        onMouseLeave={() => setIsToggleHovered(false)}
      >
        <TextInputGroup isPlain isDisabled={isDisabled}>
          {!hideTogglePrefixLabel ? (
            <InputGroupItem isPlain isBox={false}>
              <Content
                className={PROJECT_TOGGLE_PREFIX_TEXT_CLASS}
                style={getProjectTogglePrefixLabelStyle(isDisabled)}
              >
                {projectSelectorUx.togglePrefixLabel}
              </Content>
            </InputGroupItem>
          ) : null}
          <TextInputGroupMain
            value={isOpen ? filterValue : toggleLabel}
            aria-label="Project"
            aria-invalid={menuToggleStatus === 'danger'}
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
              // Typeahead keeps focus in the input; move into the menu so options are operable.
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                focusOpenTypeaheadMenuOption(event.key)
              }
            }}
            placeholder={toggleLabel}
            autoComplete="off"
          />
          {renderInputUtilities(isOpen, filterValue, isFilterFetching, () => updateFilter(''))}
        </TextInputGroup>
      </MenuToggle>
    </Tooltip>
  )

  return (
    <>
      {/* inert blocks all click/focus into the typeahead when project is locked (saved workflow). */}
      <div data-project-selector-disabled={isDisabled || undefined} {...(isDisabled ? { inert: true } : {})}>
        <SynSelect
          isOpen={isDisabled ? false : isOpen}
          variant="typeahead"
          shouldFocusFirstItemOnOpen={false}
          onOpenChange={(open) => {
            if (isDisabled) {
              setIsOpen(false)
              return
            }
            if (!open) suppressFilterUpdateOnCloseRef.current = true
            setIsOpen(open)
            if (!open) clearTypeaheadOnly()
          }}
          popperProps={{ minWidth: PROJECT_SELECTOR_WIDTH, maxWidth: PROJECT_SELECTOR_WIDTH }}
          onSelect={handleSelect}
          onActionClick={handleFavoriteAction}
          selected={selectedProjectId ?? (requireProject ? undefined : ALL_PROJECTS_VALUE)}
          toggle={typeaheadToggle}
        >
          <SelectList style={{ maxHeight: PROJECT_SELECTOR_LIST_MAX_HEIGHT, overflow: 'auto' }}>
            {!requireProject && (
              <>
                <SelectOption
                  key={ALL_PROJECTS_VALUE}
                  value={ALL_PROJECTS_VALUE}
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
            })}
          </SelectList>
          <Divider key="divider-create" />
          <SelectList>
            <SelectOption key={CREATE_PROJECT_VALUE} value={CREATE_PROJECT_VALUE} icon={<RhUiAddIcon />}>
              Create project
            </SelectOption>
          </SelectList>
          {hasMore && !noResults && !isFilterFetching && (
            <MenuFooter>
              <Content component={ContentVariants.small}>Type to refine results</Content>
            </MenuFooter>
          )}
        </SynSelect>
      </div>

      <ProjectFormModal
        isOpen={createDialogOpen}
        onClose={() => setCreateDialogOpen(false)}
        onSuccess={() => {}}
        onCreated={(created) => {
          setCreateDialogOpen(false)
          const newId = created.id ?? null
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

import {
  Content,
  ContentVariants,
  Divider,
  MenuFooter,
  type MenuToggleElement,
  SelectGroup,
  SelectList,
  SelectOption,
  Spinner,
} from '@patternfly/react-core'
import { RhUiAddIcon } from '@patternfly/react-icons'
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { CSSProperties, Dispatch, MouseEvent, ReactNode, Ref, SetStateAction } from 'react'

import { SynSelect } from '../components/SynSelect'
import type { ProjectRead } from '../routes/access/types'
import { ProjectFormModal } from '../routes/access-management/ProjectFormModal'
import { detachPromise } from '../utils/detachPromise'

import { PROJECT_SELECTOR_LIST_MAX_HEIGHT, PROJECT_SELECTOR_WIDTH, projectSelectorUx } from './projectSelectorUtils'
import {
  cancelProjectTypeaheadFocusLoop,
  isPendingProjectTypeaheadFocus,
  startProjectTypeaheadFocusLoop,
} from './projectTypeaheadFocus'
import { ALL_PROJECTS_VALUE, CREATE_PROJECT_VALUE, VIEW_MORE_VALUE } from './useProjectSelector.constants'
import { renderProjectSelectorTypeaheadToggle } from './useProjectSelector.typeaheadToggle'
import { useProjectTypeaheadTabDismiss } from './useProjectTypeaheadTabDismiss'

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
  const typeaheadInputRef = useRef<HTMLInputElement>(null)
  const selectorRootRef = useRef<HTMLDivElement>(null)
  /** Outside pointer dismiss should leave focus on the clicked control. */
  const closedByPointerRef = useRef(false)
  /** Tab / Shift+Tab dismiss should advance focus — not return to the typeahead input. */
  const closedByTabRef = useRef(false)
  const tabDirectionRef = useRef<'forward' | 'backward'>('forward')

  useProjectTypeaheadTabDismiss({
    isOpen,
    isDisabled,
    typeaheadInputRef,
    selectorRootRef,
    suppressFilterUpdateOnCloseRef,
    closedByTabRef,
    tabDirectionRef,
    clearTypeaheadOnly,
    setIsOpen,
  })

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      closedByPointerRef.current = true
      const target = event.target
      if (!(target instanceof Element)) return
      const root = selectorRootRef.current
      const inToggle = !!root?.contains(target)
      const inMenu = !!target.closest('[role="listbox"], [role="menu"]')
      if (!inToggle && !inMenu) {
        cancelProjectTypeaheadFocusLoop()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      closedByPointerRef.current = false
      if (event.key === 'Tab') {
        closedByTabRef.current = true
        cancelProjectTypeaheadFocusLoop()
        return
      }
      closedByTabRef.current = false
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [])

  const focusTypeaheadInputSoon = () => {
    startProjectTypeaheadFocusLoop(typeaheadInputRef.current)
  }

  // If selection remounted this tree, finish a pending restore against the new input.
  useLayoutEffect(() => {
    if (!isPendingProjectTypeaheadFocus() || isOpen) return
    startProjectTypeaheadFocusLoop(typeaheadInputRef.current)
  }, [isOpen, selectedProjectId, toggleLabel])

  const typeaheadToggle = (toggleRef: Ref<MenuToggleElement>) =>
    renderProjectSelectorTypeaheadToggle({
      toggleRef,
      isDisabled: isDisabled ?? false,
      hideTogglePrefixLabel: hideTogglePrefixLabel ?? false,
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
    })

  return (
    <>
      {/* inert blocks all click/focus into the typeahead when project is locked (saved workflow). */}
      <div
        ref={selectorRootRef}
        data-project-selector-disabled={isDisabled || undefined}
        {...(isDisabled ? { inert: true } : {})}
      >
        <SynSelect
          isOpen={isDisabled ? false : isOpen}
          variant="typeahead"
          shouldFocusFirstItemOnOpen={false}
          shouldFocusToggleOnSelect={false}
          onOpenChange={(open) => {
            if (isDisabled) {
              setIsOpen(false)
              return
            }
            if (!open) {
              suppressFilterUpdateOnCloseRef.current = true
              clearTypeaheadOnly()
              // Escape / select: restore. Outside click / Tab: leave focus where the browser moved it.
              if (!closedByTabRef.current && !closedByPointerRef.current) {
                focusTypeaheadInputSoon()
              }
              closedByTabRef.current = false
            }
            setIsOpen(open)
          }}
          popperProps={{ minWidth: PROJECT_SELECTOR_WIDTH, maxWidth: PROJECT_SELECTOR_WIDTH }}
          onSelect={(event, value) => {
            const selectedValue = typeof value === 'string' || typeof value === 'number' ? value : undefined
            handleSelect(event, selectedValue)
            const selected = String(selectedValue ?? '')
            // View more stays in the menu; Create opens a modal — do not pull focus back.
            if (selected === VIEW_MORE_VALUE || selected === CREATE_PROJECT_VALUE) return
            focusTypeaheadInputSoon()
          }}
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

import {
  Button,
  Content,
  ContentVariants,
  Flex,
  FlexItem,
  Icon,
  SearchInput,
  Spinner,
  Stack,
  StackItem,
  Switch,
  Title,
  TitleSizes,
} from '@patternfly/react-core'
import { RhUiCloseIcon, RhUiArrowLeftIcon, RhUiAddSquareIcon } from '@patternfly/react-icons'
import { useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { useDebouncedValue } from '../../hooks/useDebouncedValue'
import { useStepTypesQuery } from '../../hooks/useStepTypesQuery'

import styles from './AddStepPanel.module.css'
import {
  addStepSearchLabel,
  buildSearchableStepTypes,
  resolveAddStepFailClosed,
  resolveVisibleAddStepPalette,
  selectRegisteredStepTypes,
  visibleSearchStatus,
} from './addStepPanelModel'
import { AddStepSearchEmptyState } from './AddStepSearchEmptyState'
import { AddStepSearchResults } from './AddStepSearchResults'
import {
  buildAddStepSearchItems,
  countSelectableSearchResults,
  filterAddStepSearchItems,
  findSelectableSearchItem,
  groupAddStepSearchResults,
  type AddStepSearchItem,
  type AddStepSearchResultGroup,
} from './buildAddStepSearchItems'
import { StepRegistry } from './registry/StepRegistry'
import { StepTypeOptionsList, type StepTypeOption } from './StepTypeOptionsList'
import { gatePaletteEntries } from './stepTypePaletteGating'

/** Pause before announcing so fast typing doesn't flood the polite live region. */
const SEARCH_STATUS_ANNOUNCE_DELAY_MS = 300

type AddStepPanelHeaderProps = {
  panelTitle: string
  isShowingSubtypeList: boolean
  hasNoWorkflowSteps?: boolean
  onBack: () => void
  onClose: () => void
  titleRef?: RefObject<HTMLDivElement | null>
}

export function AddStepPanelHeader({
  panelTitle,
  isShowingSubtypeList,
  hasNoWorkflowSteps,
  onBack,
  onClose,
  titleRef,
}: AddStepPanelHeaderProps) {
  let leadingControl: ReactNode = null
  if (isShowingSubtypeList && !hasNoWorkflowSteps) {
    leadingControl = (
      <Button variant="plain" onClick={onBack} aria-label="Back">
        <Icon>
          <RhUiArrowLeftIcon />
        </Icon>
      </Button>
    )
  } else if (!isShowingSubtypeList) {
    leadingControl = (
      <Icon>
        <RhUiAddSquareIcon />
      </Icon>
    )
  }

  return (
    <StackItem>
      <Flex
        alignItems={{ default: 'alignItemsCenter' }}
        gap={{ default: 'gapSm' }}
        style={{ padding: 'var(--pf-t--global--spacer--md)' }}
      >
        <FlexItem flex={{ default: 'flex_1' }}>
          <Flex gap={{ default: 'gapSm' }} alignItems={{ default: 'alignItemsCenter' }}>
            <FlexItem>{leadingControl}</FlexItem>
            <FlexItem flex={{ default: 'flex_1' }}>
              <div ref={titleRef} tabIndex={isShowingSubtypeList ? -1 : undefined} data-testid="add-step-panel-title">
                <Title headingLevel="h2" size={TitleSizes.lg}>
                  {panelTitle}
                </Title>
              </div>
            </FlexItem>
          </Flex>
        </FlexItem>
        {!hasNoWorkflowSteps && (
          <FlexItem>
            <Button variant="plain" onClick={onClose} aria-label="Close add step panel">
              <Icon>
                <RhUiCloseIcon />
              </Icon>
            </Button>
          </FlexItem>
        )}
      </Flex>
    </StackItem>
  )
}

/** Label of the switch that reveals restricted (denied) step types. */
const SHOW_RESTRICTED_STEPS_LABEL = 'Show restricted steps'

function hiddenRestrictedStepsText(count: number): string {
  return count === 1 ? '1 restricted step type is hidden.' : `${count} restricted step types are hidden.`
}

function shownRestrictedStepsText(count: number): string {
  return count === 1 ? '1 restricted step type is now shown.' : `${count} restricted step types are now shown.`
}

type RestrictedStepsSwitchProps = {
  showRestricted: boolean
  restrictedCount: number
  onChange: (showRestricted: boolean) => void
}

/** Switch that reveals restricted step types padlocked; hidden ones are counted while it is off. */
function RestrictedStepsSwitch({ showRestricted, restrictedCount, onChange }: RestrictedStepsSwitchProps) {
  const [announcement, setAnnouncement] = useState('')

  return (
    <StackItem
      style={{
        paddingLeft: 'var(--pf-t--global--spacer--md)',
        paddingRight: 'var(--pf-t--global--spacer--md)',
        paddingBottom: 'var(--pf-t--global--spacer--md)',
      }}
    >
      <Stack>
        <StackItem>
          <div role="group" aria-label="Restricted steps">
            <Switch
              id="add-step-show-restricted"
              label={SHOW_RESTRICTED_STEPS_LABEL}
              isChecked={showRestricted}
              onChange={(_event, checked) => {
                onChange(checked)
                setAnnouncement(checked ? shownRestrictedStepsText(restrictedCount) : '')
              }}
            />
            <span role="status" aria-atomic="true" className="pf-v6-u-screen-reader">
              {announcement}
            </span>
          </div>
        </StackItem>
        {!showRestricted && (
          <StackItem>
            <Content component={ContentVariants.small} data-testid="add-step-hidden-count">
              {hiddenRestrictedStepsText(restrictedCount)}
            </Content>
          </StackItem>
        )}
      </Stack>
    </StackItem>
  )
}

type AddStepListContentProps = {
  isLoading: boolean
  /** Why every entry is disabled when the panel fails closed, else `null`. */
  failClosedMessage: string | null
  entries: StepTypeOption[]
  hiddenCount: number
  onSelect: (stepTypeId: string) => void
}

function AddStepListContent({ isLoading, failClosedMessage, entries, hiddenCount, onSelect }: AddStepListContentProps) {
  if (isLoading) {
    // First verdict request for this project: a loading state, not a palette
    // that flashes every entry as disabled.
    return (
      <StackItem>
        <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
          <Spinner size="md" aria-label="Checking step permissions" />
          <Content component="p">Checking step permissions…</Content>
        </Flex>
      </StackItem>
    )
  }

  return (
    <>
      {failClosedMessage && (
        <StackItem>
          <Content component={ContentVariants.small} data-testid="add-step-permissions-unavailable">
            {failClosedMessage}
          </Content>
        </StackItem>
      )}
      {entries.length === 0 && hiddenCount > 0 ? (
        <StackItem>
          <Content component="p" data-testid="add-step-all-restricted">
            You cannot add any of these steps. Turn on “{SHOW_RESTRICTED_STEPS_LABEL}” to see them and why.
          </Content>
        </StackItem>
      ) : (
        <StepTypeOptionsList stepTypes={entries} onSelect={onSelect} />
      )}
    </>
  )
}

type AddStepPanelListProps = {
  isSearching: boolean
  isLoading: boolean
  isFailClosed: boolean
  failClosedMessage: string
  searchResults: readonly unknown[]
  searchResultGroups: AddStepSearchResultGroup[]
  onSearchResultSelect: (resultId: string) => void
  onClearSearch: () => void
  entries: StepTypeOption[]
  hiddenCount: number
  isShowingSubtypeList: boolean
  onSelectStep: (stepTypeId: string) => void
  onSelectSubtype: (stepTypeId: string) => void
}

function AddStepPanelList({
  isSearching,
  isLoading,
  isFailClosed,
  failClosedMessage,
  searchResults,
  searchResultGroups,
  onSearchResultSelect,
  onClearSearch,
  entries,
  hiddenCount,
  isShowingSubtypeList,
  onSelectStep,
  onSelectSubtype,
}: AddStepPanelListProps) {
  if (isSearching && !isLoading) {
    if (searchResults.length > 0) {
      return <AddStepSearchResults groups={searchResultGroups} onSelect={onSearchResultSelect} />
    }
    return <AddStepSearchEmptyState onClearSearch={onClearSearch} />
  }

  return (
    <AddStepListContent
      isLoading={isLoading}
      failClosedMessage={isFailClosed ? failClosedMessage : null}
      entries={entries}
      hiddenCount={hiddenCount}
      onSelect={isShowingSubtypeList ? onSelectSubtype : onSelectStep}
    />
  )
}

type AddStepPanelProps = {
  onClose: () => void
  onSelectStep: (stepTypeId: string, stepSubtypeId?: string | null) => void
  sourceNodeId?: string | null
  /** Canvas has no workflow steps yet (only trigger selection is shown). */
  hasNoWorkflowSteps?: boolean
  /** React Flow node ID to replace (generic placeholder → real step). */
  replacementNodeId?: string | null
  /** Project whose step-type denies the palette reflects (R18). */
  projectId?: string | null
}

export function AddStepPanel(props: AddStepPanelProps) {
  const [selectedStepType, setSelectedStepType] = useState<string | null>(null)
  const [showRestricted, setShowRestricted] = useState(false)
  const [search, setSearch] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const panelTitleRef = useRef<HTMLDivElement>(null)
  const { nodeKindByKind, isLoading, isUnavailable } = useStepTypesQuery(props.projectId)

  // Omit triggers when adding from an edge or replacing a generic step: triggers cannot be connection targets.
  const registeredStepTypes = useMemo(
    () =>
      selectRegisteredStepTypes(StepRegistry.getAll(), {
        hasNoWorkflowSteps: props.hasNoWorkflowSteps,
        sourceNodeId: props.sourceNodeId,
        replacementNodeId: props.replacementNodeId,
      }),
    [props.replacementNodeId, props.hasNoWorkflowSteps, props.sourceNodeId]
  )

  // The server still rejects a save when verdicts are unknown. The panel fails closed the same way.
  const { isFailClosed, message: failClosedMessage } = resolveAddStepFailClosed(props.projectId, isUnavailable)

  // Step types the caller may not author are hidden by default; the switch
  // reveals them padlocked and inert, with a tooltip naming the blocking
  // policy. Steps already on the canvas are unaffected.
  const stepTypes = useMemo(
    () => gatePaletteEntries(registeredStepTypes, nodeKindByKind, isFailClosed, failClosedMessage),
    [registeredStepTypes, nodeKindByKind, isFailClosed, failClosedMessage]
  )

  const searchableStepTypes = useMemo(
    () => buildSearchableStepTypes(stepTypes, nodeKindByKind, { isFailClosed, message: failClosedMessage }),
    [failClosedMessage, isFailClosed, nodeKindByKind, stepTypes]
  )

  const searchItems = useMemo(() => buildAddStepSearchItems(searchableStepTypes), [searchableStepTypes])
  const searchResults = useMemo(() => filterAddStepSearchItems(searchItems, search), [searchItems, search])
  const searchResultGroups = useMemo(
    () => groupAddStepSearchResults(searchResults, search, searchItems),
    [searchResults, search, searchItems]
  )
  const isSearching = search.trim().length > 0
  const searchLabel = addStepSearchLabel(props.hasNoWorkflowSteps)
  const selectableMatchCount = countSelectableSearchResults(searchResultGroups)
  const pendingSearchStatusMessage = buildSearchStatusMessage(isSearching, selectableMatchCount, search)
  const debouncedSearchStatusMessage = useDebouncedValue(pendingSearchStatusMessage, SEARCH_STATUS_ANNOUNCE_DELAY_MS)
  const searchStatusMessage = visibleSearchStatus(isSearching, debouncedSearchStatusMessage)

  const clearSearch = () => setSearch('')

  const clearSearchAndFocus = () => {
    clearSearch()
    searchInputRef.current?.focus()
  }

  const resetResultsScroll = () => {
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0
    }
  }

  const handleSearchChange = (_event: FormEvent<HTMLInputElement>, value: string) => {
    setSearch(value)
    resetResultsScroll()
  }

  const focusSubtypeHeading = () => {
    // Defer until the subtype-list heading is mounted.
    queueMicrotask(() => panelTitleRef.current?.focus())
  }

  const handleStepClick = (stepTypeId: string) => {
    const stepDefinition = StepRegistry.get(stepTypeId)
    if (stepDefinition?.subtypes?.length) {
      setSelectedStepType(stepTypeId)
      focusSubtypeHeading()
      return
    }
    props.onSelectStep(stepTypeId, null)
    setSelectedStepType(null)
  }

  const handleSearchResultSelect = (resultId: string) => {
    const item = findSelectableSearchItem(searchResultGroups, resultId)
    if (!item) return
    const stepDefinition = item.kind === 'type' ? StepRegistry.get(item.stepTypeId) : undefined
    selectSearchResult(item, props.onSelectStep, setSelectedStepType, clearSearch)
    if (item.kind === 'type' && stepDefinition?.subtypes?.length) {
      focusSubtypeHeading()
    }
  }

  const handleBack = () => {
    setSelectedStepType(null)
    // Return keyboard focus to the search field (the stable opener control in this panel).
    searchInputRef.current?.focus()
  }

  const palette = resolveVisibleAddStepPalette({
    hasNoWorkflowSteps: props.hasNoWorkflowSteps,
    selectedStepType,
    isSearching,
    isLoading,
    showRestricted,
    stepTypes,
    nodeKindByKind,
    isFailClosed,
    failClosedMessage,
  })

  const handleSubtypeClick = (subtypeId: string) => {
    if (!palette.selectedStep) return
    props.onSelectStep(palette.selectedStep.id, subtypeId)
    setSelectedStepType(null)
  }

  return (
    <SynPanel
      hasNoPadding
      isFullHeight
      isGlass={false}
      role="region"
      aria-label={palette.panelTitle}
      style={{
        height: '100%',
        maxHeight: '100%',
        width: '20rem',
        flexShrink: 0,
      }}
    >
      <Stack className={styles.panelStack}>
        <AddStepPanelHeader
          panelTitle={palette.panelTitle}
          isShowingSubtypeList={palette.isShowingSubtypeList}
          hasNoWorkflowSteps={props.hasNoWorkflowSteps}
          onBack={handleBack}
          onClose={props.onClose}
          titleRef={panelTitleRef}
        />
        <StackItem className={styles.searchField}>
          <SearchInput
            ref={searchInputRef}
            placeholder={searchLabel}
            value={search}
            onChange={handleSearchChange}
            onClear={clearSearchAndFocus}
            aria-label={searchLabel}
          />
          <div className="pf-v6-u-screen-reader" role="status" aria-live="polite" aria-atomic="true">
            {searchStatusMessage}
          </div>
        </StackItem>
        {palette.hasRestrictionSwitch && (
          <RestrictedStepsSwitch
            key={palette.enforcedSelectedStepType}
            showRestricted={showRestricted}
            restrictedCount={palette.restrictedCount}
            onChange={setShowRestricted}
          />
        )}
        <StackItem isFilled className={styles.listScroll}>
          <div ref={listScrollRef} className={styles.listScrollViewport}>
            <Stack hasGutter>
              <AddStepPanelList
                isSearching={isSearching}
                isLoading={isLoading}
                isFailClosed={isFailClosed}
                failClosedMessage={failClosedMessage}
                searchResults={searchResults}
                searchResultGroups={searchResultGroups}
                onSearchResultSelect={handleSearchResultSelect}
                onClearSearch={clearSearchAndFocus}
                entries={palette.entries}
                hiddenCount={palette.hiddenCount}
                isShowingSubtypeList={palette.isShowingSubtypeList}
                onSelectStep={handleStepClick}
                onSelectSubtype={handleSubtypeClick}
              />
            </Stack>
          </div>
        </StackItem>
      </Stack>
    </SynPanel>
  )
}

function selectSearchResult(
  item: AddStepSearchItem,
  onSelectStep: AddStepPanelProps['onSelectStep'],
  setSelectedStepType: (stepTypeId: string | null) => void,
  clearSearch: () => void
) {
  if (item.kind === 'type') {
    const stepDefinition = StepRegistry.get(item.stepTypeId)
    if (stepDefinition?.subtypes?.length) {
      setSelectedStepType(item.stepTypeId)
      clearSearch()
      return
    }
    onSelectStep(item.stepTypeId, null)
    setSelectedStepType(null)
    clearSearch()
    return
  }

  onSelectStep(item.stepTypeId, item.subtypeId)
  setSelectedStepType(null)
  clearSearch()
}

function buildSearchStatusMessage(isSearching: boolean, matchCount: number, query: string): string {
  const trimmedQuery = query.trim()
  if (!isSearching || !trimmedQuery) {
    return ''
  }
  if (matchCount === 0) {
    return `No matching steps for ${trimmedQuery}`
  }
  return matchCount === 1 ? `1 matching step for ${trimmedQuery}` : `${matchCount} matching steps for ${trimmedQuery}`
}

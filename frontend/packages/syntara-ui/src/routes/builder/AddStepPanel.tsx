import { Button, Flex, FlexItem, Icon, SearchInput, Stack, StackItem, Title, TitleSizes } from '@patternfly/react-core'
import { RhUiCloseIcon, RhUiArrowLeftIcon, RhUiAddSquareIcon } from '@patternfly/react-icons'
import { useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { useDebouncedValue } from '../../hooks/useDebouncedValue'

import styles from './AddStepPanel.module.css'
import { AddStepSearchEmptyState } from './AddStepSearchEmptyState'
import { AddStepSearchResults } from './AddStepSearchResults'
import {
  buildAddStepSearchItems,
  countSelectableSearchResults,
  filterAddStepSearchItems,
  findSelectableSearchItem,
  groupAddStepSearchResults,
  sortStepOptionsByOrder,
  type AddStepSearchItem,
} from './buildAddStepSearchItems'
import { StepRegistry } from './registry/StepRegistry'
import { StepTypeOptionsList } from './StepTypeOptionsList'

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

type AddStepPanelProps = {
  onClose: () => void
  onSelectStep: (stepTypeId: string, stepSubtypeId?: string | null) => void
  sourceNodeId?: string | null
  /** Canvas has no workflow steps yet (only trigger selection is shown). */
  hasNoWorkflowSteps?: boolean
  /** React Flow node ID to replace (generic placeholder → real step). */
  replacementNodeId?: string | null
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

export function AddStepPanel(props: AddStepPanelProps) {
  const [selectedStepType, setSelectedStepType] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  const listScrollRef = useRef<HTMLDivElement>(null)
  const panelTitleRef = useRef<HTMLDivElement>(null)

  // Registered step types from StepRegistry
  // Omit triggers when adding from an edge (sourceNodeId) or replacing a generic step (replacementNodeId)
  // because triggers cannot be connection targets
  const stepTypes = useMemo(() => {
    const allSteps = StepRegistry.getAll()
    if (props.hasNoWorkflowSteps) {
      return allSteps.filter((step) => step.category === 'trigger')
    }
    if (props.sourceNodeId || props.replacementNodeId) {
      return allSteps.filter((step) => step.category !== 'trigger')
    }
    return allSteps
  }, [props.replacementNodeId, props.hasNoWorkflowSteps, props.sourceNodeId])

  const searchItems = useMemo(() => buildAddStepSearchItems(stepTypes), [stepTypes])
  const searchResults = useMemo(() => filterAddStepSearchItems(searchItems, search), [searchItems, search])
  const searchResultGroups = useMemo(
    () => groupAddStepSearchResults(searchResults, search, searchItems),
    [searchResults, search, searchItems]
  )
  const isSearching = search.trim().length > 0
  const searchLabel = props.hasNoWorkflowSteps ? 'Search trigger steps' : 'Search steps'
  const selectableMatchCount = countSelectableSearchResults(searchResultGroups)
  const pendingSearchStatusMessage = buildSearchStatusMessage(isSearching, selectableMatchCount, search)
  const debouncedSearchStatusMessage = useDebouncedValue(pendingSearchStatusMessage, SEARCH_STATUS_ANNOUNCE_DELAY_MS)
  // Results update immediately; announcements wait for a pause. Clear immediately when not searching.
  const searchStatusMessage = isSearching ? debouncedSearchStatusMessage : ''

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
    // Look up from grouped results so expanded category children (e.g. begin → Manual) are selectable.
    const item = findSelectableSearchItem(searchResultGroups, resultId)
    if (!item) {
      return
    }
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

  // Selected step type definition (may show subtype list)
  const enforcedSelectedStepType = props.hasNoWorkflowSteps ? 'trigger' : selectedStepType
  const selectedStep = enforcedSelectedStepType ? StepRegistry.get(enforcedSelectedStepType) : null
  const isShowingSubtypeList = !!selectedStep?.subtypes?.length && !isSearching

  let panelTitle = 'Add step'
  if (props.hasNoWorkflowSteps && selectedStep) {
    // Keep the trigger selection title while searching on a blank workflow.
    panelTitle = selectedStep.selectionTitle ?? 'Select a trigger step type'
  } else if (isShowingSubtypeList && selectedStep) {
    panelTitle = selectedStep.selectionTitle ?? 'Select a step type'
  }

  let listContent: ReactNode
  if (isSearching) {
    listContent =
      searchResults.length > 0 ? (
        <AddStepSearchResults groups={searchResultGroups} onSelect={handleSearchResultSelect} />
      ) : (
        <AddStepSearchEmptyState onClearSearch={clearSearchAndFocus} />
      )
  } else if (selectedStep?.subtypes?.length) {
    listContent = (
      <StepTypeOptionsList
        stepTypes={sortStepOptionsByOrder(selectedStep.subtypes)}
        onSelect={(subtypeId) => {
          props.onSelectStep(selectedStep.id, subtypeId)
          setSelectedStepType(null)
        }}
      />
    )
  } else {
    listContent = <StepTypeOptionsList stepTypes={stepTypes} onSelect={handleStepClick} />
  }

  return (
    <SynPanel
      hasNoPadding
      isFullHeight
      isGlass={false}
      role="region"
      aria-label={panelTitle}
      style={{
        height: '100%',
        maxHeight: '100%',
        width: '20rem',
        flexShrink: 0,
      }}
    >
      <Stack className={styles.panelStack}>
        <AddStepPanelHeader
          panelTitle={panelTitle}
          isShowingSubtypeList={isShowingSubtypeList}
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
        <StackItem isFilled className={styles.listScroll}>
          <div ref={listScrollRef} className={styles.listScrollViewport}>
            <Stack hasGutter>{listContent}</Stack>
          </div>
        </StackItem>
      </Stack>
    </SynPanel>
  )
}

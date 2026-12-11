import { Button, Flex, FlexItem, Icon, SearchInput, Stack, StackItem, Title, TitleSizes } from '@patternfly/react-core'
import { RhUiCloseIcon, RhUiArrowLeftIcon, RhUiAddSquareIcon } from '@patternfly/react-icons'
import type { FuseOptionKey } from 'fuse.js'
import { useMemo, useState, type ReactNode } from 'react'

import { SynPanel } from '../../components/layout/SynPanel'
import { useFuse } from '../../hooks/useFuse'

import styles from './AddStepPanel.module.css'
import { AddStepSearchEmptyState } from './AddStepSearchEmptyState'
import { buildAddStepSearchItems, sortStepOptionsByOrder, type AddStepSearchItem } from './buildAddStepSearchItems'
import { StepRegistry } from './registry/StepRegistry'
import { StepTypeOptionsList } from './StepTypeOptionsList'

const ADD_STEP_SEARCH_KEYS: FuseOptionKey<AddStepSearchItem>[] = ['label']

type AddStepPanelHeaderProps = {
  panelTitle: string
  isShowingSubtypeList: boolean
  hasNoWorkflowSteps?: boolean
  onBack: () => void
  onClose: () => void
}

export function AddStepPanelHeader({
  panelTitle,
  isShowingSubtypeList,
  hasNoWorkflowSteps,
  onBack,
  onClose,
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
              <Title headingLevel="h2" size={TitleSizes.lg}>
                {panelTitle}
              </Title>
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

export function AddStepPanel(props: AddStepPanelProps) {
  const [selectedStepType, setSelectedStepType] = useState<string | null>(null)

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
  const { search, setSearch, items: searchResults } = useFuse(searchItems, ADD_STEP_SEARCH_KEYS)
  const isSearching = search.trim().length > 0

  const handleStepClick = (stepTypeId: string) => {
    const stepDefinition = StepRegistry.get(stepTypeId)
    if (stepDefinition?.subtypes?.length) {
      setSelectedStepType(stepTypeId)
      return
    }
    props.onSelectStep(stepTypeId, null)
    setSelectedStepType(null)
  }

  const handleSearchResultSelect = (resultId: string) => {
    const item = searchResults.find((result) => result.id === resultId)
    if (!item) {
      return
    }
    selectSearchResult(item, props.onSelectStep, setSelectedStepType, () => setSearch(''))
  }

  // Selected step type definition (may show subtype list)
  const enforcedSelectedStepType = props.hasNoWorkflowSteps ? 'trigger' : selectedStepType
  const selectedStep = enforcedSelectedStepType ? StepRegistry.get(enforcedSelectedStepType) : null
  const isShowingSubtypeList = !!selectedStep?.subtypes?.length && !isSearching

  const panelTitle =
    isShowingSubtypeList && selectedStep ? (selectedStep.selectionTitle ?? 'Select a step type') : 'Add step'

  let listContent: ReactNode
  if (isSearching) {
    listContent =
      searchResults.length > 0 ? (
        <StepTypeOptionsList
          stepTypes={searchResults.map((item) => ({
            id: item.id,
            label: item.label,
            icon: item.icon,
            description: item.description,
            breadcrumb: item.breadcrumb,
          }))}
          onSelect={handleSearchResultSelect}
        />
      ) : (
        <AddStepSearchEmptyState onClearSearch={() => setSearch('')} />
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
          onBack={() => setSelectedStepType(null)}
          onClose={props.onClose}
        />
        <StackItem className={styles.searchField}>
          <SearchInput
            placeholder="Search steps"
            value={search}
            onChange={(_event, value) => setSearch(value)}
            onClear={() => setSearch('')}
            aria-label="Search steps"
          />
        </StackItem>
        <StackItem isFilled className={styles.listScroll}>
          <Stack hasGutter>{listContent}</Stack>
        </StackItem>
      </Stack>
    </SynPanel>
  )
}

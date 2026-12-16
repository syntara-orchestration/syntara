import {
  Dropdown,
  DropdownItem,
  DropdownList,
  Flex,
  FlexItem,
  Label,
  MenuToggle,
  Stack,
  StackItem,
  Title,
} from '@patternfly/react-core'
import { RhUiAddIcon, RhUiCloseIcon } from '@patternfly/react-icons'
import { useMemo, useState } from 'react'

import { SynPanel } from '../../../components/layout/SynPanel'
import { useMockDataStore } from '../../../stores/useMockDataStore'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { selectActivities, selectTriggers } from '../../../stores/workflowStoreSelectors'
import { parseTriggerIndex } from '../../../utils/triggerNodeIds'
import type { WorkflowMetadata } from '../types/workflowMetadata'
import { useIsVersionView } from '../VersionViewContext'

import { useInputJsonFind } from './hooks/useInputJsonFind'
import { useUpstreamSteps, type UpstreamStepInfo } from './hooks/useUpstreamSteps'
import { InputEmptyState } from './InputEmptyState'
import { InputPanelExpandableSections } from './InputPanelExpandableSections'
import { JsonFindControl } from './JsonFindControl'
import { MockDataEditor } from './MockDataEditor'
import styles from './panels.module.css'
import { StepEditorPanelExpandButton } from './StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from './stepEditorPanelLayoutContextDef'
import { getEffectiveOutputSchema } from './utils/effectiveOutputSchema'
import { getUpstreamStepDisplayName } from './utils/getUpstreamStepDisplayName'
import { buildMockJsonSkeleton } from './utils/mockDataUtils'
import { toUpstreamStepInfo } from './utils/toUpstreamStepInfo'
import { findWorkflowTrigger, getTriggerInputSchema } from './utils/triggerSchemaUtils'
import { ViewToggle } from './ViewToggle'

type InputPanelProps = {
  nodeId: string
  executionData?: Record<string, Record<string, unknown>> | null
  sourceNodeId?: string | null
  workflowMetadata?: WorkflowMetadata
  workflowId?: string | null
  onRunPreviousSteps?: () => void
}

/** The source node is shown even when unnamed, so its id stands in for a missing name. */
function toSourceStepInfo(node: { id: string; name?: string; type: string; parameters?: Record<string, unknown> }) {
  return { ...toUpstreamStepInfo(node), name: node.name ?? node.id }
}

/** Compute the effective upstream nodes, falling back to source ancestors when direct upstream is empty. */
function computeEffectiveUpstream(params: {
  upstreamNodes: UpstreamStepInfo[]
  sourceNodeId: string | null | undefined
  sourceAncestors: UpstreamStepInfo[]
  activities: { id: string; name?: string; type: string; parameters?: Record<string, unknown> }[] | undefined
  triggers: { id: string; name?: string; type: string; parameters?: Record<string, unknown> }[] | undefined
}): UpstreamStepInfo[] {
  const { upstreamNodes, sourceNodeId, sourceAncestors, activities, triggers } = params
  if (upstreamNodes.length > 0) return upstreamNodes
  if (!sourceNodeId) return []

  const activity = activities?.find((a) => a.id === sourceNodeId)
  if (activity) return [toSourceStepInfo(activity), ...sourceAncestors]

  const trigger = triggers?.find((t) => t.id === sourceNodeId)
  if (trigger) return [toSourceStepInfo(trigger), ...sourceAncestors]

  const triggerIndex = parseTriggerIndex(sourceNodeId)
  if (triggerIndex !== undefined && triggers?.[triggerIndex]) {
    return [toSourceStepInfo(triggers[triggerIndex]), ...sourceAncestors]
  }

  return []
}

/**
 * Merge predecessor data by source. An upstream output mock overrides execution
 * data for that predecessor, and this node's input mock fills any remaining gaps.
 */
function computeMergedExecutionData(
  executionData: Record<string, Record<string, unknown>> | null | undefined,
  effectiveUpstream: UpstreamStepInfo[],
  nodeInputMocks: Record<string, Record<string, unknown>> | undefined,
  upstreamOutputMocks: Record<string, Record<string, unknown>>
): Record<string, Record<string, unknown>> | null {
  const merged = { ...executionData }
  for (const upstream of effectiveUpstream) {
    const upstreamOutputMock = upstreamOutputMocks[upstream.id]
    if (upstreamOutputMock) {
      merged[upstream.id] = upstreamOutputMock
    }
  }
  if (nodeInputMocks) {
    for (const [predId, mockData] of Object.entries(nodeInputMocks)) {
      if (!merged[predId]) {
        merged[predId] = mockData
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : null
}

function getInputMockSkeleton(
  predecessorId: string,
  effectiveUpstream: UpstreamStepInfo[],
  triggers: { id: string; parameters?: Record<string, unknown> }[] | undefined
): string {
  const node = effectiveUpstream.find((n) => n.id === predecessorId)
  if (!node) return '{}'
  const schema = getEffectiveOutputSchema(node, triggers)
  return buildMockJsonSkeleton(node.type, schema, getTriggerInputSchema(predecessorId, triggers))
}

type InputPanelMockEditorProps = {
  editingPredecessorId: string
  effectiveUpstream: UpstreamStepInfo[]
  nodeInputMocks: Record<string, Record<string, unknown>> | undefined
  executionData: Record<string, Record<string, unknown>> | null | undefined
  upstreamOutputMocks: Record<string, Record<string, unknown>>
  triggers: { id: string; parameters?: Record<string, unknown> }[] | undefined
  nodeId: string
  pinInputMock: (nodeId: string, predecessorId: string, data: Record<string, unknown>) => void
  onClose: () => void
}

function InputPanelMockEditor({
  editingPredecessorId,
  effectiveUpstream,
  nodeInputMocks,
  executionData,
  upstreamOutputMocks,
  triggers,
  nodeId,
  pinInputMock,
  onClose,
}: Readonly<InputPanelMockEditorProps>) {
  const editingNode = effectiveUpstream.find((n) => n.id === editingPredecessorId)
  const editingTrigger = findWorkflowTrigger(editingPredecessorId, triggers)
  const editingTriggerInputSchema = getTriggerInputSchema(editingPredecessorId, triggers)
  const existingMock = nodeInputMocks?.[editingPredecessorId]
  const executionOrUpstreamData = executionData?.[editingPredecessorId] ?? upstreamOutputMocks[editingPredecessorId]
  const dataToStringify = existingMock ?? executionOrUpstreamData
  const initialJson = dataToStringify
    ? JSON.stringify(dataToStringify, null, 2)
    : getInputMockSkeleton(editingPredecessorId, effectiveUpstream, triggers)

  return (
    <MockDataEditor
      predecessorName={getUpstreamStepDisplayName(editingNode ?? { id: editingPredecessorId, type: 'unknown' })}
      initialJson={initialJson}
      onPin={(parsed) => {
        pinInputMock(nodeId, editingPredecessorId, parsed)
        onClose()
      }}
      onCancel={onClose}
      validationSchema={editingTriggerInputSchema}
      helperText={
        editingTrigger
          ? 'Upstream trigger output is the event payload received when the trigger fires. Mock data must match the trigger input schema when one is configured.'
          : undefined
      }
    />
  )
}

/** Track which upstream node sections are expanded, syncing when the upstream set changes. */
function useExpandedSections(effectiveUpstream: UpstreamStepInfo[]) {
  const upstreamIdsSerialized = effectiveUpstream.map((n) => n.id).join(',')

  const [state, setState] = useState(() => ({
    prevIds: upstreamIdsSerialized,
    sections: Object.fromEntries(effectiveUpstream.map((node, index) => [node.id, index === 0])),
  }))

  let { sections } = state
  if (state.prevIds !== upstreamIdsSerialized) {
    const ids = upstreamIdsSerialized.split(',').filter(Boolean)
    const updated: Record<string, boolean> = {}
    ids.forEach((id, index) => {
      updated[id] = state.sections[id] ?? index === 0
    })
    sections = updated
    setState({ prevIds: upstreamIdsSerialized, sections: updated })
  }

  const setExpandedSections = (
    updater: Record<string, boolean> | ((prev: Record<string, boolean>) => Record<string, boolean>)
  ) => {
    setState((prev) => {
      const newSections = typeof updater === 'function' ? updater(prev.sections) : updater
      return { ...prev, sections: newSections }
    })
  }

  return [sections, setExpandedSections] as const
}

type InputPanelMockControlsProps = {
  hasUpstream: boolean
  inputMockCount: number
  isSetMockDropdownOpen: boolean
  setIsSetMockDropdownOpen: (open: boolean) => void
  isUnpinDropdownOpen: boolean
  setIsUnpinDropdownOpen: (open: boolean) => void
  effectiveUpstream: UpstreamStepInfo[]
  handleSetMockData: (predecessorId: string) => void
  handleUnpinSingle: (predecessorId: string) => void
  unpinAllInputMocks: (nodeId: string) => void
  hasInputMock: (nodeId: string, predecessorId: string) => boolean
  nodeId: string
}

function InputPanelMockControls({
  hasUpstream,
  inputMockCount,
  isSetMockDropdownOpen,
  setIsSetMockDropdownOpen,
  isUnpinDropdownOpen,
  setIsUnpinDropdownOpen,
  effectiveUpstream,
  handleSetMockData,
  handleUnpinSingle,
  unpinAllInputMocks,
  hasInputMock,
  nodeId,
}: Readonly<InputPanelMockControlsProps>) {
  if (!hasUpstream) return null

  return (
    <StackItem>
      <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }}>
        {inputMockCount > 0 && (
          <FlexItem>
            <Label color="grey" isCompact>
              Mock data pinned ({inputMockCount})
            </Label>
          </FlexItem>
        )}
        <FlexItem>
          <Dropdown
            isOpen={isSetMockDropdownOpen}
            onOpenChange={setIsSetMockDropdownOpen}
            toggle={(toggleRef) => (
              <MenuToggle
                ref={toggleRef}
                variant="plainText"
                icon={<RhUiAddIcon />}
                onClick={() => setIsSetMockDropdownOpen(!isSetMockDropdownOpen)}
                className={styles.linkToggle}
              >
                Set mock data
              </MenuToggle>
            )}
          >
            <DropdownList>
              {effectiveUpstream.map((node) => (
                <DropdownItem key={node.id} onClick={() => handleSetMockData(node.id)}>
                  {getUpstreamStepDisplayName(node)}
                </DropdownItem>
              ))}
            </DropdownList>
          </Dropdown>
        </FlexItem>
        {inputMockCount > 0 && (
          <FlexItem>
            <Dropdown
              isOpen={isUnpinDropdownOpen}
              onOpenChange={setIsUnpinDropdownOpen}
              toggle={(toggleRef) => (
                <MenuToggle
                  ref={toggleRef}
                  variant="plainText"
                  onClick={() => setIsUnpinDropdownOpen(!isUnpinDropdownOpen)}
                  icon={<RhUiCloseIcon />}
                  className={styles.dangerToggle}
                >
                  Unpin data
                </MenuToggle>
              )}
            >
              <DropdownList>
                {effectiveUpstream
                  .filter((node) => hasInputMock(nodeId, node.id))
                  .map((node) => (
                    <DropdownItem
                      key={node.id}
                      onClick={() => {
                        handleUnpinSingle(node.id)
                        setIsUnpinDropdownOpen(false)
                      }}
                    >
                      {getUpstreamStepDisplayName(node)}
                    </DropdownItem>
                  ))}
                <DropdownItem isDanger onClick={() => unpinAllInputMocks(nodeId)}>
                  Unpin all
                </DropdownItem>
              </DropdownList>
            </Dropdown>
          </FlexItem>
        )}
      </Flex>
    </StackItem>
  )
}

export function InputPanel({
  nodeId,
  executionData,
  sourceNodeId,
  workflowMetadata,
  workflowId,
  onRunPreviousSteps,
}: Readonly<InputPanelProps>) {
  const upstreamNodes = useUpstreamSteps(nodeId)
  const sourceAncestors = useUpstreamSteps(sourceNodeId ?? '')
  const activities = useWorkflowStore(selectActivities)
  const triggers = useWorkflowStore(selectTriggers)

  const effectiveUpstream = useMemo(
    () => computeEffectiveUpstream({ upstreamNodes, sourceNodeId, sourceAncestors, activities, triggers }),
    [upstreamNodes, sourceNodeId, sourceAncestors, activities, triggers]
  )

  const hasUpstream = effectiveUpstream.length > 0

  const [expandedSections, setExpandedSections] = useExpandedSections(effectiveUpstream)
  const [isVarsSectionExpanded, setIsVarsSectionExpanded] = useState(false)

  const [editingPredecessorId, setEditingPredecessorId] = useState<string | null>(null)
  const [isSetMockDropdownOpen, setIsSetMockDropdownOpen] = useState(false)
  const [isUnpinDropdownOpen, setIsUnpinDropdownOpen] = useState(false)

  const pinInputMock = useMockDataStore((s) => s.pinInputMock)
  const unpinInputMock = useMockDataStore((s) => s.unpinInputMock)
  const unpinAllInputMocks = useMockDataStore((s) => s.unpinAllInputMocks)
  const hasInputMock = useMockDataStore((s) => s.hasInputMock)
  const inputMockCount = useMockDataStore((s) => s.getInputMockCount(nodeId))

  const nodeInputMocks = useMockDataStore((s) => s.pinnedData[nodeId]?.inputMocks)
  const pinnedData = useMockDataStore((s) => s.pinnedData)

  const upstreamOutputMocks = useMemo(() => {
    const result: Record<string, Record<string, unknown>> = {}
    for (const upstream of effectiveUpstream) {
      const mock = pinnedData[upstream.id]?.outputMock
      if (mock) result[upstream.id] = mock
    }
    return result
  }, [pinnedData, effectiveUpstream])

  const mergedExecutionData = useMemo(
    () => computeMergedExecutionData(executionData, effectiveUpstream, nodeInputMocks, upstreamOutputMocks),
    [executionData, effectiveUpstream, nodeInputMocks, upstreamOutputMocks]
  )

  const {
    activeView,
    searchTerm,
    handleSearchTermChange,
    handleViewChange,
    isUpstreamSectionExpanded,
    toggleUpstreamSection,
    jsonMatchStatus,
    getUpstreamSectionMatchCount,
    variablesSectionMatchCount,
  } = useInputJsonFind({
    effectiveUpstream,
    mergedExecutionData,
    expandedSections,
    setExpandedSections,
    workflowMetadata,
    triggers,
  })

  const isVersionView = useIsVersionView()
  const panelLayout = useStepEditorPanelLayoutContext()

  function handleSetMockData(predecessorId: string) {
    setEditingPredecessorId(predecessorId)
    setIsSetMockDropdownOpen(false)
  }

  function handleUnpinSingle(predecessorId: string) {
    unpinInputMock(nodeId, predecessorId)
  }

  if (editingPredecessorId) {
    return (
      <InputPanelMockEditor
        editingPredecessorId={editingPredecessorId}
        effectiveUpstream={effectiveUpstream}
        nodeInputMocks={nodeInputMocks}
        executionData={executionData}
        upstreamOutputMocks={upstreamOutputMocks}
        triggers={triggers}
        nodeId={nodeId}
        pinInputMock={pinInputMock}
        onClose={() => setEditingPredecessorId(null)}
      />
    )
  }

  return (
    <SynPanel
      variant="raised"
      isFullHeight
      className={styles.panelContainer}
      panelMainProps={{ className: styles.panelMain }}
      panelMainBodyProps={{ className: styles.panelBodyFlex }}
    >
      <Stack hasGutter className={styles.fillMinHeight}>
        {/* Row 1: Title, expand, and view toggle */}
        <StackItem>
          <div className={styles.panelHeaderGrid}>
            <div className={styles.panelHeaderTitle}>
              <Title headingLevel="h2" size="md">
                Input
              </Title>
            </div>
            {panelLayout?.isStepEditorPanelLayoutEnabled && (
              <div className={styles.panelHeaderActions}>
                <StepEditorPanelExpandButton
                  section="input"
                  sectionLayout={panelLayout.sectionLayout}
                  onSectionLayoutChange={panelLayout.onSectionLayoutChange}
                />
              </div>
            )}
            {hasUpstream && (
              <div className={styles.viewToggleWrapper}>
                <ViewToggle activeView={activeView} onChange={handleViewChange} ariaLabel="Input view selection" />
              </div>
            )}
          </div>
        </StackItem>

        {/* Row 2: Mock data controls (only when hasUpstream, hidden in version view) */}
        {!isVersionView && (
          <InputPanelMockControls
            hasUpstream={hasUpstream}
            inputMockCount={inputMockCount}
            isSetMockDropdownOpen={isSetMockDropdownOpen}
            setIsSetMockDropdownOpen={setIsSetMockDropdownOpen}
            isUnpinDropdownOpen={isUnpinDropdownOpen}
            setIsUnpinDropdownOpen={setIsUnpinDropdownOpen}
            effectiveUpstream={effectiveUpstream}
            handleSetMockData={handleSetMockData}
            handleUnpinSingle={handleUnpinSingle}
            unpinAllInputMocks={unpinAllInputMocks}
            hasInputMock={hasInputMock}
            nodeId={nodeId}
          />
        )}
        {!hasUpstream && (
          <StackItem>
            <InputEmptyState variant="not-connected" />
          </StackItem>
        )}
        {hasUpstream && (
          <StackItem>
            <JsonFindControl
              label={activeView === 'json' ? 'Find in input JSON' : 'Search fields'}
              ariaLabel={activeView === 'json' ? 'Find in input JSON' : 'Search input fields'}
              value={searchTerm}
              onChange={handleSearchTermChange}
              matchStatus={jsonMatchStatus}
            />
          </StackItem>
        )}
        {hasUpstream && (
          <StackItem isFilled className={styles.filledMinHeight}>
            <InputPanelExpandableSections
              effectiveUpstream={effectiveUpstream}
              isUpstreamSectionExpanded={isUpstreamSectionExpanded}
              toggleUpstreamSection={toggleUpstreamSection}
              searchTerm={searchTerm}
              getUpstreamSectionMatchCount={getUpstreamSectionMatchCount}
              hasInputMock={hasInputMock}
              handleUnpinSingle={handleUnpinSingle}
              nodeId={nodeId}
              mergedExecutionData={mergedExecutionData}
              triggers={triggers}
              activeView={activeView}
              onRunPreviousSteps={onRunPreviousSteps}
              workflowId={workflowId}
              workflowMetadata={workflowMetadata}
              variablesSectionMatchCount={variablesSectionMatchCount}
              isVarsSectionExpanded={isVarsSectionExpanded}
              setIsVarsSectionExpanded={setIsVarsSectionExpanded}
            />
          </StackItem>
        )}
      </Stack>
    </SynPanel>
  )
}

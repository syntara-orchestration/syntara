import { EmptyState, EmptyStateBody, Flex, FlexItem, Label, Stack, StackItem, Title } from '@patternfly/react-core'
import { RhUiAddIcon, RhUiCloseIcon } from '@patternfly/react-icons'
import { useMemo, useState, type ReactNode } from 'react'

import { SynPanel } from '../../../components/layout/SynPanel'
import { SynButton } from '../../../components/SynButton'
import { useMockDataStore } from '../../../stores/useMockDataStore'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { selectActivities, selectTriggers } from '../../../stores/workflowStoreSelectors'
import { formatMatchStatus } from '../../../utils/highlightText'
import { buildTriggerNodeId } from '../../../utils/triggerNodeIds'
import { formFieldOrderFromParameters, orderFormActivityData } from '../utils/formFieldOrder'
import { useIsVersionView } from '../VersionViewContext'

import { InlineMockEditor } from './InlineMockEditor'
import { JsonFindControl } from './JsonFindControl'
import styles from './panels.module.css'
import { StepEditorPanelExpandButton } from './StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from './stepEditorPanelLayoutContextDef'
import { getEffectiveOutputSchema } from './utils/effectiveOutputSchema'
import { buildMockJsonSkeleton, parseJsonObject } from './utils/mockDataUtils'
import { countPanelViewMatches } from './utils/panelViewSearch'
import { OutputJsonView } from './views/OutputJsonView'
import { OutputSchemaView } from './views/OutputSchemaView'
import { OutputTableView } from './views/OutputTableView'
import { ViewToggle, type PanelView } from './ViewToggle'

type OutputPanelProps = {
  outputData?: Record<string, unknown> | null
  nodeId: string
}

function findTriggerByNodeId<T extends { id: string }>(
  triggers: readonly T[] | undefined,
  nodeId: string
): T | undefined {
  return triggers?.find((candidate, index) => candidate.id === nodeId || buildTriggerNodeId(index) === nodeId)
}

function resolveOutputPanelData(
  outputMock: Record<string, unknown> | null,
  outputData: Record<string, unknown> | null | undefined,
  nodeType: string | undefined,
  fieldOrder: readonly string[] | undefined
): Record<string, unknown> | null {
  return outputMock ?? orderFormActivityData(outputData ?? null, nodeType, fieldOrder, 'output')
}

function renderOutputView(
  activeView: PanelView,
  displayData: Record<string, unknown>,
  outputSearchTerm: string
): ReactNode {
  switch (activeView) {
    case 'schema':
      return <OutputSchemaView data={displayData} searchTerm={outputSearchTerm} />
    case 'table':
      return <OutputTableView data={displayData} searchTerm={outputSearchTerm} />
    case 'json':
      return <OutputJsonView data={displayData} searchTerm={outputSearchTerm} />
    default: {
      const _exhaustive: never = activeView
      return _exhaustive
    }
  }
}

type OutputPanelHeaderProps = Readonly<{
  showViewToggle: boolean
  activeView: PanelView
  onViewChange: (view: PanelView) => void
}>

function OutputPanelHeader({ showViewToggle, activeView, onViewChange }: OutputPanelHeaderProps) {
  const panelLayout = useStepEditorPanelLayoutContext()

  return (
    <div className={styles.panelHeaderGrid}>
      <div className={styles.panelHeaderTitle}>
        <Title headingLevel="h2" size="md">
          Output
        </Title>
      </div>
      {panelLayout?.isStepEditorPanelLayoutEnabled && (
        <div className={styles.panelHeaderActions}>
          <StepEditorPanelExpandButton
            section="output"
            sectionLayout={panelLayout.sectionLayout}
            onSectionLayoutChange={panelLayout.onSectionLayoutChange}
          />
        </div>
      )}
      {showViewToggle && (
        <div className={styles.viewToggleWrapper}>
          <ViewToggle activeView={activeView} onChange={onViewChange} ariaLabel="Output view selection" />
        </div>
      )}
    </div>
  )
}

type OutputPanelMockControlsProps = Readonly<{
  hasPinnedMock: boolean
  isVersionView: boolean
  onSetMockData: () => void
  onUnpinData: () => void
}>

function OutputPanelMockControls({
  hasPinnedMock,
  isVersionView,
  onSetMockData,
  onUnpinData,
}: OutputPanelMockControlsProps) {
  return (
    <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapMd' }}>
      {hasPinnedMock && (
        <FlexItem>
          <Label color="grey" isCompact>
            Mock data pinned
          </Label>
        </FlexItem>
      )}
      {!isVersionView && (
        <FlexItem>
          <SynButton variant="link" icon={<RhUiAddIcon />} onClick={onSetMockData} className={styles.linkToggle}>
            Set mock data
          </SynButton>
        </FlexItem>
      )}
      {!isVersionView && hasPinnedMock && (
        <FlexItem>
          <SynButton variant="link" isDanger onClick={onUnpinData} className={styles.dangerToggle}>
            <RhUiCloseIcon /> Unpin data
          </SynButton>
        </FlexItem>
      )}
    </Flex>
  )
}

export function OutputPanel({ outputData, nodeId }: Readonly<OutputPanelProps>) {
  const isVersionView = useIsVersionView()
  const [activeView, setActiveView] = useState<PanelView>('json')
  const [outputSearchTerm, setOutputSearchTerm] = useState('')
  const [isEditing, setIsEditing] = useState(false)
  const [mockJsonText, setMockJsonText] = useState('{\n\n}')
  const [jsonError, setJsonError] = useState<string | null>(null)

  const pinOutputMock = useMockDataStore((s) => s.pinOutputMock)
  const unpinOutputMock = useMockDataStore((s) => s.unpinOutputMock)
  const outputMock = useMockDataStore((s) => s.getOutputMock(nodeId))
  const activities = useWorkflowStore(selectActivities)
  const triggers = useWorkflowStore(selectTriggers)

  const activity = useMemo(() => activities?.find((a) => a.id === nodeId), [activities, nodeId])
  const trigger = findTriggerByNodeId(triggers, nodeId)
  const nodeType = activity?.type ?? null
  const effectiveSchema = useMemo(() => (activity ? getEffectiveOutputSchema(activity) : null), [activity])
  const orderingNode = activity ?? trigger
  const formFieldOrder = useMemo(
    () => formFieldOrderFromParameters(orderingNode?.parameters),
    [orderingNode?.parameters]
  )
  const orderingNodeType = orderingNode?.type

  // Priority: mock data (pinned, authoritative) > real execution data > empty
  const displayData = useMemo(
    () => resolveOutputPanelData(outputMock, outputData, orderingNodeType, formFieldOrder),
    [outputData, outputMock, orderingNodeType, formFieldOrder]
  )
  const outputMatchCount = countPanelViewMatches(displayData, outputSearchTerm, activeView, 'output')
  const outputMatchStatus = formatMatchStatus(outputSearchTerm, outputMatchCount)
  const showOutputSearch = Boolean(displayData) && !isEditing
  const showMockControls = !isEditing && (Boolean(outputMock) || !isVersionView)

  function buildOutputSkeleton(): string {
    // Best case: use existing execution output as the template
    if (outputData) {
      return JSON.stringify(outputData, null, 2)
    }

    // Fallback: use the node type's output schema
    const skeleton = buildMockJsonSkeleton(nodeType, effectiveSchema)
    return skeleton !== '{}' ? skeleton : '{\n\n}'
  }

  function handleSetMockData() {
    // If already pinned, pre-populate with existing data
    const existingMock = useMockDataStore.getState().getOutputMock(nodeId)
    const initialJson = existingMock ? JSON.stringify(existingMock, null, 2) : buildOutputSkeleton()
    setMockJsonText(initialJson)
    setJsonError(null)
    setIsEditing(true)
  }

  function handleSaveMockData() {
    const result = parseJsonObject(mockJsonText)
    if (!result.success) {
      setJsonError(result.error)
      return
    }
    pinOutputMock(nodeId, result.data)
    setIsEditing(false)
    setJsonError(null)
  }

  function handleCancelEdit() {
    setIsEditing(false)
    setJsonError(null)
  }

  return (
    <SynPanel
      variant="raised"
      isFullHeight
      className={styles.panelContainer}
      panelMainProps={{ className: styles.panelMain }}
      panelMainBodyProps={{ className: styles.panelBody }}
    >
      <Stack hasGutter className={styles.fillMinHeight}>
        <StackItem>
          <OutputPanelHeader
            showViewToggle={Boolean(displayData) && !isEditing}
            activeView={activeView}
            onViewChange={setActiveView}
          />
        </StackItem>

        {showMockControls && (
          <StackItem>
            <OutputPanelMockControls
              hasPinnedMock={Boolean(outputMock)}
              isVersionView={isVersionView}
              onSetMockData={handleSetMockData}
              onUnpinData={() => unpinOutputMock(nodeId)}
            />
          </StackItem>
        )}

        {isEditing && (
          <InlineMockEditor
            code={mockJsonText}
            onCodeChange={setMockJsonText}
            onPin={handleSaveMockData}
            onCancel={handleCancelEdit}
            jsonError={jsonError}
          />
        )}
        {!isEditing && displayData && (
          <>
            {showOutputSearch && (
              <StackItem>
                <JsonFindControl
                  label={activeView === 'json' ? 'Find in output JSON' : 'Search fields'}
                  ariaLabel={activeView === 'json' ? 'Find in output JSON' : 'Search output fields'}
                  value={outputSearchTerm}
                  onChange={setOutputSearchTerm}
                  matchStatus={outputMatchStatus}
                />
              </StackItem>
            )}
            <StackItem isFilled className={styles.scrollableContent}>
              {renderOutputView(activeView, displayData, outputSearchTerm)}
            </StackItem>
          </>
        )}
        {!isEditing && !displayData && (
          <EmptyState headingLevel="h3" titleText="No output data" variant="xs">
            <EmptyStateBody>This step has not produced output data yet.</EmptyStateBody>
          </EmptyState>
        )}
      </Stack>
    </SynPanel>
  )
}

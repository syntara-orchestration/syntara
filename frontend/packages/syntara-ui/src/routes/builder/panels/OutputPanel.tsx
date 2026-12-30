import {
  Button,
  EmptyState,
  EmptyStateBody,
  Flex,
  FlexItem,
  Label,
  Stack,
  StackItem,
  Title,
} from '@patternfly/react-core'
import { RhUiAddIcon, RhUiCloseIcon } from '@patternfly/react-icons'
import { useMemo, useState, type ReactNode } from 'react'

import { SynPanel } from '../../../components/layout/SynPanel'
import { useMockDataStore } from '../../../stores/useMockDataStore'
import { useWorkflowStore } from '../../../stores/useWorkflowStore'
import { selectActivities, selectTriggers } from '../../../stores/workflowStoreSelectors'
import { formatMatchStatus } from '../../../utils/highlightText'
import { validateAgainstSchema } from '../../../utils/simpleJsonSchemaValidation'
import { useIsVersionView } from '../VersionViewContext'

import { InlineMockEditor } from './InlineMockEditor'
import { JsonFindControl } from './JsonFindControl'
import styles from './panels.module.css'
import { StepEditorPanelExpandButton } from './StepEditorPanelExpandButton'
import { useStepEditorPanelLayoutContext } from './stepEditorPanelLayoutContextDef'
import { getEffectiveOutputSchema } from './utils/effectiveOutputSchema'
import { buildMockJsonSkeleton, parseJsonObject } from './utils/mockDataUtils'
import { countPanelViewMatches } from './utils/panelViewSearch'
import { findWorkflowTrigger, getTriggerInputSchema } from './utils/triggerSchemaUtils'
import { OutputJsonView } from './views/OutputJsonView'
import { OutputSchemaView } from './views/OutputSchemaView'
import { OutputTableView } from './views/OutputTableView'
import { ViewToggle, type PanelView } from './ViewToggle'

type OutputPanelProps = {
  outputData?: Record<string, unknown> | null
  nodeId: string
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
          <Button variant="link" icon={<RhUiAddIcon />} onClick={onSetMockData} className={styles.linkToggle}>
            Set mock data
          </Button>
        </FlexItem>
      )}
      {!isVersionView && hasPinnedMock && (
        <FlexItem>
          <Button variant="link" isDanger onClick={onUnpinData} className={styles.dangerToggle}>
            <RhUiCloseIcon /> Unpin data
          </Button>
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

  const workflowTrigger = useMemo(() => findWorkflowTrigger(nodeId, triggers), [nodeId, triggers])
  const triggerInputSchema = useMemo(() => getTriggerInputSchema(nodeId, triggers), [nodeId, triggers])

  const nodeType = useMemo(() => {
    const activity = activities?.find((a) => a.id === nodeId)
    if (activity) return activity.type
    return workflowTrigger?.type ?? null
  }, [activities, nodeId, workflowTrigger])

  const effectiveOutputSchema = useMemo(() => {
    const activity = activities?.find((a) => a.id === nodeId)
    if (activity) return getEffectiveOutputSchema(activity, triggers)
    if (workflowTrigger) {
      return getEffectiveOutputSchema(
        { id: nodeId, type: workflowTrigger.type ?? '', parameters: workflowTrigger.parameters },
        triggers
      )
    }
    return null
  }, [activities, nodeId, triggers, workflowTrigger])

  // Priority: mock data (pinned, authoritative) > real execution data > empty
  const displayData = outputMock ?? outputData
  const outputMatchCount = countPanelViewMatches(displayData, outputSearchTerm, activeView, 'output')
  const outputMatchStatus = formatMatchStatus(outputSearchTerm, outputMatchCount)
  const showOutputSearch = Boolean(displayData) && !isEditing
  const showMockControls = !isEditing && (Boolean(outputMock) || !isVersionView)

  function buildOutputSkeleton(): string {
    if (outputData) {
      return JSON.stringify(outputData, null, 2)
    }

    // Fallback: use the node type's output schema, or the trigger's input schema
    // (a trigger's "output" to the workflow IS the event payload defined by its input schema)
    const skeleton = buildMockJsonSkeleton(nodeType, effectiveOutputSchema)
    return skeleton !== '{}' ? skeleton : '{\n\n}'
  }

  function handleSetMockData() {
    const existingMock = useMockDataStore.getState().getOutputMock(nodeId)
    const initialJson = existingMock ? JSON.stringify(existingMock, null, 2) : buildOutputSkeleton()
    setMockJsonText(initialJson)
    setJsonError(null)
    setIsEditing(true)
  }

  function handlePinData() {
    const result = parseJsonObject(mockJsonText)
    if (!result.success) {
      setJsonError(result.error)
      return
    }
    if (triggerInputSchema) {
      const schemaErrors = validateAgainstSchema(result.data, triggerInputSchema)
      if (schemaErrors.length > 0) {
        setJsonError(schemaErrors.join('; '))
        return
      }
    }
    pinOutputMock(nodeId, result.data)
    setIsEditing(false)
    setJsonError(null)
  }

  function handleCancel() {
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
            onPin={handlePinData}
            onCancel={handleCancel}
            jsonError={jsonError}
            helperText={
              workflowTrigger
                ? 'Trigger output is the event payload received when the trigger fires. Mock data must match the trigger input schema when one is configured.'
                : undefined
            }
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
            <EmptyStateBody>Run the workflow or test this step to see output data here.</EmptyStateBody>
          </EmptyState>
        )}
      </Stack>
    </SynPanel>
  )
}

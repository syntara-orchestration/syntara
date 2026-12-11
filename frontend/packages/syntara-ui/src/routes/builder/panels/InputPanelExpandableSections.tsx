import { ExpandableSection } from '@patternfly/react-core'
import type { Dispatch, SetStateAction } from 'react'

import { SynPageBody } from '../../../components/layout/SynPage'
import type { WorkflowMetadata } from '../types/workflowMetadata'

import type { UpstreamStepInfo } from './hooks/useUpstreamSteps'
import { InputStepContent, InputPanelStepSection } from './InputStepContent'
import styles from './panels.module.css'
import { PanelSectionToggleLabel } from './PanelSectionToggleLabel'
import { getUpstreamStepDisplayName } from './utils/getUpstreamStepDisplayName'
import { VariablesAndContextTree } from './VariablesAndContextTree'
import type { PanelView } from './ViewToggle'

type InputPanelExpandableSectionsProps = {
  effectiveUpstream: UpstreamStepInfo[]
  isUpstreamSectionExpanded: (id: string) => boolean
  toggleUpstreamSection: (id: string, expanded: boolean) => void
  searchTerm: string
  getUpstreamSectionMatchCount: (id: string) => number
  hasInputMock: (nodeId: string, predecessorId: string) => boolean
  handleUnpinSingle: (predecessorId: string) => void
  nodeId: string
  mergedExecutionData: Record<string, Record<string, unknown>> | null
  triggers: { id: string; name?: string; type: string }[] | undefined
  activeView: PanelView
  onRunPreviousSteps?: () => void
  workflowId?: string | null
  workflowMetadata?: WorkflowMetadata
  variablesSectionMatchCount: number
  isVarsSectionExpanded: boolean
  setIsVarsSectionExpanded: Dispatch<SetStateAction<boolean>>
}

export function InputPanelExpandableSections({
  effectiveUpstream,
  isUpstreamSectionExpanded,
  toggleUpstreamSection,
  searchTerm,
  getUpstreamSectionMatchCount,
  hasInputMock,
  handleUnpinSingle,
  nodeId,
  mergedExecutionData,
  triggers,
  activeView,
  onRunPreviousSteps,
  workflowId,
  workflowMetadata,
  variablesSectionMatchCount,
  isVarsSectionExpanded,
  setIsVarsSectionExpanded,
}: Readonly<InputPanelExpandableSectionsProps>) {
  return (
    <SynPageBody className={styles.scrollableContent}>
      {effectiveUpstream.map((upstreamNode) => {
        const isExpanded = isUpstreamSectionExpanded(upstreamNode.id)
        const hasPinnedMock = hasInputMock(nodeId, upstreamNode.id)

        return (
          <ExpandableSection
            key={upstreamNode.id}
            toggleContent={
              <PanelSectionToggleLabel
                title={getUpstreamStepDisplayName(upstreamNode)}
                searchTerm={searchTerm}
                matchCount={getUpstreamSectionMatchCount(upstreamNode.id)}
              />
            }
            isIndented
            isExpanded={isExpanded}
            onToggle={(_event, expanded) => toggleUpstreamSection(upstreamNode.id, expanded)}
            className={styles.sectionToggleText}
          >
            <InputPanelStepSection
              upstreamNode={upstreamNode}
              hasPinnedMock={hasPinnedMock}
              handleUnpinSingle={handleUnpinSingle}
            >
              <InputStepContent
                upstreamNode={upstreamNode}
                mergedExecutionData={mergedExecutionData}
                triggers={triggers}
                activeView={activeView}
                searchTerm={searchTerm}
                onRunPreviousSteps={onRunPreviousSteps}
                workflowId={workflowId}
              />
            </InputPanelStepSection>
          </ExpandableSection>
        )
      })}
      <ExpandableSection
        toggleContent={
          <PanelSectionToggleLabel
            title="Variables and context"
            searchTerm={searchTerm}
            matchCount={variablesSectionMatchCount}
          />
        }
        isIndented
        isExpanded={isVarsSectionExpanded}
        onToggle={(_event, expanded) => setIsVarsSectionExpanded(expanded)}
        className={styles.sectionToggleText}
      >
        <VariablesAndContextTree workflowMetadata={workflowMetadata} searchTerm={searchTerm} />
      </ExpandableSection>
    </SynPageBody>
  )
}

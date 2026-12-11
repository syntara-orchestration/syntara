import { Flex, FlexItem } from '@patternfly/react-core'
import { ActivityTypeEnum, EdgeHandleEnum, type Activity } from '@syntara/contracts'
import { type Node, type NodeProps } from '@xyflow/react'
import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'

import { SynDetailList } from '../../../../components/details/SynDetailList'
import { SynStep } from '../../../../components/steps/SynStep'
import { SynStepBody } from '../../../../components/steps/SynStepBody'
import { RegistryStepId } from '../../../../constants/registryStepIds'
import type { ActivityStatus } from '../../execution/types'
import { latestActivityStateForCanvasNode } from '../../execution/utils/activityState'
import { useExecutionStore } from '../../stores/useExecutionStore'
import { semanticZoomActivityTitle } from '../semanticZoom'
import { getStepTypeColor } from '../stepTypeColors'

import { BranchHandle, BranchHandles } from './common/BranchHandle'
import { renderText } from './common/detailRenderers'
import { StandardStepHeader } from './common/StandardStepHeader'
import styles from './FormPromptNode.module.css'
import { StepMenuCategory, useStepMenuActions } from './hooks/useStepMenuActions'
import { renderStepIcon } from './renderStepIcon'
import { stepMetadata } from './stepMetadata'

export type FormPromptNode = { type: 'form_prompt' } & Node<Activity>

export function FormPromptNodeComponent(props: NodeProps<FormPromptNode>) {
  const metadata = stepMetadata.form_prompt
  const menuActions = useStepMenuActions({
    nodeId: props.data.id,
    stepCategory: StepMenuCategory.ACTIVITY,
    disabled: props.data.settings?.disabled ?? false,
  })

  const iconColor = getStepTypeColor(ActivityTypeEnum.FORM_PROMPT)
  const iconNode = renderStepIcon(metadata.icon, RegistryStepId.FORM_PROMPT, 'header', iconColor)
  const semanticZoomIcon = renderStepIcon(metadata.icon, RegistryStepId.FORM_PROMPT, 'semanticZoom', iconColor)
  const taskExecutor = metadata.label

  const executionStateFromData = (props.data as Record<string, unknown>).__executionState as
    | {
        status: ActivityStatus
        started_at?: string
        completed_at?: string
        error_details?: string
        retry_count?: number
      }
    | undefined

  const { liveStatus, liveStartedAt } = useExecutionStore(
    useShallow((state) => {
      const activity = latestActivityStateForCanvasNode(state.activityStates, props.data.id)
      return { liveStatus: activity?.status, liveStartedAt: activity?.startedAt }
    })
  )

  const executionState = useMemo(() => {
    if (!executionStateFromData) return undefined
    return {
      ...executionStateFromData,
      status: liveStatus ?? executionStateFromData.status,
      started_at: liveStartedAt ?? executionStateFromData.started_at,
    }
  }, [executionStateFromData, liveStatus, liveStartedAt])

  const showExecutionBadge =
    ((props.data as Record<string, unknown>).metadata as { __showExecutionBadge?: boolean } | undefined)
      ?.__showExecutionBadge === true

  const parameters = (props.data.parameters ?? {}) as {
    form_definition?: { fields?: unknown[] }
  }
  const fieldCount = parameters.form_definition?.fields?.length ?? 0

  return (
    <SynStep
      className={metadata.className}
      nodeProps={props}
      disableSource
      collapsible={false}
      executionState={executionState}
      showExecutionBadge={showExecutionBadge}
      topBarColor={getStepTypeColor(ActivityTypeEnum.FORM_PROMPT)}
      semanticZoomSummary={{
        title: semanticZoomActivityTitle(props.data.name, `Untitled ${taskExecutor}`),
        typeLabel: taskExecutor,
      }}
      semanticZoomBranchSources={[
        { id: EdgeHandleEnum.SUBMITTED, ariaLabel: 'Submitted branch output' },
        { id: EdgeHandleEnum.FALLBACK, ariaLabel: 'Fallback branch output' },
      ]}
      semanticZoomIcon={semanticZoomIcon}
      semanticZoomPreviewIcon={iconNode}
      semanticZoomMenuActions={menuActions}
    >
      <>
        <StandardStepHeader
          icon={iconNode}
          title={props.data.name ?? 'Untitled Form'}
          subtitle={taskExecutor}
          expandable={metadata.expandable}
          menuActions={menuActions}
        />
        <Flex justifyContent={{ default: 'justifyContentFlexEnd' }} gap={{ default: 'gapNone' }}>
          <FlexItem grow={{ default: 'grow' }} className={styles.summaryGrow}>
            <SynStepBody>
              <SynDetailList>{renderText('Fields', String(fieldCount))}</SynDetailList>
            </SynStepBody>
          </FlexItem>
          <div className={styles.branchHandles}>
            <BranchHandles>
              <BranchHandle id={EdgeHandleEnum.SUBMITTED} nodeId={props.data.id} ariaLabel="Submitted branch output">
                Submitted
              </BranchHandle>
              <BranchHandle id={EdgeHandleEnum.FALLBACK} nodeId={props.data.id} ariaLabel="Fallback branch output">
                Fallback
              </BranchHandle>
            </BranchHandles>
          </div>
        </Flex>
      </>
    </SynStep>
  )
}

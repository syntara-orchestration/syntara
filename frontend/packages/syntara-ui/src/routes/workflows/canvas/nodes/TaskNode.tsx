import { ExecutorTypeEnum, type TaskActivity } from '@syntara/contracts'
import { type Node, type NodeProps } from '@xyflow/react'

import { SynCodeBlock } from '../../../../components/details/SynCodeBlock'
import { SynDetail } from '../../../../components/details/SynDetail'
import { SynDetailList } from '../../../../components/details/SynDetailList'
import { SynStep } from '../../../../components/steps/SynStep'
import { SynStepBody } from '../../../../components/steps/SynStepBody'
import { WorkflowName } from '../../../../components/WorkflowName'
import { FlowNodeType } from '../../../../constants/nodeTypes'
import type { ActivityStatus } from '../../execution/types'
import { getStepTypeColor } from '../stepTypeColors'

import { renderCondition, renderJson, renderText } from './common/detailRenderers'
import { detectTaskExecutorType, type TaskActivityWithMetadata } from './common/detectTaskExecutorType'
import { StandardStepHeader } from './common/StandardStepHeader'
import { useCredentialName } from './hooks/useCredentialName'
import { StepMenuCategory, useStepMenuActions } from './hooks/useStepMenuActions'
import { renderStepIcon } from './renderStepIcon'
import { getTaskIconDescriptor } from './stepIconResolver'
import { stepMetadata, executorMetadata } from './stepMetadata'
import { getTaskCanvasIcon } from './taskCanvasIcon'
import { getTaskSemanticLabels } from './taskSemanticLabels'

type AAPJobTemplateConfig = {
  job_template_id?: number
  job_template_name?: string
  inventory_id?: number
  inventory_name?: string
}

type AAPWorkflowTemplateConfig = {
  workflow_job_template_name?: string
  inventory_name?: string
}

/** Parameters for an agentic (Task Agent) node on the canvas. */
type AgenticConfig = {
  /** UUIDs of selected tools when strategy is SELECTED. */
  tool_selections?: string[]
  /** Tool availability: ALL, NONE, or SELECTED. */
  tool_selection_strategy?: string
  /** UUID of the LLM provider credential. */
  credential_id?: string
  /** LLM model identifier (e.g. "anthropic/claude-haiku-4.5"). */
  model?: string
  /** Attached context file UUIDs. */
  file_ids?: string[]
}

function isExpression(value?: string): boolean {
  if (!value) return false
  const trimmed = value.trim()
  return trimmed.includes('${') || trimmed.includes('{{')
}

function SubWorkflowCanvasDetails({ workflowId }: { workflowId: string }) {
  const isDynamicWorkflowId = isExpression(workflowId)

  return (
    <SynDetail label="Workflow">
      <SynCodeBlock noMaxHeight>
        {isDynamicWorkflowId ? workflowId : <WorkflowName workflowId={workflowId} />}
      </SynCodeBlock>
    </SynDetail>
  )
}

function AgenticStepDetails({ config, toolsText }: { config: AgenticConfig; toolsText?: string }) {
  const { name: credentialName } = useCredentialName(config.credential_id)
  const fileCount = config.file_ids?.length ?? 0
  return (
    <>
      {renderText('Model', config.model)}
      {renderText('Credential', credentialName)}
      {renderText('Tools', toolsText)}
      {fileCount > 0 && renderText('Files', `${fileCount} attached`)}
    </>
  )
}

export type TaskNode = { type: typeof FlowNodeType.TASK } & Node<TaskActivity>

export function TaskStepComponent(props: NodeProps<TaskNode>) {
  const metadata = stepMetadata.task
  const menuActions = useStepMenuActions({
    nodeId: props.data.id,
    stepCategory: StepMenuCategory.ACTIVITY,
    disabled: props.data.settings?.disabled ?? false,
  })

  // Extract execution state if present
  const executionState = (props.data as Record<string, unknown>).__executionState as
    | {
        status: ActivityStatus
        started_at?: string
        completed_at?: string
        error_details?: string
        retry_count?: number
      }
    | undefined

  const showExecutionBadge =
    (props.data as { metadata?: { __showExecutionBadge?: boolean } }).metadata?.__showExecutionBadge === true

  const iconColor = getStepTypeColor(FlowNodeType.TASK, props.data)

  return (
    <SynStep
      className={metadata.className}
      nodeProps={props}
      executionState={executionState}
      showExecutionBadge={showExecutionBadge}
      topBarColor={iconColor}
      semanticZoomSummary={getTaskSemanticLabels(props.data)}
      semanticZoomIcon={getTaskCanvasIcon(props.data, iconColor, 'semanticZoom')}
      semanticZoomPreviewIcon={getTaskCanvasIcon(props.data, iconColor, 'header')}
      semanticZoomMenuActions={menuActions}
    >
      <TaskActivityDetails
        data={props.data}
        menuActions={menuActions}
        iconColor={getStepTypeColor(FlowNodeType.TASK, props.data)}
      />
    </SynStep>
  )
}

// eslint-disable-next-line complexity
export function TaskActivityDetails(
  props: Readonly<{
    data: TaskActivity
    showJson?: boolean
    menuActions?: ReturnType<typeof useStepMenuActions>
    /** Optional color so icon matches node type accent (same as top bar) */
    iconColor?: string
  }>
) {
  // Detect the actual node type — in v2, activity.type IS the executor
  const { actualExecutor } = detectTaskExecutorType(props.data)
  const dataWithMetadata = props.data as TaskActivityWithMetadata

  const executorMeta = executorMetadata[actualExecutor] ?? executorMetadata[props.data.type ?? '']
  const { id: iconId } = getTaskIconDescriptor(props.data)
  const iconNode = renderStepIcon(executorMeta?.icon, iconId, 'header', props.iconColor)
  const taskExecutorLabel = executorMeta?.label ?? 'Task'
  const taskExecutor = actualExecutor || (props.data.type ?? '')
  const config = props.data.parameters ?? {}
  const isScriptExecutor =
    taskExecutor === ExecutorTypeEnum.SCRIPT_PYTHON || taskExecutor === ExecutorTypeEnum.SCRIPT_BASH
  const isAapJobTemplate = taskExecutor === ExecutorTypeEnum.AAP_JOB_TEMPLATE
  const isAapWorkflowTemplate = taskExecutor === ExecutorTypeEnum.AAP_WORKFLOW_JOB_TEMPLATE
  const aapJobConfig = isAapJobTemplate ? (config as AAPJobTemplateConfig) : null
  const aapWorkflowConfig = isAapWorkflowTemplate ? (config as AAPWorkflowTemplateConfig) : null
  const agentConfig = taskExecutor === ExecutorTypeEnum.AGENTIC ? (config as AgenticConfig) : undefined
  const subWorkflowId = typeof config.workflow_id === 'string' ? config.workflow_id : undefined

  const formatCount = (count: number, singular: string, plural = `${singular}s`) =>
    `${count} ${count === 1 ? singular : plural}`

  const toolsCount = agentConfig?.tool_selections?.length
  const toolsText = toolsCount !== undefined ? formatCount(toolsCount, 'tool') : undefined

  return (
    <>
      <StandardStepHeader
        icon={iconNode}
        badge={undefined}
        title={props.data.name}
        subtitle={taskExecutorLabel}
        expandable
        menuActions={props.menuActions}
      />
      <SynStepBody>
        <SynDetailList>
          {renderCondition(dataWithMetadata.condition)}
          {taskExecutor === ExecutorTypeEnum.SUB_WORKFLOW && subWorkflowId && (
            <SubWorkflowCanvasDetails workflowId={subWorkflowId} />
          )}
          {taskExecutor === ExecutorTypeEnum.HTTP_REQUEST && (
            <>
              {renderText('Method', (config as { method: string }).method)}
              {renderText('URL', (config as { url: string }).url)}
            </>
          )}
          {renderText(
            isExpression(aapJobConfig?.job_template_name) ? 'Job template expression' : 'Job template',
            aapJobConfig?.job_template_name
          )}
          {renderText(
            isExpression(aapWorkflowConfig?.workflow_job_template_name)
              ? 'Workflow job template expression'
              : 'Workflow job template',
            aapWorkflowConfig?.workflow_job_template_name
          )}
          {taskExecutor === ExecutorTypeEnum.AGENTIC && (
            <AgenticStepDetails config={config as AgenticConfig} toolsText={toolsText} />
          )}
          {!isScriptExecutor && renderJson(props.data, props.showJson)}
        </SynDetailList>
      </SynStepBody>
    </>
  )
}

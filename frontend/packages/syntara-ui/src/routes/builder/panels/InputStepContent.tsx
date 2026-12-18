import { Alert, Button, Flex, FlexItem, Label, Spinner, Stack, StackItem } from '@patternfly/react-core'
import { RhUiCloseIcon } from '@patternfly/react-icons'
import { ActivityTypeEnum, TriggerTypeEnum } from '@syntara/contracts'
import { useMemo } from 'react'

import { formFieldOrderFromParameters, orderFormActivityData } from '../utils/formFieldOrder'

import { useChildWorkflowSchema } from './hooks/useChildWorkflowSchema'
import type { UpstreamStepInfo } from './hooks/useUpstreamSteps'
import { InputEmptyState } from './InputEmptyState'
import { getEffectiveOutputSchema, type PreviewFieldDef } from './utils/effectiveOutputSchema'
import { buildSubWorkflowOutputSchemaTree } from './utils/subWorkflowOutputSchema'
import { InputJsonView } from './views/InputJsonView'
import { InputSchemaPreview } from './views/InputSchemaPreview'
import { InputSchemaView } from './views/InputSchemaView'
import { InputTableView } from './views/InputTableView'
import type { PanelView } from './ViewToggle'

const TRIGGER_TYPES: ReadonlySet<string> = new Set([
  TriggerTypeEnum.MANUAL_TRIGGER,
  TriggerTypeEnum.FORM_TRIGGER,
  TriggerTypeEnum.SCHEDULED,
  TriggerTypeEnum.EVENT,
  TriggerTypeEnum.WEBHOOK_TRIGGER,
  TriggerTypeEnum.EDA_TRIGGER,
  TriggerTypeEnum.SUBWORKFLOW_TRIGGER,
])

export type InputStepContentProps = {
  upstreamNode: UpstreamStepInfo
  mergedExecutionData: Record<string, Record<string, unknown>> | null
  triggers: { id: string; parameters?: Record<string, unknown> }[] | undefined
  activeView: PanelView
  searchTerm: string
  onRunPreviousSteps?: () => void
  workflowId?: string | null
}

type ChildWorkflowOutputContentProps = Pick<
  InputStepContentProps,
  'upstreamNode' | 'onRunPreviousSteps' | 'workflowId' | 'searchTerm'
> & {
  expressionNodeId: string
  nodeData: Record<string, unknown> | null
}

function ChildWorkflowOutputStatus({
  childWorkflowId,
  schema,
}: Readonly<{
  childWorkflowId?: string
  schema: ReturnType<typeof useChildWorkflowSchema>
}>) {
  if (!childWorkflowId) {
    return (
      <Alert variant="info" isInline isPlain title="Child workflow not selected">
        Select a child workflow to browse its output fields.
      </Alert>
    )
  }

  if (schema.isLoading) {
    return (
      <Flex alignItems={{ default: 'alignItemsCenter' }} gap={{ default: 'gapSm' }}>
        <FlexItem>
          <Spinner size="sm" aria-label="Loading child workflow outputs" />
        </FlexItem>
        <FlexItem>Loading child workflow outputs</FlexItem>
      </Flex>
    )
  }

  if (schema.isAccessDenied) {
    return (
      <Alert variant="warning" isInline isPlain title="Declared child outputs are unavailable">
        You need permission to view the child workflow's declared output contract. Execution metadata remains available.
      </Alert>
    )
  }

  if (schema.isNotFound) {
    return (
      <Alert variant="warning" isInline isPlain title="Published child workflow is unavailable">
        Check that the child workflow has a published version and a Sub-workflow Trigger.
      </Alert>
    )
  }

  if (schema.error) {
    return (
      <Alert variant="danger" isInline title="Unable to load child workflow outputs">
        <Button variant="link" isInline onClick={schema.retry}>
          Retry
        </Button>
      </Alert>
    )
  }

  if (!schema.isEligible) {
    return (
      <Alert variant="warning" isInline isPlain title="Child workflow is not eligible">
        Add a Sub-workflow Trigger with declared outputs to a published child workflow.
      </Alert>
    )
  }

  if (schema.needsTriggerSelection) {
    return (
      <Alert variant="info" isInline isPlain title="Select a Sub-workflow Trigger">
        Choose the child trigger in the Sub-workflow step to browse the outputs for that entry point.
      </Alert>
    )
  }

  if (schema.isTriggerUnavailable) {
    return (
      <Alert variant="warning" isInline isPlain title="Selected trigger is unavailable">
        Select a Sub-workflow Trigger that exists in the published child workflow.
      </Alert>
    )
  }

  if (!schema.childSteps.some((step) => (step.outputFields?.length ?? 0) > 0)) {
    return (
      <Alert variant="info" isInline isPlain title="No outputs declared for this trigger">
        The parent can use child execution metadata, but this trigger does not expose business outputs.
      </Alert>
    )
  }

  return null
}

function ChildWorkflowOutputContent({
  upstreamNode,
  expressionNodeId,
  onRunPreviousSteps,
  workflowId,
  searchTerm,
  nodeData,
}: Readonly<ChildWorkflowOutputContentProps>) {
  const childSchema = useChildWorkflowSchema({
    workflowId: upstreamNode.childWorkflowId ?? null,
    triggerNodeId: upstreamNode.childTriggerNodeId ?? null,
  })
  const outputTree = useMemo(
    () => buildSubWorkflowOutputSchemaTree(childSchema.isLoading || childSchema.error ? [] : childSchema.childSteps),
    [childSchema.childSteps, childSchema.error, childSchema.isLoading]
  )
  const hasDeclaredOutputs = childSchema.childSteps.some((step) => step.id === '__declared_outputs__')

  return (
    <Stack hasGutter>
      {!nodeData && onRunPreviousSteps && workflowId && (
        <StackItem>
          <Alert variant="info" isInline isPlain title="Expected input fields">
            <Button variant="link" onClick={onRunPreviousSteps} isInline>
              Run previous steps
            </Button>{' '}
            to see actual values
          </Alert>
        </StackItem>
      )}
      <StackItem>
        <ChildWorkflowOutputStatus childWorkflowId={upstreamNode.childWorkflowId} schema={childSchema} />
      </StackItem>
      <StackItem>
        <InputSchemaPreview
          tree={outputTree}
          nodeId={expressionNodeId}
          searchTerm={searchTerm}
          runtimeValues={nodeData ?? undefined}
          helpText={
            hasDeclaredOutputs
              ? 'Required fields must be produced or the child run fails. Optional fields may be omitted if their source step does not run.'
              : 'Run the step to see actual values.'
          }
        />
      </StackItem>
    </Stack>
  )
}

function ExpectedSchemaPreview({
  effectiveSchema,
  expressionNodeId,
  activeView,
  searchTerm,
  onRunPreviousSteps,
  workflowId,
}: Readonly<{
  effectiveSchema: PreviewFieldDef[]
  expressionNodeId: string
  activeView: PanelView
  searchTerm: string
  onRunPreviousSteps?: () => void
  workflowId?: string | null
}>) {
  const outsideJsonFindScope = activeView === 'json'
  const previewSearchTerm = outsideJsonFindScope ? '' : searchTerm

  return (
    <Stack hasGutter>
      {onRunPreviousSteps && workflowId && (
        <StackItem>
          <Alert variant="info" isInline isPlain title="Expected input fields">
            <Button variant="link" onClick={onRunPreviousSteps} isInline>
              Run previous steps
            </Button>{' '}
            to see actual values
          </Alert>
        </StackItem>
      )}
      <StackItem>
        <InputSchemaPreview
          fields={effectiveSchema}
          nodeId={expressionNodeId}
          searchTerm={previewSearchTerm}
          outsideJsonFindScope={outsideJsonFindScope}
        />
      </StackItem>
    </Stack>
  )
}

export function InputStepContent({
  upstreamNode,
  mergedExecutionData,
  triggers,
  activeView,
  searchTerm,
  onRunPreviousSteps,
  workflowId,
}: Readonly<InputStepContentProps>) {
  const rawNodeData = mergedExecutionData?.[upstreamNode.id] ?? null
  const formFieldOrder = useMemo(() => formFieldOrderFromParameters(upstreamNode.parameters), [upstreamNode.parameters])
  const nodeData = useMemo(
    () => orderFormActivityData(rawNodeData, upstreamNode.type, formFieldOrder, 'output'),
    [rawNodeData, upstreamNode.type, formFieldOrder]
  )
  const expressionNodeId = TRIGGER_TYPES.has(upstreamNode.type) ? 'trigger' : upstreamNode.id

  if (upstreamNode.type === ActivityTypeEnum.SUB_WORKFLOW && (!nodeData || activeView === 'schema')) {
    return (
      <ChildWorkflowOutputContent
        upstreamNode={upstreamNode}
        expressionNodeId={expressionNodeId}
        onRunPreviousSteps={onRunPreviousSteps}
        workflowId={workflowId}
        searchTerm={searchTerm}
        nodeData={nodeData}
      />
    )
  }

  if (!nodeData) {
    const effectiveSchema = getEffectiveOutputSchema(upstreamNode, triggers)
    if (!effectiveSchema) {
      const supportsInputSchema =
        upstreamNode.type === TriggerTypeEnum.MANUAL_TRIGGER ||
        upstreamNode.type === TriggerTypeEnum.WEBHOOK_TRIGGER ||
        upstreamNode.type === TriggerTypeEnum.EDA_TRIGGER ||
        upstreamNode.type === TriggerTypeEnum.SUBWORKFLOW_TRIGGER
      return <InputEmptyState variant={supportsInputSchema ? 'no-trigger-schema' : 'connected-not-run'} />
    }
    return (
      <ExpectedSchemaPreview
        effectiveSchema={effectiveSchema}
        expressionNodeId={expressionNodeId}
        activeView={activeView}
        searchTerm={searchTerm}
        onRunPreviousSteps={onRunPreviousSteps}
        workflowId={workflowId}
      />
    )
  }

  switch (activeView) {
    case 'schema':
      return <InputSchemaView data={nodeData} nodeId={expressionNodeId} searchTerm={searchTerm} />
    case 'table':
      return <InputTableView data={nodeData} searchTerm={searchTerm} />
    case 'json':
      return <InputJsonView data={nodeData} searchTerm={searchTerm} />
    default: {
      const _exhaustive: never = activeView
      return _exhaustive
    }
  }
}

export type InputPanelStepSectionProps = {
  upstreamNode: UpstreamStepInfo
  hasPinnedMock: boolean
  handleUnpinSingle: (nodeId: string) => void
  children: React.ReactNode
}

export function InputPanelStepSection({
  upstreamNode,
  hasPinnedMock,
  handleUnpinSingle,
  children,
}: Readonly<InputPanelStepSectionProps>) {
  return (
    <Flex direction={{ default: 'column' }} spaceItems={{ default: 'spaceItemsSm' }}>
      {hasPinnedMock && (
        <FlexItem>
          <Flex alignItems={{ default: 'alignItemsCenter' }}>
            <FlexItem>
              <Label color="grey" isCompact>
                Mock data pinned
              </Label>
            </FlexItem>
            <FlexItem>
              <Button variant="link" isDanger onClick={() => handleUnpinSingle(upstreamNode.id)}>
                <RhUiCloseIcon /> Unpin data
              </Button>
            </FlexItem>
          </Flex>
        </FlexItem>
      )}
      <FlexItem>{children}</FlexItem>
    </Flex>
  )
}

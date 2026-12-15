import {
  RhUiLanguageIcon,
  RhUiRobotIcon,
  RhUiMergeNodesIcon,
  RhUiCodeIcon,
  RhUiCalendarIcon,
  RhUiPlayIcon,
  RhUiPlugFillIcon,
  RhUiConditionNodeIcon,
  RhUiLoopNodeIcon,
  RhUiUserCheckIcon,
  RhUiTreeViewIcon,
  RhUiClockIcon,
  RhUiDocumentIcon,
  RhUiSettingsIcon,
  RhUiNetworkIcon,
  RhUiTaskIcon,
} from '@patternfly/react-icons'
import type { ComponentType } from 'react'

import AnsibleIcon from '../../../../assets/ansible-automation-platform.svg?react'
import EdaIcon from '../../../../assets/eda.svg?react'
import { WorkflowBuilderIcon } from '../../../../components/WorkflowBuilderIcon'

export type StepMetadata = {
  icon?: ComponentType<{ className?: string }>
  label: string
  className?: string
  disableTarget?: boolean
  enableEnd?: boolean
  enableStart?: boolean
  expandable?: boolean
}

export const stepMetadata: Record<string, StepMetadata> = {
  trigger: {
    icon: RhUiPlayIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  scheduledTrigger: {
    icon: RhUiCalendarIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  webhookTrigger: {
    icon: RhUiLanguageIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  edaTrigger: {
    icon: EdaIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  formTrigger: {
    icon: RhUiDocumentIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  subWorkflowTrigger: {
    icon: WorkflowBuilderIcon,
    label: 'Trigger',
    disableTarget: true,
    expandable: false,
  },
  task: {
    label: 'Task',
    expandable: true,
  },
  condition: {
    icon: RhUiConditionNodeIcon,
    label: 'Condition',
    expandable: false,
  },
  loop: {
    icon: RhUiLoopNodeIcon,
    label: 'Loop',
    enableEnd: true,
    expandable: false,
  },
  converge: {
    icon: RhUiMergeNodesIcon,
    label: 'Converge',
    expandable: false,
  },
  switch: {
    icon: RhUiTreeViewIcon,
    label: 'Switch',
    expandable: false,
  },
  wait: {
    icon: RhUiClockIcon,
    label: 'Wait',
    expandable: false,
  },
  /** Canvas Approval node (task executor); separate from `task` so expandable can be false. */
  approval: {
    icon: RhUiUserCheckIcon,
    label: 'Approval',
    expandable: false,
  },
  form_prompt: {
    icon: RhUiTaskIcon,
    label: 'Form',
    expandable: false,
  },
}

type ExecutorDisplayMetadata = { icon: ComponentType<{ className?: string }>; label: string }

/** Same display as API executor `aap_job_template`; shared with internal `aap` from detectTaskExecutorType. */
const aapJobExecutorDisplay: ExecutorDisplayMetadata = { icon: AnsibleIcon, label: 'AAP Job' }

/** Display for API executor `aap_workflow_job_template` */
const aapWorkflowExecutorDisplay: ExecutorDisplayMetadata = { icon: AnsibleIcon, label: 'AAP Workflow' }

// Task executor metadata - different tasks have different icons
export const executorMetadata: Record<string, ExecutorDisplayMetadata> = {
  script_python: { icon: RhUiCodeIcon, label: 'Python Script' },
  script_bash: { icon: RhUiCodeIcon, label: 'Bash Script' },
  agentic: { icon: RhUiRobotIcon, label: 'Task Agent' },
  http_request: { icon: RhUiPlugFillIcon, label: 'REST API' },
  sub_workflow: { icon: RhUiNetworkIcon, label: 'Sub-workflow' },
  aap_job_template: aapJobExecutorDisplay,
  aap_workflow_job_template: aapWorkflowExecutorDisplay,
  /** Internal key from detectTaskExecutorType (agentic + ansible connector prompt), not an API executor string */
  aap: aapJobExecutorDisplay,
  approval: { icon: RhUiUserCheckIcon, label: 'Approval' },
  form_prompt: { icon: RhUiTaskIcon, label: 'Form' },
  internal_activity: { icon: RhUiSettingsIcon, label: 'System' },
}

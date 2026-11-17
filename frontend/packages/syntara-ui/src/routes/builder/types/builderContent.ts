import type { WorkflowAPI } from '@syntara/contracts'

import type { ExecutionCopyData } from '../hooks/useExecutionCopyToEditor'

export type BuilderContentProps = Readonly<{
  workflow?: WorkflowAPI.components['schemas']['WorkflowReadWithVersion']
  isNew: boolean
  workflowId: string | null
  /** Project chosen in the new-workflow picker before the builder opened (R18). Ignored for existing workflows. */
  initialProjectId?: string
  executionCopy?: ExecutionCopyData
  /** URL has fromExecution/linkExecution while execution payload may still be in flight. */
  pendingCopyNavigation?: boolean
  copyNavigationExecutionId?: string | null
  initialViewVersion?: number | null
  /** When set, opens the matching step after the workflow canvas loads. */
  routeStepId?: string
}>

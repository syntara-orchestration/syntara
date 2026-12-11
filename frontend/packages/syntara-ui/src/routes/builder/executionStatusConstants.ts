import { ActivityTypeEnum, type ExecutionsAPI } from '@syntara/contracts'

import { capitalize } from '../../utils/capitalize'
import type { ActivityStatus } from '../workflows/execution/types'

type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']

export const executionStatusDisplayLabels: Record<ExecutionStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  paused: 'Waiting for input',
  completed: 'Completed',
  completed_with_errors: 'Completed with errors',
  failed: 'Failed',
  cancelled: 'Cancelled',
}

const statusColors: Record<ExecutionStatus, string> = {
  pending: 'var(--pf-t--global--color--nonstatus--gray--300)',
  running: 'var(--pf-t--global--color--brand--default)',
  paused: 'var(--pf-t--global--color--status--warning--default)',
  completed: 'var(--pf-t--global--color--status--success--default)',
  completed_with_errors: 'var(--pf-t--global--color--status--warning--default)',
  failed: 'var(--pf-t--global--color--status--danger--default)',
  cancelled: 'var(--pf-t--global--color--nonstatus--gray--300)',
}

export const activityStatusDisplayLabels: Record<ActivityStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  waiting: 'Waiting for approval',
  completed: 'Successful',
  failed: 'Failed',
  retrying: 'Retrying',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
}

/** User-visible activity status text (badges, list row aria-labels). */
export function getActivityStatusDisplayLabel(status: ActivityStatus, nodeType?: string): string {
  if (status === 'waiting') {
    if (nodeType === ActivityTypeEnum.FORM_PROMPT) {
      return 'Waiting for input'
    }
    if (nodeType === ActivityTypeEnum.WAIT) {
      return 'Running'
    }
  }
  return activityStatusDisplayLabels[status] ?? capitalize(status)
}

export const activityStatusColors: Record<ActivityStatus, string> = {
  pending: statusColors.pending,
  running: statusColors.running,
  waiting: statusColors.paused,
  completed: statusColors.completed,
  failed: statusColors.failed,
  retrying: statusColors.running,
  skipped: 'var(--pf-t--global--color--nonstatus--gray--default)',
  cancelled: statusColors.cancelled,
}

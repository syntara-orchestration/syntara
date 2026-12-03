import { Content, ContentVariants, Icon, Spinner } from '@patternfly/react-core'
import {
  RhUiCheckCircleFillIcon,
  RhUiClockIcon,
  RhUiEllipsisHorizontalFillIcon,
  RhUiMinusCircleFillIcon,
  RhUiStopCircleFillIcon,
  RhUiErrorFillIcon,
} from '@patternfly/react-icons'
import { ActivityTypeEnum } from '@syntara/contracts'

import { useElapsedTime } from '../../../hooks/useElapsedTime'
import type { ActivityStatus } from '../../../routes/workflows/execution/types'
import { formatElapsedTime } from '../../../utils/dateUtils'
import { activityStatusColors, getActivityStatusDisplayLabel } from '../executionStatusConstants'

import styles from './ExecutionStatusBadge.module.css'

export const EXECUTION_BADGE_DATA_ATTR = 'data-execution-badge'
export const EXECUTION_BADGE_SELECTOR = `[${EXECUTION_BADGE_DATA_ATTR}]`

type ExecutionStatusBadgeProps = {
  status: ActivityStatus
  retryCount?: number
  nodeType?: string
  /** When a form prompt is waiting, elapsed time is shown under the badge icon. */
  startedAt?: string
  /** True when this step reused a previous run's output instead of executing. */
  replayed?: boolean
  /** True when a trigger ran again using input from the source run. */
  triggerInputReused?: boolean
  /** True when this failed step still shows the failure from the source run. */
  retainedFailure?: boolean
  /** True when this step is the selected retry origin. */
  retryOrigin?: boolean
}

const WAITING_ELAPSED_LABEL_STYLE: React.CSSProperties = {
  position: 'absolute',
  top: '100%',
  left: '50%',
  transform: 'translateX(-50%)',
  marginTop: 'var(--pf-t--global--spacer--xs)',
  fontSize: 'var(--pf-t--global--font--size--body--sm)',
  color: 'var(--pf-t--global--text--color--regular)',
  lineHeight: 1.2,
  whiteSpace: 'nowrap',
}

function shouldShowFormPromptWaitingElapsed(status: ActivityStatus, nodeType?: string, startedAt?: string): boolean {
  return status === 'waiting' && nodeType === ActivityTypeEnum.FORM_PROMPT && !!startedAt
}

type VisualStatus = 'pending' | 'running' | 'waiting' | 'success' | 'error' | 'skipped' | 'cancelled'

const visualStatusConfig: Record<
  VisualStatus,
  {
    color: string
    node: React.ReactNode
    borderStyle?: React.CSSProperties['borderStyle']
  }
> = {
  pending: {
    color: activityStatusColors.pending,
    node: <RhUiEllipsisHorizontalFillIcon style={{ color: activityStatusColors.pending }} />,
  },
  running: {
    color: activityStatusColors.running,
    node: (
      <Spinner size="lg" style={{ '--pf-v6-c-spinner--Color': activityStatusColors.running } as React.CSSProperties} />
    ),
  },
  waiting: {
    color: activityStatusColors.waiting,
    node: <RhUiClockIcon style={{ color: activityStatusColors.waiting }} />,
  },
  success: {
    color: activityStatusColors.completed,
    node: <RhUiCheckCircleFillIcon style={{ color: activityStatusColors.completed }} />,
  },
  error: {
    color: activityStatusColors.failed,
    node: <RhUiErrorFillIcon style={{ color: activityStatusColors.failed }} />,
  },
  skipped: {
    color: activityStatusColors.skipped,
    node: <RhUiMinusCircleFillIcon style={{ color: activityStatusColors.skipped }} />,
    borderStyle: 'dashed',
  },
  cancelled: {
    color: activityStatusColors.cancelled,
    node: <RhUiStopCircleFillIcon style={{ color: activityStatusColors.cancelled }} />,
  },
}

function normalizeStatus(status: ActivityStatus, nodeType?: string): { visualStatus: VisualStatus; label: string } {
  switch (status) {
    case 'completed':
      return { visualStatus: 'success', label: 'Success' }
    case 'failed':
      return { visualStatus: 'error', label: 'Error' }
    case 'waiting':
      if (nodeType === ActivityTypeEnum.WAIT) {
        return { visualStatus: 'running', label: 'Running' }
      }
      return {
        visualStatus: 'waiting',
        label: getActivityStatusDisplayLabel('waiting', nodeType),
      }
    case 'retrying':
      return { visualStatus: 'running', label: 'Retrying' }
    case 'pending':
      return { visualStatus: 'pending', label: 'Pending' }
    case 'running':
      return { visualStatus: 'running', label: 'Running' }
    case 'skipped':
      return { visualStatus: 'skipped', label: 'Skipped' }
    case 'cancelled':
      return { visualStatus: 'cancelled', label: 'Cancelled' }
    default:
      return { visualStatus: 'pending', label: 'Pending' }
  }
}

/**
 * Visual indicator for activity execution status on workflow steps (canvas).
 * Renders as a circular badge positioned in the bottom-right corner of the step.
 *
 * A replayed step keeps its terminal status but gets a dashed ring and a
 * "reused" suffix, so a retried run does not read as though every step ran
 * again. The text carries the meaning rather than the ring alone.
 */
export function ExecutionStatusBadge({
  status,
  retryCount,
  nodeType,
  startedAt,
  replayed = false,
  triggerInputReused = false,
  retainedFailure = false,
  retryOrigin = false,
}: Readonly<ExecutionStatusBadgeProps>) {
  const normalized = normalizeStatus(status, nodeType)
  const config = visualStatusConfig[normalized.visualStatus]
  const showWaitingElapsed = shouldShowFormPromptWaitingElapsed(status, nodeType, startedAt)
  const { elapsedMs } = useElapsedTime(startedAt, undefined, showWaitingElapsed)
  const elapsedLabel = elapsedMs !== undefined ? formatElapsedTime(elapsedMs) : undefined

  const baseTitle = retryCount ? `${normalized.label} (${retryCount} retries)` : normalized.label
  const accessibleLabel = [
    showWaitingElapsed && elapsedLabel ? `${baseTitle}, elapsed ${elapsedLabel}` : baseTitle,
    retainedFailure ? 'Retained failure' : undefined,
    replayed ? 'reused output from a previous run' : undefined,
    triggerInputReused ? 'reused trigger input; output generated in this retry' : undefined,
  ]
    .filter((label): label is string => label !== undefined)
    .join(' — ')
  const borderStyle = replayed ? 'dashed' : (config.borderStyle ?? 'solid')

  return (
    <div
      className={retryOrigin ? `${styles.badgeAnchor} ${styles.retryOrigin}` : styles.badgeAnchor}
      data-testid="execution-status-badge-anchor"
    >
      <div
        className={styles.badgeCircle}
        style={{
          borderColor: config.color,
          borderStyle,
        }}
        data-execution-badge=""
        data-replayed={replayed ? '' : undefined}
        data-retained-failure={retainedFailure ? '' : undefined}
        title={accessibleLabel}
        role="img"
        aria-label={accessibleLabel}
      >
        {normalized.visualStatus === 'running' ? config.node : <Icon size="xl">{config.node}</Icon>}
      </div>
      {showWaitingElapsed && elapsedLabel ? (
        <Content component={ContentVariants.small} style={WAITING_ELAPSED_LABEL_STYLE} aria-hidden="true">
          {elapsedLabel}
        </Content>
      ) : null}
    </div>
  )
}

import { Content, ContentVariants, Stack, Tooltip, Truncate } from '@patternfly/react-core'

import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'

import { formatHistoryDateTime } from './historyDateUtils'
import styles from './WorkflowHistoryCard.module.css'

const TRUNCATED_ID_LENGTH = 8

function resolveExecutionVersionLinkLabel(
  versionName: string | null | undefined,
  versionCreatedAt: string | null | undefined
): string | null {
  const trimmedName = versionName?.trim()
  if (trimmedName) return trimmedName
  if (versionCreatedAt) return formatHistoryDateTime(versionCreatedAt)
  return null
}

type ExecutionHistoryCompactMetaProps = Readonly<{
  elapsedLabel: string
  runIdLabel: string | null
  versionHref: string | null
  versionName?: string | null
  versionCreatedAt?: string | null
}>

type ExecutionHistoryLegacyMetaProps = Readonly<{
  elapsedLabel: string
  runIdLabel: string | null
  versionHref: string | null
  versionName?: string | null
  versionCreatedAt?: string | null
  retriedFromExecutionId?: string | null
}>

export function ExecutionHistoryLegacyMeta({
  elapsedLabel,
  runIdLabel,
  versionHref,
  versionName,
  versionCreatedAt,
  retriedFromExecutionId,
}: ExecutionHistoryLegacyMetaProps) {
  return (
    <Stack className={styles.historyMetaStack}>
      <Content component={ContentVariants.small} className={styles.historyRowMeta}>
        {elapsedLabel}
      </Content>
      {runIdLabel && (
        <Content component={ContentVariants.small} className={styles.historyRowMeta}>
          {runIdLabel}
        </Content>
      )}
      {versionHref && (
        <Content component={ContentVariants.small} className={styles.historyRowMeta}>
          {'Version: '}
          <SynLink to={versionHref} className={styles.historyRowRaised}>
            {versionName?.trim() ? (
              <Truncate content={versionName.trim()} />
            ) : (
              <ExecutionTimestamp dateString={versionCreatedAt} timeFormat="short" />
            )}
          </SynLink>
        </Content>
      )}
      {retriedFromExecutionId && (
        <Content component={ContentVariants.small} className={`${styles.historyRowMeta} ${styles.retriedFrom}`}>
          {`Retried from: ${retriedFromExecutionId.slice(0, TRUNCATED_ID_LENGTH)}`}
        </Content>
      )}
    </Stack>
  )
}

export function ExecutionHistoryCompactMeta({
  elapsedLabel,
  runIdLabel,
  versionHref,
  versionName,
  versionCreatedAt,
}: ExecutionHistoryCompactMetaProps) {
  const elapsedText = elapsedLabel.replace(/^Elapsed time:\s*/i, '')
  const firstLineParts: string[] = [elapsedText]
  if (runIdLabel) {
    firstLineParts.push(runIdLabel.replace(/^Run ID:\s*/i, ''))
  }
  const firstLine = firstLineParts.join(' · ')

  const versionLabel = resolveExecutionVersionLinkLabel(versionName, versionCreatedAt)

  return (
    <Stack className={styles.compactMetadataStack}>
      <Content component={ContentVariants.small} className={styles.compactMetadata}>
        {firstLine}
      </Content>
      {versionHref && versionLabel ? (
        <Content component={ContentVariants.small} className={styles.compactMetadata}>
          <Tooltip content={versionLabel}>
            <SynLink to={versionHref} className={`${styles.historyRowRaised} ${styles.compactMetadataLink}`}>
              <Truncate content={versionLabel} />
            </SynLink>
          </Tooltip>
        </Content>
      ) : null}
    </Stack>
  )
}

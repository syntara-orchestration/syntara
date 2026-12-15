import { Content, ContentVariants, Stack, Truncate } from '@patternfly/react-core'

import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'

import { formatHistoryDateTime } from './historyDateUtils'
import styles from './WorkflowHistoryCard.module.css'

const TRUNCATED_ID_LENGTH = 8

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
            {versionName ? <Truncate content={versionName} /> : <ExecutionTimestamp dateString={versionCreatedAt} />}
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

  const versionLabel = versionName ?? (versionCreatedAt ? formatHistoryDateTime(versionCreatedAt) : null)

  return (
    <Stack className={styles.compactMetadataStack}>
      <Content component={ContentVariants.small} className={styles.compactMetadata}>
        {firstLine}
      </Content>
      {versionHref && versionLabel ? (
        <Content component={ContentVariants.small} className={styles.compactMetadata}>
          <SynLink to={versionHref} className={`${styles.historyRowRaised} ${styles.compactMetadataLink}`}>
            <Truncate content={versionLabel} />
          </SynLink>
        </Content>
      ) : null}
    </Stack>
  )
}

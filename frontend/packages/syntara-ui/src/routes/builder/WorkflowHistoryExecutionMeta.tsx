import { Content, ContentVariants, Flex, FlexItem, Stack, Truncate } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import { SynLink } from '../../components/SynLink'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'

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
  const parts: string[] = [elapsedText]
  if (runIdLabel) {
    parts.push(runIdLabel.replace(/^Run ID:\s*/i, ''))
  }

  let versionNode: ReactNode = null
  if (versionHref) {
    versionNode = (
      <SynLink to={versionHref} className={`${styles.historyRowRaised} ${styles.compactMetadataLink}`}>
        {versionName ? <Truncate content={versionName} /> : <ExecutionTimestamp dateString={versionCreatedAt} />}
      </SynLink>
    )
  }

  const prefixTitle = parts.join(' · ')

  return (
    <Content component={ContentVariants.small} className={styles.compactMetadata}>
      <Flex
        className={styles.compactMetadataRow}
        flexWrap={{ default: 'nowrap' }}
        alignItems={{ default: 'alignItemsBaseline' }}
      >
        <FlexItem className={styles.compactMetadataPrefix} title={prefixTitle}>
          {prefixTitle}
        </FlexItem>
        {versionNode ? (
          <>
            <FlexItem className={styles.compactMetadataSep} aria-hidden>
              {' · '}
            </FlexItem>
            <FlexItem className={styles.compactMetadataVersionSlot}>{versionNode}</FlexItem>
          </>
        ) : null}
      </Flex>
    </Content>
  )
}

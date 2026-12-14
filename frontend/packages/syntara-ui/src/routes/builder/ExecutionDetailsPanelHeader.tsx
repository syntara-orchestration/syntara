import {
  Button,
  Content,
  ContentVariants,
  Flex,
  FlexItem,
  Nav,
  NavItem,
  NavList,
  Stack,
  StackItem,
  Title,
  TitleSizes,
} from '@patternfly/react-core'
import { RhUiCloseIcon } from '@patternfly/react-icons'
import type { ExecutionsAPI } from '@syntara/contracts'
import type React from 'react'

import { InputPendingBadge } from '../../components/labels/InputPendingBadge'
import { SynPanel } from '../../components/layout/SynPanel'
import { ExecutionTimestamp } from '../../components/table/ExecutionTimestamp'
import {
  RunDetailsPanelExpandButton,
  type RunDetailsPanelExpandControl,
} from '../executions/RunDetailsPanelExpandButton'

import panelStyles from './ExecutionDetailsPanel.module.css'
import styles from './ExecutionDetailsPanelHeader.module.css'
import { StatusLabel } from './ExecutionStatus'
import { isStatusLabelRedundant } from './executionStatusConstants'

export type ViewMode = 'overview' | 'details'

/** Inert hash targets so NavItem anchors are keyboard-focusable; selection stays in onSelect. */
const VIEW_MODE_HREFS = {
  overview: '#run-overview',
  details: '#run-details',
} as const satisfies Record<ViewMode, string>

type ExecutionStatus = ExecutionsAPI.components['schemas']['ExecutionStatus']

type HeaderMetadataProps = {
  execution: {
    started_at?: string | null
    created_at?: string | null
    completed_at?: string | null
    status?: ExecutionStatus | null
    input_pending?: boolean
  }
  elapsedLabel?: string
  isRunning: boolean
  viewMode: ViewMode
  onViewModeChange: (mode: ViewMode) => void
  headerLabel?: string
  onClosePanel?: () => void
  panelExpandControl?: RunDetailsPanelExpandControl
}

function HeaderMetadata({
  execution,
  elapsedLabel,
  isRunning,
  viewMode,
  onViewModeChange,
  headerLabel,
  onClosePanel,
  panelExpandControl,
}: Readonly<HeaderMetadataProps>) {
  const startDisplay = execution.started_at ?? execution.created_at

  const title = headerLabel ?? (isRunning ? 'Current run details' : 'Run details')

  return (
    <Flex justifyContent={{ default: 'justifyContentSpaceBetween' }} alignItems={{ default: 'alignItemsCenter' }}>
      <FlexItem>
        <Flex gap={{ default: 'gapLg' }} alignItems={{ default: 'alignItemsCenter' }}>
          <FlexItem>
            <Title headingLevel="h2" size={TitleSizes.md} style={{ margin: 0 }}>
              {title}
            </Title>
          </FlexItem>
          <FlexItem className={styles.viewModeNav}>
            <Nav
              variant="horizontal-subnav"
              aria-label="Run details views"
              onSelect={(_event, selected) => {
                const id = String(selected.itemId)
                if (id === 'overview' || id === 'details') {
                  onViewModeChange(id)
                }
              }}
            >
              <NavList>
                <NavItem
                  itemId="overview"
                  isActive={viewMode === 'overview'}
                  href={VIEW_MODE_HREFS.overview}
                  preventDefault
                >
                  Overview
                </NavItem>
                <NavItem
                  itemId="details"
                  isActive={viewMode === 'details'}
                  href={VIEW_MODE_HREFS.details}
                  preventDefault
                >
                  Details
                </NavItem>
              </NavList>
            </Nav>
          </FlexItem>
        </Flex>
      </FlexItem>
      <FlexItem>
        <Flex gap={{ default: 'gapMd' }} alignItems={{ default: 'alignItemsCenter' }}>
          {startDisplay && (
            <Content
              component={ContentVariants.small}
              style={{ color: 'var(--pf-t--global--text--color--subtle)', margin: 0 }}
            >
              <ExecutionTimestamp dateString={startDisplay} />
              {execution.completed_at && (
                <>
                  {' - '}
                  <ExecutionTimestamp dateString={execution.completed_at} />
                </>
              )}
            </Content>
          )}
          {elapsedLabel && (
            <Content
              component={ContentVariants.small}
              style={{ color: 'var(--pf-t--global--text--color--subtle)', margin: 0 }}
            >
              Elapsed time: {elapsedLabel}
            </Content>
          )}
          {execution.status && (
            <FlexItem>
              <Flex gap={{ default: 'gapSm' }} alignItems={{ default: 'alignItemsCenter' }}>
                {!isStatusLabelRedundant(execution.status, execution.input_pending) && (
                  <FlexItem>
                    <StatusLabel status={execution.status} />
                  </FlexItem>
                )}
                {execution.input_pending && (
                  <FlexItem>
                    <InputPendingBadge inputPending={execution.input_pending} />
                  </FlexItem>
                )}
              </Flex>
            </FlexItem>
          )}
          {panelExpandControl && (
            <FlexItem>
              <RunDetailsPanelExpandButton {...panelExpandControl} />
            </FlexItem>
          )}
          {onClosePanel && (
            <FlexItem>
              <Button
                variant="plain"
                aria-label="Close run details panel"
                onClick={onClosePanel}
                icon={<RhUiCloseIcon />}
              />
            </FlexItem>
          )}
        </Flex>
      </FlexItem>
    </Flex>
  )
}

type RunDetailsPanelHeaderProps = HeaderMetadataProps

export function RunDetailsPanelHeader(props: Readonly<RunDetailsPanelHeaderProps>) {
  return (
    <StackItem className={panelStyles.header} data-testid="execution-details-panel-header">
      <HeaderMetadata {...props} />
    </StackItem>
  )
}

export function NoSelectionState() {
  return (
    <Flex
      justifyContent={{ default: 'justifyContentCenter' }}
      alignItems={{ default: 'alignItemsCenter' }}
      style={{ height: '100%' }}
    >
      <Content component={ContentVariants.p} style={{ color: 'var(--pf-t--global--text--color--subtle)' }}>
        Select a step from the list or canvas to view its input and output data.
      </Content>
    </Flex>
  )
}

export function LoadingErrorState({ queryState }: Readonly<{ queryState: React.ReactNode }>) {
  return (
    <SynPanel
      hasNoPadding
      isFullHeight
      className={panelStyles.loadingErrorPanel}
      data-testid="execution-details-query-fallback-panel"
    >
      <Stack className={panelStyles.loadingErrorStack}>
        <StackItem className={panelStyles.loadingErrorHeader}>
          <Title headingLevel="h2" size={TitleSizes.md} style={{ margin: 0 }}>
            Run details
          </Title>
        </StackItem>
        <StackItem isFilled className={panelStyles.loadingErrorBody}>
          <Flex
            justifyContent={{ default: 'justifyContentCenter' }}
            alignItems={{ default: 'alignItemsCenter' }}
            className={panelStyles.loadingErrorContent}
            data-testid="execution-details-query-state-region"
          >
            {queryState}
          </Flex>
        </StackItem>
      </Stack>
    </SynPanel>
  )
}

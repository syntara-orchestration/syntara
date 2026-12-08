import { Stack, StackItem } from '@patternfly/react-core'
import type { ReactNode } from 'react'

import { AppRoute } from '../../app/AppRoute'
import { panelContentStackStyle } from '../../app/panelContentStackStyle'
import {
  SynEmptyStateViewportTooSmall,
  type SynEmptyStateViewportTooSmallProps,
} from '../states/SynEmptyStateViewportTooSmall'

import styles from './SynReactFlowViewportGuard.module.css'

type SynReactFlowViewportGuardProps = {
  children: ReactNode
  /** Route for the return link in the empty state. Defaults to Workflows. */
  returnTo?: SynEmptyStateViewportTooSmallProps['returnTo']
  /** Default on; forwarded to the inner content stack only (outer stack stays gutterless so the hidden empty-state sibling does not add md gap). */
  hasGutter?: boolean
  /** Merged onto the filled content `StackItem` (QoL builder full-height column). */
  contentClassName?: string
}

/** Hides page content and shows a full-page empty state when the viewport width is below 1024px (nav bar remains visible). Height is not gated. */
export function SynReactFlowViewportGuard({
  children,
  returnTo = AppRoute.Workflows.Root,
  hasGutter = true,
  contentClassName,
}: SynReactFlowViewportGuardProps) {
  const filledContentClass = [styles.content, contentClassName].filter(Boolean).join(' ')
  return (
    <Stack hasGutter={false} style={panelContentStackStyle}>
      <StackItem isFilled className={filledContentClass}>
        <Stack hasGutter={hasGutter} style={panelContentStackStyle}>
          {children}
        </Stack>
      </StackItem>
      <StackItem isFilled className={styles.emptyState} data-testid="viewport-guard-empty-state">
        <SynEmptyStateViewportTooSmall returnTo={returnTo} />
      </StackItem>
    </Stack>
  )
}

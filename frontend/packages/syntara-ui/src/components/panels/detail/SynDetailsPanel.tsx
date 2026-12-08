import type { ComponentProps, ReactNode } from 'react'

import { SynPanel, type SynPanelProps } from '../../layout/SynPanel'
import { SynUrlTabs } from '../../tabs/SynUrlTabs'

import styles from './SynDetailsPanel.module.css'

export type SynDetailsPanelProps = Omit<SynPanelProps, 'children'> & {
  children: ReactNode
}

/**
 * Full-height panel shell for product resource **detail** pages (tabs + routed tab content).
 * Pair with {@link SynDetailsPanelTabs} for the common URL-tab + `<Outlet />` pattern.
 */
export function SynDetailsPanel({ children, className, ...panelProps }: SynDetailsPanelProps) {
  const mergedClassName = [styles.panel, className].filter(Boolean).join(' ')

  return (
    <SynPanel isFullHeight className={mergedClassName} {...panelProps}>
      {children}
    </SynPanel>
  )
}

export type SynDetailsPanelTabsProps = ComponentProps<typeof SynUrlTabs>

/**
 * URL-driven tabs sized for use inside {@link SynDetailsPanel} when tab bodies come from nested routes.
 */
export function SynDetailsPanelTabs({ routePanelLayout = 'detail', ...tabsProps }: SynDetailsPanelTabsProps) {
  const usePanelLayout = tabsProps.renderPanel !== undefined

  return (
    <div className={usePanelLayout ? styles.tabsWithPanel : undefined}>
      <SynUrlTabs routePanelLayout={routePanelLayout} {...tabsProps} />
    </div>
  )
}

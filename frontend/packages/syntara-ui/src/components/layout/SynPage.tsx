import { Stack, StackItem, type StackItemProps } from '@patternfly/react-core'
import { type ReactNode, use } from 'react'

import { flexCenteredBothAxes } from '../../app/flexCenteredBothAxes'

import styles from './SynPage.module.css'
import { SynPageCompactContext } from './SynPageCompactContext'

/**
 * Global marker for `AppShell` Compass page-gutter overrides (`:has()`).
 * Not a CSS module class — must stay this exact string.
 */
export const SYN_COMPACT_PAGE_CHROME_CLASS = 'syn-compact-page-chrome'

export type SynPageProps = Readonly<{
  children: React.ReactNode
  className?: string
  /**
   * Opt out of default compact page chrome (wider Compass gutters and legacy header-to-body gap).
   * Use in Storybook or tests only; product routes use the default compact layout.
   */
  spaciousPageChrome?: boolean
}>

function useInheritedPageCompact(spaciousPageChrome: boolean | undefined): boolean {
  const inherited = use(SynPageCompactContext)
  return spaciousPageChrome === true ? false : inherited
}

/** Fills `CompassContent` (last child gets `flex-grow` in Compass CSS) so the page column + `SynPanel` heights resolve. */
export function SynPage({ children, className, spaciousPageChrome }: SynPageProps) {
  const compact = useInheritedPageCompact(spaciousPageChrome)
  const mergedClass = [
    compact ? styles.compactPageChrome : undefined,
    compact ? SYN_COMPACT_PAGE_CHROME_CLASS : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <SynPageCompactContext.Provider value={compact}>
      <Stack
        data-testid="syn-page-root"
        hasGutter={!compact}
        className={mergedClass || undefined}
        style={{ flex: 1, minHeight: 0 }}
      >
        {children}
      </Stack>
    </SynPageCompactContext.Provider>
  )
}

export type SynPageBodyProps = Omit<StackItemProps, 'isFilled' | 'children'> & {
  children: ReactNode
  /** When true, merges `flexCenteredBothAxes` from `./flexCenteredBothAxes` for empty-state / loading layouts. */
  isCentered?: boolean
}

/**
 * Use as the **filled** row under `SynPage` (below `SynPageHeader`): `StackItem` + `isFilled` +
 * flex `min-height: 0` so full-height panels and inner scroll areas size correctly.
 * Pass `isCentered` for the usual flex-centered empty state, or `className` / `style` for overflow,
 * padding, and other layout tweaks (`style` merges after centered styles when `isCentered` is set).
 *
 * For the same flex behavior **inside** a nested `Stack` (e.g. builder side panels), prefer
 * `StackItem` + `isFilled` + `className={styles.main}` from `./SynPage.module.css` so the slot
 * is not misread as a page-level `SynPage` child.
 *
 * To stack multiple `SynPanel`s in this body (canvas + details), use `SynPanelStack` instead of
 * wrapping them in `overflow: hidden`.
 */
export function SynPageBody({ children, className, style, isCentered, ...rest }: SynPageBodyProps) {
  const mergedClass = [styles.main, className].filter(Boolean).join(' ')
  const mergedStyle = isCentered === true ? { ...flexCenteredBothAxes, ...style } : style
  return (
    <StackItem isFilled className={mergedClass} style={mergedStyle} {...rest}>
      {children}
    </StackItem>
  )
}
